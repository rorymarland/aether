// Map rendering helpers: the colour field raster, wind particles and isobars.
import { contours } from 'd3-contour';
import type { Field } from '../grid.ts';
import { colourAt, type Scale } from '../scales.ts';

const R = 6378137;
const mercY = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const invMercY = (y: number) => (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * (180 / Math.PI);

/**
 * Render one time slice into `canvas`. Rows are laid out in Web Mercator space, because
 * MapLibre stretches image/canvas sources linearly between their corners in Mercator; a plain
 * lat/lon image would drift by tens of kilometres across the UK. Drawing straight into a canvas
 * source (instead of encoding a PNG data URL each time) is much cheaper, especially on iOS.
 */
interface FieldGeometry {
	key: string;
	width: number;
	height: number;
	/** Per pixel: index of the south-west grid corner (-1 = outside), and bilinear fractions. */
	idx: Int32Array;
	fx: Float32Array;
	fy: Float32Array;
}
// Keyed per canvas: the UK and wide fields are drawn into different canvases every frame.
const geomCache = new Map<string, FieldGeometry>();
const imgCache = new WeakMap<HTMLCanvasElement, { w: number; h: number; img: ImageData }>();
const lutCache = new Map<Scale['stops'], Uint8ClampedArray>();

function geometry(field: Field, width: number): FieldGeometry {
	const { west, east, south, north, nx, ny, step } = field.meta;
	const key = `${west},${east},${south},${north},${nx},${ny},${width}`;
	const hit = geomCache.get(key);
	if (hit) return hit;
	const yS = mercY(south);
	const yN = mercY(north);
	const xSpan = ((east - west) * Math.PI * R) / 180;
	const height = Math.round((width * (yN - yS)) / xSpan);
	const n = width * height;
	const idx = new Int32Array(n);
	const fx = new Float32Array(n);
	const fy = new Float32Array(n);
	for (let py = 0; py < height; py++) {
		const lat = invMercY(yN - ((py + 0.5) / height) * (yN - yS));
		const gy = (lat - south) / step;
		for (let px = 0; px < width; px++) {
			const lon = west + ((px + 0.5) / width) * (east - west);
			const gx = (lon - west) / step;
			const i = py * width + px;
			if (gx < 0 || gy < 0 || gx > nx - 1 || gy > ny - 1) {
				idx[i] = -1;
				continue;
			}
			const x0 = Math.min(nx - 2, Math.floor(gx));
			const y0 = Math.min(ny - 2, Math.floor(gy));
			idx[i] = y0 * nx + x0;
			fx[i] = gx - x0;
			fy[i] = gy - y0;
		}
	}
	const geo = { key, width, height, idx, fx, fy };
	if (geomCache.size > 4) geomCache.delete(geomCache.keys().next().value!);
	geomCache.set(key, geo);
	return geo;
}

function lutFor(stops: Scale['stops']): Uint8ClampedArray {
	let lut = lutCache.get(stops);
	if (lut) return lut;
	const lo = stops[0][0];
	const hi = stops[stops.length - 1][0];
	const N = 4096;
	lut = new Uint8ClampedArray(N * 4);
	for (let i = 0; i < N; i++) {
		const c = colourAt(stops, lo + ((hi - lo) * i) / (N - 1));
		lut.set([c[0], c[1], c[2], c[3]], i * 4);
	}
	lutCache.set(stops, lut);
	return lut;
}

/**
 * Render one time slice into `canvas`. Rows are laid out in Web Mercator space, because
 * MapLibre stretches canvas sources linearly between their corners in Mercator; a plain
 * lat/lon image would drift by tens of kilometres across the UK. Pixel→grid geometry is
 * computed once, so each frame is just four lookups and a blend per pixel.
 */
export interface Blend {
	/** The detailed grid's bounds, in degrees. */
	rect: { west: number; south: number; east: number; north: number };
	/** Width of the cross-fade inside the rectangle's edge, in degrees. */
	featherDeg: number;
	/** 'inner' fades this field out towards the edge; 'outer' cuts a matching hole in it. */
	side: 'inner' | 'outer';
}

const maskCache = new Map<string, Uint8Array>();
/** Per-pixel alpha (0–255) for cross-fading a detailed grid into the coarse one beneath. */
function blendMask(field: Field, g: FieldGeometry, b: Blend): Uint8Array {
	const key = `${g.key}|${b.side}|${b.featherDeg}|${b.rect.west},${b.rect.south},${b.rect.east},${b.rect.north}`;
	const hit = maskCache.get(key);
	if (hit) return hit;
	const { west, south, step, nx } = field.meta;
	const out = new Uint8Array(g.width * g.height);
	for (let i = 0; i < out.length; i++) {
		const k = g.idx[i];
		if (k < 0) continue;
		const lon = west + ((k % nx) + g.fx[i]) * step;
		const lat = south + (Math.floor(k / nx) + g.fy[i]) * step;
		const d = Math.min(lon - b.rect.west, b.rect.east - lon, lat - b.rect.south, b.rect.north - lat);
		const inner = d <= 0 ? 0 : Math.min(1, d / b.featherDeg);
		const a = b.side === 'inner' ? inner : 1 - inner;
		out[i] = Math.round(a * 255);
	}
	if (maskCache.size > 6) maskCache.delete(maskCache.keys().next().value!);
	maskCache.set(key, out);
	return out;
}

export function renderFieldInto(canvas: HTMLCanvasElement, field: Field, ti: number, stops: Scale['stops'], width = isTouch ? 300 : 520, blend?: Blend) {
	const g = geometry(field, width);
	if (canvas.width !== g.width) canvas.width = g.width;
	if (canvas.height !== g.height) canvas.height = g.height;
	const ctx = canvas.getContext('2d')!;
	let ic = imgCache.get(canvas);
	if (!ic || ic.w !== g.width || ic.h !== g.height) imgCache.set(canvas, (ic = { w: g.width, h: g.height, img: ctx.createImageData(g.width, g.height) }));
	const data = ic.img.data;
	const px32 = new Uint32Array(data.buffer);
	const lut32 = new Uint32Array(lutFor(stops).buffer);
	const lo = stops[0][0];
	const hi = stops[stops.length - 1][0];
	const scale = 4095 / (hi - lo);
	const nx = field.meta.nx;
	const slice = field.slice(ti);
	for (let i = 0; i < px32.length; i++) {
		const k = g.idx[i];
		if (k < 0) {
			px32[i] = 0;
			continue;
		}
		const a = slice[k];
		const b = slice[k + 1];
		const c = slice[k + nx];
		const d = slice[k + nx + 1];
		let v: number;
		if (a === a && b === b && c === c && d === d) {
			const fx = g.fx[i];
			const fy = g.fy[i];
			v = (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
		} else {
			// Some corners missing: average what's there (NaN !== NaN).
			let s = 0;
			let n = 0;
			for (const x of [a, b, c, d])
				if (x === x) {
					s += x;
					n++;
				}
			if (!n) {
				px32[i] = 0;
				continue;
			}
			v = s / n;
		}
		const q = (v - lo) * scale;
		px32[i] = lut32[q <= 0 ? 0 : q >= 4095 ? 4095 : q | 0];
	}
	if (blend) {
		const m = blendMask(field, g, blend);
		for (let i = 0; i < px32.length; i++) {
			const a = m[i];
			if (a === 255) continue;
			const p = px32[i];
			px32[i] = (p & 0x00ffffff) | ((((p >>> 24) * a) / 255) << 24);
		}
	}
	ctx.putImageData(ic.img, 0, 0);
}

export function fieldCoords(field: Field): [[number, number], [number, number], [number, number], [number, number]] {
	const { west, east, south, north } = field.meta;
	return [
		[west, north],
		[east, north],
		[east, south],
		[west, south]
	];
}

/** Isobars as GeoJSON lines, every `interval` hPa, from a bilinearly upsampled pressure slice. */
export function isobars(field: Field, ti: number, interval = 4): GeoJSON.FeatureCollection {
	const { nx, ny, west, south, step } = field.meta;
	const up = isTouch ? 3 : 4;
	const w = (nx - 1) * up + 1;
	const h = (ny - 1) * up + 1;
	const grid = new Array<number>(w * h);
	let min = Infinity;
	let max = -Infinity;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const v = field.sample(west + (x / up) * step, south + (y / up) * step, ti);
			grid[y * w + x] = Number.isNaN(v) ? 1013 : v;
			if (!Number.isNaN(v)) {
				min = Math.min(min, v);
				max = Math.max(max, v);
			}
		}
	}
	if (!Number.isFinite(min)) return { type: 'FeatureCollection', features: [] };
	const thresholds: number[] = [];
	for (let t = Math.ceil(min / interval) * interval; t <= max; t += interval) thresholds.push(t);
	const polys = contours().size([w, h]).thresholds(thresholds)(grid);
	const features: GeoJSON.Feature[] = [];
	const toLL = ([x, y]: number[]) => [west + ((x - 0.5) / up) * step, south + ((y - 0.5) / up) * step];
	const onEdge = ([x, y]: number[]) => x <= 0.5 || y <= 0.5 || x >= w - 0.5 || y >= h - 0.5;
	for (const p of polys) {
		for (const poly of p.coordinates) {
			for (const ring of poly) {
				// Contour rings close along the grid boundary; split them there so only real
				// isobars are drawn.
				let seg: number[][] = [];
				const flush = () => {
					if (seg.length > 6) features.push({ type: 'Feature', properties: { hpa: p.value, major: p.value % 8 === 0 }, geometry: { type: 'LineString', coordinates: seg.map(toLL) } });
					seg = [];
				};
				for (const pt of ring) {
					if (onEdge(pt)) flush();
					else seg.push(pt);
				}
				flush();
			}
		}
	}
	return { type: 'FeatureCollection', features };
}

interface Particle {
	x: number;
	y: number;
	age: number;
}

/** True on phones and tablets, where we trade some detail for smoothness. */
export const isTouch = typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;

/**
 * Animated wind particles drawn on a canvas over the map. Particles live in screen space and
 * are respawned whenever the map moves. Screen→geographic conversion uses the map's bounds
 * (a straight Mercator inverse) rather than a MapLibre unproject per particle, which was by far
 * the most expensive thing on phones.
 */
export class WindParticles {
	private canvas: HTMLCanvasElement;
	private ctx: CanvasRenderingContext2D;
	private particles: Particle[] = [];
	private raf = 0;
	private u: Field | null = null;
	private v: Field | null = null;
	private ti = 0;
	private running = false;
	private paused = false;
	private colour = 'rgba(27,36,48,0.55)';
	private width = 0;
	private height = 0;
	private last = 0;
	private view = { west: 0, east: 1, yN: 0, yS: 1, exact: true };
	constructor(
		private container: HTMLElement,
		private unproject: (x: number, y: number) => { lng: number; lat: number },
		private bounds: () => { west: number; east: number; north: number; south: number; flat: boolean }
	) {
		this.canvas = document.createElement('canvas');
		this.canvas.className = 'wind-canvas';
		Object.assign(this.canvas.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
		container.appendChild(this.canvas);
		this.ctx = this.canvas.getContext('2d')!;
		this.resize();
		document.addEventListener('visibilitychange', () => {
			if (document.hidden) cancelAnimationFrame(this.raf);
			else if (this.running) this.loop();
		});
	}
	setColour(c: string) {
		this.colour = c;
	}
	setFields(u: Field | null, v: Field | null, ti: number) {
		this.u = u;
		this.v = v;
		this.ti = ti;
	}
	setTime(ti: number) {
		this.ti = ti;
	}
	/** Hide while the map is being dragged or zoomed; respawn when it settles. */
	pause() {
		this.paused = true;
		this.ctx.clearRect(0, 0, this.width, this.height);
	}
	resume() {
		this.paused = false;
		this.reset();
	}
	resize() {
		const r = this.container.getBoundingClientRect();
		this.width = r.width;
		this.height = r.height;
		// Thin trails don't need retina resolution; capping the ratio saves a lot of fill.
		const dpr = Math.min(window.devicePixelRatio || 1, isTouch ? 1 : 1.5);
		this.canvas.width = Math.round(r.width * dpr);
		this.canvas.height = Math.round(r.height * dpr);
		this.canvas.style.width = `${r.width}px`;
		this.canvas.style.height = `${r.height}px`;
		this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.reset();
	}
	private updateView() {
		const b = this.bounds();
		const R = 6378137;
		const my = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
		this.view = { west: b.west, east: b.east, yN: my(b.north), yS: my(b.south), exact: !b.flat };
	}
	private toLngLat(x: number, y: number): [number, number] {
		const v = this.view;
		if (v.exact) {
			const ll = this.unproject(x, y);
			return [ll.lng, ll.lat];
		}
		const lng = v.west + (x / this.width) * (v.east - v.west);
		const my = v.yN - (y / this.height) * (v.yN - v.yS);
		const lat = (2 * Math.atan(Math.exp(my / 6378137)) - Math.PI / 2) * (180 / Math.PI);
		return [lng, lat];
	}
	reset() {
		this.updateView();
		// Fewer particles on phones (and when the map is tilted, where we need exact unprojects).
		const density = isTouch ? 2200 : 900;
		const cap = this.view.exact ? 700 : isTouch ? 1200 : 3500;
		const n = Math.min(cap, Math.round((this.width * this.height) / density));
		this.particles = Array.from({ length: n }, () => ({ x: Math.random() * this.width, y: Math.random() * this.height, age: Math.floor(Math.random() * 80) }));
		this.ctx.clearRect(0, 0, this.width, this.height);
	}
	start() {
		if (this.running) return;
		this.running = true;
		this.loop();
	}
	private loop() {
		const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		// ~30 fps on phones is plenty for drifting particles and halves the work.
		const minGap = isTouch ? 32 : 0;
		const tick = (t: number) => {
			if (!this.running || document.hidden) return;
			if (!this.paused && t - this.last >= minGap) {
				this.last = t;
				this.step(reduced, isTouch ? 2 : 1);
			}
			this.raf = requestAnimationFrame(tick);
		};
		this.raf = requestAnimationFrame(tick);
	}
	stop() {
		this.running = false;
		cancelAnimationFrame(this.raf);
		this.ctx.clearRect(0, 0, this.width, this.height);
	}
	private step(reduced: boolean, speedScale: number) {
		const ctx = this.ctx;
		// Fade previous frame to leave short trails.
		ctx.globalCompositeOperation = 'destination-in';
		ctx.fillStyle = speedScale > 1 ? 'rgba(0,0,0,0.8)' : 'rgba(0,0,0,0.86)';
		ctx.fillRect(0, 0, this.width, this.height);
		ctx.globalCompositeOperation = 'source-over';
		if (!this.u || !this.v) return;
		ctx.strokeStyle = this.colour;
		ctx.lineWidth = isTouch ? 1.2 : 0.9;
		ctx.beginPath();
		const k = (reduced ? 0.01 : 0.045) * speedScale; // px per frame per km/h
		for (const p of this.particles) {
			const [lng, lat] = this.toLngLat(p.x, p.y);
			const u = this.u.sample(lng, lat, this.ti);
			const v = this.v.sample(lng, lat, this.ti);
			if (Number.isNaN(u) || Number.isNaN(v) || p.age > 90) {
				p.x = Math.random() * this.width;
				p.y = Math.random() * this.height;
				p.age = 0;
				continue;
			}
			const nx = p.x + u * k;
			const ny = p.y - v * k;
			ctx.moveTo(p.x, p.y);
			ctx.lineTo(nx, ny);
			p.x = nx;
			p.y = ny;
			p.age++;
		}
		ctx.stroke();
	}
	destroy() {
		this.stop();
		this.canvas.remove();
	}
}
