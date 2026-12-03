import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db, sourceStatuses, dayKey } from '#lib/server/db.ts';
import { config } from '#lib/server/config.ts';
import { estimateGridCost, gridPoints } from '#lib/server/grid.ts';
import { openMeteoPausedUntil } from '#lib/server/http.ts';

export const GET: RequestHandler = async () => {
	const usage = db().prepare('SELECT provider, calls, weight FROM api_usage WHERE day = ?').all(dayKey());
	const counts = {
		observations: (db().prepare('SELECT COUNT(*) AS n FROM obs').get() as { n: number }).n,
		errors: (db().prepare('SELECT COUNT(*) AS n FROM errors').get() as { n: number }).n,
		pending: (db().prepare('SELECT COUNT(*) AS n FROM pending').get() as { n: number }).n,
		stations: (db().prepare('SELECT COUNT(*) AS n FROM stations').get() as { n: number }).n
	};
	return json({
		mock: config.mock,
		sources: sourceStatuses(),
		usage,
		openMeteoPausedUntil: openMeteoPausedUntil() || undefined,
		budget: { openMeteo: config.openMeteo.dailyBudget, metOfficeSpot: config.metoffice.spotDailyBudget },
		grid: { points: gridPoints().pts.length, step: config.grid.step, models: config.grid.models, estimatedCost: Math.round(estimateGridCost()) },
		wide: config.wide.enabled ? { points: gridPoints('wide').pts.length, step: config.wide.step, models: config.wide.models, estimatedCost: Math.round(estimateGridCost('wide')) } : null,
		models: config.point.models,
		ensembles: config.point.ensembles,
		keys: { metOfficeSpot: !!config.metoffice.spotKey, metOfficeObs: !!config.metoffice.obsKey, openMeteo: !!config.openMeteo.apiKey },
		counts
	});
};
