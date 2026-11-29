import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { radarMeta } from '#lib/server/radar/index.ts';

// Timeline of radar frames: observed (Met Office 1 km), motion-interpolated, and nowcast.
export const GET: RequestHandler = async () => json(radarMeta(), { headers: { 'Cache-Control': 'no-cache' } });
