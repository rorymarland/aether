import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { kvGet } from '#lib/server/db.ts';
import { verificationStations } from '#lib/server/verify.ts';
import type { Observation } from '#lib/shared/types.ts';

export const GET: RequestHandler = async () => {
	const obs = kvGet<Observation[]>('obs:latest', true)?.value ?? [];
	const verified = new Set(verificationStations().map((s) => s.id));
	return json(obs.map((o) => ({ ...o, verified: verified.has(o.station) })));
};
