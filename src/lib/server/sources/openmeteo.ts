// Open-Meteo: the backbone. One API that exposes ~20 national weather services' raw models
// individually, their ensembles, and an archive of previous model runs (used for verification).
// Docs: https://open-meteo.com/en/docs  · Data licence: CC BY 4.0, attribution required.
import { config } from '../config.ts';
import { fetchJson, HttpError, openMeteoPausedUntil, openMeteoRoom, qs } from '../http.ts';
import { markSource, usageToday } from '../db.ts';
import type { Series, VarKey } from '#lib/shared/types.ts';
import { ensembleInfo } from '#lib/shared/models.ts';

export const OM_VARS: Partial<Record<VarKey, string>> = {
	temp: 'temperature_2m',
	apparent: 'apparent_temperature',
	dewpoint: 'dew_point_2m',
	rh: 'relative_humidity_2m',
	precip: 'precipitation',
	snow: 'snowfall',
	cloud: 'cloud_cover',
	cloudLow: 'cloud_cover_low',
	cloudMid: 'cloud_cover_mid',
	cloudHigh: 'cloud_cover_high',
	pressure: 'pressure_msl',
	windSpeed: 'wind_speed_10m',
	windDir: 'wind_direction_10m',
	gust: 'wind_gusts_10m',
	visibility: 'visibility',
	cape: 'cape',
	radiation: 'shortwave_radiation',
	code: 'weather_code'
};

export const ENS_VARS: VarKey[] = ['temp', 'precip', 'windSpeed', 'gust', 'cloud', 'dewpoint'];
export const GRID_VARS: VarKey[] = ['temp', 'precip', 'windSpeed', 'windDir', 'gust', 'cloud', 'pressure'];

/** Variables we can verify against METAR observations. */
export const VERIFY_VARS: VarKey[] = ['temp', 'dewpoint', 'windSpeed', 'gust', 'pressure', 'cloud', 'precip'];
/** What we fetch to score them. Airfield ceilometers can't see high cloud, so "cloud" is scored
 *  as the larger of low and mid cloud rather than total cover. */
export const VERIFY_FETCH: VarKey[] = ['temp', 'dewpoint', 'windSpeed', 'gust', 'pressure', 'cloudLow', 'cloudMid', 'precip'];

/** Model ids that Open-Meteo rejected (unknown model). Skipped until restart. */
const rejected = new Set<string>();
/** Models the Previous Runs archive doesn't carry. */
const previousRejected = new Set<string>();

function weightFor(nLoc: number, nVars: number, nModels: number, days: number): number {
	// Open-Meteo counts requests with >10 variables or >14 days as multiple calls, and each
	// location separately. We estimate conservatively so the budget guard errs on the safe side.
	return nLoc * Math.max(1, (nVars * nModels) / 10) * Math.max(1, days / 14);
}

/** Room left today for scheduled work (which stops at 80% of the budget). */
export function budgetLeft(): number {
	return openMeteoPausedUntil() ? 0 : openMeteoRoom('background');
}

type OMResponse = {
	latitude: number;
	longitude: number;
	elevation?: number;
	hourly?: Record<string, (number | null)[]> & { time: number[] };
	error?: boolean;
	reason?: string;
};

/** Pick a variable column for a model out of a (possibly multi-model) response. */
export function column(hourly: Record<string, unknown>, omVar: string, model: string, multi: boolean): (number | null)[] | undefined {
	const suffixed = hourly[`${omVar}_${model}`];
	if (Array.isArray(suffixed)) return suffixed as (number | null)[];
	if (!multi) {
		const plain = hourly[omVar];
		if (Array.isArray(plain)) return plain as (number | null)[];
	}
	return undefined;
}

function allNull(a: (number | null)[] | undefined) {
	return !a || a.every((v) => v === null || v === undefined);
}

/** Convert one Open-Meteo location response into per-model Series. */
export function parseDeterministic(resp: OMResponse, models: string[], vars: VarKey[]): Series[] {
	const hourly = resp.hourly;
	if (!hourly) return [];
	const times = hourly.time.map((s) => s * 1000);
	const multi = models.length > 1;
	const out: Series[] = [];
	for (const model of models) {
		const values: Series['values'] = {};
		let any = false;
		for (const v of vars) {
			const om = OM_VARS[v];
			if (!om) continue;
			const col = column(hourly, om, model, multi);
			if (col && !allNull(col)) {
				values[v] = col.map((x) => (x === null || x === undefined ? null : Number(x)));
				any = true;
			}
		}
		// Models outside their domain return all-null columns; drop them.
		if (any) out.push({ source: 'open-meteo', model, kind: 'det', times, values });
	}
	return out;
}

/** Parse an ensemble response for a single ensemble model. Members are keyed `var_memberNN`. */
export function parseEnsemble(resp: OMResponse, model: string, vars: VarKey[]): Series[] {
	const hourly = resp.hourly;
	if (!hourly) return [];
	const times = hourly.time.map((s) => s * 1000);
	const members = new Map<number, Series>();
	const get = (m: number) => {
		let s = members.get(m);
		if (!s) {
			s = { source: 'open-meteo', model, kind: 'ens', member: m, times, values: {} };
			members.set(m, s);
		}
		return s;
	};
	for (const v of vars) {
		const om = OM_VARS[v];
		if (!om) continue;
		for (const [key, col] of Object.entries(hourly)) {
			if (!Array.isArray(col) || allNull(col as (number | null)[])) continue;
			// Accept "temperature_2m" (control), "temperature_2m_member07" and the same with a
			// trailing "_<model>" suffix, which Open-Meteo adds in multi-model requests.
			const re = new RegExp(`^${om}(?:_member(\\d+))?(?:_${model})?$`);
			const m = key.match(re);
			if (!m) continue;
			const member = m[1] ? Number(m[1]) : 0;
			get(member).values[v] = (col as (number | null)[]).map((x) => (x === null ? null : Number(x)));
		}
	}
	return [...members.values()].sort((a, b) => (a.member ?? 0) - (b.member ?? 0));
}

function withKey(params: Record<string, string | number | boolean | undefined>) {
	if (config.openMeteo.apiKey) params.apikey = config.openMeteo.apiKey;
	return params;
}

async function requestDet(lats: number[], lons: number[], models: string[], vars: VarKey[], days: number, pastDays = 0): Promise<OMResponse[]> {
	const hourly = vars.map((v) => OM_VARS[v]).filter(Boolean).join(',');
	const url =
		config.openMeteo.forecastUrl +
		'?' +
		qs(
			withKey({
				latitude: lats.map((x) => x.toFixed(4)).join(','),
				longitude: lons.map((x) => x.toFixed(4)).join(','),
				hourly,
				models: models.join(','),
				forecast_days: days,
				past_days: pastDays || undefined,
				timeformat: 'unixtime',
				timezone: 'GMT',
				cell_selection: 'land'
			})
		);
	const json = await fetchJson<OMResponse | OMResponse[]>(url, {
		provider: 'open-meteo',
		weight: weightFor(lats.length, vars.length, models.length, days + pastDays),
		timeoutMs: 30000
	});
	return Array.isArray(json) ? json : [json];
}

/**
 * Fetch deterministic forecasts for many models at one or more locations. Models are requested
 * in groups; if a group is rejected (e.g. a model id Open-Meteo has retired) each model in the
 * group is retried alone and the bad one is skipped from then on.
 */
export async function fetchDeterministic(
	lats: number[],
	lons: number[],
	models: string[],
	vars: VarKey[],
	days: number,
	groupSize = 6
): Promise<Series[][]> {
	const live = models.filter((m) => !rejected.has(m));
	const perLoc: Series[][] = lats.map(() => []);
	const groups: string[][] = [];
	for (let i = 0; i < live.length; i += groupSize) groups.push(live.slice(i, i + groupSize));

	const errors: string[] = [];
	await Promise.all(
		groups.map(async (group) => {
			try {
				const resps = await requestDet(lats, lons, group, vars, days);
				resps.forEach((r, i) => perLoc[i].push(...parseDeterministic(r, group, vars)));
			} catch (e) {
				if (e instanceof HttpError && e.status === 400 && group.length > 1) {
					for (const m of group) {
						try {
							const resps = await requestDet(lats, lons, [m], vars, days);
							resps.forEach((r, i) => perLoc[i].push(...parseDeterministic(r, [m], vars)));
						} catch (e2) {
							if (e2 instanceof HttpError && e2.status === 400) {
								rejected.add(m);
								errors.push(`${m}: rejected`);
							} else errors.push(`${m}: ${(e2 as Error).message}`);
						}
					}
				} else {
					errors.push((e as Error).message);
				}
			}
		})
	);
	const got = perLoc[0]?.length ?? 0;
	if (got > 0) markSource('open-meteo', 'Open-Meteo models', true, undefined, `${got} models at last fetch${rejected.size ? `, rejected: ${[...rejected].join(', ')}` : ''}`);
	else markSource('open-meteo', 'Open-Meteo models', false, errors.join('; ') || 'no data');
	return perLoc;
}

export async function fetchEnsemble(lat: number, lon: number, model: string, vars: VarKey[], days: number, members: number): Promise<Series[]> {
	const hourly = vars.map((v) => OM_VARS[v]).filter(Boolean).join(',');
	const url =
		config.openMeteo.ensembleUrl +
		'?' +
		qs(
			withKey({
				latitude: lat.toFixed(4),
				longitude: lon.toFixed(4),
				hourly,
				models: model,
				forecast_days: days,
				timeformat: 'unixtime',
				timezone: 'GMT',
				cell_selection: 'land'
			})
		);
	try {
		const json = await fetchJson<OMResponse>(url, {
			provider: 'open-meteo',
			weight: weightFor(1, vars.length, Math.max(1, members / 4), days),
			timeoutMs: 30000
		});
		const s = parseEnsemble(json, model, vars);
		markSource(`ens:${model}`, `${ensembleInfo(model).label} ensemble`, s.length > 0, s.length ? undefined : 'no members', `${s.length} members`);
		return s;
	} catch (e) {
		markSource(`ens:${model}`, `${ensembleInfo(model).label} ensemble`, false, (e as Error).message);
		return [];
	}
}

/** Fetch a regular lat/lon grid of deterministic forecasts, chunked to keep URLs short. */
export async function fetchGrid(
	points: { lat: number; lon: number }[],
	models: string[],
	vars: VarKey[],
	hours: number,
	chunk = 60
): Promise<Series[][]> {
	const days = Math.ceil(hours / 24) + 1;
	const out: Series[][] = new Array(points.length);
	for (let i = 0; i < points.length; i += chunk) {
		const slice = points.slice(i, i + chunk);
		const res = await fetchDeterministic(
			slice.map((p) => p.lat),
			slice.map((p) => p.lon),
			models,
			vars,
			days,
			models.length
		);
		res.forEach((s, j) => (out[i + j] = s));
	}
	return out;
}

/**
 * Previous Runs API: what each model predicted for past hours, from runs issued N days earlier.
 * Returns errors-ready records: model, var, leadDay, t, value.
 */
export async function fetchPreviousRuns(
	lat: number,
	lon: number,
	models: string[],
	vars: VarKey[],
	pastDays: number,
	maxLeadDay = 5
): Promise<{ model: string; var: VarKey; leadDay: number; t: number; value: number }[]> {
	const cols: string[] = [];
	for (const v of vars) {
		const om = OM_VARS[v];
		if (!om) continue;
		cols.push(om);
		for (let d = 1; d <= maxLeadDay; d++) cols.push(`${om}_previous_day${d}`);
	}
	const out: { model: string; var: VarKey; leadDay: number; t: number; value: number }[] = [];
	const live = models.filter((m) => !rejected.has(m) && !previousRejected.has(m));
	for (let i = 0; i < live.length; i += 4) {
		const group = live.slice(i, i + 4);
		const url =
			config.openMeteo.previousRunsUrl +
			'?' +
			qs(
				withKey({
					latitude: lat.toFixed(4),
					longitude: lon.toFixed(4),
					hourly: cols.join(','),
					models: group.join(','),
					past_days: pastDays,
					forecast_days: 1,
					timeformat: 'unixtime',
					timezone: 'GMT',
					cell_selection: 'land'
				})
			);
		let resp: OMResponse;
		try {
			resp = await fetchJson<OMResponse>(url, {
				provider: 'open-meteo',
				weight: weightFor(1, cols.length, group.length, pastDays + 1),
				timeoutMs: 40000
			});
		} catch (e) {
			// A model the archive doesn't carry fails the whole group: split it and try singly.
			if (e instanceof HttpError && e.status === 400 && group.length > 1) {
				for (const m of group) out.push(...(await fetchPreviousRuns(lat, lon, [m], vars, pastDays, maxLeadDay)));
				continue;
			}
			if (e instanceof HttpError && e.status === 400) previousRejected.add(group[0]);
			markSource('open-meteo-previous', 'Open-Meteo previous runs', false, (e as Error).message);
			continue;
		}
		const hourly = resp.hourly;
		if (!hourly) continue;
		const times = hourly.time.map((s) => s * 1000);
		const now = Date.now();
		for (const model of group) {
			for (const v of vars) {
				const om = OM_VARS[v]!;
				for (let d = 0; d <= maxLeadDay; d++) {
					const name = d === 0 ? om : `${om}_previous_day${d}`;
					const col = column(hourly, name, model, group.length > 1);
					if (!col) continue;
					for (let k = 0; k < times.length; k++) {
						const val = col[k];
						if (val === null || val === undefined || times[k] > now) continue;
						out.push({ model, var: v, leadDay: d, t: times[k], value: Number(val) });
					}
				}
			}
		}
		markSource('open-meteo-previous', 'Open-Meteo previous runs', true);
	}
	return out;
}

export interface GeoResult {
	name: string;
	lat: number;
	lon: number;
	admin?: string;
	country?: string;
}

export async function geocode(q: string): Promise<GeoResult[]> {
	const url = config.openMeteo.geocodingUrl + '?' + qs({ name: q, count: 8, language: 'en', format: 'json' });
	const json = await fetchJson<{ results?: { name: string; latitude: number; longitude: number; admin1?: string; country?: string }[] }>(url, {
		provider: 'open-meteo-geocoding'
	});
	return (json.results ?? []).map((r) => ({ name: r.name, lat: r.latitude, lon: r.longitude, admin: r.admin1, country: r.country }));
}
