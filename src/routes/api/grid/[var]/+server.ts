import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { GRID_OUT, getGrid } from '#lib/server/grid.ts';
import type { GridVar } from '#lib/shared/types.ts';

export const GET: RequestHandler = async ({ params }) => {
	const v = params.var as GridVar;
	if (!GRID_OUT.includes(v)) error(404, 'unknown grid variable');
	const g = getGrid(v);
	if (!g) error(503, 'grid not built yet');
	return json(g, { headers: { 'Cache-Control': 'private, max-age=300' } });
};
