import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { radarFrame } from '#lib/server/radar/index.ts';

// One frame: row-wise delta-encoded bytes (gzip). Decoded: 0 = dry, 255 = no coverage,
// 1–254 = log-spaced 0.03–150 mm/h.
export const GET: RequestHandler = async ({ params, url }) => {
	// ?scale=2 returns a half-resolution frame (used on phones).
	const buf = radarFrame(Number(params.t), url.searchParams.get('scale') === '2' ? 2 : 1);
	if (!buf) error(404, 'frame not available');
	return new Response(new Uint8Array(buf), {
		headers: {
			'Content-Type': 'application/octet-stream',
			'Content-Encoding': 'gzip',
			'Cache-Control': 'private, max-age=3600, immutable'
		}
	});
};
