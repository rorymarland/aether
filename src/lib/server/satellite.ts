// Meteosat Third Generation imagery from EUMETSAT's public EUMETView WMS (no key, no fees),
// proxied as Web Mercator tiles and cached on disk so a looping animation costs EUMETSAT one
// request per tile. Images arrive about 20–30 minutes after the scan.
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.ts';
import { markSource } from './db.ts';
import { log } from './verify.ts';

const WMS = 'https://view.eumetsat.int/geoserver/ows';
export const SAT_LAYERS = {
	/** 10.5 µm infrared: works day and night; brighter is colder, i.e. higher cloud. */
	ir: { name: 'mtg_fd:ir105_hrfi', label: 'Infrared' },
	/** GeoColour: true colour by day, infrared-based by night. */
	colour: { name: 'mtg_fd:rgb_geocolour', label: 'Colour' }
} as const;
export type SatLayer = keyof typeof SAT_LAYERS;
export const SAT_STEP_MIN = 10;
const HISTORY_MIN = 180;
const MAX_ZOOM = 8;

const latest = new Map<SatLayer, { t: number; checked: number }>();

/** Latest image time for a layer, from the layer's own (small) capabilities document. */
export async function latestTime(layer: SatLayer): Promise<number | null> {
	const c = latest.get(layer);
	if (c && Date.now() - c.checked < 4 * 60_000) return c.t;
	const [ws, name] = SAT_LAYERS[layer].name.split(':');
	try {
		const res = await fetch(`https://view.eumetsat.int/geoserver/${ws}/${name}/ows?service=WMS&version=1.3.0&request=GetCapabilities`, {
			headers: { 'User-Agent': config.userAgent },
			signal: AbortSignal.timeout(20_000)
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const xml = await res.text();
		const m = xml.match(/<Dimension[^>]*name="time"[^>]*>([^<]+)<\/Dimension>/);
		const end = m?.[1].trim().split(',').pop()?.split('/')[1] ?? m?.[1].trim().split(',').pop();
		const t = end ? Date.parse(end) : NaN;
		if (!Number.isFinite(t)) throw new Error('no time dimension');
		latest.set(layer, { t, checked: Date.now() });
		markSource('satellite', 'Meteosat satellite (EUMETSAT)', true, undefined, `latest ${new Date(t).toISOString().slice(11, 16)} UTC`);
		return t;
	} catch (e) {
		markSource('satellite', 'Meteosat satellite (EUMETSAT)', false, (e as Error).message);
		// Fall back to a typical delay so the layer still works if capabilities are slow.
		const guess = Math.floor((Date.now() - 30 * 60_000) / (SAT_STEP_MIN * 60_000)) * SAT_STEP_MIN * 60_000;
		return c?.t ?? guess;
	}
}

export async function satMeta() {
	const out: Record<string, { latest: number; frames: number[] }> = {};
	for (const l of Object.keys(SAT_LAYERS) as SatLayer[]) {
		const t = await latestTime(l);
		if (!t) continue;
		const frames: number[] = [];
		for (let x = t - HISTORY_MIN * 60_000; x <= t; x += SAT_STEP_MIN * 60_000) frames.push(x);
		out[l] = { latest: t, frames };
	}
	return { available: Object.keys(out).length > 0, step: SAT_STEP_MIN, maxZoom: MAX_ZOOM, layers: out, attribution: 'Contains modified EUMETSAT Meteosat data' };
}

function mercBox(z: number, x: number, y: number): [number, number, number, number] {
	const size = (2 * Math.PI * 6378137) / 2 ** z;
	const o = Math.PI * 6378137;
	return [x * size - o, o - (y + 1) * size, (x + 1) * size - o, o - y * size];
}

const inflight = new Map<string, Promise<Buffer | null>>();
let active = 0;
const queue: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
	if (active >= 6) await new Promise<void>((r) => queue.push(r));
	active++;
	try {
		return await fn();
	} finally {
		active--;
		queue.shift()?.();
	}
}

export async function satTile(layer: SatLayer, t: number, z: number, x: number, y: number): Promise<Buffer | null> {
	if (z > MAX_ZOOM) return null;
	const stamp = new Date(t).toISOString().slice(0, 16).replace(/[-:]/g, '');
	const file = path.join(config.dataDir, 'sat', layer, stamp, String(z), String(x), `${y}.png`);
	const hit = await fs.readFile(file).catch(() => null);
	if (hit) return hit;
	const key = `${layer}/${stamp}/${z}/${x}/${y}`;
	let p = inflight.get(key);
	if (!p) {
		p = slot(async () => {
			const bbox = mercBox(z, x, y).map((v) => v.toFixed(2)).join(',');
			const url =
				`${WMS}?service=WMS&version=1.3.0&request=GetMap&layers=${encodeURIComponent(SAT_LAYERS[layer].name)}&styles=` +
				`&format=image/png&transparent=true&crs=EPSG:3857&bbox=${bbox}&width=256&height=256&time=${new Date(t).toISOString().slice(0, 19)}Z`;
			const res = await fetch(url, { headers: { 'User-Agent': config.userAgent }, signal: AbortSignal.timeout(30_000) });
			if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/')) return null;
			const b = Buffer.from(await res.arrayBuffer());
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, b);
			return b;
		})
			.catch(() => null)
			.finally(() => inflight.delete(key));
		inflight.set(key, p);
	}
	return p;
}

/** Delete cached frames older than the animation window. */
export async function pruneSatellite() {
	const root = path.join(config.dataDir, 'sat');
	const cutoff = Date.now() - (HISTORY_MIN + 120) * 60_000;
	let n = 0;
	for (const layer of await fs.readdir(root).catch(() => [] as string[]))
		for (const stamp of await fs.readdir(path.join(root, layer)).catch(() => [] as string[])) {
			const m = stamp.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})$/);
			if (!m) continue;
			if (Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) < cutoff) {
				await fs.rm(path.join(root, layer, stamp), { recursive: true, force: true });
				n++;
			}
		}
	if (n) log(`satellite: pruned ${n} old frames`);
}
