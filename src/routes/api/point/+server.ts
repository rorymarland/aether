import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getPoint } from '#lib/server/point.ts';

export const GET: RequestHandler = async ({ url }) => {
	const lat = Number(url.searchParams.get('lat'));
	const lon = Number(url.searchParams.get('lon'));
	if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) error(400, 'lat and lon are required');
	const name = url.searchParams.get('name') ?? undefined;
	const saved = url.searchParams.get('saved') === '1';
	const f = await getPoint(lat, lon, { name, saved });
	return json(f, { headers: { 'Cache-Control': 'private, max-age=120' } });
};
