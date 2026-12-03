// Point forecasts: gather every source for a location, blend, cache.
import { config } from './config.ts';
import { kvGet, kvSet, sourceStatuses } from './db.ts';
import * as src from './sources/index.ts';
import { ENS_VARS, OM_VARS } from './sources/openmeteo.ts';
import { blend, deriveCode } from './blend/blend.ts';
import { radarPoint } from './radar/index.ts';
import { ensembleInfo, modelInfo } from '#lib/shared/models.ts';
import type { PointForecast, Series, VarKey, Warning } from '#lib/shared/types.ts';
import { nearestStation, log } from './verify.ts';
import { openMeteoPausedUntil, openMeteoRoom } from './http.ts';

const MIN = 60_000;
const ALL_VARS = Object.keys(OM_VARS) as VarKey[];
/** Variables returned per model for the spaghetti and comparison views. */
const MODEL_VARS: VarKey[] = ['temp', 'precip', 'windSpeed', 'gust', 'cloud', 'pressure', 'dewpoint'];

const inflight = new Map<string, Promise<PointForecast>>();

export function pointKey(lat: number, lon: number) {
	// ~2 km buckets: finer than any global model, coarse enough to share cache between clicks.
	return `${(Math.round(lat * 50) / 50).toFixed(2)},${(Math.round(lon * 50) / 50).toFixed(2)}`;
}

async function ensembles(lat: number, lon: number): Promise<Series[]> {
	const key = `ens:${pointKey(lat, lon)}`;
	const cached = kvGet<Series[]>(key);
	if (cached) return cached.value;
	const days = Math.min(config.point.days, 10);
	const res = await Promise.all(
		config.point.ensembles.map((m) => src.ensemble(lat, lon, m, ENS_VARS, Math.min(days, Math.ceil(ensembleInfo(m).maxDays)), ensembleInfo(m).members))
	);
	const flat = res.flat();
	// Ensembles update every 6–12 h; three hours keeps us current without hammering the API.
	if (flat.length) kvSet(key, flat, 180 * MIN);
	return flat;
}

export interface PointOpts {
	name?: string;
	saved?: boolean;
	force?: boolean;
}

export async function getPoint(lat: number, lon: number, opts: PointOpts = {}): Promise<PointForecast> {
	const key = `point:${pointKey(lat, lon)}`;
	if (!opts.force) {
		const cached = kvGet<PointForecast>(key);
		if (cached) return withNowcast({ ...cached.value, name: opts.name ?? cached.value.name });
	}
	const running = inflight.get(key);
	if (running) return running;
	// Out of Open-Meteo allowance: an older forecast beats one built from a couple of sources.
	if (openMeteoPausedUntil() || openMeteoRoom() < 80) {
		const old = kvGet<PointForecast>(key, true);
		if (old) return withNowcast({ ...old.value, name: opts.name ?? old.value.name, budgetLimited: true });
	}
	const p = build(lat, lon, opts)
		.then((f) => {
			const ttl = (opts.saved ? config.point.refreshMinutes + 15 : config.point.adhocCacheMinutes) * MIN;
			kvSet(key, f, ttl);
			return f;
		})
		.finally(() => inflight.delete(key));
	inflight.set(key, p);
	return p.then(withNowcast);
}

const MIN_MS = 60_000;

/**
 * Blend the radar nowcast into the first couple of hours of rain. Radar extrapolation beats
 * every model for the next hour or so, then loses to them as showers grow and decay, so its
 * weight falls linearly from 1 at the latest scan to 0 at 150 minutes. Applied at request time,
 * so a cached forecast always gets the newest radar.
 */
export function withNowcast(f: PointForecast): PointForecast {
	const r = radarPoint(f.lat, f.lon);
	if (!r || !r.coverage) return f;
	const pts = [
		...r.observed.filter((o) => o.rate !== null && o.t <= r.latestObservation).map((o) => ({ t: o.t, p: o.rate! >= 0.1 ? 1 : 0, rate: o.rate!, p90: o.rate! })),
		...r.nowcast.filter((n) => n.lead > 0 && Number.isFinite(n.p)).map((n) => ({ t: n.t, p: n.p, rate: n.mean, p90: n.p90 }))
	];
	if (!pts.length) return f;
	const last = r.latestObservation + (r.nowcast[r.nowcast.length - 1]?.lead ?? 0) * MIN_MS;
	const hours = f.hours.map((h) => {
		// Hourly rain is the total for the hour ending at h.t.
		const win = pts.filter((p) => p.t > h.t - 60 * MIN_MS && p.t <= h.t);
		if (!win.length || h.t - 60 * MIN_MS > last) return h;
		const lead = (h.t - r.latestObservation) / MIN_MS;
		const w = Math.max(0, Math.min(1, 1 - lead / 150));
		if (w <= 0) return h;
		const pNc = Math.max(...win.map((p) => p.p));
		const amt = win.reduce((a, p) => a + p.rate, 0) / win.length;
		const amt90 = win.reduce((a, p) => a + p.p90, 0) / win.length;
		const out = { ...h, nowcast: true };
		out.pop = Math.round(w * 100 * pNc + (1 - w) * (h.pop ?? 0));
		if (h.precip) {
			const mean = w * amt + (1 - w) * h.precip.mean;
			const p50 = w * amt + (1 - w) * h.precip.p50;
			const p90 = w * amt90 + (1 - w) * h.precip.p90;
			out.precip = {
				mean: Math.round(mean * 100) / 100,
				p10: Math.min(h.precip.p10, p50),
				p25: Math.min(h.precip.p25, p50),
				p50: Math.round(p50 * 100) / 100,
				p75: Math.round(Math.max(p50, (p50 + p90) / 2) * 100) / 100,
				p90: Math.round(Math.max(p50, p90) * 100) / 100
			};
		}
		const old = h.code ?? 0;
		out.code = deriveCode(out, old >= 95 ? 1 : 0, old >= 80 && old <= 86 ? 1 : 0);
		return out;
	});
	return { ...f, hours };
}

async function build(lat: number, lon: number, opts: PointOpts): Promise<PointForecast> {
	const t0 = Date.now();
	const useSpot = src.spotEnabled() && (opts.saved || config.mock);
	const [det, ens, mn, spot, warnings] = await Promise.all([
		src.deterministic([lat], [lon], config.point.models, ALL_VARS, config.point.days).then((r) => r[0] ?? []),
		ensembles(lat, lon),
		src.metNo(lat, lon),
		useSpot ? src.metOfficeSpot(lat, lon) : Promise.resolve([] as Series[]),
		getWarnings()
	]);
	const series = [...det, ...mn, ...spot, ...ens];
	const station = nearestStation(lat, lon);
	const b = blend(series, { days: config.point.days, station: station?.id, timezone: config.timezone });
	const start = b.hours[0]?.t ?? Date.now();
	const end = b.hours[b.hours.length - 1]?.t ?? Date.now();

	const models = [...det, ...mn, ...spot].map((s) => {
		const keep = s.times.map((t, i) => (t >= start && t <= end ? i : -1)).filter((i) => i >= 0);
		const values: Partial<Record<VarKey, (number | null)[]>> = {};
		for (const v of MODEL_VARS) {
			const col = s.values[v];
			if (col) values[v] = keep.map((i) => (col[i] === null ? null : Math.round(col[i]! * 10) / 10));
		}
		return { model: s.model, label: modelInfo(s.model).label, source: s.source, times: keep.map((i) => s.times[i]), values };
	});

	const statuses = sourceStatuses().map((s) => ({
		id: s.id,
		label: s.label,
		ok: !!s.ok,
		lastSuccess: s.last_success ?? undefined,
		lastError: s.ok ? undefined : (s.last_error ?? undefined),
		note: s.note ?? undefined
	}));
	log(`point ${lat.toFixed(3)},${lon.toFixed(3)}: ${det.length + mn.length + spot.length} models, ${ens.length} members in ${Date.now() - t0} ms`);
	return {
		lat,
		lon,
		name: opts.name,
		generatedAt: Date.now(),
		hours: b.hours,
		days: b.days,
		models,
		ensembles: b.ensembles,
		weights: b.weights,
		sources: statuses,
		nearestStation: station,
		warnings
	};
}

export async function getWarnings(): Promise<Warning[]> {
	const c = kvGet<Warning[]>('warnings');
	if (c) return c.value;
	const w = await src.warnings();
	kvSet('warnings', w, 30 * MIN);
	return w;
}
