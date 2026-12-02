import { describe, expect, it } from 'vitest';
import { modelTides } from '../src/lib/server/marine.ts';
import { Field, mergeFields } from '../src/lib/client/grid.ts';
import type { GridPayload, MarineHour } from '../src/lib/shared/types.ts';

const HOUR = 3600_000;

describe('tide times from modelled sea level', () => {
	it('finds high and low water to within a few minutes', () => {
		// Semi-diurnal tide, period 12.42 h, high water at 03:10 on day 0.
		const P = 12.42;
		const hw0 = 3 + 10 / 60;
		const hours: MarineHour[] = [];
		for (let i = 0; i < 72; i++) hours.push({ t: i * HOUR, seaLevel: 2 * Math.cos((2 * Math.PI * (i - hw0)) / P) });
		const r = modelTides(hours)!;
		expect(r.source).toBe('model');
		const highs = r.events.filter((e) => e.type === 'high');
		const lows = r.events.filter((e) => e.type === 'low');
		expect(highs.length).toBeGreaterThanOrEqual(5);
		expect(lows.length).toBeGreaterThanOrEqual(5);
		for (const [k, h] of highs.entries()) {
			const want = (hw0 + (k + (highs[0].t / HOUR > P / 2 ? 1 : 0)) * P) * HOUR;
			expect(Math.abs(h.t - want) / 60_000).toBeLessThan(8);
			expect(h.height).toBeCloseTo(2, 1);
		}
		// Alternating, never two highs in a row.
		for (let i = 1; i < r.events.length; i++) expect(r.events[i].type).not.toBe(r.events[i - 1].type);
	});

	it('gives nothing for a flat sea level', () => {
		const hours: MarineHour[] = Array.from({ length: 48 }, (_, i) => ({ t: i * HOUR, seaLevel: 0.02 * Math.sin(i) }));
		expect(modelTides(hours)).toBeUndefined();
	});
});

function payload(west: number, south: number, east: number, north: number, step: number, fn: (lon: number, lat: number) => number, times = [0, HOUR]): GridPayload {
	const nx = Math.round((east - west) / step) + 1;
	const ny = Math.round((north - south) / step) + 1;
	const ints = new Int16Array(times.length * nx * ny);
	for (let t = 0; t < times.length; t++)
		for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) ints[t * nx * ny + y * nx + x] = Math.round(fn(west + x * step, south + y * step) / 0.01);
	return {
		west, south, east, north, step, nx, ny, times, generatedAt: 1, models: ['m'], var: 'pressure', scale: 0.01, offset: 0,
		data: Buffer.from(ints.buffer).toString('base64')
	};
}

describe('merging the wide grid with the UK grid', () => {
	it('keeps UK values inside, the wide field outside, and blends at the join', () => {
		const uk = new Field(payload(-11, 49.5, 2.5, 61, 0.5, () => 10));
		const wide = new Field(payload(-30, 40, 24, 70, 2, () => 20));
		const m = mergeFields(uk, wide)!;
		expect(m.meta.west).toBeLessThanOrEqual(-29);
		expect(m.meta.east).toBeGreaterThanOrEqual(23);
		expect(m.meta.step).toBe(0.5);
		expect(m.sample(-4, 55, 0)).toBeCloseTo(10, 5); // deep inside the UK grid
		expect(m.sample(-25, 45, 0)).toBeCloseTo(20, 5); // mid-Atlantic
		const edge = m.sample(-10.5, 55, 0); // half a degree inside the UK grid's west edge
		expect(edge).toBeGreaterThan(10);
		expect(edge).toBeLessThan(20);
	});

	it('falls back to the UK field alone', () => {
		const uk = new Field(payload(-11, 49.5, 2.5, 61, 0.5, () => 10));
		expect(mergeFields(uk, null)).toBe(uk);
	});
});
