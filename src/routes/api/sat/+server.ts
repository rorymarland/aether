import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { satMeta } from '#lib/server/satellite.ts';

export const GET: RequestHandler = async () => json(await satMeta(), { headers: { 'Cache-Control': 'private, max-age=120' } });
