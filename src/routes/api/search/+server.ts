import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { geocode } from '#lib/server/sources/index.ts';

export const GET: RequestHandler = async ({ url }) => {
	const q = (url.searchParams.get('q') ?? '').trim();
	if (q.length < 2) return json([]);
	try {
		return json(await geocode(q));
	} catch {
		return json([]);
	}
};
