import { describe, expect, it } from 'vitest';
import { blockMatch, buildMotion, extrapolate, interpolate, motionAt, pointNowcast, type Field } from '../src/lib/server/radar/nowcast.ts';
import { quantise, dequantise, lonLatToGrid, gridToLonLat } from '../src/lib/server/radar/grid.ts';

const W = 400;
const H = 360;

/** Deterministic pseudo-random rain texture: a few showers plus a frontal band. */
function rain(x: number, y: number): number {
	let r = 0;
	const cells: [number, number, number, number][] = [
		[120, 100, 10, 6],
		[200, 140, 16, 3],
		[160, 220, 8, 9],
		[260, 80, 12, 4],
		[90, 200, 14, 2.5],
		[230, 250, 9, 5]
	];
	for (const [cx, cy, s, a] of cells) r += a * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * s * s));
	r += 1.5 * Math.exp(-(((x - y * 0.6 - 60) / 12) ** 2)) * (0.6 + 0.4 * Math.sin(y / 9));
	return r < 0.05 ? 0 : r;
}

/** The pattern moves (u, v) cells per minute. */
function frame(t: number, u: number, v: number): Field {
	const data = new Float32Array(W * H);
	for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data[y * W + x] = rain(x + 0.5 - u * t, y + 0.5 - v * t);
	return { w: W, h: H, data };
}

describe('nowcast', () => {
	const U = 0.9; // 54 km/h eastwards
	const V = -0.4; // northwards
	const f0 = frame(-30, U, V);
	const f1 = frame(-15, U, V);
	const f2 = frame(0, U, V);
	const motion = buildMotion([blockMatch(f1, f2, 15), blockMatch(f0, f1, 15)]);

	it('recovers a uniform motion to within 10%', () => {
		expect(motion.valid).toBeGreaterThan(5);
		const [u, v] = motionAt(motion, 180, 160);
		expect(u).toBeCloseTo(U, 1);
		expect(v).toBeCloseTo(V, 1);
		expect(Math.hypot(u - U, v - V)).toBeLessThan(0.1 * Math.hypot(U, V));
	});

	it('beats persistence by a wide margin at +60 min', () => {
		const truth = frame(60, U, V);
		const cols = new Float32Array(W * H);
		const rows = new Float32Array(W * H);
		for (let y = 0; y < H; y++)
			for (let x = 0; x < W; x++) {
				cols[y * W + x] = x + 0.5;
				rows[y * W + x] = y + 0.5;
			}
		const [fc] = extrapolate([{ field: f2, untilLead: 999 }], motion, cols, rows, [60]);
		let eNow = 0;
		let ePers = 0;
		let n = 0;
		// Score away from the edges, where the trajectory leaves the domain.
		for (let y = 80; y < H - 80; y++)
			for (let x = 100; x < W - 100; x++) {
				const i = y * W + x;
				if (Number.isNaN(fc[i])) continue;
				eNow += Math.abs(fc[i] - truth.data[i]);
				ePers += Math.abs(f2.data[i] - truth.data[i]);
				n++;
			}
		expect(n).toBeGreaterThan(1000);
		expect(eNow / n).toBeLessThan((ePers / n) * 0.3);
	});

	it('interpolates between frames with motion compensation', () => {
		const mid = frame(-7.5, U, V);
		const cols = new Float32Array([120.5 - 0.9 * 7.5, 200.5]);
		const rows = new Float32Array([100.5 + 0.4 * 7.5, 140.5]);
		const out = interpolate(f1, f2, motion, cols, rows, 0.5, 15);
		expect(out[0]).toBeCloseTo(mid.data[Math.floor(rows[0]) * W + Math.floor(cols[0])], 0);
	});

	it('gives rain probability that rises as a shower approaches', () => {
		// A point ahead of the shower at (120,100): it arrives after ~30–40 minutes.
		const x = 120 + U * 35;
		const y = 100 + V * 35;
		const pts = pointNowcast(f2, motion, x, y, [0, 15, 35, 60, 90]);
		expect(pts[0].p).toBeLessThan(0.3);
		expect(pts[2].p).toBeGreaterThan(0.7);
		expect(pts[2].p50).toBeGreaterThan(1);
	});
});

describe('radar grid', () => {
	it('quantises rain rates with small relative error', () => {
		for (const r of [0.05, 0.3, 1, 4, 20, 100]) {
			const back = dequantise(quantise(r));
			expect(Math.abs(back - r) / r).toBeLessThan(0.02);
		}
		expect(quantise(0)).toBe(0);
		expect(quantise(NaN)).toBe(255);
	});

	it('places Edinburgh where the BNG grid says it is', () => {
		// Edinburgh Castle is near E 325 000, N 673 500.
		const [c, r] = lonLatToGrid(-3.2008, 55.9486);
		expect(c * 1000 - 405000).toBeCloseTo(325000, -3);
		expect(1550000 - r * 1000).toBeCloseTo(673500, -3);
		const [lon, lat] = gridToLonLat(c, r);
		expect(lon).toBeCloseTo(-3.2008, 4);
		expect(lat).toBeCloseTo(55.9486, 4);
	});
});
