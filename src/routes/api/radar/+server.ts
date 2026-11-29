import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { config } from '#lib/server/config.ts';
import { kvGet, kvSet, markSource } from '#lib/server/db.ts';
import { fetchJson } from '#lib/server/http.ts';

interface RV {
	host: string;
	radar: { past: { time: number; path: string }[]; nowcast?: { time: number; path: string }[] };
}

// RainViewer radar mosaic metadata. Free for personal use (max zoom 7, past frames only, since
// January 2026). Tiles are fetched by the browser directly from RainViewer's CDN.
export const GET: RequestHandler = async () => {
	if (!config.radar.enabled) return json(null);
	const c = kvGet<RV>('radar');
	if (c) return json(c.value);
	try {
		const r = await fetchJson<RV>(config.radar.url, { provider: 'rainviewer', timeoutMs: 10000, retries: 0 });
		kvSet('radar', r, 5 * 60_000);
		markSource('radar', 'RainViewer radar', true, undefined, `${r.radar.past.length} frames`);
		return json(r);
	} catch (e) {
		markSource('radar', 'RainViewer radar', false, (e as Error).message);
		return json(null);
	}
};
