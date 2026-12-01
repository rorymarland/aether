// Radar orchestration: keep the last couple of hours of Met Office composites, estimate motion,
// and build a single 5-minute timeline of display frames: observed, motion-interpolated
// between observations, and nowcast out to +2 h.
import zlib from 'node:zlib';
import { config } from '../config.ts';
import { markSource } from '../db.ts';
import { log } from '../verify.ts';
import { fetchFrame } from './source.ts';
import { blockMatch, blur, buildMotion, interpolate, makeExtrapolator, pointNowcast, sample, type Field, type MotionField, type PointNowcast } from './nowcast.ts';
import { lonLatToGrid, makeDisplayGrid, quantise, type DisplayGrid } from './grid.ts';

const MIN = 60_000;

export type FrameKind = 'obs' | 'interp' | 'nowcast';
export interface FrameMeta {
	t: number;
	kind: FrameKind;
	/** Minutes after the latest observation (nowcast frames). */
	lead?: number;
}
interface Frame extends FrameMeta {
	gz: Buffer;
	/** Half-resolution version for phones, built on first request. */
	gzHalf?: Buffer;
}

interface State {
	obs: Map<number, Field>;
	motion: MotionField | null;
	frames: Frame[];
	latest: number | null;
	built: number | null;
	speedKmh: number | null;
	directionFrom: number | null;
}

const state: State = { obs: new Map(), motion: null, frames: [], latest: null, built: null, speedKmh: null, directionFrom: null };
let display: DisplayGrid | null = null;
let running: Promise<void> | null = null;

const yieldLoop = () => new Promise((r) => setImmediate(r));

function grid(): DisplayGrid {
	if (!display) {
		const [w, s, e, n] = config.radar.bbox;
		const t0 = Date.now();
		display = makeDisplayGrid(w, s, e, n, config.radar.kmPerPixel);
		log(`radar: display grid ${display.width}×${display.height} in ${Date.now() - t0} ms`);
	}
	return display;
}

/**
 * Quantise, then delta-encode along each row (the PNG "Sub" filter) before gzip. Rain fields
 * are spatially smooth, so the differences are mostly small and compress far better.
 */
function deltaGzip(q: Uint8Array, w: number): Buffer {
	const d = new Uint8Array(q.length);
	for (let i = 0; i < q.length; i++) d[i] = i % w === 0 ? q[i] : (q[i] - q[i - 1]) & 255;
	return zlib.gzipSync(d, { level: 7 });
}

function encode(values: Float32Array): Buffer {
	const q = new Uint8Array(values.length);
	for (let i = 0; i < values.length; i++) q[i] = quantise(values[i]);
	return deltaGzip(q, grid().width);
}

/**
 * Half-resolution frame: each 2×2 block keeps its heaviest rain (so cores don't wash out);
 * a block is "no coverage" only if all four cells are.
 */
function halve(gz: Buffer): Buffer {
	const g = grid();
	const d = zlib.gunzipSync(gz);
	const q = new Uint8Array(d.length);
	for (let i = 0; i < d.length; i++) q[i] = i % g.width === 0 ? d[i] : (d[i] + q[i - 1]) & 255;
	const w2 = Math.floor(g.width / 2);
	const h2 = Math.floor(g.height / 2);
	const out = new Uint8Array(w2 * h2);
	for (let y = 0; y < h2; y++)
		for (let x = 0; x < w2; x++) {
			let best = -1;
			let nodata = 0;
			for (let j = 0; j < 2; j++)
				for (let i = 0; i < 2; i++) {
					const v = q[(2 * y + j) * g.width + 2 * x + i];
					if (v === 255) nodata++;
					else if (v > best) best = v;
				}
			out[y * w2 + x] = nodata === 4 ? 255 : best;
		}
	return deltaGzip(out, w2);
}

/** Slots (unix ms) we'd like to hold: the history window ending at the newest published one. */
function wantedSlots(latest: number): number[] {
	const c = config.radar.cadence * MIN;
	const n = Math.floor(config.radar.historyMinutes / config.radar.cadence) + 1;
	return Array.from({ length: n }, (_, i) => latest - (n - 1 - i) * c);
}

async function findLatest(): Promise<number | null> {
	const c = config.radar.cadence * MIN;
	const newest = Math.floor(Date.now() / c) * c;
	// Composites appear ~10–20 minutes after validity; look back up to two hours.
	for (let t = newest; t > newest - 2 * 60 * MIN; t -= c) {
		if (state.obs.has(t)) return t;
		const f = await fetchFrame(t);
		if (f) {
			state.obs.set(t, f);
			return t;
		}
	}
	return null;
}

export async function refreshRadar(): Promise<void> {
	if (!config.radar.enabled) return;
	if (running) return running;
	running = (async () => {
		const latest = await findLatest();
		if (latest === null) {
			markSource('radar', 'Met Office radar (1 km)', false, 'no recent composites found');
			return;
		}
		const slots = wantedSlots(latest);
		for (const t of slots) {
			if (state.obs.has(t)) continue;
			try {
				const f = await fetchFrame(t);
				if (f) state.obs.set(t, f);
			} catch (e) {
				log('radar fetch failed', t, (e as Error).message);
			}
		}
		for (const t of [...state.obs.keys()]) if (!slots.includes(t)) state.obs.delete(t);
		if (state.latest === latest && state.frames.length) return;
		await build(latest);
	})()
		.catch((e) => {
			markSource('radar', 'Met Office radar (1 km)', false, (e as Error).message);
			log('radar build failed', (e as Error).stack ?? e);
		})
		.finally(() => (running = null));
	return running;
}

async function build(latest: number) {
	const t0 = Date.now();
	const g = grid();
	const times = [...state.obs.keys()].sort((a, b) => a - b);
	// Motion from the most recent pairs (newest first; buildMotion weights them that way).
	const pairs: ReturnType<typeof blockMatch>[] = [];
	for (let i = times.length - 1; i > 0 && pairs.length < 3; i--) {
		const a = times[i - 1];
		const b = times[i];
		pairs.push(blockMatch(state.obs.get(a)!, state.obs.get(b)!, (b - a) / MIN));
		await yieldLoop();
	}
	if (pairs.length === 0) {
		markSource('radar', 'Met Office radar (1 km)', false, 'need at least two composites for motion');
		return;
	}
	const motion = buildMotion(pairs);
	state.motion = motion;
	// Domain-median motion, for display (cells are 1 km, motion in km/min).
	state.speedKmh = Math.round(Math.hypot(motion.medianU, motion.medianV) * 60);
	state.directionFrom = Math.round((Math.atan2(-motion.medianU, motion.medianV) * 180) / Math.PI + 360) % 360;

	const frames: Frame[] = [];
	const step = 5;
	// Observed + interpolated history.
	for (let i = 0; i < times.length; i++) {
		const t = times[i];
		const f = state.obs.get(t)!;
		const vals = new Float32Array(g.col.length);
		for (let k = 0; k < vals.length; k++) vals[k] = sample(f, g.col[k], g.row[k]);
		frames.push({ t, kind: 'obs', gz: encode(vals) });
		await yieldLoop();
		const next = times[i + 1];
		if (next === undefined) break;
		const dt = (next - t) / MIN;
		for (let m = step; m < dt; m += step) {
			const v = interpolate(f, state.obs.get(next)!, motion, g.col, g.row, m / dt, dt);
			frames.push({ t: t + m * MIN, kind: 'interp', gz: encode(v) });
			await yieldLoop();
		}
	}
	// Nowcast: progressively smoother sources as lead time grows.
	const latestField = state.obs.get(latest)!;
	const sources = [
		{ field: latestField, untilLead: 30 },
		{ field: blur(latestField, 2), untilLead: 70 },
		{ field: blur(latestField, 4), untilLead: Infinity }
	];
	const leads: number[] = [];
	for (let l = step; l <= config.radar.nowcastMinutes; l += step) leads.push(l);
	const ex = makeExtrapolator(motion, g.col, g.row, step);
	for (const lead of leads) {
		const src = (sources.find((s) => lead <= s.untilLead) ?? sources[sources.length - 1]).field;
		frames.push({ t: latest + lead * MIN, kind: 'nowcast', lead, gz: encode(ex.to(lead, src)) });
		await yieldLoop();
	}
	state.frames = frames;
	state.latest = latest;
	state.built = Date.now();
	const kb = Math.round(frames.reduce((a, f) => a + f.gz.length, 0) / 1024);
	markSource(
		'radar',
		'Met Office radar (1 km)',
		true,
		undefined,
		`${times.length} composites, ${frames.length} frames, motion ${state.speedKmh} km/h from ${state.directionFrom}°`
	);
	log(`radar: built ${frames.length} frames (${kb} KB) from ${times.length} composites, ${motion.valid} motion vectors, ${Date.now() - t0} ms`);
}

export function radarMeta() {
	const g = display;
	return {
		available: state.frames.length > 0,
		latestObservation: state.latest,
		built: state.built,
		motion: state.speedKmh === null ? null : { speedKmh: state.speedKmh, directionFrom: state.directionFrom },
		grid: g ? { west: g.west, east: g.east, south: g.south, north: g.north, width: g.width, height: g.height } : null,
		frames: state.frames.map(({ t, kind, lead }) => ({ t, kind, lead }))
	};
}

export function radarFrame(t: number, scale = 1): Buffer | null {
	const f = state.frames.find((x) => x.t === t);
	if (!f) return null;
	if (scale === 2) return (f.gzHalf ??= halve(f.gz));
	return f.gz;
}

export interface PointRadar {
	latestObservation: number;
	observed: { t: number; rate: number | null }[];
	nowcast: (PointNowcast & { t: number })[];
	motion: { speedKmh: number | null; directionFrom: number | null };
	coverage: boolean;
}

/** Rain history and probabilistic nowcast for one point. */
export function radarPoint(lat: number, lon: number): PointRadar | null {
	if (!state.motion || state.latest === null) return null;
	const latest = state.obs.get(state.latest);
	if (!latest) return null;
	const [x, y] = lonLatToGrid(lon, lat);
	const observed = [...state.obs.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([t, f]) => {
			const v = sample(f, x, y);
			return { t, rate: Number.isNaN(v) ? null : Math.round(v * 100) / 100 };
		});
	const leads: number[] = [];
	for (let l = 0; l <= config.radar.nowcastMinutes; l += 5) leads.push(l);
	const nowcast = pointNowcast(latest, state.motion, x, y, leads).map((p) => ({
		...p,
		t: state.latest! + p.lead * MIN,
		p: Math.round(p.p * 100) / 100,
		pHeavy: Math.round(p.pHeavy * 100) / 100,
		p50: Math.round(p.p50 * 100) / 100,
		p90: Math.round(p.p90 * 100) / 100,
		mean: Math.round(p.mean * 100) / 100,
		unknown: Math.round(p.unknown * 100) / 100
	}));
	return {
		latestObservation: state.latest,
		observed,
		nowcast,
		motion: { speedKmh: state.speedKmh, directionFrom: state.directionFrom },
		coverage: !Number.isNaN(sample(latest, x, y))
	};
}
