import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { radarPoint } from '#lib/server/radar/index.ts';

export const GET: RequestHandler = async ({ url }) => {
	const lat = Number(url.searchParams.get('lat'));
	const lon = Number(url.searchParams.get('lon'));
	if (!Number.isFinite(lat) || !Number.isFinite(lon)) error(400, 'lat and lon are required');
	return json(radarPoint(lat, lon), { headers: { 'Cache-Control': 'no-cache' } });
};
