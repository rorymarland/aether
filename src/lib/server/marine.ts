// Sea state for coastal and offshore points.
//
// Waves, swell, sea temperature, currents and modelled sea level come from Open-Meteo's
// Marine API (several wave models, best match per location; free, no key). Tide times come
// from the ADMIRALTY UK Tidal API when a free Discovery key is configured; otherwise they're
// estimated from the modelled sea level, which tracks tide timing well offshore but is
// smoothed near complex coasts and is relative to mean sea level, not chart datum.
import { config } from './config.ts';
import { kvGet, kvSet, markSource } from './db.ts';
import { fetchJson } from './http.ts';
import { haversineKm } from '#lib/shared/geo.ts';
import type { MarineForecast, MarineHour, TideEvent } from '#lib/shared/types.ts';
import { log } from './verify.ts';

const HOUR = 3600_000;
const KMH_TO_KN = 0.539957;

const HOURLY = [
	'wave_height',
	'wave_direction',
	'wave_period',
	'wind_wave_height',
	'swell_wave_height',
	'swell_wave_direction',
	'swell_wave_period',
	'swell_wave_peak_period',
	'secondary_swell_wave_height',
	'secondary_swell_wave_direction',
	'secondary_swell_wave_period',
	'sea_surface_temperature',
	'ocean_current_velocity',
	'ocean_current_direction',
	'sea_level_height_msl'
];

type OmMarine = {
	latitude: number;
	longitude: number;
	hourly?: Record<string, (number | null)[]> & { time: number[] };
};

const inflight = new Map<string, Promise<MarineForecast>>();

export async function getMarine(lat: number, lon: number): Promise<MarineForecast> {
	const key = `marine:${lat.toFixed(2)},${lon.toFixed(2)}`;
	const cached = kvGet<MarineForecast>(key);
	const base = cached?.value ?? (await (inflight.get(key) ?? start(key, lat, lon)));
	// Tide times are fetched fresh: the free ADMIRALTY tier doesn't allow caching.
	if (!base.available) return base;
	return { ...base, tides: (await admiraltyTides(lat, lon).catch(() => null)) ?? modelTides(base.hours) };
}

function start(key: string, lat: number, lon: number) {
	const p = fetchMarine(lat, lon)
		.then((m) => {
			kvSet(key, m, (m.available ? 60 : 24 * 60) * 60_000);
			return m;
		})
		.finally(() => inflight.delete(key));
	inflight.set(key, p);
	return p;
}

async function fetchMarine(lat: number, lon: number): Promise<MarineForecast> {
	if (config.mock) return mockMarine(lat, lon);
	const empty = (reason: string): MarineForecast => ({ available: false, reason, lat, lon, hours: [], generatedAt: Date.now() });
	const url =
		`${config.marine.url}?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&hourly=${HOURLY.join(',')}` +
		`&timezone=GMT&timeformat=unixtime&forecast_days=7&past_days=1&cell_selection=sea`;
	let j: OmMarine;
	try {
		j = await fetchJson<OmMarine>(url, { provider: 'open-meteo', weight: Math.max(1, HOURLY.length / 10) });
		markSource('marine', 'Open-Meteo marine', true);
	} catch (e) {
		markSource('marine', 'Open-Meteo marine', false, (e as Error).message);
		log(`marine: ${(e as Error).message}`);
		return empty('The marine forecast service did not respond.');
	}
	const h = j.hourly;
	if (!h?.time?.length) return empty('No sea data here.');
	const distKm = haversineKm(lat, lon, j.latitude, j.longitude);
	const num = (k: string, i: number) => {
		const v = h[k]?.[i];
		return v === null || v === undefined || !Number.isFinite(v) ? undefined : v;
	};
	const hours: MarineHour[] = h.time.map((t, i) => ({
		t: t * 1000,
		waveHeight: num('wave_height', i),
		waveDir: num('wave_direction', i),
		wavePeriod: num('wave_period', i),
		windWaveHeight: num('wind_wave_height', i),
		swellHeight: num('swell_wave_height', i),
		swellDir: num('swell_wave_direction', i),
		swellPeriod: num('swell_wave_period', i),
		swellPeakPeriod: num('swell_wave_peak_period', i),
		swell2Height: num('secondary_swell_wave_height', i),
		swell2Dir: num('secondary_swell_wave_direction', i),
		swell2Period: num('secondary_swell_wave_period', i),
		sst: num('sea_surface_temperature', i),
		current: (() => {
			const v = num('ocean_current_velocity', i);
			return v === undefined ? undefined : v * KMH_TO_KN;
		})(),
		currentDir: num('ocean_current_direction', i),
		seaLevel: num('sea_level_height_msl', i)
	}));
	const hasWaves = hours.some((x) => x.waveHeight !== undefined || x.sst !== undefined);
	if (!hasWaves) return empty('No sea data here.');
	// With cell_selection=sea Open-Meteo snaps to the nearest sea cell, however far inland.
	if (distKm > config.marine.coastKm) return { ...empty('This spot is inland.'), cell: { lat: j.latitude, lon: j.longitude, distKm: Math.round(distKm) } };
	return { available: true, lat, lon, cell: { lat: j.latitude, lon: j.longitude, distKm: Math.round(distKm * 10) / 10 }, hours, generatedAt: Date.now() };
}

// ---------- tides ----------

/**
 * High and low water from the modelled hourly sea level: local extrema, refined with a
 * parabola through the three hours around each turning point.
 */
export function modelTides(hours: MarineHour[]): MarineForecast['tides'] | undefined {
	const pts = hours.filter((h) => h.seaLevel !== undefined) as (MarineHour & { seaLevel: number })[];
	if (pts.length < 12) return undefined;
	const range = Math.max(...pts.map((p) => p.seaLevel)) - Math.min(...pts.map((p) => p.seaLevel));
	if (range < 0.15) return undefined;
	const events: TideEvent[] = [];
	for (let i = 1; i < pts.length - 1; i++) {
		const a = pts[i - 1].seaLevel;
		const b = pts[i].seaLevel;
		const c = pts[i + 1].seaLevel;
		const isHigh = b >= a && b > c;
		const isLow = b <= a && b < c;
		if (!isHigh && !isLow) continue;
		const denom = a - 2 * b + c;
		const off = denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom)) : 0;
		const height = b - 0.25 * (a - c) * off;
		const t = pts[i].t + off * HOUR;
		const prev = events[events.length - 1];
		// Ignore wiggles from surge or rounding: turning points must alternate and be ~4 h apart.
		if (prev && (prev.type === (isHigh ? 'high' : 'low') || t - prev.t < 4 * HOUR)) {
			if (prev.type === (isHigh ? 'high' : 'low') && (isHigh ? height > prev.height : height < prev.height)) events[events.length - 1] = { t, type: prev.type, height };
			continue;
		}
		events.push({ t, type: isHigh ? 'high' : 'low', height: Math.round(height * 100) / 100 });
	}
	return events.length ? { source: 'model', datum: 'msl', events } : undefined;
}

type AdmStation = { id: string; name: string; lat: number; lon: number };
let stations: { list: AdmStation[]; at: number } | null = null;

async function admiraltyStations(): Promise<AdmStation[]> {
	if (stations && Date.now() - stations.at < 24 * HOUR) return stations.list;
	const j = await fetchJson<{ features: { geometry: { coordinates: [number, number] }; properties: { Id: string; Name: string } }[] }>(
		`${config.marine.admiraltyUrl}/Stations`,
		{ headers: { 'Ocp-Apim-Subscription-Key': config.marine.admiraltyKey }, provider: 'admiralty' }
	);
	const list = j.features.map((f) => ({ id: f.properties.Id, name: titleCase(f.properties.Name), lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
	stations = { list, at: Date.now() };
	return list;
}

function titleCase(s: string) {
	return s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

async function admiraltyTides(lat: number, lon: number): Promise<MarineForecast['tides'] | null> {
	if (!config.marine.admiraltyKey) return null;
	try {
		const list = await admiraltyStations();
		let best: (AdmStation & { d: number }) | null = null;
		for (const s of list) {
			const d = haversineKm(lat, lon, s.lat, s.lon);
			if (!best || d < best.d) best = { ...s, d };
		}
		if (!best || best.d > 40) return null;
		const ev = await fetchJson<{ EventType: string; DateTime: string; Height?: number; IsApproximateTime?: boolean; IsApproximateHeight?: boolean }[]>(
			`${config.marine.admiraltyUrl}/Stations/${encodeURIComponent(best.id)}/TidalEvents?duration=7`,
			{ headers: { 'Ocp-Apim-Subscription-Key': config.marine.admiraltyKey }, provider: 'admiralty' }
		);
		markSource('admiralty', 'ADMIRALTY tides', true);
		return {
			source: 'admiralty',
			datum: 'chart',
			station: { id: best.id, name: best.name, distKm: Math.round(best.d * 10) / 10 },
			events: ev
				.filter((e) => e.Height !== undefined)
				.map((e) => ({
					// ADMIRALTY times are UTC without a zone suffix.
					t: Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(e.DateTime) ? e.DateTime : `${e.DateTime}Z`),
					type: e.EventType === 'HighWater' ? ('high' as const) : ('low' as const),
					height: Math.round(e.Height! * 100) / 100,
					approximate: !!(e.IsApproximateTime || e.IsApproximateHeight)
				}))
		};
	} catch (e) {
		markSource('admiralty', 'ADMIRALTY tides', false, (e as Error).message);
		return null;
	}
}

// ---------- mock ----------

function mockMarine(lat: number, lon: number): MarineForecast {
	const start = Math.floor(Date.now() / HOUR) * HOUR - 24 * HOUR;
	const hours: MarineHour[] = [];
	for (let i = 0; i < 24 * 8; i++) {
		const t = start + i * HOUR;
		const k = i / 24;
		hours.push({
			t,
			waveHeight: 1.2 + 0.6 * Math.sin(k * 1.3) + 0.2 * Math.sin(i / 5),
			waveDir: 250 + 20 * Math.sin(k),
			wavePeriod: 8 + 2 * Math.sin(k),
			windWaveHeight: 0.5 + 0.3 * Math.sin(i / 7),
			swellHeight: 1 + 0.5 * Math.sin(k * 1.3),
			swellDir: 260 + 15 * Math.sin(k / 2),
			swellPeriod: 10 + 2 * Math.cos(k),
			swellPeakPeriod: 12 + 2 * Math.cos(k),
			swell2Height: 0.4,
			swell2Dir: 330,
			swell2Period: 7,
			sst: 10.5 + 0.3 * Math.sin(k),
			current: 0.6 + 0.5 * Math.sin((i * 2 * Math.PI) / 12.42),
			currentDir: Math.sin((i * 2 * Math.PI) / 12.42) > 0 ? 60 : 240,
			seaLevel: 2.1 * Math.cos(((i - 3) * 2 * Math.PI) / 12.42) + 0.6 * Math.cos(((i - 3) * 2 * Math.PI) / 12)
		});
	}
	return { available: true, lat, lon, cell: { lat, lon, distKm: 1.2 }, hours, generatedAt: Date.now() };
}
