import { describe, expect, it, beforeEach } from 'vitest';
import { fitStack, projectSimplex, simplexLeastSquares, type StackRow } from '../src/lib/server/blend/stack.ts';
import { applyLearned, setLearned } from '../src/lib/server/blend/skill.ts';

/** Deterministic pseudo-random normal. */
function rng(seed: number) {
	let s = seed;
	const u = () => {
		s = (s * 1664525 + 1013904223) % 4294967296;
		return (s + 0.5) / 4294967296;
	};
	return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}

/**
 * One good model (error sd 0.5) and ten mediocre models that share a common error (sd 0.9)
 * plus a little of their own: the situation the live verification shows for temperature.
 */
function scenario(n = 400, seed = 1): StackRow[] {
	const g = rng(seed);
	const rows: StackRow[] = [];
	for (let k = 0; k < n; k++) {
		const t = k * 3 * 3600_000;
		const ob = 8 + 4 * Math.sin(k / 9);
		const shared = 0.9 * g();
		rows.push({ model: 'good', station: 'S', t, fc: ob + 0.5 * g() - 0.2, ob });
		for (let m = 0; m < 10; m++) rows.push({ model: `meh${m}`, station: 'S', t, fc: ob + shared + 0.35 * g() + 0.6, ob });
	}
	return rows;
}

describe('simplex maths', () => {
	it('projects onto the simplex', () => {
		const p = projectSimplex([0.9, 0.6, -0.2]);
		expect(p.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
		expect(Math.min(...p)).toBeGreaterThanOrEqual(0);
		expect(p[2]).toBe(0);
	});

	it('recovers known mixing weights', () => {
		const g = rng(7);
		const X: number[][] = [];
		const y: number[] = [];
		for (let i = 0; i < 500; i++) {
			const a = g();
			const b = g();
			const c = g();
			X.push([a, b, c]);
			y.push(0.7 * a + 0.3 * b);
		}
		const w = simplexLeastSquares(X, y, [1 / 3, 1 / 3, 1 / 3], 0);
		expect(w[0]).toBeCloseTo(0.7, 1);
		expect(w[1]).toBeCloseTo(0.3, 1);
		expect(w[2]).toBeLessThan(0.05);
	});
});

describe('fitStack', () => {
	it('stops correlated mediocre models outvoting the good one', () => {
		const r = fitStack(scenario(), { biasCorrect: true })!;
		expect(r).not.toBeNull();
		// The original inverse-MSE scheme is beaten on held-out data...
		expect(r.test[r.method]!).toBeLessThan(r.test['inverse-mse']! * 0.9);
		// ...and the chosen blend is at least as good as the best single model.
		expect(r.test[r.method]!).toBeLessThanOrEqual(r.bestSingle.rmse * 1.01);
		expect(r.weights.good).toBeGreaterThan(0.5);
	});

	it('keeps inverse-MSE when models are independent and equally good', () => {
		const g = rng(3);
		const rows: StackRow[] = [];
		for (let k = 0; k < 400; k++) {
			const ob = g() * 3;
			for (let m = 0; m < 5; m++) rows.push({ model: `m${m}`, station: 'S', t: k * 3600_000, fc: ob + g(), ob });
		}
		const r = fitStack(rows, { biasCorrect: true })!;
		// Averaging independent errors is optimal here; no method should beat it by much.
		expect(r.test[r.method]!).toBeGreaterThan(r.test['inverse-mse']! * 0.97);
		for (const w of Object.values(r.weights)) expect(w).toBeGreaterThan(0.05);
	});

	it('needs enough data', () => {
		expect(fitStack(scenario(20), { biasCorrect: true })).toBeNull();
	});
});

describe('applying learned weights', () => {
	beforeEach(() => setLearned(new Map()));

	it('redistributes known models and leaves unknown ones alone', () => {
		const l = { method: 'stacked', weights: { a: 0.8, b: 0.2, c: 0 }, test: {}, bestSingle: { model: 'a', rmse: 1 }, rows: 100 };
		const out = applyLearned(['a', 'b', 'c', 'new'], [1, 1, 1, 2], l);
		expect(out[0]).toBeCloseTo(2.4);
		expect(out[1]).toBeCloseTo(0.6);
		expect(out[2]).toBe(0);
		expect(out[3]).toBe(2);
	});

	it('falls back when nothing is learned', () => {
		expect(applyLearned(['a'], [1.5], undefined)).toEqual([1.5]);
	});
});
