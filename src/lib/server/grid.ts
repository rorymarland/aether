// Map fields: a regular lat/lon grid of blended forecasts for the configured region.
//
// Each grid point gets a few strong global models (configurable), blended with the same
// verified weights and biases as point forecasts. Wind is blended as u/v vectors so directions
// average correctly. A "spread" field (weighted std-dev of temperature across models) shows
// where the models disagree, which is often the most useful layer of all.
import { config } from './config.ts';
import { kvGet, kvSet, markSource } from './db.ts';
import * as src from './sources/index.ts';
import { budgetLeft, GRID_VARS } from './sources/openmeteo.ts';
import { applyLearned, learnedFor, modelSkill } from './blend/skill.ts';
import { modelInfo } from '#lib/shared/models.ts';
import type { GridMeta, GridPayload, GridVar, Series } from '#lib/shared/types.ts';
import { log } from './verify.ts';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const GRID_OUT: GridVar[] = ['temp', 'precip', 'windSpeed', 'gust', 'cloud', 'pressure', 'windU', 'windV', 'spread'];

const ENC: Record<GridVar, { scale: number; offset: number }> = {
	temp: { scale: 0.01, offset: 0 },
	precip: { scale: 0.005, offset: 0 },
	windSpeed: { scale: 0.01, offset: 0 },
	gust: { scale: 0.01, offset: 0 },
	cloud: { scale: 0.01, offset: 0 },
	pressure: { scale: 0.01, offset: 1000 },
	windU: { scale: 0.01, offset: 0 },
	windV: { scale: 0.01, offset: 0 },
	spread: { scale: 0.01, offset: 0 }
};

export type Domain = 'uk' | 'wide';
interface DomainSpec {
	west: number;
	south: number;
	east: number;
	north: number;
	step: number;
	hours: number;
	models: string[];
	refreshMinutes: number;
}
const spec = (d: Domain): DomainSpec => (d === 'wide' ? config.wide : config.grid);
const kvKey = (d: Domain, v: GridVar) => (d === 'uk' ? `grid:${v}` : `grid-${d}:${v}`);
const sourceId = (d: Domain) => (d === 'uk' ? 'grid' : `grid-${d}`);
const sourceLabel = (d: Domain) => (d === 'uk' ? 'Map grid' : 'Wide-area map grid');

const memo = new Map<Domain, Map<GridVar, GridPayload>>();
const building = new Map<Domain, Promise<void>>();

export function gridPoints(domain: Domain = 'uk') {
	const g = spec(domain);
	const nx = Math.round((g.east - g.west) / g.step) + 1;
	const ny = Math.round((g.north - g.south) / g.step) + 1;
	const pts: { lat: number; lon: number }[] = [];
	for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) pts.push({ lat: g.south + y * g.step, lon: g.west + x * g.step });
	return { nx, ny, pts };
}

export function estimateGridCost(domain: Domain = 'uk'): number {
	const { pts } = gridPoints(domain);
	const g = spec(domain);
	const days = Math.ceil(g.hours / 24) + 1;
	return pts.length * Math.max(1, (GRID_VARS.length * g.models.length) / 10) * Math.max(1, days / 14);
}

function encode(values: Float32Array, v: GridVar): string {
	const { scale, offset } = ENC[v];
	const out = new Int16Array(values.length);
	for (let i = 0; i < values.length; i++) {
		const x = values[i];
		out[i] = Number.isFinite(x) ? Math.max(-32767, Math.min(32767, Math.round((x - offset) / scale))) : -32768;
	}
	return Buffer.from(out.buffer).toString('base64');
}

export async function buildGrid(domain: Domain = 'uk'): Promise<void> {
	const running = building.get(domain);
	if (running) return running;
	const g = spec(domain);
	const id = sourceId(domain);
	const label = sourceLabel(domain);
	const p = (async () => {
		const cost = estimateGridCost(domain);
		// The wide grid is a nice-to-have: never let it eat the budget point forecasts need.
		const reserve = domain === 'wide' ? config.wide.reserve : 0;
		if (!config.mock && budgetLeft() < cost + reserve) {
			markSource(id, label, false, `skipped: estimated ${Math.round(cost)} calls exceeds remaining Open-Meteo budget`);
			log(`grid ${domain}: skipped, over budget`);
			return;
		}
		const t0 = Date.now();
		const { nx, ny, pts } = gridPoints(domain);
		const models = g.models;
		const series = await src.grid(pts, models, GRID_VARS, g.hours);
		const missing = series.filter((s) => !s || s.length === 0).length;
		if (missing > 0) {
			log(`grid ${domain}: ${missing} of ${pts.length} points came back empty`);
			// Retry soon, and only replace the current grid if this one is at least as complete.
			if (missing / pts.length > 0.02) {
				setTimeout(() => buildGrid(domain).catch(() => {}), 10 * 60_000).unref?.();
				const prev = getGrid('temp', domain);
				if (prev && gridMissing(prev) <= missing) {
					markSource(id, label, false, `${missing} of ${pts.length} points failed; kept the previous grid, retrying in 10 min`);
					return;
				}
			}
		}
		const now = Date.now();
		const start = Math.floor(now / HOUR) * HOUR;
		const times: number[] = [];
		for (let t = start; t < start + g.hours * HOUR; t += HOUR) times.push(t);

		const nT = times.length;
		const N = nx * ny;
		const fields = new Map<GridVar, Float32Array>(GRID_OUT.map((v) => [v, new Float32Array(nT * N).fill(NaN)]));
		const usedModels = new Set<string>();

		// Backtested blend weights, as a per-model multiplier on the inverse-error weight
		// (computed once per variable and lead day, assuming all grid models are present).
		const gridFam = new Map<string, number>();
		for (const m of models) gridFam.set(modelInfo(m).family, (gridFam.get(modelInfo(m).family) ?? 0) + 1);
		const factor = new Map<string, number>();
		for (const v of ['temp', 'precip', 'windSpeed', 'gust', 'cloud', 'pressure'] as const)
			for (let d = 0; d <= Math.ceil(g.hours / 24); d++) {
				const base = models.map((m) => modelSkill(m, v, d).weight / Math.sqrt(gridFam.get(modelInfo(m).family) ?? 1));
				const nw = applyLearned(models, base, learnedFor(v, d));
				models.forEach((m, i) => factor.set(`${m}|${v}|${d}`, base[i] > 0 ? nw[i] / base[i] : 1));
			}
		const fac = (m: string, v: string, d: number) => factor.get(`${m}|${v}|${d}`) ?? 1;

		for (let p = 0; p < N; p++) {
			const ss: Series[] = series[p] ?? [];
			const idx = ss.map((s) => new Map(s.times.map((t, i) => [t, i])));
			for (const s of ss) usedModels.add(s.model);
			const fam = new Map<string, number>();
			for (const s of ss) fam.set(modelInfo(s.model).family, (fam.get(modelInfo(s.model).family) ?? 0) + 1);
			for (let ti = 0; ti < nT; ti++) {
				const t = times[ti];
				const lead = Math.max(0, Math.floor((t - now) / DAY));
				const acc: Record<string, { s: number; w: number; s2?: number }> = {};
				const add = (k: string, x: number, w: number) => {
					const a = (acc[k] ??= { s: 0, w: 0, s2: 0 });
					a.s += x * w;
					a.w += w;
					a.s2! += x * x * w;
				};
				for (let m = 0; m < ss.length; m++) {
					const i = idx[m].get(t);
					if (i === undefined) continue;
					const s = ss[m];
					const fw = 1 / Math.sqrt(fam.get(modelInfo(s.model).family) ?? 1);
					const val = (k: keyof Series['values']) => {
						const x = s.values[k]?.[i];
						return x === null || x === undefined ? null : x;
					};
					for (const v of ['temp', 'precip', 'windSpeed', 'gust', 'cloud', 'pressure'] as const) {
						const x = val(v);
						if (x === null) continue;
						const sk = modelSkill(s.model, v, lead);
						let xc = x - sk.bias;
						if (v !== 'temp' && v !== 'pressure') xc = Math.max(0, xc);
						add(v, xc, sk.weight * fw * fac(s.model, v, lead));
					}
					const spd = val('windSpeed');
					const dir = val('windDir');
					if (spd !== null && dir !== null) {
						const w = modelSkill(s.model, 'windSpeed', lead).weight * fw * fac(s.model, 'windSpeed', lead);
						const r = (dir * Math.PI) / 180;
						// Direction is "from", so the vector points the opposite way.
						add('windU', -spd * Math.sin(r), w);
						add('windV', -spd * Math.cos(r), w);
					}
				}
				const o = ti * N + p;
				for (const k of ['temp', 'precip', 'windSpeed', 'gust', 'cloud', 'pressure', 'windU', 'windV'] as GridVar[]) {
					const a = acc[k];
					if (a && a.w > 0) fields.get(k)![o] = a.s / a.w;
				}
				const ta = acc.temp;
				if (ta && ta.w > 0) {
					const mean = ta.s / ta.w;
					fields.get('spread')![o] = Math.sqrt(Math.max(0, ta.s2! / ta.w - mean * mean));
				}
			}
		}

		const meta: GridMeta = {
			west: g.west,
			south: g.south,
			east: g.east,
			north: g.north,
			step: g.step,
			nx,
			ny,
			times,
			generatedAt: now,
			models: [...usedModels]
		};
		const next = new Map<GridVar, GridPayload>();
		for (const v of GRID_OUT) {
			const payload: GridPayload = { ...meta, var: v, ...ENC[v], data: encode(fields.get(v)!, v) };
			next.set(v, payload);
			kvSet(kvKey(domain, v), payload, 2 * g.refreshMinutes * 60_000 + DAY);
		}
		memo.set(domain, next);
		markSource(id, label, usedModels.size > 0, usedModels.size ? undefined : 'no model data', `${N} points × ${usedModels.size} models`);
		log(`grid ${domain}: ${N} points, ${usedModels.size} models, ${nT} hours in ${Date.now() - t0} ms`);
	})().finally(() => building.delete(domain));
	building.set(domain, p);
	return p;
}

/** Number of grid points with no data in the first time step. */
export function gridMissing(p: GridPayload): number {
	const buf = Buffer.from(p.data, 'base64');
	const n = p.nx * p.ny;
	let c = 0;
	for (let i = 0; i < n && i * 2 + 1 < buf.length; i++) if (buf.readInt16LE(i * 2) === -32768) c++;
	return c;
}

export function getGrid(v: GridVar, domain: Domain = 'uk'): GridPayload | null {
	const m = memo.get(domain);
	if (m?.has(v)) return m.get(v)!;
	const c = kvGet<GridPayload>(kvKey(domain, v), true);
	return c?.value ?? null;
}
