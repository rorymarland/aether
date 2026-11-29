import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db.ts';

export const GET: RequestHandler = async () => {
	db().prepare('SELECT 1').get();
	return json({ ok: true });
};
