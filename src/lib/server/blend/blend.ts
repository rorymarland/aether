// The Aether blender: many raw forecasts in, one calibrated probabilistic forecast out.
//
// For every hour and variable:
//   1. Each deterministic model's value is bias-corrected using its verified bias at that lead
//      (station-local if we verify near this point, otherwise regional).
//   2. It is weighted by 1/RMSE² (inverse error variance), with RMSE shrunk towards priors when
//      samples are few. Models from the same family (e.g. UKV + UKMO Global) share weight via a
//      1/√k factor so correlated models do not double-count.
//   3. Ensemble systems join the pool: each system gets the weight of its parent model, split
//      across its members, so ensembles shape the distribution without swamping the mean.
//   4. The pool is treated as a Gaussian mixture (BMA-style) for continuous variables, giving
//      the mean, median and 10/25/75/90th percentiles. Bounded variables (rain, cloud) use
//      weighted empirical quantiles instead.
//   5. Precipitation probability is the weighted fraction of the pool that is wet; providers
//      that issue their own probability (MET Norway, Met Office) vote with that probability.
//   6. Weather type is derived from the blended fields, not voted, so the icon always agrees
//      with the numbers next to it.
import { ensembleInfo, modelInfo } from '#lib/shared/models.ts';
import type { BlendedDay, BlendedHour, ModelWeight, Quantiles, Series, VarKey } from '#lib/shared/types.ts';
import { applyLearned, learnedFor, modelSkill } from './skill.ts';
import { circularMean, clamp, mixtureQuantiles, weightedMean, weightedQuantiles } from './stats.ts';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const QS = [0.1, 0.25, 0.5, 0.75, 0.9];

/** Continuous variables blended as a mixture distribution. */
const MIXTURE_VARS: VarKey[] = ['temp', 'dewpoint', 'pressure', 'windSpeed', 'gust'];
/** Bounded variables blended with empirical quantiles. */
const EMPIRICAL_VARS: VarKey[] = ['precip', 'cloud'];
/** Variables reported as a simple weighted mean. */
const MEAN_VARS: VarKey[] = ['apparent', 'rh', 'snow', 'cloudLow', 'cloudMid', 'cloudHigh', 'visibility', 'cape', 'radiation'];
const NONNEG: VarKey[] = ['windSpeed', 'gust', 'precip', 'snow', 'cloud', 'cloudLow', 'cloudMid', 'cloudHigh', 'visibility', 'cape', 'radiation'];

/** Which deterministic model's verification an ensemble system borrows. */
export const ENS_PARENT: Record<string, string> = {
	ecmwf_ifs025: 'ecmwf_ifs025',
	ecmwf_aifs025: 'ecmwf_aifs025_single',
	ukmo_global_ensemble_20km: 'ukmo_global_deterministic_10km',
	ukmo_uk_ensemble_2km: 'ukmo_uk_deterministic_2km',
	icon_seamless: 'icon_global',
	icon_global: 'icon_global',
	icon_eu: 'icon_eu',
	gfs025: 'gfs_global',
	gfs05: 'gfs_global',
	gem_global: 'gem_global'
};

interface Sample {
	id: string;
	model: string; // model used for skill lookups
	family: string;
	kind: 'det' | 'ens';
	system: string; // ensemble system id, or model id for det
	members: number; // members in this system (1 for det)
	index: Map<number, number>;
	series: Series;
}

export interface BlendOptions {
	now?: number;
	days?: number;
	/** Verification station id near this point, for local bias correction. */
	station?: string;
	timezone?: string;
}

export interface BlendResult {
	hours: BlendedHour[];
	days: BlendedDay[];
	weights: ModelWeight[];
	ensembles: { model: string; label: string; members: number }[];
}

function q(arr: number[], mean: number): Quantiles {
	return { mean, p10: arr[0], p25: arr[1], p50: arr[2], p75: arr[3], p90: arr[4] };
}

function r1(x: number) {
	return Math.round(x * 10) / 10;
}
function rq(x: Quantiles, d = 1): Quantiles {
	const f = 10 ** d;
	const r = (v: number) => Math.round(v * f) / f;
	return { mean: r(x.mean), p10: r(x.p10), p25: r(x.p25), p50: r(x.p50), p75: r(x.p75), p90: r(x.p90) };
}

export function blend(series: Series[], opts: BlendOptions = {}): BlendResult {
	const now = opts.now ?? Date.now();
	const nDays = opts.days ?? 10;
	const tz = opts.timezone ?? 'Europe/London';
	const start = Math.floor(now / HOUR) * HOUR;
	const times: number[] = [];
	for (let t = start; t < start + nDays * DAY; t += HOUR) times.push(t);

	// ---- build samples ----
	const samples: Sample[] = [];
	const ensCounts = new Map<string, number>();
	for (const s of series) if (s.kind === 'ens') ensCounts.set(s.model, (ensCounts.get(s.model) ?? 0) + 1);
	for (const s of series) {
		const index = new Map<number, number>();
		s.times.forEach((t, i) => index.set(t, i));
		if (s.kind === 'det') {
			const info = modelInfo(s.model);
			samples.push({ id: s.model, model: s.model, family: info.family, kind: 'det', system: s.model, members: 1, index, series: s });
		} else {
			const info = ensembleInfo(s.model);
			samples.push({
				id: `${s.model}#${s.member}`,
				model: ENS_PARENT[s.model] ?? s.model,
				family: info.family,
				kind: 'ens',
				system: s.model,
				members: ensCounts.get(s.model) ?? 1,
				index,
				series: s
			});
		}
	}

	const val = (s: Sample, v: VarKey, t: number): number | null => {
		const i = s.index.get(t);
		if (i === undefined) return null;
		const x = s.series.values[v]?.[i];
		return x === null || x === undefined || Number.isNaN(x) ? null : x;
	};

	// Per-sample corrected values / weights / sigmas, kept for daily aggregation.
	const corr = new Map<string, Map<VarKey, Float64Array>>();
	const wts = new Map<string, Map<VarKey, Float64Array>>();
	const sig = new Map<string, Map<VarKey, Float64Array>>();
	const store = (m: Map<string, Map<VarKey, Float64Array>>, id: string, v: VarKey) => {
		let inner = m.get(id);
		if (!inner) m.set(id, (inner = new Map()));
		let a = inner.get(v);
		if (!a) inner.set(v, (a = new Float64Array(times.length).fill(NaN)));
		return a;
	};

	const hours: BlendedHour[] = [];
	const ALL_VARS: VarKey[] = [...MIXTURE_VARS, ...EMPIRICAL_VARS, ...MEAN_VARS, 'windDir', 'code', 'pop'];

	for (let h = 0; h < times.length; h++) {
		const t = times[h];
		const leadDay = Math.max(0, Math.floor((t - now) / DAY));
		const hour: BlendedHour = { t, leadDay, confidence: 0, nModels: 0, nMembers: 0 };

		// Pool for each variable.
		const pools = new Map<VarKey, { xs: number[]; ws: number[]; sg: number[]; ids: string[]; kinds: ('det' | 'ens')[] }>();
		for (const v of ALL_VARS) {
			if (v === 'pop') continue;
			const present = samples.map((s) => ({ s, x: val(s, v, t) })).filter((p) => p.x !== null) as { s: Sample; x: number }[];
			if (present.length === 0) continue;
			// Family sharing among deterministic models.
			const famCount = new Map<string, number>();
			for (const p of present) if (p.s.kind === 'det') famCount.set(p.s.family, (famCount.get(p.s.family) ?? 0) + 1);
			const pool = { xs: [] as number[], ws: [] as number[], sg: [] as number[], ids: [] as string[], kinds: [] as ('det' | 'ens')[] };
			for (const { s, x } of present) {
				const sk = modelSkill(s.model, v, leadDay, opts.station);
				let w: number;
				let sigma: number;
				if (s.kind === 'det') {
					w = sk.weight / Math.sqrt(famCount.get(s.family) ?? 1);
					sigma = sk.rmse * 0.75;
				} else {
					w = sk.weight / s.members;
					sigma = sk.rmse * 0.45;
				}
				let xc = x - sk.bias;
				if (NONNEG.includes(v)) xc = Math.max(0, xc);
				if (v === 'rh' || v.startsWith('cloud')) xc = clamp(xc, 0, 100);
				pool.xs.push(xc);
				pool.ws.push(w);
				pool.sg.push(Math.max(sigma, 0.05));
				pool.ids.push(s.id);
				pool.kinds.push(s.kind);
				store(corr, s.id, v)[h] = xc;
				store(wts, s.id, v)[h] = w;
				store(sig, s.id, v)[h] = sigma;
			}
			// Swap in backtested weights for the deterministic models, if we have them.
			const l = learnedFor(v, leadDay);
			if (l) {
				const detI = pool.kinds.map((k, i) => (k === 'det' ? i : -1)).filter((i) => i >= 0);
				const ids = detI.map((i) => pool.ids[i]);
				const nw = applyLearned(ids, detI.map((i) => pool.ws[i]), l);
				detI.forEach((i, j) => {
					pool.ws[i] = nw[j];
					store(wts, pool.ids[i], v)[h] = nw[j];
				});
			}
			pools.set(v, pool);
		}

		const tp = pools.get('temp');
		hour.nModels = tp ? tp.kinds.filter((k) => k === 'det').length : 0;
		hour.nMembers = tp ? tp.kinds.filter((k) => k === 'ens').length : 0;

		for (const v of MIXTURE_VARS) {
			const p = pools.get(v);
			if (!p) continue;
			const mean = weightedMean(p.xs, p.ws);
			let qv = mixtureQuantiles(p.xs, p.sg, p.ws, QS);
			if (NONNEG.includes(v)) qv = qv.map((x) => Math.max(0, x));
			(hour as unknown as Record<string, Quantiles>)[v] = rq(q(qv, mean));
		}
		for (const v of EMPIRICAL_VARS) {
			const p = pools.get(v);
			if (!p) continue;
			const mean = weightedMean(p.xs, p.ws);
			const qv = weightedQuantiles(p.xs, p.ws, QS).map((x) => Math.max(0, x));
			(hour as unknown as Record<string, Quantiles>)[v] = rq(q(qv, mean), v === 'precip' ? 2 : 0);
		}
		for (const v of MEAN_VARS) {
			const p = pools.get(v);
			if (!p) continue;
			const m = weightedMean(p.xs, p.ws);
			(hour as unknown as Record<string, number>)[v] = v === 'visibility' || v === 'cape' || v === 'radiation' ? Math.round(m) : r1(m);
		}
		const dp = pools.get('windDir');
		const sp = pools.get('windSpeed');
		if (dp) {
			const speeds = dp.ids.map((id) => {
				const i = sp?.ids.indexOf(id) ?? -1;
				return i >= 0 ? sp!.xs[i] : 1;
			});
			hour.windDir = Math.round(circularMean(dp.xs, speeds, dp.ws));
		}

		// Probability of precipitation.
		const pp = pools.get('precip');
		if (pp) {
			let wet = 0;
			let tot = 0;
			for (let i = 0; i < pp.xs.length; i++) {
				const s = samples.find((x) => x.id === pp.ids[i])!;
				const own = val(s, 'pop', t);
				const pWet = own !== null ? own / 100 : pp.xs[i] >= 0.1 ? 1 : 0;
				wet += pWet * pp.ws[i];
				tot += pp.ws[i];
			}
			hour.pop = tot > 0 ? Math.round((100 * wet) / tot) : undefined;
		}

		// Thunder / shower character, from the models' own weather codes.
		const cp = pools.get('code');
		let thunder = 0;
		let showery = 0;
		if (cp) {
			let tw = 0;
			let wetW = 0;
			for (let i = 0; i < cp.xs.length; i++) {
				const c = cp.xs[i];
				tw += cp.ws[i];
				if (c >= 95) thunder += cp.ws[i];
				if (c >= 51) {
					wetW += cp.ws[i];
					if ((c >= 80 && c <= 86) || c >= 95) showery += cp.ws[i];
				}
			}
			thunder = tw > 0 ? thunder / tw : 0;
			showery = wetW > 0 ? showery / wetW : 0;
		}
		hour.code = deriveCode(hour, thunder, showery);

		// Confidence: temperature sharpness and precipitation decisiveness.
		const tq = hour.temp;
		const c1 = tq ? Math.exp(-(tq.p90 - tq.p10) / 2.56 / 2.5) : 0.5;
		const pf = (hour.pop ?? 50) / 100;
		const c2 = 1 - 4 * pf * (1 - pf);
		hour.confidence = Math.round(100 * clamp(0.6 * c1 + 0.4 * c2, 0, 1));

		if (hour.nModels + hour.nMembers > 0) hours.push(hour);
	}

	// ---- daily summaries ----
	const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
	const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
	const byDate = new Map<string, number[]>();
	times.forEach((t, h) => {
		const d = fmt.format(t);
		if (!byDate.has(d)) byDate.set(d, []);
		byDate.get(d)!.push(h);
	});
	const hourByT = new Map(hours.map((x) => [x.t, x]));
	const days: BlendedDay[] = [];
	for (const [date, idxs] of byDate) {
		const hs = idxs.map((i) => hourByT.get(times[i])).filter(Boolean) as BlendedHour[];
		if (hs.length < 6) continue;
		const mid = idxs[Math.floor(idxs.length / 2)];
		const tmax: number[] = [], tmin: number[] = [], tw: number[] = [], ts: number[] = [];
		const ptot: number[] = [], pw: number[] = [];
		const gmax: number[] = [], gw: number[] = [];
		let wetW = 0, popW = 0;
		for (const s of samples) {
			const ct = corr.get(s.id)?.get('temp');
			const wt = wts.get(s.id)?.get('temp');
			const st = sig.get(s.id)?.get('temp');
			if (ct && wt && st) {
				const vals = idxs.map((i) => ct[i]).filter((x) => !Number.isNaN(x));
				if (vals.length >= idxs.length * 0.75) {
					tmax.push(Math.max(...vals));
					tmin.push(Math.min(...vals));
					const w = Number.isNaN(wt[mid]) ? wt[idxs.find((i) => !Number.isNaN(wt[i]))!] : wt[mid];
					tw.push(w);
					ts.push(Number.isNaN(st[mid]) ? 1 : st[mid]);
				}
			}
			const cpv = corr.get(s.id)?.get('precip');
			const wp = wts.get(s.id)?.get('precip');
			if (cpv && wp) {
				const vals = idxs.map((i) => cpv[i]).filter((x) => !Number.isNaN(x));
				if (vals.length >= idxs.length * 0.75) {
					const total = (vals.reduce((a, b) => a + b, 0) * idxs.length) / vals.length;
					const w = wp[idxs.find((i) => !Number.isNaN(wp[i]))!];
					ptot.push(total);
					pw.push(w);
					// Providers with their own probabilities vote with their maximum hourly PoP.
					const own = idxs.map((i) => val(s, 'pop', times[i])).filter((x) => x !== null) as number[];
					const pWet = own.length ? Math.max(...own) / 100 : total >= 0.2 ? 1 : 0;
					wetW += pWet * w;
					popW += w;
				}
			}
			const cg = corr.get(s.id)?.get('gust');
			const wg = wts.get(s.id)?.get('gust');
			if (cg && wg) {
				const vals = idxs.map((i) => cg[i]).filter((x) => !Number.isNaN(x));
				if (vals.length >= idxs.length * 0.75) {
					gmax.push(Math.max(...vals));
					gw.push(wg[idxs.find((i) => !Number.isNaN(wg[i]))!]);
				}
			}
		}
		if (tmax.length === 0) continue;
		const tMax = rq(q(mixtureQuantiles(tmax, ts.map((x) => x * 0.8), tw, QS), weightedMean(tmax, tw)));
		const tMin = rq(q(mixtureQuantiles(tmin, ts.map((x) => x * 0.8), tw, QS), weightedMean(tmin, tw)));
		const precipTotal = ptot.length
			? rq(q(weightedQuantiles(ptot, pw, QS).map((x) => Math.max(0, x)), weightedMean(ptot, pw)))
			: { mean: 0, p10: 0, p25: 0, p50: 0, p75: 0, p90: 0 };
		const pop = popW > 0 ? Math.round((100 * wetW) / popW) : 0;
		const winds = hs.map((x) => x.windSpeed?.mean).filter((x) => x !== undefined) as number[];
		// Daytime hours (08–18 local) decide the cloud icon.
		const dayHours = hs.filter((x) => {
			const hr = Number(hourFmt.format(x.t));
			return hr >= 8 && hr <= 18;
		});
		const code = dailyCode(hs, dayHours.length ? dayHours : hs, pop, precipTotal.p50);
		let sun = 0;
		for (const x of hs) if ((x.radiation ?? 0) > 120) sun += clamp(1 - (x.cloud?.mean ?? 50) / 100, 0, 1);
		days.push({
			date,
			tMin,
			tMax,
			precipTotal,
			pop,
			gustMax: Math.round(gmax.length ? weightedMean(gmax, gw) : Math.max(...hs.map((x) => x.gust?.mean ?? 0))),
			windMean: Math.round(winds.length ? winds.reduce((a, b) => a + b, 0) / winds.length : 0),
			code,
			confidence: Math.round(hs.reduce((a, x) => a + x.confidence, 0) / hs.length),
			sunHours: r1(sun)
		});
	}

	// ---- weights for display ----
	const detModels = [...new Set(samples.filter((s) => s.kind === 'det').map((s) => s.model))];
	const famCount = new Map<string, number>();
	for (const m of detModels) {
		const f = modelInfo(m).family;
		famCount.set(f, (famCount.get(f) ?? 0) + 1);
	}
	const byLeadRaw = detModels.map((m) =>
		Array.from({ length: 7 }, (_, d) => {
			// A model whose run doesn't reach this lead gets no weight there.
			const s = samples.find((x) => x.id === m)!;
			const has = times.some((t, h) => Math.floor((t - now) / DAY) === d && val(s, 'temp', t) !== null && h >= 0);
			return has ? modelSkill(m, 'temp', d, opts.station).weight / Math.sqrt(famCount.get(modelInfo(m).family) ?? 1) : 0;
		})
	);
	for (let d = 0; d < 7; d++) {
		const nw = applyLearned(detModels, byLeadRaw.map((r) => r[d]), learnedFor('temp', d));
		byLeadRaw.forEach((r, i) => (r[d] = byLeadRaw[i][d] > 0 ? nw[i] : 0));
	}
	const sums = Array.from({ length: 7 }, (_, d) => byLeadRaw.reduce((a, r) => a + r[d], 0));
	const weights: ModelWeight[] = detModels
		.map((m, i) => {
			const sk = modelSkill(m, 'temp', 0, opts.station);
			const byLead = byLeadRaw[i].map((w, d) => (sums[d] > 0 ? w / sums[d] : 0));
			return {
				model: m,
				family: modelInfo(m).family,
				label: modelInfo(m).label,
				weight: byLead[0] || byLead.find((x) => x > 0) || 0,
				byLead: byLead.map((x) => Math.round(x * 1000) / 1000),
				verified: sk.verified,
				samples: Math.round(sk.n)
			};
		})
		.sort((a, b) => b.weight - a.weight);

	const ensembles = [...ensCounts].map(([model, members]) => ({ model, label: ensembleInfo(model).label, members }));
	return { hours, days, weights, ensembles };
}

export function deriveCode(h: BlendedHour, thunderFrac: number, showeryFrac: number): number {
	const pop = h.pop ?? 0;
	const amt = h.precip?.mean ?? 0;
	const t = h.temp?.mean ?? 10;
	if (pop >= 45 && amt >= 0.1) {
		if (thunderFrac >= 0.3) return 95;
		const snowy = (h.snow ?? 0) > 0.05 && t < 1.5;
		const sleety = !snowy && t < 2.5 && (h.snow ?? 0) > 0;
		const level = amt < 0.5 ? 0 : amt < 2.5 ? 1 : 2;
		if (snowy) return showeryFrac > 0.5 ? [85, 85, 86][level] : [71, 73, 75][level];
		if (sleety) return [66, 67, 67][level];
		if (showeryFrac > 0.5) return [80, 81, 82][level];
		return [61, 63, 65][level];
	}
	if ((h.visibility ?? 20000) < 1000) return 45;
	const c = h.cloud?.mean ?? 0;
	return c < 15 ? 0 : c < 40 ? 1 : c < 75 ? 2 : 3;
}

function dailyCode(all: BlendedHour[], daytime: BlendedHour[], pop: number, p50: number): number {
	if (pop >= 50 && p50 >= 0.5) {
		const wet = all.filter((x) => (x.code ?? 0) >= 51);
		if (wet.some((x) => (x.code ?? 0) >= 95)) return 95;
		if (wet.length) {
			// Most common wet code, preferring the heavier of ties.
			const counts = new Map<number, number>();
			for (const x of wet) counts.set(x.code!, (counts.get(x.code!) ?? 0) + 1);
			return [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
		}
	}
	const c = daytime.reduce((a, x) => a + (x.cloud?.mean ?? 50), 0) / daytime.length;
	if (pop >= 30 && p50 > 0) return 80;
	return c < 15 ? 0 : c < 40 ? 1 : c < 75 ? 2 : 3;
}

/** Blend one variable at many grid points with fixed per-lead weights (fast path for the map). */
export function blendGridValue(values: (number | null)[], models: string[], v: VarKey, leadDay: number): number {
	let s = 0;
	let w = 0;
	const fam = new Map<string, number>();
	for (let i = 0; i < models.length; i++) if (values[i] !== null) fam.set(modelInfo(models[i]).family, (fam.get(modelInfo(models[i]).family) ?? 0) + 1);
	const present: string[] = [];
	const base: number[] = [];
	const xs: number[] = [];
	for (let i = 0; i < models.length; i++) {
		const x = values[i];
		if (x === null || x === undefined) continue;
		const sk = modelSkill(models[i], v, leadDay);
		present.push(models[i]);
		base.push(sk.weight / Math.sqrt(fam.get(modelInfo(models[i]).family) ?? 1));
		xs.push(x - sk.bias);
	}
	const ws = applyLearned(present, base, learnedFor(v, leadDay));
	for (let i = 0; i < xs.length; i++) {
		s += xs[i] * ws[i];
		w += ws[i];
	}
	return w > 0 ? s / w : NaN;
}
