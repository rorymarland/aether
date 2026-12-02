import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db.ts';
import { savedLocations } from '#lib/server/verify.ts';
import { getPoint } from '#lib/server/point.ts';

const list = () => savedLocations().map((l) => ({ ...l, isHome: !!l.isHome }));

export const GET: RequestHandler = async () => json(list());

export const POST: RequestHandler = async ({ request }) => {
	const body = (await request.json()) as { name?: string; lat?: number; lon?: number; home?: boolean };
	const name = String(body.name ?? '').trim().slice(0, 80);
	const lat = Number(body.lat);
	const lon = Number(body.lon);
	if (!name || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) error(400, 'name, lat and lon are required');
	const d = db();
	if (body.home) d.prepare('UPDATE locations SET is_home = 0').run();
	const { next } = d.prepare('SELECT COALESCE(MAX(sort), -1) + 1 AS next FROM locations').get() as { next: number };
	const r = d
		.prepare('INSERT INTO locations (name, lat, lon, is_home, created, sort) VALUES (?, ?, ?, ?, ?, ?)')
		.run(name, lat, lon, body.home ? 1 : 0, Date.now(), next);
	// Warm the cache so the location is ready immediately.
	getPoint(lat, lon, { name, saved: true }).catch(() => {});
	return json({ id: Number(r.lastInsertRowid), locations: list() });
};

/** Rename, make home, or reorder. Body: { id, name?, home? } or { order: [ids...] }. */
export const PATCH: RequestHandler = async ({ request }) => {
	const body = (await request.json()) as { id?: number; name?: string; home?: boolean; order?: number[] };
	const d = db();
	if (Array.isArray(body.order)) {
		const set = d.prepare('UPDATE locations SET sort = ? WHERE id = ?');
		d.transaction(() => body.order!.forEach((id, i) => set.run(i, Number(id))))();
	} else {
		const id = Number(body.id);
		if (!Number.isFinite(id)) error(400, 'id required');
		if (body.name !== undefined) {
			const name = String(body.name).trim().slice(0, 80);
			if (!name) error(400, 'name cannot be empty');
			d.prepare('UPDATE locations SET name = ? WHERE id = ?').run(name, id);
		}
		if (body.home) {
			d.transaction(() => {
				d.prepare('UPDATE locations SET is_home = 0').run();
				d.prepare('UPDATE locations SET is_home = 1 WHERE id = ?').run(id);
			})();
		}
	}
	return json(list());
};

export const DELETE: RequestHandler = async ({ url }) => {
	const id = Number(url.searchParams.get('id'));
	if (!Number.isFinite(id)) error(400, 'id required');
	db().prepare('DELETE FROM locations WHERE id = ? AND is_home = 0').run(id);
	return json(list());
};
