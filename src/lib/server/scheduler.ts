// Background jobs. Each job reschedules itself after it finishes, so a slow run can never
// overlap with the next one.
import { config } from './config.ts';
import { buildGrid, getGrid, gridMissing } from './grid.ts';
import { refreshRadar } from './radar/index.ts';
import { getPoint, getWarnings } from './point.ts';
import { pruneSatellite } from './satellite.ts';
import { BudgetError, runAs } from './http.ts';
import { budgetLeft } from './sources/openmeteo.ts';
import { collectObs, errorCount, log, migrateVerification, prune, recomputeSkill, runVerification, savedLocations, scorePending } from './verify.ts';

const MIN = 60_000;
let started = false;

function every(name: string, minutes: number, fn: () => Promise<unknown>, initialDelayMs = 0) {
	const run = async () => {
		try {
			// Scheduled work gives way to people using the app when the API allowance runs low.
			await runAs(name, 'background', fn);
		} catch (e) {
			if (e instanceof BudgetError) log(`${name}: ${e.message}`);
			else log(`${name} failed:`, (e as Error).stack ?? e);
		} finally {
			setTimeout(run, minutes * MIN).unref?.();
		}
	};
	setTimeout(run, initialDelayMs).unref?.();
}

export async function refreshSavedLocations() {
	for (const l of savedLocations()) {
		// Low on allowance: keep the forecasts we have rather than half-refreshing them.
		if (budgetLeft() < 200) {
			log('saved locations: refresh skipped, Open-Meteo budget low');
			return;
		}
		await getPoint(l.lat, l.lon, { name: l.name, saved: true, force: true });
	}
}

export function startScheduler() {
	if (started) return;
	started = true;
	log(`starting${config.mock ? ' in MOCK mode' : ''}; data dir ${config.dataDir}`);
	try {
		migrateVerification();
		recomputeSkill();
	} catch (e) {
		log('skill load failed', e);
	}

	// Observations first: verification needs stations, and the map wants them.
	every('observations', 20, async () => {
		await collectObs();
		scorePending();
	});
	every('warnings', 30, () => getWarnings());
	// Composites land every 15 min; poll every 3 so new frames appear promptly.
	if (config.radar.enabled) every('radar', 3, () => refreshRadar(), 3_000);
	// If there's no cached grid at all, build one straight away; otherwise wait a little.
	// A restart shouldn't cost a full grid rebuild: if the cached grid is complete and fresh,
	// wait until it's due.
	const cached = getGrid('temp');
	const due = cached && gridMissing(cached) === 0 ? cached.generatedAt + config.grid.refreshMinutes * MIN - Date.now() : 0;
	every('grid', config.grid.refreshMinutes, () => buildGrid(), Math.max(5_000, due));
	if (config.wide.enabled) {
		// After the UK grid, which matters more, and on its own cycle.
		const w = getGrid('temp', 'wide');
		const wdue = w && gridMissing(w) === 0 ? w.generatedAt + config.wide.refreshMinutes * MIN - Date.now() : 0;
		every('grid-wide', config.wide.refreshMinutes, () => buildGrid('wide'), Math.max(90_000, wdue));
	}
	every('saved locations', config.point.refreshMinutes, () => refreshSavedLocations(), 15_000);
	every('verification', config.verify.refreshMinutes, async () => {
		await runVerification();
		// New weights: re-blend saved locations straight away.
		await refreshSavedLocations();
	}, errorCount() > 0 ? 10 * MIN : 45_000);
	every('prune', 24 * 60, async () => prune(), 60 * MIN);
	every('satellite-prune', 60, () => pruneSatellite(), 10 * MIN);
}
