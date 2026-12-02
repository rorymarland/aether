import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db, kvGet } from '#lib/server/db.ts';
import { verificationStations } from '#lib/server/verify.ts';
import type { SkillRow } from '#lib/shared/types.ts';

export const GET: RequestHandler = async () => {
	const rows = kvGet<SkillRow[]>('skill:rows', true)?.value ?? [];
	const total = (db().prepare('SELECT COUNT(*) AS n, MIN(t) AS first FROM errors').get() as { n: number; first: number | null });
	const blend = kvGet<unknown[]>('skill:blend', true)?.value ?? [];
	return json({ rows, blend, samples: total.n, since: total.first, stations: verificationStations() });
};
