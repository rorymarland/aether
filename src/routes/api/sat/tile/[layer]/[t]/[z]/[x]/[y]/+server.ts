import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { SAT_LAYERS, SAT_STEP_MIN, satTile, type SatLayer } from '#lib/server/satellite.ts';

export const GET: RequestHandler = async ({ params }) => {
	const layer = params.layer as SatLayer;
	if (!(layer in SAT_LAYERS)) error(404, 'unknown satellite layer');
	const t = Number(params.t);
	const z = Number(params.z);
	const x = Number(params.x);
	const y = Number(String(params.y).replace(/\.png$/, ''));
	if (![t, z, x, y].every(Number.isInteger) || z < 0 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) error(400, 'bad tile');
	// Only whole image times within the last day, so the cache can't be filled with junk.
	if (t % (SAT_STEP_MIN * 60_000) !== 0 || t > Date.now() || t < Date.now() - 86_400_000) error(400, 'bad time');
	const buf = await satTile(layer, t, z, x, y);
	if (!buf) error(502, 'satellite tile unavailable');
	return new Response(new Uint8Array(buf), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400, immutable' } });
};
