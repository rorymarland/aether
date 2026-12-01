// Client side of the radar: frame loading, decoding and rendering.

export type FrameKind = 'obs' | 'interp' | 'nowcast';
export interface RadarFrameMeta {
	t: number;
	kind: FrameKind;
	lead?: number;
}
export interface RadarMeta {
	available: boolean;
	latestObservation: number | null;
	built: number | null;
	motion: { speedKmh: number; directionFrom: number } | null;
	grid: { west: number; east: number; south: number; north: number; width: number; height: number } | null;
	frames: RadarFrameMeta[];
}

// Must match the server's quantisation (src/lib/server/radar/grid.ts).
const RMIN = 0.03;
const LN = Math.log(150 / RMIN);
export function rateOf(q: number): number {
	if (q === 255) return NaN;
	if (q === 0) return 0;
	return RMIN * Math.exp(((q - 1) / 253) * LN);
}

/** Radar palette: soft at drizzle, saturated blues for steady rain, warm for downpours. */
const STOPS: [number, [number, number, number, number]][] = [
	[0.05, [150, 196, 240, 0]],
	[0.15, [150, 196, 240, 120]],
	[0.5, [94, 160, 232, 190]],
	[1.5, [47, 95, 208, 220]],
	[4, [64, 52, 180, 232]],
	[8, [150, 50, 170, 240]],
	[16, [214, 58, 110, 245]],
	[32, [240, 140, 40, 250]],
	[64, [250, 220, 70, 255]]
];

export const RADAR_LEGEND = { stops: STOPS, ticks: [0.2, 1, 4, 16, 64], unit: 'mm/h' };

function colour(r: number): [number, number, number, number] {
	if (r <= STOPS[0][0]) return [0, 0, 0, 0];
	for (let i = 1; i < STOPS.length; i++) {
		if (r <= STOPS[i][0]) {
			const [a, ca] = STOPS[i - 1];
			const [b, cb] = STOPS[i];
			// Interpolate in log space, which matches how the eye reads rain intensity.
			const f = (Math.log(r) - Math.log(a)) / (Math.log(b) - Math.log(a));
			return [ca[0] + (cb[0] - ca[0]) * f, ca[1] + (cb[1] - ca[1]) * f, ca[2] + (cb[2] - ca[2]) * f, ca[3] + (cb[3] - ca[3]) * f];
		}
	}
	return STOPS[STOPS.length - 1][1];
}

/** 256-entry RGBA lookup. `nodata` is drawn faintly so you can see where there's no coverage. */
export function makeLut(dark: boolean): Uint8ClampedArray {
	const lut = new Uint8ClampedArray(256 * 4);
	for (let q = 0; q < 256; q++) {
		const c: [number, number, number, number] = q === 255 ? (dark ? [255, 255, 255, 14] : [27, 36, 48, 16]) : colour(rateOf(q));
		lut.set(c.map(Math.round), q * 4);
	}
	return lut;
}

export function intensityWord(r: number): string {
	if (!Number.isFinite(r) || r < 0.1) return 'Dry';
	if (r < 0.5) return 'Drizzle';
	if (r < 2) return 'Light rain';
	if (r < 6) return 'Moderate rain';
	if (r < 16) return 'Heavy rain';
	return 'Very heavy rain';
}

export class RadarFrames {
	meta: RadarMeta | null = null;
	/** 2 = half resolution (phones). */
	constructor(private scale: 1 | 2 = 1) {}
	private cache = new Map<number, Uint8Array>();
	private pending = new Map<number, Promise<Uint8Array | null>>();

	async loadMeta(): Promise<RadarMeta | null> {
		try {
			const r = await fetch('/api/radar');
			this.meta = r.ok ? await r.json() : null;
			// Frame dimensions at the resolution we fetch.
			if (this.meta?.grid && this.scale === 2) {
				this.meta.grid = { ...this.meta.grid, width: Math.floor(this.meta.grid.width / 2), height: Math.floor(this.meta.grid.height / 2) };
			}
		} catch {
			this.meta = null;
		}
		// Drop frames that are no longer on the timeline.
		const keep = new Set(this.meta?.frames.map((f) => f.t) ?? []);
		for (const t of this.cache.keys()) if (!keep.has(t)) this.cache.delete(t);
		return this.meta;
	}

	get(t: number): Uint8Array | undefined {
		return this.cache.get(t);
	}

	load(t: number): Promise<Uint8Array | null> {
		const hit = this.cache.get(t);
		if (hit) return Promise.resolve(hit);
		const p0 = this.pending.get(t);
		if (p0) return p0;
		const w = this.meta?.grid?.width ?? 1;
		const p = fetch(`/api/radar/frame/${t}${this.scale === 2 ? '?scale=2' : ''}`)
			.then(async (r) => {
				if (!r.ok) return null;
				const d = new Uint8Array(await r.arrayBuffer());
				// Undo the row-wise delta encoding.
				for (let i = 0; i < d.length; i++) if (i % w !== 0) d[i] = (d[i] + d[i - 1]) & 255;
				this.cache.set(t, d);
				return d;
			})
			.catch(() => null)
			.finally(() => this.pending.delete(t));
		this.pending.set(t, p);
		return p;
	}

	/** Load all frames, nearest to `around` first, a few at a time. */
	async preload(around: number, onEach?: (t: number) => void) {
		const ts = (this.meta?.frames ?? []).map((f) => f.t).sort((a, b) => Math.abs(a - around) - Math.abs(b - around));
		const queue = [...ts];
		const worker = async () => {
			for (let t = queue.shift(); t !== undefined; t = queue.shift()) {
				await this.load(t);
				onEach?.(t);
			}
		};
		await Promise.all(this.scale === 2 ? [worker(), worker()] : [worker(), worker(), worker(), worker()]);
	}

	private img: ImageData | null = null;
	/** Paint a frame into a canvas sized to the radar grid (reusing one pixel buffer). */
	draw(canvas: HTMLCanvasElement, data: Uint8Array, lut: Uint8ClampedArray) {
		const g = this.meta!.grid!;
		if (canvas.width !== g.width) canvas.width = g.width;
		if (canvas.height !== g.height) canvas.height = g.height;
		const ctx = canvas.getContext('2d')!;
		if (!this.img || this.img.width !== g.width || this.img.height !== g.height) this.img = ctx.createImageData(g.width, g.height);
		const px = new Uint32Array(this.img.data.buffer);
		const lut32 = new Uint32Array(lut.buffer);
		const n = Math.min(px.length, data.length);
		for (let i = 0; i < n; i++) px[i] = lut32[data[i]];
		ctx.putImageData(this.img, 0, 0);
	}

	/** Rain rate at a lon/lat from a frame, or NaN. */
	rateAt(data: Uint8Array, lon: number, lat: number): number {
		const g = this.meta?.grid;
		if (!g) return NaN;
		const R = 6378137;
		const my = (l: number) => R * Math.log(Math.tan(Math.PI / 4 + (l * Math.PI) / 360));
		const x = Math.floor(((lon - g.west) / (g.east - g.west)) * g.width);
		const y = Math.floor(((my(g.north) - my(lat)) / (my(g.north) - my(g.south))) * g.height);
		if (x < 0 || y < 0 || x >= g.width || y >= g.height) return NaN;
		return rateOf(data[y * g.width + x]);
	}

	coords(): [[number, number], [number, number], [number, number], [number, number]] | null {
		const g = this.meta?.grid;
		if (!g) return null;
		return [
			[g.west, g.north],
			[g.east, g.north],
			[g.east, g.south],
			[g.west, g.south]
		];
	}
}
