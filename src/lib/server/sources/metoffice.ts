// Met Office Weather DataHub (optional, needs free API keys).
//  - Site-specific "Global Spot" hourly forecast: post-processed, the strongest single UK source.
//    Free plan: 360 calls/day. Set METOFFICE_SPOT_API_KEY.
//  - Land observations: ~150 UK stations, hourly. Free plan: 360 calls/day. Set METOFFICE_OBS_API_KEY.
// Docs: https://datahub.metoffice.gov.uk/docs
import { config } from '../config.ts';
import { fetchJson, fetchText } from '../http.ts';
import { markSource, usageToday } from '../db.ts';
import type { Observation, Series, Warning } from '#lib/shared/types.ts';

interface SpotResponse {
	features: {
		geometry: { coordinates: number[] };
		properties: { location?: { name?: string }; timeSeries: Record<string, number | string>[] };
	}[];
}

/** Met Office significant weather codes → WMO. */
export function moCodeToWmo(c: number | undefined): number | null {
	if (c === undefined || c === null || c < 0) return null;
	const t: Record<number, number> = {
		0: 0, 1: 0, 2: 2, 3: 2, 5: 45, 6: 45, 7: 3, 8: 3,
		9: 80, 10: 80, 11: 51, 12: 61, 13: 81, 14: 81, 15: 65,
		16: 66, 17: 66, 18: 67, 19: 77, 20: 77, 21: 77,
		22: 85, 23: 85, 24: 71, 25: 86, 26: 86, 27: 75,
		28: 95, 29: 95, 30: 95
	};
	return t[c] ?? null;
}

export function parseSpot(json: SpotResponse): Series | null {
	const f = json.features?.[0];
	if (!f) return null;
	const ts = f.properties.timeSeries;
	const times: number[] = [];
	const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > -99 ? x : null);
	const vals = {
		temp: [] as (number | null)[],
		apparent: [] as (number | null)[],
		dewpoint: [] as (number | null)[],
		rh: [] as (number | null)[],
		pressure: [] as (number | null)[],
		windSpeed: [] as (number | null)[],
		windDir: [] as (number | null)[],
		gust: [] as (number | null)[],
		visibility: [] as (number | null)[],
		precip: [] as (number | null)[],
		snow: [] as (number | null)[],
		pop: [] as (number | null)[],
		code: [] as (number | null)[]
	};
	for (const r of ts) {
		times.push(Date.parse(String(r.time)));
		vals.temp.push(num(r.screenTemperature));
		vals.apparent.push(num(r.feelsLikeTemperature));
		vals.dewpoint.push(num(r.screenDewPointTemperature));
		vals.rh.push(num(r.screenRelativeHumidity));
		const p = num(r.mslp);
		vals.pressure.push(p === null ? null : p / 100); // Pa → hPa
		const ws = num(r.windSpeed10m);
		vals.windSpeed.push(ws === null ? null : ws * 3.6);
		vals.windDir.push(num(r.windDirectionFrom10m));
		const g = num(r.windGustSpeed10m);
		vals.gust.push(g === null ? null : g * 3.6);
		vals.visibility.push(num(r.visibility));
		vals.precip.push(num(r.totalPrecipAmount) ?? num(r.precipitationRate));
		vals.snow.push(num(r.totalSnowAmount));
		vals.pop.push(num(r.probOfPrecipitation));
		vals.code.push(moCodeToWmo(num(r.significantWeatherCode) ?? undefined));
	}
	return { source: 'met-office', model: 'metoffice_global_spot', kind: 'det', times, values: vals };
}

export function spotAvailable(): boolean {
	return !!config.metoffice.spotKey && usageToday('met-office-spot').calls < config.metoffice.spotDailyBudget;
}

export async function fetchSpot(lat: number, lon: number): Promise<Series[]> {
	if (!spotAvailable()) return [];
	const url = `${config.metoffice.spotUrl}?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&excludeParameterMetadata=true&includeLocationName=true&dataSource=BD1`;
	try {
		const json = await fetchJson<SpotResponse>(url, {
			provider: 'met-office-spot',
			headers: { apikey: config.metoffice.spotKey },
			timeoutMs: 20000
		});
		const s = parseSpot(json);
		markSource('met-office-spot', 'Met Office Global Spot', !!s);
		return s ? [s] : [];
	} catch (e) {
		markSource('met-office-spot', 'Met Office Global Spot', false, (e as Error).message);
		return [];
	}
}

// ---------- Land observations (optional) ----------

interface ObsNearest {
	geohash: string;
	area?: string;
	region?: string;
	olson_time_zone?: string;
}

/** Nearest Met Office observing site(s). The API identifies sites by geohash. */
export async function fetchMoObsNearest(lat: number, lon: number): Promise<ObsNearest[]> {
	if (!config.metoffice.obsKey) return [];
	const url = `${config.metoffice.obsUrl}/nearest?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`;
	return fetchJson<ObsNearest[]>(url, { provider: 'met-office-obs', headers: { apikey: config.metoffice.obsKey } });
}

export async function fetchMoObs(geohash: string, label: string, lat: number, lon: number): Promise<Observation[]> {
	if (!config.metoffice.obsKey) return [];
	const url = `${config.metoffice.obsUrl}/${geohash}`;
	try {
		const rows = await fetchJson<Record<string, number | string>[]>(url, {
			provider: 'met-office-obs',
			headers: { apikey: config.metoffice.obsKey }
		});
		markSource('met-office-obs', 'Met Office land observations', true);
		const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
		return rows.map((r) => ({
			station: `MO:${geohash}`,
			name: label,
			lat,
			lon,
			t: Date.parse(String(r.datetime)),
			temp: num(r.temperature),
			dewpoint: undefined,
			rh: num(r.humidity),
			windSpeed: num(r.wind_speed) !== undefined ? num(r.wind_speed)! * 3.6 : undefined,
			windDir: num(r.wind_direction),
			gust: num(r.wind_gust) !== undefined ? num(r.wind_gust)! * 3.6 : undefined,
			pressure: num(r.mslp),
			visibility: num(r.visibility),
			source: 'met-office-obs'
		}));
	} catch (e) {
		markSource('met-office-obs', 'Met Office land observations', false, (e as Error).message);
		return [];
	}
}

// ---------- Weather warnings (RSS, no key) ----------

const REGION_FEEDS: Record<string, string> = {
	UK: 'UK',
	os: 'os', // Orkney & Shetland
	he: 'he', // Highlands & Eilean Siar
	gr: 'gr', // Grampian
	st: 'st', // Strathclyde
	ta: 'ta', // Central, Tayside & Fife
	dg: 'dg', // SW Scotland, Lothian Borders
	ni: 'ni',
	wl: 'wl',
	nw: 'nw',
	ne: 'ne',
	yh: 'yh',
	wm: 'wm',
	em: 'em',
	ee: 'ee',
	sw: 'sw',
	se: 'se',
	lon: 'lon'
};

function decode(s: string) {
	return s
		.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/<[^>]+>/g, '')
		.trim();
}

export function parseWarningsRss(xml: string, region: string): Warning[] {
	const items = xml.match(/<item>[\s\S]*?<\/item>/g) ?? [];
	return items.map((item, i) => {
		const tag = (name: string) => decode(item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1] ?? '');
		const title = tag('title');
		const lower = title.toLowerCase();
		const level: Warning['level'] = lower.includes('red') ? 'red' : lower.includes('amber') ? 'amber' : lower.includes('yellow') ? 'yellow' : 'unknown';
		const typeMatch = title.match(/warning of (.+?) (?:affecting|for)/i);
		return {
			id: tag('guid') || `${region}-${i}`,
			title,
			level,
			type: typeMatch ? typeMatch[1] : 'weather',
			link: tag('link'),
			published: Date.parse(tag('pubDate')) || Date.now(),
			description: tag('description'),
			region
		};
	});
}

export async function fetchWarnings(): Promise<Warning[]> {
	const region = REGION_FEEDS[config.metoffice.warningsRegion] ?? 'UK';
	const url = `https://www.metoffice.gov.uk/public/data/PWSCache/WarningsRSS/Region/${region}`;
	try {
		const { text } = await fetchText(url, { provider: 'met-office-warnings', headers: { Accept: 'application/rss+xml, text/xml' } });
		const w = parseWarningsRss(text, region);
		markSource('met-office-warnings', 'Met Office warnings', true, undefined, `${w.length} active`);
		return w;
	} catch (e) {
		markSource('met-office-warnings', 'Met Office warnings', false, (e as Error).message);
		return [];
	}
}
