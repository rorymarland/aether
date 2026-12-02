// Turns verification errors into per-model weights, bias corrections and error spreads.
//
// For each (model, variable, lead day) we keep exponentially-decayed sums of the error
// (forecast − observed): Σw·e, Σw·|e|, Σw·e², Σw. Recent days count more (half-life is
// configurable, default 10 days), so a model that has a bad week is down-weighted quickly and
// recovers when it improves.
//
// Small samples are shrunk towards priors, a standard empirical-Bayes move: with n effective
// samples and prior strength k, effective MSE = (n·MSE_obs + k·MSE_prior)/(n + k). Biases are
// shrunk towards zero the same way. This stops a model being trusted (or condemned) on the
// back of a handful of observations.
import { priorFactor } from '#lib/shared/models.ts';
import type { VarKey } from '#lib/shared/types.ts';

/** Variables we learn skill for directly. Others borrow from a related variable. */
export type SkillVar = 'temp' | 'dewpoint' | 'windSpeed' | 'gust' | 'pressure' | 'cloud' | 'precip';

export const SKILL_OF: Record<VarKey, SkillVar> = {
	temp: 'temp',
	apparent: 'temp',
	dewpoint: 'dewpoint',
	rh: 'dewpoint',
	precip: 'precip',
	snow: 'precip',
	pop: 'precip',
	cape: 'precip',
	code: 'precip',
	cloud: 'cloud',
	cloudLow: 'cloud',
	cloudMid: 'cloud',
	cloudHigh: 'cloud',
	visibility: 'cloud',
	radiation: 'cloud',
	pressure: 'pressure',
	windSpeed: 'windSpeed',
	windDir: 'windSpeed',
	gust: 'gust'
};

/** Variables where an additive bias correction is applied. Gusts are not: METARs only report
 *  a gust when it's well above the mean wind, so a gust "bias" is mostly a definition gap. */
export const BIAS_CORRECTED: SkillVar[] = ['temp', 'dewpoint', 'windSpeed', 'pressure'];

/** Typical day-0 RMSE of an average model, and how fast it grows per lead day. */
const BASELINE: Record<SkillVar, { rmse: number; growth: number }> = {
	temp: { rmse: 1.6, growth: 0.22 },
	dewpoint: { rmse: 1.8, growth: 0.2 },
	windSpeed: { rmse: 7, growth: 0.18 },
	gust: { rmse: 10, growth: 0.18 },
	pressure: { rmse: 1.1, growth: 0.65 },
	cloud: { rmse: 32, growth: 0.08 },
	// Precipitation is verified as occurrence (0/1), so this is a Brier-like RMSE.
	precip: { rmse: 0.38, growth: 0.06 }
};

const K_WEIGHT = 30; // prior strength, in effective samples
const K_BIAS = 20;

export function priorRmse(model: string, v: SkillVar, leadDay: number): number {
	const b = BASELINE[v];
	return b.rmse * (1 + b.growth * leadDay) * priorFactor(model, leadDay);
}

export interface SkillStat {
	n: number; // effective (decayed) sample count
	nRaw: number;
	bias: number;
	mae: number;
	rmse: number;
}

export interface AggRow {
	model: string;
	var: string;
	lead_day: number;
	station: string;
	day: number; // unix ms at start of the UTC day
	n: number;
	se: number;
	sae: number;
	see: number;
}

export interface SkillTable {
	global: Map<string, SkillStat>;
	station: Map<string, SkillStat>;
	computedAt: number;
}

const key = (model: string, v: string, lead: number) => `${model}|${v}|${lead}`;
const skey = (model: string, v: string, lead: number, station: string) => `${model}|${v}|${lead}|${station}`;

export function computeSkill(rows: AggRow[], now: number, halfLifeDays: number): SkillTable {
	const acc = new Map<string, { w: number; n: number; se: number; sae: number; see: number }>();
	const sacc = new Map<string, { w: number; n: number; se: number; sae: number; see: number }>();
	const lambda = Math.LN2 / (halfLifeDays * 86400_000);
	const add = (m: typeof acc, k: string, r: AggRow, d: number) => {
		let a = m.get(k);
		if (!a) m.set(k, (a = { w: 0, n: 0, se: 0, sae: 0, see: 0 }));
		a.w += r.n * d;
		a.n += r.n;
		a.se += r.se * d;
		a.sae += r.sae * d;
		a.see += r.see * d;
	};
	for (const r of rows) {
		const d = Math.exp(-lambda * Math.max(0, now - (r.day + 43200_000)));
		add(acc, key(r.model, r.var, r.lead_day), r, d);
		add(sacc, skey(r.model, r.var, r.lead_day, r.station), r, d);
	}
	const toStat = (a: { w: number; n: number; se: number; sae: number; see: number }): SkillStat => ({
		n: a.w,
		nRaw: a.n,
		bias: a.w > 0 ? a.se / a.w : 0,
		mae: a.w > 0 ? a.sae / a.w : 0,
		rmse: a.w > 0 ? Math.sqrt(a.see / a.w) : 0
	});
	return {
		global: new Map([...acc].map(([k, a]) => [k, toStat(a)])),
		station: new Map([...sacc].map(([k, a]) => [k, toStat(a)])),
		computedAt: now
	};
}

let table: SkillTable = { global: new Map(), station: new Map(), computedAt: 0 };

export function setSkillTable(t: SkillTable) {
	table = t;
}
export function skillTable() {
	return table;
}

/** Look up a lead day, falling back to the nearest shorter lead that has data. */
function lookup(model: string, v: SkillVar, leadDay: number, station?: string): SkillStat | undefined {
	for (let d = leadDay; d >= 0; d--) {
		const s = station ? table.station.get(skey(model, v, d, station)) : table.global.get(key(model, v, d));
		if (s && s.n > 0) {
			if (d === leadDay) return s;
			// Borrowed from a shorter lead: inflate error for the extra lead time.
			const g = BASELINE[v].growth;
			const f = (1 + g * leadDay) / (1 + g * d);
			return { ...s, mae: s.mae * f, rmse: s.rmse * f, n: s.n * 0.5 };
		}
	}
	return undefined;
}

export interface ModelSkill {
	/** Effective RMSE after shrinkage towards the prior. */
	rmse: number;
	/** Additive bias to subtract from the raw forecast. */
	bias: number;
	/** 1/rmse², before family sharing. */
	weight: number;
	n: number;
	verified: boolean;
}

/**
 * The model's skill for a variable at a lead, optionally with a station-local bias. Local bias
 * captures things like a model running warm at a coastal site; the weight itself always uses
 * the regional (all-station) statistic, which is more stable.
 */
export function modelSkill(model: string, v: VarKey, leadDay: number, station?: string): ModelSkill {
	const sv = SKILL_OF[v];
	const prior = priorRmse(model, sv, leadDay);
	const g = lookup(model, sv, leadDay);
	const n = g?.n ?? 0;
	const mse = g ? (n * g.rmse * g.rmse + K_WEIGHT * prior * prior) / (n + K_WEIGHT) : prior * prior;
	let bias = 0;
	// Only correct variables in the same units as the verified one (not rh, wind direction…).
	if (BIAS_CORRECTED.includes(sv) && (v === sv || v === 'apparent')) {
		const local = station ? lookup(model, sv, leadDay, station) : undefined;
		const src = local && local.n >= 12 ? local : g;
		if (src) bias = (src.n / (src.n + K_BIAS)) * src.bias;
	}
	const rmse = Math.sqrt(mse);
	return { rmse, bias, weight: 1 / mse, n, verified: n >= 10 };
}

// ---------------- learned (backtested) weights ----------------

export interface LearnedBlend {
	method: string;
	weights: Record<string, number>;
	test: Record<string, number>;
	bestSingle: { model: string; rmse: number };
	rows: number;
}

let learned = new Map<string, LearnedBlend>();

export function setLearned(m: Map<string, LearnedBlend>) {
	learned = m;
}
export function learnedTable() {
	return learned;
}

/** Learned blend for a variable and lead day (falls back to the nearest shorter lead). */
export function learnedFor(v: VarKey, leadDay: number): LearnedBlend | undefined {
	const sv = SKILL_OF[v];
	// Wind direction and weather codes keep inverse-error weights.
	if (v === 'windDir' || v === 'code') return undefined;
	for (let d = leadDay; d >= Math.max(0, leadDay - 1); d--) {
		const l = learned.get(`${sv}|${d}`);
		if (l) return l;
	}
	return undefined;
}

/**
 * Re-weight a set of deterministic models using the learned blend. `base` holds each model's
 * current (inverse-error) weight. Models the backtest knows about share the same total weight
 * according to the learned proportions; models it has never seen keep their base weight.
 */
export function applyLearned(models: string[], base: number[], l: LearnedBlend | undefined): number[] {
	if (!l) return base;
	let knownBase = 0;
	let knownLearned = 0;
	models.forEach((m, i) => {
		if (m in l.weights) {
			knownBase += base[i];
			knownLearned += l.weights[m];
		}
	});
	if (knownLearned <= 0 || knownBase <= 0) return base;
	return models.map((m, i) => (m in l.weights ? (l.weights[m] / knownLearned) * knownBase : base[i]));
}
