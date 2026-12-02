// METAR observations from the NOAA Aviation Weather Center data API. Free, no key, global,
// half-hourly at most UK airfields. This is Aether's default ground truth for verification.
// Docs: https://aviationweather.gov/data/api/
import { config } from '../config.ts';
import { fetchJson } from '../http.ts';
import { markSource } from '../db.ts';
import type { Observation } from '#lib/shared/types.ts';

export interface MetarJson {
	icaoId: string;
	name?: string;
	lat: number;
	lon: number;
	elev?: number;
	obsTime: number; // unix seconds
	reportTime?: string;
	temp?: number | null;
	dewp?: number | null;
	wdir?: number | string | null;
	wspd?: number | null; // knots
	wgst?: number | null; // knots
	visib?: number | string | null; // statute miles, "10+" for unlimited
	altim?: number | null; // hPa
	slp?: number | null; // hPa
	wxString?: string | null;
	clouds?: { cover: string; base?: number | null }[];
	rawOb?: string;
}

const KT_TO_KMH = 1.852;
const SM_TO_M = 1609.344;

const COVER_PCT: Record<string, number> = { SKC: 0, CLR: 0, NSC: 0, NCD: 0, CAVOK: 0, FEW: 19, SCT: 44, BKN: 75, OVC: 100, OVX: 100, VV: 100 };

/** Total cloud cover %, taking the maximum layer (a reasonable proxy for model "cloud_cover"). */
export function cloudPct(clouds: MetarJson['clouds'], raw?: string): number | undefined {
	if (raw && /\bCAVOK\b/.test(raw)) return 0;
	if (!clouds || clouds.length === 0) return undefined;
	let max = 0;
	for (const c of clouds) max = Math.max(max, COVER_PCT[c.cover] ?? 0);
	return max;
}

export function precipFlag(wx: string | null | undefined): number {
	if (!wx) return 0;
	return /(RA|DZ|SN|SG|PL|GR|GS|UP|SH|TS)/.test(wx.replace(/VC\w+/g, '')) ? 1 : 0;
}

export function parseMetar(m: MetarJson): Observation {
	const vis = typeof m.visib === 'string' ? (m.visib.includes('+') ? 10 : Number(m.visib)) : m.visib;
	const visM = vis === null || vis === undefined || Number.isNaN(vis) ? undefined : Math.min(vis * SM_TO_M, 10000);
	const wdir = typeof m.wdir === 'number' ? m.wdir : undefined;
	return {
		station: m.icaoId,
		name: m.name ?? m.icaoId,
		lat: m.lat,
		lon: m.lon,
		elev: m.elev,
		t: m.obsTime * 1000,
		temp: m.temp ?? undefined,
		dewpoint: m.dewp ?? undefined,
		windSpeed: m.wspd === null || m.wspd === undefined ? undefined : m.wspd * KT_TO_KMH,
		windDir: wdir,
		// Only a reported gust counts. METARs omit gusts unless they exceed the mean by ~10 kt, so
		// "no gust group" is not the same as "gust = mean wind", and treating it so made every
		// model look 10–20 km/h too gusty.
		gust: m.wgst ? m.wgst * KT_TO_KMH : undefined,
		pressure: m.slp ?? m.altim ?? undefined,
		visibility: visM,
		cloud: cloudPct(m.clouds, m.rawOb),
		precipFlag: precipFlag(m.wxString),
		wx: m.wxString ?? undefined,
		raw: m.rawOb,
		source: 'metar'
	};
}

/** Latest METARs in a bounding box. */
export async function fetchMetarBbox(south: number, west: number, north: number, east: number, hours = 2): Promise<Observation[]> {
	const url = `${config.metar.url}?bbox=${south},${west},${north},${east}&format=json&hours=${hours}`;
	try {
		const json = await fetchJson<MetarJson[]>(url, { provider: 'aviationweather', timeoutMs: 25000 });
		markSource('metar', 'METAR observations (NOAA AWC)', true, undefined, `${json.length} reports`);
		return json.filter((m) => Number.isFinite(m.lat) && Number.isFinite(m.obsTime)).map(parseMetar);
	} catch (e) {
		markSource('metar', 'METAR observations (NOAA AWC)', false, (e as Error).message);
		return [];
	}
}

/** History for specific stations (the API serves roughly the last 15 days). */
export async function fetchMetarHistory(ids: string[], hours: number): Promise<Observation[]> {
	if (ids.length === 0) return [];
	const url = `${config.metar.url}?ids=${ids.join(',')}&format=json&hours=${Math.min(hours, 360)}`;
	try {
		const json = await fetchJson<MetarJson[]>(url, { provider: 'aviationweather', timeoutMs: 40000 });
		markSource('metar', 'METAR observations (NOAA AWC)', true, undefined, `${json.length} reports`);
		return json.map(parseMetar);
	} catch (e) {
		markSource('metar', 'METAR observations (NOAA AWC)', false, (e as Error).message);
		return [];
	}
}
