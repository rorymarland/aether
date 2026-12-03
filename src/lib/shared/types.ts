// Shared types used by both the server (collectors, blender) and the client (map, panel).

/** Canonical variable keys. Every source is normalised into these units:
 *  temperatures °C, wind km/h, pressure hPa, precipitation mm (per hour), snowfall cm,
 *  cloud %, visibility m, radiation W/m², CAPE J/kg, direction ° (from), probability %. */
export type VarKey =
	| 'temp'
	| 'apparent'
	| 'dewpoint'
	| 'rh'
	| 'precip'
	| 'snow'
	| 'pop'
	| 'cloud'
	| 'cloudLow'
	| 'cloudMid'
	| 'cloudHigh'
	| 'pressure'
	| 'windSpeed'
	| 'windDir'
	| 'gust'
	| 'visibility'
	| 'cape'
	| 'radiation'
	| 'code';

export type SourceKind = 'det' | 'ens';

/** One forecast series from one model (or one ensemble member) at one location. */
export interface Series {
	/** Provider, e.g. "open-meteo", "met-norway", "met-office". */
	source: string;
	/** Model id, e.g. "ecmwf_ifs025". Ensemble members share the model id. */
	model: string;
	kind: SourceKind;
	member?: number;
	/** Unix ms, hourly (or coarser for some providers). */
	times: number[];
	values: Partial<Record<VarKey, (number | null)[]>>;
}

export interface Quantiles {
	mean: number;
	p10: number;
	p25: number;
	p50: number;
	p75: number;
	p90: number;
}

export interface BlendedHour {
	t: number;
	leadDay: number;
	temp?: Quantiles;
	apparent?: number;
	dewpoint?: Quantiles;
	rh?: number;
	precip?: Quantiles;
	snow?: number;
	/** Probability of ≥0.1 mm in the hour, %. */
	pop?: number;
	cloud?: Quantiles;
	cloudLow?: number;
	cloudMid?: number;
	cloudHigh?: number;
	pressure?: Quantiles;
	windSpeed?: Quantiles;
	windDir?: number;
	gust?: Quantiles;
	visibility?: number;
	cape?: number;
	radiation?: number;
	/** WMO weather code derived from the blended fields. */
	code?: number;
	/** 0–100, how much the inputs agree for this hour. */
	confidence: number;
	/** True when rain for this hour includes the radar nowcast. */
	nowcast?: boolean;
	/** Number of deterministic models and ensemble members that contributed. */
	nModels: number;
	nMembers: number;
}

export interface BlendedDay {
	date: string; // YYYY-MM-DD in Europe/London
	tMin: Quantiles;
	tMax: Quantiles;
	precipTotal: Quantiles;
	/** Probability of ≥0.2 mm over the day, % */
	pop: number;
	gustMax: number;
	windMean: number;
	code: number;
	confidence: number;
	sunHours?: number;
}

export interface ModelWeight {
	model: string;
	family: string;
	label: string;
	/** Normalised weight 0–1 for temperature at lead day 0, used for display. */
	weight: number;
	/** Per lead day weights for temperature. */
	byLead: number[];
	/** True if the weight came from verification rather than priors. */
	verified: boolean;
	samples: number;
}

export interface PointForecast {
	lat: number;
	lon: number;
	name?: string;
	generatedAt: number;
	/** Served from an older forecast because today's Open-Meteo allowance ran low. */
	budgetLimited?: boolean;
	hours: BlendedHour[];
	days: BlendedDay[];
	/** Raw per-model series (deterministic only) for spaghetti plots. */
	models: { model: string; label: string; source: string; times: number[]; values: Partial<Record<VarKey, (number | null)[]>> }[];
	/** Ensemble envelopes per system for temperature and precip. */
	ensembles: { model: string; label: string; members: number }[];
	weights: ModelWeight[];
	sources: SourceStatus[];
	nearestStation?: { id: string; name: string; distKm: number };
	warnings?: Warning[];
}

export interface SourceStatus {
	id: string;
	label: string;
	ok: boolean;
	lastSuccess?: number;
	lastError?: string;
	models?: number;
	note?: string;
}

export interface Observation {
	station: string;
	name: string;
	lat: number;
	lon: number;
	elev?: number;
	t: number;
	temp?: number;
	dewpoint?: number;
	rh?: number;
	windSpeed?: number;
	windDir?: number;
	gust?: number;
	pressure?: number;
	visibility?: number;
	cloud?: number;
	/** 1 if precipitation is being reported, 0 if not. */
	precipFlag?: number;
	wx?: string;
	raw?: string;
	source: string;
}

export interface Warning {
	id: string;
	title: string;
	level: 'yellow' | 'amber' | 'red' | 'unknown';
	type: string;
	link: string;
	published: number;
	description: string;
	region: string;
}

/** Map field variables served by /api/grid. */
export type GridVar = 'temp' | 'precip' | 'windSpeed' | 'gust' | 'cloud' | 'pressure' | 'windU' | 'windV' | 'spread';

export interface GridMeta {
	west: number;
	south: number;
	east: number;
	north: number;
	step: number;
	nx: number;
	ny: number;
	times: number[];
	generatedAt: number;
	models: string[];
}

export interface GridPayload extends GridMeta {
	var: GridVar;
	/** Value = int16 * scale + offset. NaN encoded as -32768. Row-major [t][y][x], y=0 is south. */
	scale: number;
	offset: number;
	data: string; // base64 Int16Array
}

export interface SkillRow {
	model: string;
	label: string;
	variable: string;
	leadDay: number;
	n: number;
	mae: number;
	bias: number;
	rmse: number;
}

export interface SavedLocation {
	id: number;
	name: string;
	lat: number;
	lon: number;
	isHome: boolean;
}

export interface MarineHour {
	t: number;
	waveHeight?: number;
	waveDir?: number;
	wavePeriod?: number;
	windWaveHeight?: number;
	swellHeight?: number;
	swellDir?: number;
	swellPeriod?: number;
	swellPeakPeriod?: number;
	swell2Height?: number;
	swell2Dir?: number;
	swell2Period?: number;
	sst?: number;
	/** Knots. */
	current?: number;
	currentDir?: number;
	/** Modelled sea level relative to mean sea level, m (includes tide and surge). */
	seaLevel?: number;
}

export interface TideEvent {
	t: number;
	type: 'high' | 'low';
	/** Metres: above chart datum for ADMIRALTY, relative to mean sea level when modelled. */
	height: number;
	approximate?: boolean;
}

export interface MarineForecast {
	available: boolean;
	/** Why there's no sea data (inland, or the service failed). */
	reason?: string;
	lat: number;
	lon: number;
	/** Where the marine model cell actually is, and how far from the requested point. */
	cell?: { lat: number; lon: number; distKm: number };
	hours: MarineHour[];
	tides?: {
		source: 'admiralty' | 'model';
		station?: { id: string; name: string; distKm: number };
		/** For ADMIRALTY: heights above chart datum. For the model: relative to mean sea level. */
		datum: 'chart' | 'msl';
		events: TideEvent[];
	};
	generatedAt: number;
}
