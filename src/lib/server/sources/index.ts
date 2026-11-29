// Facade over all sources so the rest of the server doesn't care whether we're in mock mode.
import { config } from '../config.ts';
import { markSource } from '../db.ts';
import type { Observation, Series, VarKey, Warning } from '#lib/shared/types.ts';
import * as om from './openmeteo.ts';
import * as metno from './metno.ts';
import * as mo from './metoffice.ts';
import * as metar from './metar.ts';
import * as mock from './mock.ts';
import { ensembleInfo } from '#lib/shared/models.ts';

const M = config.mock;

function mockOk(id: string, label: string, note?: string) {
	markSource(id, label, true, undefined, note ? `${note} (mock)` : 'mock data');
}

export async function deterministic(lats: number[], lons: number[], models: string[], vars: VarKey[], days: number): Promise<Series[][]> {
	if (M) {
		mockOk('open-meteo', 'Open-Meteo models', `${models.length} models`);
		return mock.mockDeterministic(lats, lons, models, vars, days);
	}
	return om.fetchDeterministic(lats, lons, models, vars, days);
}

export async function grid(points: { lat: number; lon: number }[], models: string[], vars: VarKey[], hours: number): Promise<Series[][]> {
	if (M) return mock.mockDeterministic(points.map((p) => p.lat), points.map((p) => p.lon), models, vars, Math.ceil(hours / 24) + 1);
	return om.fetchGrid(points, models, vars, hours);
}

export async function ensemble(lat: number, lon: number, model: string, vars: VarKey[], days: number, members: number): Promise<Series[]> {
	if (M) {
		mockOk(`ens:${model}`, `${ensembleInfo(model).label} ensemble`);
		return mock.mockEnsemble(lat, lon, model, vars, days);
	}
	return om.fetchEnsemble(lat, lon, model, vars, days, members);
}

export async function previousRuns(lat: number, lon: number, models: string[], vars: VarKey[], pastDays: number) {
	if (M) {
		mockOk('open-meteo-previous', 'Open-Meteo previous runs');
		return mock.mockPreviousRuns(lat, lon, models, vars, pastDays);
	}
	return om.fetchPreviousRuns(lat, lon, models, vars, pastDays);
}

export async function metNo(lat: number, lon: number): Promise<Series[]> {
	if (M) {
		mockOk('met-norway', 'MET Norway Locationforecast');
		return mock.mockMetNo(lat, lon);
	}
	return metno.fetchMetNo(lat, lon);
}

export function spotEnabled() {
	return M || mo.spotAvailable();
}

export async function metOfficeSpot(lat: number, lon: number): Promise<Series[]> {
	if (M) {
		mockOk('met-office-spot', 'Met Office Global Spot');
		return mock.mockSpot(lat, lon);
	}
	return mo.fetchSpot(lat, lon);
}

export async function metarBbox(s: number, w: number, n: number, e: number, hours = 2): Promise<Observation[]> {
	if (M) {
		mockOk('metar', 'METAR observations (NOAA AWC)');
		return mock.mockMetar(s, w, n, e, hours);
	}
	return metar.fetchMetarBbox(s, w, n, e, hours);
}

export async function metarHistory(ids: string[], hours: number): Promise<Observation[]> {
	if (M) return mock.mockMetarHistory(ids, hours);
	return metar.fetchMetarHistory(ids, hours);
}

export async function warnings(): Promise<Warning[]> {
	if (M) {
		mockOk('met-office-warnings', 'Met Office warnings');
		return mock.mockWarnings();
	}
	return mo.fetchWarnings();
}

export async function geocode(q: string) {
	if (M) {
		const places = [
			{ name: 'Edinburgh', lat: 55.9533, lon: -3.1883, admin: 'Scotland', country: 'United Kingdom' },
			{ name: 'Glasgow', lat: 55.8642, lon: -4.2518, admin: 'Scotland', country: 'United Kingdom' },
			{ name: 'Aviemore', lat: 57.1957, lon: -3.825, admin: 'Scotland', country: 'United Kingdom' },
			{ name: 'Fort William', lat: 56.8198, lon: -5.1052, admin: 'Scotland', country: 'United Kingdom' },
			{ name: 'Keswick', lat: 54.6013, lon: -3.1347, admin: 'England', country: 'United Kingdom' },
			{ name: 'London', lat: 51.5072, lon: -0.1276, admin: 'England', country: 'United Kingdom' }
		];
		return places.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));
	}
	return om.geocode(q);
}
