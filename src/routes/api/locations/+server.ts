import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db.ts';
import { savedLocations } from '#lib/server/verify.ts';
import { getPoint } from '#lib/server/point.ts';

export const GET: RequestHandler = async () => json(savedLocations().map((l) => ({ ...l, isHome: !!l.isHome })));

export const POST: RequestHandler = async ({ request }) => {
	const body = (await request.json()) as { name?: string; lat?: number; lon?: number; home?: boolean };
	const name = String(body.name ?? '').trim().slice(0, 80);
	const lat = Number(body.lat);
	const lon = Number(body.lon);
	if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) error(400, 'name, lat and lon are required');
	const d = db();
	if (body.home) d.prepare('UPDATE locations SET is_home = 0').run();
	const r = d.prepare('INSERT INTO locations (name, lat, lon, is_home, created) VALUES (?, ?, ?, ?, ?)').run(name, lat, lon, body.home ? 1 : 0, Date.now());
	// Warm the cache so the location is ready immediately.
	getPoint(lat, lon, { name, saved: true }).catch(() => {});
	return json({ id: Number(r.lastInsertRowid) });
};

export const DELETE: RequestHandler = async ({ url }) => {
	const id = Number(url.searchParams.get('id'));
	if (!Number.isFinite(id)) error(400, 'id required');
	db().prepare('DELETE FROM locations WHERE id = ? AND is_home = 0').run(id);
	return json({ ok: true });
};
