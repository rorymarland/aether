import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getMarine } from '#lib/server/marine.ts';

export const GET: RequestHandler = async ({ url }) => {
	const lat = Number(url.searchParams.get('lat'));
	const lon = Number(url.searchParams.get('lon'));
	if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) error(400, 'lat and lon required');
	return json(await getMarine(lat, lon), { headers: { 'Cache-Control': 'private, max-age=300' } });
};
