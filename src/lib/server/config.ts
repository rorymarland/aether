// Runtime configuration, read from the environment once at start-up.
import { DET_MODELS, ENS_MODELS } from '#lib/shared/models.ts';

function str(name: string, fallback: string): string {
	const v = process.env[name];
	return v === undefined || v === '' ? fallback : v;
}
function num(name: string, fallback: number): number {
	const v = process.env[name];
	if (v === undefined || v === '') return fallback;
	const n = Number(v);
	if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${v}"`);
	return n;
}
function list(name: string, fallback: string[]): string[] {
	const v = process.env[name];
	if (v === undefined || v.trim() === '') return fallback;
	return v
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
}
function bool(name: string, fallback: boolean): boolean {
	const v = process.env[name];
	if (v === undefined || v === '') return fallback;
	return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

const wideBox = list('AETHER_WIDE_BBOX', ['-30', '40', '24', '70']).map(Number);
if (wideBox.length !== 4 || wideBox.some((n) => !Number.isFinite(n))) {
	throw new Error('AETHER_WIDE_BBOX must be "west,south,east,north"');
}
const bbox = list('AETHER_GRID_BBOX', ['-11', '49.5', '2.5', '61']).map(Number);
if (bbox.length !== 4 || bbox.some((n) => !Number.isFinite(n))) {
	throw new Error('AETHER_GRID_BBOX must be "west,south,east,north"');
}

const openMeteoKey = str('OPEN_METEO_API_KEY', '');

export const config = {
	dataDir: str('AETHER_DATA_DIR', './data'),
	mock: bool('AETHER_MOCK', false),
	timezone: str('TZ', 'Europe/London'),
	userAgent: str('AETHER_USER_AGENT', 'Aether/0.1 (+https://github.com/rorymarland/aether)'),

	home: {
		name: str('AETHER_HOME_NAME', 'Edinburgh'),
		lat: num('AETHER_HOME_LAT', 55.9533),
		lon: num('AETHER_HOME_LON', -3.1883)
	},

	grid: {
		west: bbox[0],
		south: bbox[1],
		east: bbox[2],
		north: bbox[3],
		step: num('AETHER_GRID_STEP', 0.5),
		hours: num('AETHER_GRID_HOURS', 72),
		models: list('AETHER_GRID_MODELS', ['ukmo_global_deterministic_10km', 'ecmwf_ifs025']),
		refreshMinutes: num('AETHER_GRID_REFRESH_MIN', 360)
	},

	/**
	 * Coarse outer grid for weather heading towards the UK: roughly 1,000 miles in every
	 * direction, one model, every 2°. Drawn underneath the detailed UK grid.
	 */
	wide: {
		enabled: str('AETHER_WIDE_ENABLED', '1') !== '0',
		west: wideBox[0],
		south: wideBox[1],
		east: wideBox[2],
		north: wideBox[3],
		step: num('AETHER_WIDE_STEP', 2),
		hours: num('AETHER_WIDE_HOURS', num('AETHER_GRID_HOURS', 72)),
		models: list('AETHER_WIDE_MODELS', ['ecmwf_ifs025']),
		refreshMinutes: num('AETHER_WIDE_REFRESH_MIN', 360),
		/** Open-Meteo calls to keep in hand for point forecasts before building it. */
		reserve: num('AETHER_WIDE_RESERVE', 1500)
	},

	point: {
		models: list(
			'AETHER_POINT_MODELS',
			DET_MODELS.filter((m) => m.default && !m.id.startsWith('metno') && !m.id.startsWith('metoffice')).map((m) => m.id)
		),
		ensembles: list(
			'AETHER_ENSEMBLE_MODELS',
			ENS_MODELS.filter((m) => m.default).map((m) => m.id)
		),
		days: num('AETHER_FORECAST_DAYS', 10),
		/** Saved-location refresh interval. */
		refreshMinutes: num('AETHER_POINT_REFRESH_MIN', 60),
		/** Cache lifetime for ad-hoc map clicks. */
		adhocCacheMinutes: num('AETHER_ADHOC_CACHE_MIN', 45)
	},

	verify: {
		/** Explicit ICAO list; if empty, the nearest N METAR stations to saved locations are used. */
		icao: list('AETHER_VERIFY_ICAO', []),
		stations: num('AETHER_VERIFY_STATIONS', 6),
		refreshMinutes: num('AETHER_VERIFY_REFRESH_MIN', 360),
		bootstrapDays: num('AETHER_VERIFY_BOOTSTRAP_DAYS', 10),
		/** Half-life of error memory, days. */
		halfLifeDays: num('AETHER_SKILL_HALFLIFE_DAYS', 10),
		retentionDays: num('AETHER_RETENTION_DAYS', 60)
	},

	openMeteo: {
		apiKey: openMeteoKey,
		forecastUrl: openMeteoKey ? 'https://customer-api.open-meteo.com/v1/forecast' : 'https://api.open-meteo.com/v1/forecast',
		ensembleUrl: openMeteoKey ? 'https://customer-ensemble-api.open-meteo.com/v1/ensemble' : 'https://ensemble-api.open-meteo.com/v1/ensemble',
		previousRunsUrl: openMeteoKey
			? 'https://customer-previous-runs-api.open-meteo.com/v1/forecast'
			: 'https://previous-runs-api.open-meteo.com/v1/forecast',
		geocodingUrl: 'https://geocoding-api.open-meteo.com/v1/search',
		/** Soft daily budget for weighted calls; collectors back off when exceeded. */
		dailyBudget: num('OPEN_METEO_DAILY_BUDGET', 9000)
	},

	metno: {
		enabled: bool('METNO_ENABLED', true),
		url: 'https://api.met.no/weatherapi/locationforecast/2.0/complete'
	},

	metoffice: {
		spotKey: str('METOFFICE_SPOT_API_KEY', ''),
		spotUrl: 'https://data.hub.api.metoffice.gov.uk/sitespecific/v0/point/hourly',
		spotDailyBudget: num('METOFFICE_SPOT_DAILY_BUDGET', 340),
		obsKey: str('METOFFICE_OBS_API_KEY', ''),
		obsUrl: 'https://data.hub.api.metoffice.gov.uk/observation-land/1',
		warningsRegion: str('METOFFICE_WARNINGS_REGION', 'UK')
	},

	marine: {
		url: 'https://marine-api.open-meteo.com/v1/marine',
		/** Free ADMIRALTY UK Tidal API (Discovery) key for official tide times; optional. */
		admiraltyKey: str('ADMIRALTY_API_KEY', ''),
		admiraltyUrl: str('ADMIRALTY_API_URL', 'https://admiraltyapi.azure-api.net/uktidalapi/api/V1'),
		/** How far the nearest sea cell may be from a tapped point for it to count as coastal. */
		coastKm: num('AETHER_MARINE_COAST_KM', 12)
	},

	metar: {
		url: 'https://aviationweather.gov/api/data/metar'
	},

	radar: {
		enabled: bool('RADAR_ENABLED', true),
		/** Met Office UK 1 km rain-rate composite, AWS Open Data (CC BY-SA 4.0). */
		baseUrl: str('RADAR_BASE_URL', 'https://met-office-radar-obs-data.s3.eu-west-2.amazonaws.com'),
		/** Minutes between composites in the bucket. */
		cadence: num('RADAR_CADENCE_MIN', 15),
		historyMinutes: num('RADAR_HISTORY_MIN', 120),
		nowcastMinutes: num('RADAR_NOWCAST_MIN', 120),
		/** Display raster bounds (west,south,east,north) and pixel size. */
		bbox: list('RADAR_BBOX', ['-11.5', '49.3', '3.2', '61.3']).map(Number),
		kmPerPixel: num('RADAR_KM_PER_PIXEL', 1.0)
	}
};

export type Config = typeof config;
