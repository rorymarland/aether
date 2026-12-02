// Verification: score every source against observations so the blender knows whom to trust.
//
//  * Open-Meteo models: the Previous Runs API gives what each model forecast for past hours from
//    runs 0–5 days earlier, so we can score them immediately (and bootstrap on first start)
//    without having stored anything ourselves.
//  * MET Norway, Met Office Spot and Aether's own blend have no such archive, so we snapshot
//    their forecasts at verification stations ("pending") and score them once the time passes.
import { config } from './config.ts';
import { db, kvGet, kvSet } from './db.ts';
import * as src from './sources/index.ts';
import { VERIFY_FETCH, VERIFY_VARS } from './sources/openmeteo.ts';
import { BIAS_CORRECTED, computeSkill, setLearned, setSkillTable, type AggRow, type LearnedBlend, type SkillVar } from './blend/skill.ts';
import { fitStack } from './blend/stack.ts';
import { blend } from './blend/blend.ts';
import { DET_MODELS, modelInfo } from '#lib/shared/models.ts';
import type { Observation, Series, SkillRow, VarKey } from '#lib/shared/types.ts';
import { haversineKm } from '#lib/shared/geo.ts';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const OBS_VARS: (keyof Observation & VarKey)[] = ['temp', 'dewpoint', 'windSpeed', 'gust', 'pressure', 'cloud'];

export function log(...a: unknown[]) {
	console.log(new Date().toISOString(), '[aether]', ...a);
}

// ---------------- observations ----------------

/** Store observations, snapped to the top of the hour (reports within ±20 min of it). */
export function storeObs(obs: Observation[]) {
	const d = db();
	const up = d.prepare(
		'INSERT INTO stations (id, name, lat, lon, elev, source, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, lat=excluded.lat, lon=excluded.lon, last_seen=MAX(COALESCE(last_seen,0), excluded.last_seen)'
	);
	const ins = d.prepare('INSERT OR REPLACE INTO obs (station, t, var, value, source) VALUES (?, ?, ?, ?, ?)');
	const tx = d.transaction((rows: Observation[]) => {
		// Keep, per station and hour, the report closest to the top of the hour.
		const best = new Map<string, { o: Observation; dt: number; hour: number }>();
		for (const o of rows) {
			up.run(o.station, o.name, o.lat, o.lon, o.elev ?? null, o.source, o.t);
			const hour = Math.round(o.t / HOUR) * HOUR;
			const dt = Math.abs(o.t - hour);
			if (dt > 20 * 60_000) continue;
			const k = `${o.station}|${hour}`;
			const cur = best.get(k);
			if (!cur || dt < cur.dt) best.set(k, { o, dt, hour });
		}
		for (const { o, hour } of best.values()) {
			for (const v of OBS_VARS) {
				const x = o[v];
				if (typeof x === 'number' && Number.isFinite(x)) ins.run(o.station, hour, v, x, o.source);
			}
			if (o.precipFlag !== undefined) ins.run(o.station, hour, 'precip', o.precipFlag, o.source);
		}
	});
	tx(obs);
}

export async function collectObs(): Promise<Observation[]> {
	const g = config.grid;
	const obs = await src.metarBbox(g.south, g.west, g.north, g.east, 2);
	if (obs.length) {
		storeObs(obs);
		// Latest per station for the map layer.
		const latest = new Map<string, Observation>();
		for (const o of obs) if (!latest.has(o.station) || latest.get(o.station)!.t < o.t) latest.set(o.station, o);
		kvSet('obs:latest', [...latest.values()], 3 * HOUR);
	}
	return obs;
}

// ---------------- station selection ----------------

export interface Station {
	id: string;
	name: string;
	lat: number;
	lon: number;
}

export function allStations(): Station[] {
	return db().prepare("SELECT id, name, lat, lon FROM stations WHERE source = 'metar'").all() as Station[];
}

export function savedLocations() {
	return db().prepare('SELECT id, name, lat, lon, is_home AS isHome FROM locations ORDER BY is_home DESC, id').all() as {
		id: number;
		name: string;
		lat: number;
		lon: number;
		isHome: number;
	}[];
}

/** Stations used for verification: explicit list, or the nearest ones to saved locations. */
export function verificationStations(): Station[] {
	const st = allStations();
	if (config.verify.icao.length) return st.filter((s) => config.verify.icao.includes(s.id));
	const locs = savedLocations();
	const want = config.verify.stations;
	const chosen = new Map<string, Station>();
	const ranked = locs.map((l) => st.map((s) => ({ s, d: haversineKm(l.lat, l.lon, s.lat, s.lon) })).sort((a, b) => a.d - b.d));
	// Round-robin across locations so each gets local stations.
	for (let k = 0; chosen.size < want && k < st.length; k++) {
		for (const r of ranked) {
			if (chosen.size >= want) break;
			const c = r[k];
			if (c) chosen.set(c.s.id, c.s);
		}
	}
	return [...chosen.values()];
}

export function nearestStation(lat: number, lon: number, maxKm = 30): { id: string; name: string; distKm: number } | undefined {
	const verified = new Set(verificationStations().map((s) => s.id));
	let best: { id: string; name: string; distKm: number } | undefined;
	for (const s of allStations()) {
		if (!verified.has(s.id)) continue;
		const d = haversineKm(lat, lon, s.lat, s.lon);
		if (d <= maxKm && (!best || d < best.distKm)) best = { id: s.id, name: s.name, distKm: Math.round(d * 10) / 10 };
	}
	return best;
}

// ---------------- scoring ----------------

function obsFor(station: string, since: number): Map<string, number> {
	const rows = db().prepare('SELECT t, var, value FROM obs WHERE station = ? AND t >= ?').all(station, since) as { t: number; var: string; value: number }[];
	return new Map(rows.map((r) => [`${r.t}|${r.var}`, r.value]));
}

const insErr = () =>
	db().prepare('INSERT OR REPLACE INTO errors (model, var, lead_day, station, t, fc, ob) VALUES (?, ?, ?, ?, ?, ?, ?)');

/** Score Open-Meteo models at one station using the Previous Runs API. */
export async function scoreModelsAt(station: Station, pastDays: number): Promise<number> {
	const models = config.point.models.filter((m) => !m.startsWith('metno') && !m.startsWith('metoffice'));
	const raw = await src.previousRuns(station.lat, station.lon, models, VERIFY_FETCH, pastDays);
	// Derive "cloud" (max of low and mid) from the layer forecasts.
	const layers = new Map<string, { low?: number; mid?: number; model: string; leadDay: number; t: number }>();
	const recs = raw.filter((r) => {
		if (r.var !== 'cloudLow' && r.var !== 'cloudMid') return true;
		const k = `${r.model}|${r.leadDay}|${r.t}`;
		const e = layers.get(k) ?? { model: r.model, leadDay: r.leadDay, t: r.t };
		if (r.var === 'cloudLow') e.low = r.value;
		else e.mid = r.value;
		layers.set(k, e);
		return false;
	});
	for (const e of layers.values()) {
		if (e.low !== undefined && e.mid !== undefined) recs.push({ model: e.model, var: 'cloud', leadDay: e.leadDay, t: e.t, value: Math.max(e.low, e.mid) });
	}
	const obs = obsFor(station.id, Date.now() - (pastDays + 1) * DAY);
	const ins = insErr();
	let n = 0;
	db().transaction(() => {
		for (const r of recs) {
			if (r.t % (3 * HOUR) !== 0) continue; // every third hour keeps the table compact
			const ob = obs.get(`${r.t}|${r.var}`);
			if (ob === undefined) continue;
			const fc = r.var === 'precip' ? (r.value >= 0.1 ? 1 : 0) : r.value;
			ins.run(r.model, r.var, r.leadDay, station.id, r.t, fc, ob);
			n++;
		}
	})();
	return n;
}

/** Snapshot forecasts for later verification (sources without an archive, and Aether itself). */
export function snapshot(model: string, station: string, issued: number, series: { times: number[]; values: Partial<Record<VarKey, (number | null)[]>> }) {
	const ins = db().prepare('INSERT OR REPLACE INTO pending (model, station, issued, valid, var, value) VALUES (?, ?, ?, ?, ?, ?)');
	const horizon = issued + 6 * DAY;
	db().transaction(() => {
		series.times.forEach((t, i) => {
			if (t <= issued || t > horizon || t % (3 * HOUR) !== 0) return;
			for (const v of VERIFY_VARS) {
				// Cloud is scored as max(low, mid); sources without layers aren't scored for it.
				const lo = series.values.cloudLow?.[i];
				const mi = series.values.cloudMid?.[i];
				const x = v === 'cloud' ? (lo === null || lo === undefined || mi === null || mi === undefined ? null : Math.max(lo, mi)) : series.values[v]?.[i];
				if (x === null || x === undefined || Number.isNaN(x)) continue;
				ins.run(model, station, issued, t, v, v === 'precip' ? (x >= 0.1 ? 1 : 0) : x);
			}
		});
	})();
}

/** Turn pending snapshots whose valid time has passed into errors. */
export function scorePending(): number {
	const d = db();
	const cutoff = Date.now() - HOUR;
	const rows = d
		.prepare(
			`SELECT p.model, p.station, p.issued, p.valid, p.var, p.value AS fc, o.value AS ob
			 FROM pending p JOIN obs o ON o.station = p.station AND o.t = p.valid AND o.var = p.var
			 WHERE p.valid <= ?`
		)
		.all(cutoff) as { model: string; station: string; issued: number; valid: number; var: string; fc: number; ob: number }[];
	const ins = insErr();
	d.transaction(() => {
		for (const r of rows) ins.run(r.model, r.var, Math.floor((r.valid - r.issued) / DAY), r.station, r.valid, r.fc, r.ob);
		// Anything older than 6 h past its valid time either scored or will never be.
		d.prepare('DELETE FROM pending WHERE valid <= ?').run(Date.now() - 6 * HOUR);
	})();
	return rows.length;
}

/** Forecast Aether (and the non-archived sources) at each verification station, and snapshot. */
export async function snapshotStations(stations: Station[]) {
	const issued = Math.floor(Date.now() / HOUR) * HOUR;
	const vars: VarKey[] = [...new Set<VarKey>([...VERIFY_VARS, ...VERIFY_FETCH, 'code', 'windDir'])];
	const det = await src.deterministic(
		stations.map((s) => s.lat),
		stations.map((s) => s.lon),
		config.point.models,
		vars,
		7
	);
	for (let i = 0; i < stations.length; i++) {
		const s = stations[i];
		const series: Series[] = [...det[i]];
		const mn = await src.metNo(s.lat, s.lon);
		series.push(...mn);
		for (const x of mn) snapshot(x.model, s.id, issued, x);
		// Met Office Spot is budget-limited: only snapshot the stations nearest saved locations.
		if (src.spotEnabled() && i < Math.min(3, stations.length)) {
			const sp = await src.metOfficeSpot(s.lat, s.lon);
			series.push(...sp);
			for (const x of sp) snapshot(x.model, s.id, issued, x);
		}
		const b = blend(series, { days: 7, station: s.id, timezone: config.timezone });
		const times = b.hours.map((h) => h.t);
		const values: Partial<Record<VarKey, (number | null)[]>> = {
			temp: b.hours.map((h) => h.temp?.mean ?? null),
			dewpoint: b.hours.map((h) => h.dewpoint?.mean ?? null),
			windSpeed: b.hours.map((h) => h.windSpeed?.mean ?? null),
			gust: b.hours.map((h) => h.gust?.mean ?? null),
			pressure: b.hours.map((h) => h.pressure?.mean ?? null),
			cloudLow: b.hours.map((h) => h.cloudLow ?? null),
			cloudMid: b.hours.map((h) => h.cloudMid ?? null),
			// Aether calls rain when its probability is at least 50%.
			precip: b.hours.map((h) => (h.pop === undefined ? null : h.pop >= 50 ? 1 : 0))
		};
		snapshot('aether', s.id, issued, { times, values });
	}
}

// ---------------- skill ----------------

export function recomputeSkill() {
	const since = Date.now() - config.verify.retentionDays * DAY;
	const rows = db()
		.prepare(
			`SELECT model, var, lead_day, station, (t / 86400000) * 86400000 AS day,
			        COUNT(*) AS n, SUM(fc - ob) AS se, SUM(ABS(fc - ob)) AS sae, SUM((fc - ob) * (fc - ob)) AS see
			 FROM errors WHERE t >= ? GROUP BY model, var, lead_day, station, day`
		)
		.all(since) as AggRow[];
	const table = computeSkill(rows, Date.now(), config.verify.halfLifeDays);
	setSkillTable(table);
	const out: SkillRow[] = [];
	for (const [k, s] of table.global) {
		const [model, variable, lead] = k.split('|');
		out.push({
			model,
			label: model === 'aether' ? 'Aether blend' : modelInfo(model).label,
			variable,
			leadDay: Number(lead),
			n: Math.round(s.nRaw),
			mae: Math.round(s.mae * 100) / 100,
			bias: Math.round(s.bias * 100) / 100,
			rmse: Math.round(s.rmse * 100) / 100
		});
	}
	kvSet('skill:rows', out, 30 * DAY);
	fitBlends();
	return out.length;
}

/** Backtest blending methods per variable and lead day on the last three weeks of errors. */
export function fitBlends() {
	const since = Date.now() - 21 * DAY;
	const vars: SkillVar[] = ['temp', 'dewpoint', 'windSpeed', 'gust', 'pressure', 'cloud', 'precip'];
	const q = db().prepare("SELECT model, station, t, fc, ob FROM errors WHERE var = ? AND lead_day = ? AND t >= ? AND model != 'aether'");
	const learned = new Map<string, LearnedBlend>();
	const summary: { variable: string; leadDay: number; method: string; rows: number; test: Record<string, number>; bestSingle: { model: string; rmse: number }; weights: Record<string, number> }[] = [];
	for (const v of vars)
		for (let d = 0; d <= 5; d++) {
			const rows = q.all(v, d, since) as { model: string; station: string; t: number; fc: number; ob: number }[];
			const r = fitStack(rows, { biasCorrect: BIAS_CORRECTED.includes(v) });
			if (!r) continue;
			const l: LearnedBlend = { method: r.method, weights: r.weights, test: r.test as Record<string, number>, bestSingle: r.bestSingle, rows: r.rows };
			learned.set(`${v}|${d}`, l);
			summary.push({ variable: v, leadDay: d, ...l });
		}
	setLearned(learned);
	kvSet('skill:blend', summary, 30 * DAY);
	return summary.length;
}

/**
 * One-off fix for history recorded with the old gust and cloud definitions: drop it and
 * re-bootstrap from the archives on the next verification run.
 */
export function migrateVerification() {
	if (kvGet('migration:v2', true)) return;
	const d = db();
	d.transaction(() => {
		d.prepare("DELETE FROM errors WHERE var IN ('gust', 'cloud')").run();
		d.prepare("DELETE FROM pending WHERE var IN ('gust', 'cloud')").run();
		d.prepare("DELETE FROM obs WHERE var = 'gust'").run();
	})();
	kvSet('verify:rebootstrap', true, 30 * DAY);
	kvSet('migration:v2', true, 3650 * DAY);
	log('verification: migrated gust and cloud definitions; history will be rebuilt');
}

export function errorCount(): number {
	return (db().prepare('SELECT COUNT(*) AS n FROM errors').get() as { n: number }).n;
}

export async function runVerification() {
	const stations = verificationStations();
	if (stations.length === 0) {
		log('verification: no stations yet (waiting for first METAR fetch)');
		return;
	}
	// Bootstrap: on first run, pull METAR history so the previous-runs scores have something to match.
	const first = errorCount() < 500 || !!kvGet('verify:rebootstrap', true)?.value;
	// Runs are 6 h apart, so the last day of archived forecasts covers the gap with overlap.
	const pastDays = first ? config.verify.bootstrapDays : 1;
	if (first) {
		const hist = await src.metarHistory(stations.map((s) => s.id), Math.min(pastDays * 24, 360));
		storeObs(hist);
		log(`verification bootstrap: ${hist.length} historic METARs for ${stations.length} stations`);
		kvSet('verify:rebootstrap', false, DAY);
	}
	let n = 0;
	for (const s of stations) {
		try {
			n += await scoreModelsAt(s, pastDays);
		} catch (e) {
			log('verification error at', s.id, (e as Error).message);
		}
	}
	const p = scorePending();
	try {
		await snapshotStations(stations);
	} catch (e) {
		log('snapshot error', (e as Error).message);
	}
	const k = recomputeSkill();
	log(`verification: ${n} model errors, ${p} pending scored, ${k} skill cells`);
}

export function prune() {
	const d = db();
	const r = config.verify.retentionDays * DAY;
	d.prepare('DELETE FROM errors WHERE t < ?').run(Date.now() - r);
	d.prepare('DELETE FROM obs WHERE t < ?').run(Date.now() - 20 * DAY);
	d.prepare('DELETE FROM kv WHERE expires < ?').run(Date.now() - 2 * DAY);
	d.prepare('DELETE FROM api_usage WHERE day < ?').run(new Date(Date.now() - 60 * DAY).toISOString().slice(0, 10));
}

export { DET_MODELS };
