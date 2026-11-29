import { describe, expect, it, beforeEach } from 'vitest';
import { mixtureQuantiles, weightedQuantiles, circularMean, weightedMean } from '../src/lib/server/blend/stats.ts';
import { computeSkill, modelSkill, setSkillTable, type AggRow } from '../src/lib/server/blend/skill.ts';
import { blend } from '../src/lib/server/blend/blend.ts';
import type { Series } from '../src/lib/shared/types.ts';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

describe('stats', () => {
	it('weighted quantiles of equal weights match the median', () => {
		const [p50] = weightedQuantiles([1, 2, 3, 4, 5], [1, 1, 1, 1, 1], [0.5]);
		expect(p50).toBeCloseTo(3, 6);
	});
	it('mixture of one Gaussian gives the normal quantiles', () => {
		const [p10, p50, p90] = mixtureQuantiles([10], [2], [1], [0.1, 0.5, 0.9]);
		expect(p50).toBeCloseTo(10, 3);
		expect(p90 - p50).toBeCloseTo(2 * 1.2816, 2);
		expect(p50 - p10).toBeCloseTo(2 * 1.2816, 2);
	});
	it('mixture weights shift the median towards the heavier component', () => {
		const [p50] = mixtureQuantiles([0, 10], [1, 1], [3, 1], [0.5]);
		expect(p50).toBeLessThan(2);
	});
	it('circular mean handles the north wrap', () => {
		expect(circularMean([350, 10], [10, 10], [1, 1])).toBeCloseTo(0, 6);
		const d = circularMean([270, 90], [10, 5], [1, 1]);
		expect(d).toBeCloseTo(270, 6);
	});
	it('weighted mean', () => {
		expect(weightedMean([1, 3], [1, 3])).toBeCloseTo(2.5);
	});
});

function rows(model: string, bias: number, sd: number, days: number, now: number): AggRow[] {
	// One aggregated row per day with n samples of N(bias, sd²) errors.
	const out: AggRow[] = [];
	for (let d = 0; d < days; d++) {
		const n = 8;
		out.push({
			model,
			var: 'temp',
			lead_day: 0,
			station: 'EGPH',
			day: Math.floor((now - d * DAY) / DAY) * DAY,
			n,
			se: bias * n,
			sae: (Math.abs(bias) + sd * 0.8) * n,
			see: (bias * bias + sd * sd) * n
		});
	}
	return out;
}

describe('skill', () => {
	beforeEach(() => setSkillTable({ global: new Map(), station: new Map(), computedAt: 0 }));

	it('falls back to priors without data', () => {
		const s = modelSkill('ecmwf_ifs025', 'temp', 0);
		expect(s.verified).toBe(false);
		expect(s.bias).toBe(0);
		expect(s.rmse).toBeGreaterThan(1);
	});

	it('learns bias and shrinks it with few samples', () => {
		const now = Date.now();
		setSkillTable(computeSkill(rows('gfs_global', 2, 1, 1, now), now, 10));
		const few = modelSkill('gfs_global', 'temp', 0);
		setSkillTable(computeSkill(rows('gfs_global', 2, 1, 30, now), now, 10));
		const many = modelSkill('gfs_global', 'temp', 0);
		expect(few.bias).toBeGreaterThan(0);
		expect(few.bias).toBeLessThan(many.bias);
		expect(many.bias).toBeGreaterThan(1.6); // ~84% of the raw bias after decay-weighted shrinkage
		expect(many.bias).toBeLessThan(2.01);
	});

	it('weights a verified good model above a verified poor one', () => {
		const now = Date.now();
		setSkillTable(computeSkill([...rows('jma_gsm', 0, 3, 20, now), ...rows('gfs_global', 0, 0.8, 20, now)], now, 10));
		expect(modelSkill('gfs_global', 'temp', 0).weight).toBeGreaterThan(modelSkill('jma_gsm', 'temp', 0).weight * 4);
	});

	it('does not apply temperature bias to relative humidity or wind direction', () => {
		const now = Date.now();
		setSkillTable(computeSkill(rows('gfs_global', 2, 1, 30, now), now, 10));
		expect(modelSkill('gfs_global', 'rh', 0).bias).toBe(0);
		expect(modelSkill('gfs_global', 'apparent', 0).bias).toBeGreaterThan(1.5);
	});
});

function det(model: string, now: number, f: (t: number) => number): Series {
	const times = Array.from({ length: 72 }, (_, i) => Math.floor(now / HOUR) * HOUR + i * HOUR);
	return {
		source: 'test',
		model,
		kind: 'det',
		times,
		values: {
			temp: times.map(f),
			precip: times.map(() => 0),
			windSpeed: times.map(() => 10),
			windDir: times.map(() => 270),
			cloud: times.map(() => 50)
		}
	};
}

describe('blend', () => {
	beforeEach(() => setSkillTable({ global: new Map(), station: new Map(), computedAt: 0 }));

	it('removes a learned bias so the blend lands nearer the truth than either model', () => {
		const now = Date.now();
		const truth = (t: number) => 8 + 3 * Math.sin(t / (6 * HOUR));
		setSkillTable(computeSkill([...rows('gfs_global', 2, 0.5, 30, now), ...rows('ecmwf_ifs025', -1, 0.5, 30, now)], now, 10));
		const out = blend([det('gfs_global', now, (t) => truth(t) + 2), det('ecmwf_ifs025', now, (t) => truth(t) - 1)], { now, days: 2 });
		const errs = out.hours.map((h) => Math.abs(h.temp!.mean - truth(h.t)));
		const mae = errs.reduce((a, b) => a + b, 0) / errs.length;
		expect(mae).toBeLessThan(0.3);
	});

	it('produces sensible probabilistic output and daily summaries', () => {
		const now = Date.UTC(2026, 10, 29, 6);
		const s1 = det('ukmo_global_deterministic_10km', now, () => 10);
		const s2 = det('ecmwf_ifs025', now, () => 12);
		s2.values.precip = s2.times.map(() => 1.2);
		const out = blend([s1, s2], { now, days: 2 });
		const h = out.hours[0];
		expect(h.temp!.p10).toBeLessThan(h.temp!.p50);
		expect(h.temp!.p90).toBeGreaterThan(h.temp!.p50);
		expect(h.pop).toBeGreaterThan(20);
		expect(h.pop).toBeLessThan(80);
		expect(h.windDir).toBe(270);
		expect(out.days.length).toBeGreaterThan(0);
		expect(out.days[0].tMax.mean).toBeGreaterThanOrEqual(out.days[0].tMin.mean);
		expect(out.weights.reduce((a, w) => a + w.weight, 0)).toBeCloseTo(1, 3);
	});

	it('shares weight between models of the same family', () => {
		const now = Date.now();
		// Two UKMO models at 0 and one ECMWF at 10: with family sharing the blend sits nearer 5
		// than the naive two-to-one 3.3.
		const out = blend(
			[det('ukmo_global_deterministic_10km', now, () => 0), det('ukmo_uk_deterministic_2km', now, () => 0), det('ecmwf_ifs025', now, () => 10)],
			{ now, days: 1 }
		);
		expect(out.hours[2].temp!.mean).toBeGreaterThan(3.6);
	});

	it('uses ensemble members to widen the distribution', () => {
		const now = Date.now();
		const base = det('ecmwf_ifs025', now, () => 10);
		const members: Series[] = Array.from({ length: 20 }, (_, m) => ({
			...det('ecmwf_ifs025', now, () => 10 + (m - 10) * 0.5),
			kind: 'ens',
			member: m
		}));
		const narrow = blend([base], { now, days: 1 }).hours[3].temp!;
		const wide = blend([base, ...members], { now, days: 1 }).hours[3].temp!;
		expect(wide.p90 - wide.p10).toBeGreaterThan(narrow.p90 - narrow.p10);
	});
});
