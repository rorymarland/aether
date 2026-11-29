// Map rendering helpers: the colour field raster, wind particles and isobars.
import { contours } from 'd3-contour';
import type { Field } from '../grid.ts';
import { colourAt, type Scale } from '../scales.ts';

const R = 6378137;
const mercY = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const invMercY = (y: number) => (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * (180 / Math.PI);

/**
 * Render one time slice into a PNG data URL. Rows are laid out in Web Mercator space, because
 * MapLibre stretches image sources linearly between their corner coordinates in Mercator; a
 * plain lat/lon image would drift by tens of kilometres across the UK.
 */
export function renderField(field: Field, ti: number, stops: Scale['stops'], width = 560): { url: string; coords: [[number, number], [number, number], [number, number], [number, number]] } {
	const { west, east, south, north } = field.meta;
	const yS = mercY(south);
	const yN = mercY(north);
	const xSpan = ((east - west) * Math.PI * R) / 180;
	const height = Math.round((width * (yN - yS)) / xSpan);
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext('2d')!;
	const img = ctx.createImageData(width, height);
	// Precompute a colour lookup so the per-pixel loop is cheap.
	const lo = stops[0][0];
	const hi = stops[stops.length - 1][0];
	const N = 4096;
	const lut = new Uint8ClampedArray(N * 4);
	for (let i = 0; i < N; i++) {
		const c = colourAt(stops, lo + ((hi - lo) * i) / (N - 1));
		lut.set([c[0], c[1], c[2], c[3]], i * 4);
	}
	for (let py = 0; py < height; py++) {
		const lat = invMercY(yN - ((py + 0.5) / height) * (yN - yS));
		for (let px = 0; px < width; px++) {
			const lon = west + ((px + 0.5) / width) * (east - west);
			const v = field.sample(lon, lat, ti);
			const o = (py * width + px) * 4;
			if (Number.isNaN(v)) continue;
			const k = Math.max(0, Math.min(N - 1, Math.round(((v - lo) / (hi - lo)) * (N - 1))));
			img.data[o] = lut[k * 4];
			img.data[o + 1] = lut[k * 4 + 1];
			img.data[o + 2] = lut[k * 4 + 2];
			img.data[o + 3] = v < lo ? lut[3] : lut[k * 4 + 3];
		}
	}
	ctx.putImageData(img, 0, 0);
	return {
		url: canvas.toDataURL('image/png'),
		coords: [
			[west, north],
			[east, north],
			[east, south],
			[west, south]
		]
	};
}

/** Isobars as GeoJSON lines, every `interval` hPa, from a bilinearly upsampled pressure slice. */
export function isobars(field: Field, ti: number, interval = 4): GeoJSON.FeatureCollection {
	const { nx, ny, west, south, step } = field.meta;
	const up = 4;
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

/**
 * Animated wind particles drawn on a canvas over the map. Particles live in screen space and
 * are respawned whenever the map moves, which keeps the maths cheap and the motion smooth.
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
	private colour = 'rgba(27,36,48,0.55)';
	constructor(
		private container: HTMLElement,
		private unproject: (x: number, y: number) => { lng: number; lat: number }
	) {
		this.canvas = document.createElement('canvas');
		this.canvas.className = 'wind-canvas';
		Object.assign(this.canvas.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
		container.appendChild(this.canvas);
		this.ctx = this.canvas.getContext('2d')!;
		this.resize();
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
	resize() {
		const r = this.container.getBoundingClientRect();
		const dpr = window.devicePixelRatio || 1;
		this.canvas.width = r.width * dpr;
		this.canvas.height = r.height * dpr;
		this.canvas.style.width = `${r.width}px`;
		this.canvas.style.height = `${r.height}px`;
		this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.reset();
	}
	reset() {
		const r = this.container.getBoundingClientRect();
		const n = Math.min(3500, Math.round((r.width * r.height) / 900));
		this.particles = Array.from({ length: n }, () => ({ x: Math.random() * r.width, y: Math.random() * r.height, age: Math.floor(Math.random() * 80) }));
		this.ctx.clearRect(0, 0, r.width, r.height);
	}
	start() {
		if (this.running) return;
		this.running = true;
		const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		const tick = () => {
			if (!this.running) return;
			this.step(reduced);
			this.raf = requestAnimationFrame(tick);
		};
		tick();
	}
	stop() {
		this.running = false;
		cancelAnimationFrame(this.raf);
		const r = this.container.getBoundingClientRect();
		this.ctx.clearRect(0, 0, r.width, r.height);
	}
	private step(reduced: boolean) {
		const r = this.container.getBoundingClientRect();
		const ctx = this.ctx;
		// Fade previous frame to leave short trails.
		ctx.globalCompositeOperation = 'destination-in';
		ctx.fillStyle = 'rgba(0,0,0,0.86)';
		ctx.fillRect(0, 0, r.width, r.height);
		ctx.globalCompositeOperation = 'source-over';
		if (!this.u || !this.v) return;
		ctx.strokeStyle = this.colour;
		ctx.lineWidth = 0.9;
		ctx.beginPath();
		const k = reduced ? 0.01 : 0.045; // px per frame per km/h
		for (const p of this.particles) {
			const ll = this.unproject(p.x, p.y);
			const u = this.u.sample(ll.lng, ll.lat, this.ti);
			const v = this.v.sample(ll.lng, ll.lat, this.ti);
			if (Number.isNaN(u) || Number.isNaN(v) || p.age > 90) {
				p.x = Math.random() * r.width;
				p.y = Math.random() * r.height;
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
