// Fetch and decode Met Office UK 1 km rain-rate composites (ODIM_H5) from AWS Open Data.
// Keys look like radar/2026/11/29/202611291215_ODIM_ng_radar_rainrate_composite_1km_UK.h5
// Licence: CC BY-SA 4.0, © Crown copyright, the Met Office.
import fs from 'node:fs/promises';
import path from 'node:path';
import h5wasm from 'h5wasm/node';
import { config } from '../config.ts';
import { recordUsage } from '../db.ts';
import { UK_1KM, gridToLonLat } from './grid.ts';
import type { Field } from './nowcast.ts';
import { truth } from '../sources/mock.ts';


export function radarKey(t: number): string {
	const d = new Date(t);
	const p = (n: number) => String(n).padStart(2, '0');
	const y = d.getUTCFullYear();
	const stamp = `${y}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
	return `radar/${y}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${stamp}_ODIM_ng_radar_rainrate_composite_1km_UK.h5`;
}

let ready: Promise<unknown> | null = null;

/** Decode an ODIM_H5 composite into a rain-rate field (mm/h, NaN = no coverage). */
export async function decodeOdim(file: string): Promise<Field> {
	ready ??= h5wasm.ready;
	await ready;
	const f = new h5wasm.File(file, 'r');
	try {
		const ds = f.get('dataset1/data1/data') as InstanceType<typeof h5wasm.Dataset>;
		const what = f.get('dataset1/data1/what') as InstanceType<typeof h5wasm.Group> | null;
		const attr = (name: string, d: number) => {
			const a = what?.attrs?.[name];
			const v = a ? Number(a.value) : NaN;
			return Number.isFinite(v) ? v : d;
		};
		const gain = attr('gain', 1);
		const offset = attr('offset', 0);
		const nodata = attr('nodata', -1);
		const undetect = attr('undetect', 0);
		const [rows, cols] = ds.shape as number[];
		if (rows !== UK_1KM.rows || cols !== UK_1KM.cols) {
			throw new Error(`unexpected radar grid ${rows}x${cols}, expected ${UK_1KM.rows}x${UK_1KM.cols}`);
		}
		const raw = ds.value as ArrayLike<number>;
		const data = new Float32Array(rows * cols);
		for (let i = 0; i < data.length; i++) {
			const r = raw[i];
			if (r === nodata || !Number.isFinite(r)) data[i] = NaN;
			else if (r === undetect) data[i] = 0;
			else {
				const v = r * gain + offset;
				data[i] = v < 0 ? NaN : v;
			}
		}
		return { w: cols, h: rows, data };
	} finally {
		f.close();
	}
}

/** Download one composite. Returns null if it isn't published (yet). */
export async function fetchFrame(t: number): Promise<Field | null> {
	if (config.mock) return mockFrame(t);
	const url = `${config.radar.baseUrl}/${radarKey(t)}`;
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 30000);
	try {
		const res = await fetch(url, { headers: { 'User-Agent': config.userAgent }, signal: ctrl.signal });
		recordUsage('met-office-radar', 1);
		if (res.status === 404 || res.status === 403) return null;
		if (!res.ok) throw new Error(`HTTP ${res.status} for ${radarKey(t)}`);
		const buf = Buffer.from(await res.arrayBuffer());
		const dir = path.join(config.dataDir, 'radar-tmp');
		await fs.mkdir(dir, { recursive: true });
		const file = path.join(dir, `${t}.h5`);
		await fs.writeFile(file, buf);
		try {
			return await decodeOdim(file);
		} finally {
			await fs.rm(file, { force: true });
		}
	} finally {
		clearTimeout(timer);
	}
}

// ---------------- mock frames ----------------
// Rain from the mock "truth" atmosphere on a 4 km grid, upsampled to 1 km with fine texture,
// so the whole radar pipeline (motion, nowcast, display) runs offline.

let mockGeo: { lon: Float32Array; lat: Float32Array; w: number; h: number } | null = null;

function texture(x: number, y: number) {
	// Sum of waves in several incommensurate directions: organic-looking cells, no lattice.
	let s = 0;
	const waves: [number, number, number, number][] = [
		[0.071, 0.023, 0.3, 0.5],
		[-0.031, 0.083, 1.7, 0.45],
		[0.052, -0.061, 4.1, 0.35],
		[0.137, 0.091, 2.3, 0.25],
		[-0.113, 0.149, 5.3, 0.2]
	];
	for (const [kx, ky, ph, a] of waves) s += a * Math.sin(kx * x + ky * y + ph);
	return Math.max(0.1, 1 + 0.55 * s);
}

export function mockFrame(t: number): Field {
	const k = 4;
	const w = Math.floor(UK_1KM.cols / k);
	const h = Math.floor(UK_1KM.rows / k);
	if (!mockGeo) {
		const lon = new Float32Array(w * h);
		const lat = new Float32Array(w * h);
		for (let y = 0; y < h; y++)
			for (let x = 0; x < w; x++) {
				const [lo, la] = gridToLonLat(x * k + k / 2, y * k + k / 2);
				lon[y * w + x] = lo;
				lat[y * w + x] = la;
			}
		mockGeo = { lon, lat, w, h };
	}
	const coarse = new Float32Array(w * h);
	for (let i = 0; i < coarse.length; i++) {
		const lo = mockGeo.lon[i];
		const la = mockGeo.lat[i];
		// Radar coverage: roughly the UK and Ireland plus ~150 km offshore.
		coarse[i] = lo < -11 || lo > 3 || la < 49.3 || la > 61.2 ? NaN : truth(la, lo, t).precip;
	}
	const data = new Float32Array(UK_1KM.cols * UK_1KM.rows);
	for (let y = 0; y < UK_1KM.rows; y++)
		for (let x = 0; x < UK_1KM.cols; x++) {
			const cx = Math.min(w - 1, Math.max(0, (x + 0.5) / k - 0.5));
			const cy = Math.min(h - 1, Math.max(0, (y + 0.5) / k - 0.5));
			const x0 = Math.floor(cx);
			const y0 = Math.floor(cy);
			const x1 = Math.min(w - 1, x0 + 1);
			const y1 = Math.min(h - 1, y0 + 1);
			const dx = cx - x0;
			const dy = cy - y0;
			const v =
				coarse[y0 * w + x0] * (1 - dx) * (1 - dy) + coarse[y0 * w + x1] * dx * (1 - dy) + coarse[y1 * w + x0] * (1 - dx) * dy + coarse[y1 * w + x1] * dx * dy;
			// Fine texture drifts with the steering flow (~0.65 km/min east, a little north).
			const mins = t / 60000;
			const r = Number.isNaN(v) ? NaN : v * texture(x - mins * 0.65, y + mins * 0.12);
			data[y * UK_1KM.cols + x] = Number.isNaN(r) ? NaN : r < 0.05 ? 0 : r;
		}
	return { w: UK_1KM.cols, h: UK_1KM.rows, data };
}
