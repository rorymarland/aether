import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { radarFrame } from '#lib/server/radar/index.ts';

// One frame: row-wise delta-encoded bytes (gzip). Decoded: 0 = dry, 255 = no coverage,
// 1–254 = log-spaced 0.03–150 mm/h.
export const GET: RequestHandler = async ({ params }) => {
	const buf = radarFrame(Number(params.t));
	if (!buf) error(404, 'frame not available');
	return new Response(new Uint8Array(buf), {
		headers: {
			'Content-Type': 'application/octet-stream',
			'Content-Encoding': 'gzip',
			'Cache-Control': 'private, max-age=3600, immutable'
		}
	});
};
