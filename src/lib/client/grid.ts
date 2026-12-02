// Client-side access to the blended map fields served by /api/grid/[var].
import type { GridPayload, GridVar } from '#lib/shared/types.ts';

export class Field {
	meta: GridPayload;
	values: Float32Array;
	constructor(p: GridPayload) {
		this.meta = p;
		const bin = atob(p.data);
		const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		const ints = new Int16Array(bytes.buffer);
		this.values = new Float32Array(ints.length);
		for (let i = 0; i < ints.length; i++) this.values[i] = ints[i] === -32768 ? NaN : ints[i] * p.scale + p.offset;
	}

	get times() {
		return this.meta.times;
	}

	/** Bilinear sample at lon/lat for a time index. NaN outside the grid. */
	sample(lon: number, lat: number, ti: number): number {
		const { west, south, step, nx, ny } = this.meta;
		const fx = (lon - west) / step;
		const fy = (lat - south) / step;
		if (fx < 0 || fy < 0 || fx > nx - 1 || fy > ny - 1) return NaN;
		const x0 = Math.floor(fx);
		const y0 = Math.floor(fy);
		const x1 = Math.min(nx - 1, x0 + 1);
		const y1 = Math.min(ny - 1, y0 + 1);
		const dx = fx - x0;
		const dy = fy - y0;
		const base = ti * nx * ny;
		const v00 = this.values[base + y0 * nx + x0];
		const v10 = this.values[base + y0 * nx + x1];
		const v01 = this.values[base + y1 * nx + x0];
		const v11 = this.values[base + y1 * nx + x1];
		// If a corner is missing, fall back to the mean of what's present.
		if (Number.isNaN(v00) || Number.isNaN(v10) || Number.isNaN(v01) || Number.isNaN(v11)) {
			const vs = [v00, v10, v01, v11].filter((v) => !Number.isNaN(v));
			return vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : NaN;
		}
		return v00 * (1 - dx) * (1 - dy) + v10 * dx * (1 - dy) + v01 * (1 - dx) * dy + v11 * dx * dy;
	}

	/** One time slice as a 2D array (row-major, y=0 south). */
	slice(ti: number): Float32Array {
		const n = this.meta.nx * this.meta.ny;
		return this.values.subarray(ti * n, (ti + 1) * n);
	}

	timeIndex(t: number): number {
		const ts = this.meta.times;
		let best = 0;
		for (let i = 0; i < ts.length; i++) if (Math.abs(ts[i] - t) < Math.abs(ts[best] - t)) best = i;
		return best;
	}
}

const cache = new Map<string, Promise<Field | null>>();

export function loadField(v: GridVar, bust = false, domain: 'uk' | 'wide' = 'uk'): Promise<Field | null> {
	const key = `${domain}:${v}`;
	if (!bust && cache.has(key)) return cache.get(key)!;
	const p = fetch(`/api/grid/${v}${domain === 'uk' ? '' : `?domain=${domain}`}`)
		.then(async (r) => (r.ok ? new Field(await r.json()) : null))
		.catch(() => null);
	cache.set(key, p);
	return p;
}

/**
 * One field covering the wide area at the UK grid's spacing: UK values inside the UK grid,
 * the coarse outer grid (bilinearly interpolated) outside, feathered across `feather` degrees
 * at the join so isobars and wind flow run smoothly from the Atlantic onto the detailed grid.
 * Times are the UK grid's; outer values are matched to the nearest outer hour.
 */
export function mergeFields(uk: Field | null, wide: Field | null, feather = 1.5): Field | null {
	if (!uk || !wide) return uk ?? null;
	const u = uk.meta;
	const w = wide.meta;
	const step = u.step;
	// Snap the outer bounds to the UK lattice so UK points land exactly on merged points.
	const west = u.west - Math.floor((u.west - w.west) / step) * step;
	const south = u.south - Math.floor((u.south - w.south) / step) * step;
	const east = u.east + Math.floor((w.east - u.east) / step) * step;
	const north = u.north + Math.floor((w.north - u.north) / step) * step;
	const nx = Math.round((east - west) / step) + 1;
	const ny = Math.round((north - south) / step) + 1;
	const N = nx * ny;
	const times = u.times;
	const values = new Float32Array(times.length * N).fill(NaN);
	const ox = Math.round((u.west - west) / step);
	const oy = Math.round((u.south - south) / step);
	// Weight of the UK value at each merged point: 1 well inside, falling to 0 at its edge.
	const wUk = new Float32Array(N);
	for (let y = 0; y < ny; y++)
		for (let x = 0; x < nx; x++) {
			const ux = x - ox;
			const uy = y - oy;
			if (ux < 0 || uy < 0 || ux >= u.nx || uy >= u.ny) continue;
			const edge = Math.min(ux, uy, u.nx - 1 - ux, u.ny - 1 - uy) * step;
			wUk[y * nx + x] = Math.min(1, edge / feather);
		}
	for (let ti = 0; ti < times.length; ti++) {
		const t = times[ti];
		const wi = wide.timeIndex(t);
		const wOk = Math.abs(w.times[wi] - t) <= 90 * 60_000;
		const uSlice = uk.slice(ti);
		const base = ti * N;
		for (let y = 0; y < ny; y++) {
			const lat = south + y * step;
			for (let x = 0; x < nx; x++) {
				const k = y * nx + x;
				const a = wUk[k];
				let uv = NaN;
				if (a > 0) uv = uSlice[(y - oy) * u.nx + (x - ox)];
				if (a >= 1 && uv === uv) {
					values[base + k] = uv;
					continue;
				}
				const wv = wOk ? wide.sample(west + x * step, lat, wi) : NaN;
				if (uv !== uv) values[base + k] = wv;
				else if (wv !== wv) values[base + k] = uv;
				else values[base + k] = a * uv + (1 - a) * wv;
			}
		}
	}
	const meta = { ...u, west, south, east, north, nx, ny, generatedAt: Math.max(u.generatedAt, w.generatedAt) };
	const f = Object.create(Field.prototype) as Field;
	f.meta = meta;
	f.values = values;
	return f;
}

export function clearFieldCache() {
	cache.clear();
}
