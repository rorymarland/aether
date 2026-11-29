// MET Norway Locationforecast 2.0 ("complete"). Free, no key, but requires an identifying
// User-Agent and respectful caching. Post-processed, with its own percentiles.
// Docs: https://api.met.no/weatherapi/locationforecast/2.0/documentation  · Licence: CC BY 4.0
import { config } from '../config.ts';
import { fetchJson } from '../http.ts';
import { markSource } from '../db.ts';
import type { Series } from '#lib/shared/types.ts';

interface MetNoResponse {
	properties: {
		timeseries: {
			time: string;
			data: {
				instant: { details: Record<string, number> };
				next_1_hours?: { summary?: { symbol_code?: string }; details?: Record<string, number> };
				next_6_hours?: { summary?: { symbol_code?: string }; details?: Record<string, number> };
			};
		}[];
	};
}

/** MET Norway symbol codes → WMO weather codes (as used by Open-Meteo). */
export function symbolToWmo(sym: string | undefined): number | null {
	if (!sym) return null;
	const s = sym.replace(/_(day|night|polartwilight)$/, '');
	const table: Record<string, number> = {
		clearsky: 0,
		fair: 1,
		partlycloudy: 2,
		cloudy: 3,
		fog: 45,
		lightrain: 61,
		rain: 63,
		heavyrain: 65,
		lightrainshowers: 80,
		rainshowers: 81,
		heavyrainshowers: 82,
		lightsleet: 66,
		sleet: 67,
		heavysleet: 67,
		lightsleetshowers: 66,
		sleetshowers: 67,
		heavysleetshowers: 67,
		lightsnow: 71,
		snow: 73,
		heavysnow: 75,
		lightsnowshowers: 85,
		snowshowers: 85,
		heavysnowshowers: 86
	};
	if (s.includes('thunder')) return 95;
	return table[s] ?? null;
}

export function parseMetNo(json: MetNoResponse): Series {
	const ts = json.properties.timeseries;
	const times: number[] = [];
	const v = {
		temp: [] as (number | null)[],
		dewpoint: [] as (number | null)[],
		rh: [] as (number | null)[],
		pressure: [] as (number | null)[],
		cloud: [] as (number | null)[],
		cloudLow: [] as (number | null)[],
		cloudMid: [] as (number | null)[],
		cloudHigh: [] as (number | null)[],
		windSpeed: [] as (number | null)[],
		windDir: [] as (number | null)[],
		gust: [] as (number | null)[],
		precip: [] as (number | null)[],
		pop: [] as (number | null)[],
		code: [] as (number | null)[]
	};
	const ms2kmh = (x: number | undefined) => (x === undefined ? null : x * 3.6);
	const n = (x: number | undefined) => (x === undefined ? null : x);
	for (const e of ts) {
		const d = e.data.instant.details;
		times.push(Date.parse(e.time));
		v.temp.push(n(d.air_temperature));
		v.dewpoint.push(n(d.dew_point_temperature));
		v.rh.push(n(d.relative_humidity));
		v.pressure.push(n(d.air_pressure_at_sea_level));
		v.cloud.push(n(d.cloud_area_fraction));
		v.cloudLow.push(n(d.cloud_area_fraction_low));
		v.cloudMid.push(n(d.cloud_area_fraction_medium));
		v.cloudHigh.push(n(d.cloud_area_fraction_high));
		v.windSpeed.push(ms2kmh(d.wind_speed));
		v.windDir.push(n(d.wind_from_direction));
		v.gust.push(ms2kmh(d.wind_speed_of_gust));
		const n1 = e.data.next_1_hours;
		const n6 = e.data.next_6_hours;
		if (n1?.details) {
			v.precip.push(n(n1.details.precipitation_amount));
			v.pop.push(n(n1.details.probability_of_precipitation));
			v.code.push(symbolToWmo(n1.summary?.symbol_code));
		} else if (n6?.details) {
			const amt = n6.details.precipitation_amount;
			v.precip.push(amt === undefined ? null : amt / 6);
			v.pop.push(n(n6.details.probability_of_precipitation));
			v.code.push(symbolToWmo(n6.summary?.symbol_code));
		} else {
			v.precip.push(null);
			v.pop.push(null);
			v.code.push(null);
		}
	}
	return { source: 'met-norway', model: 'metno_locationforecast', kind: 'det', times, values: v };
}

export async function fetchMetNo(lat: number, lon: number): Promise<Series[]> {
	if (!config.metno.enabled) return [];
	// MET Norway asks for coordinates truncated to 4 decimals to improve their cache hit rate.
	const url = `${config.metno.url}?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`;
	try {
		const json = await fetchJson<MetNoResponse>(url, { provider: 'met-norway', timeoutMs: 20000 });
		const s = parseMetNo(json);
		markSource('met-norway', 'MET Norway Locationforecast', true);
		return [s];
	} catch (e) {
		const msg = (e as Error).message;
		markSource(
			'met-norway',
			'MET Norway Locationforecast',
			false,
			msg.includes('HTTP 403')
				? 'MET Norway refused the request (403). It requires a User-Agent with real contact details: set AETHER_USER_AGENT to something like "Aether/0.1 you@yourdomain" (not example.com).'
				: msg
		);
		return [];
	}
}
