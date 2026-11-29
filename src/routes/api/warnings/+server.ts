import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getWarnings } from '#lib/server/point.ts';

export const GET: RequestHandler = async () => json(await getWarnings());
