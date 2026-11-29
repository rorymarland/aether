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

const cache = new Map<GridVar, Promise<Field | null>>();

export function loadField(v: GridVar, bust = false): Promise<Field | null> {
	if (!bust && cache.has(v)) return cache.get(v)!;
	const p = fetch(`/api/grid/${v}`)
		.then(async (r) => (r.ok ? new Field(await r.json()) : null))
		.catch(() => null);
	cache.set(v, p);
	return p;
}

export function clearFieldCache() {
	cache.clear();
}
