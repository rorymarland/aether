// Synthetic weather for development and demos (AETHER_MOCK=1).
//
// A "truth" atmosphere (a travelling Atlantic low with a frontal rain band, a diurnal cycle and a
// north–south temperature gradient) is sampled by fake models that each have their own
// characteristic position/timing error growth, bias and noise. Observations are truth plus
// instrument noise. Because model quality differs in a known way, the verification loop should
// rediscover the ranking, which makes mock mode a genuine end-to-end test of the blender.
import { DET_MODELS, ENS_MODELS } from '#lib/shared/models.ts';
import type { Observation, Series, VarKey, Warning } from '#lib/shared/types.ts';

const HOUR = 3600_000;
const DEG = Math.PI / 180;

function hash(...parts: (string | number)[]): number {
	let h = 2166136261;
	const s = parts.join('|');
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	h ^= h >>> 13;
	h = Math.imul(h, 0x5bd1e995);
	h ^= h >>> 15;
	return (h >>> 0) / 4294967296;
}
/** Approx. standard normal from a hash. */
function gauss(...parts: (string | number)[]): number {
	const u1 = Math.max(1e-9, hash(...parts, 'a'));
	const u2 = hash(...parts, 'b');
	return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

interface State {
	temp: number;
	dewpoint: number;
	pressure: number;
	windSpeed: number;
	windDir: number;
	gust: number;
	precip: number;
	cloud: number;
	cloudLow: number;
	cloudMid: number;
	cloudHigh: number;
	visibility: number;
	cape: number;
	radiation: number;
	snow: number;
	rh: number;
	apparent: number;
	code: number;
}

const PERIOD = 4.5 * 24 * HOUR;

function lowCentre(t: number): { lat: number; lon: number; depth: number } {
	const phase = ((t % PERIOD) + PERIOD) % PERIOD / PERIOD; // 0..1
	const cycle = Math.floor(t / PERIOD);
	return {
		lon: -30 + phase * 45,
		lat: 57 + 4 * Math.sin(phase * Math.PI) + 3 * (hash('cyc', cycle) - 0.5),
		depth: 22 + 12 * hash('depth', cycle)
	};
}

function pressureAt(lat: number, lon: number, t: number): number {
	const c = lowCentre(t);
	const dx = (lon - c.lon) * Math.cos(lat * DEG);
	const dy = lat - c.lat;
	const r2 = dx * dx + dy * dy;
	const high = 8 * Math.exp(-((lat - 45) ** 2 + ((lon + 15) * 0.7) ** 2) / 80);
	return 1013 - c.depth * Math.exp(-r2 / (2 * 6.5 * 6.5)) + high + 0.4 * (lat - 55) * 0;
}

export function truth(lat: number, lon: number, t: number): State {
	const c = lowCentre(t);
	const dx = (lon - c.lon) * Math.cos(lat * DEG);
	const dy = lat - c.lat;
	const r = Math.sqrt(dx * dx + dy * dy);
	const ang = Math.atan2(dy, dx); // 0 = east of centre

	const p = pressureAt(lat, lon, t);
	// Geostrophic-ish wind from the pressure gradient (NH: low pressure on the left).
	const e = 0.25;
	const dpdx = (pressureAt(lat, lon + e, t) - pressureAt(lat, lon - e, t)) / (2 * e * Math.cos(lat * DEG));
	const dpdy = (pressureAt(lat + e, lon, t) - pressureAt(lat - e, lon, t)) / (2 * e);
	let u = -dpdy * 9;
	let v = dpdx * 9;
	// Surface friction backs the wind slightly towards low pressure.
	const fr = 20 * DEG;
	[u, v] = [u * Math.cos(fr) - v * Math.sin(fr), u * Math.sin(fr) + v * Math.cos(fr)];
	const speed = Math.min(110, Math.hypot(u, v) * 1.0 + 6);
	const dir = (Math.atan2(-u, -v) / DEG + 360) % 360;

	const hourUtc = new Date(t).getUTCHours() + new Date(t).getUTCMinutes() / 60;
	const diurnal = 2.8 * Math.sin((2 * Math.PI * (hourUtc - 9)) / 24);
	// Warm sector: south-east quadrant of the low.
	const warm = 3.5 * Math.exp(-((r - 4) ** 2) / 18) * Math.max(0, Math.cos(ang + Math.PI / 4));
	const land = lon > -8 && lon < 2 && lat < 59 ? 1 : 0.6;
	const temp = 10.5 - 0.55 * (lat - 50) + diurnal * land + warm - 0.2 * Math.max(0, lon + 2);

	// Frontal band curling around the low, plus scattered showers in the cold air.
	const band = Math.exp(-((r - 5.5) ** 2) / 3) * Math.max(0, Math.cos(ang - 0.3));
	// Showers drift with a WSW steering flow (~45 km/h) and slowly grow and decay.
	const th = t / HOUR;
	const sx = (lon - 0.62 * th) * 3.1;
	const sy = (lat - 0.12 * th) * 5.3;
	const cell = Math.sin(sx) * Math.sin(sy) + 0.6 * Math.sin(sx * 1.7 + 0.8 + th * 0.15) * Math.sin(sy * 1.9 - 0.4) + 0.35 * Math.sin(sx * 3.3 - th * 0.2) * Math.sin(sy * 2.9 + 1.1);
	const showers = Math.max(0, cell - 0.95) * 5 * (r > 6 ? 1 : 0.25);
	const precip = Math.max(0, 3.2 * band + showers - 0.15);

	const cloudLow = Math.min(100, 100 * (band * 1.1 + 0.25 * Math.exp(-(r * r) / 200) + showers * 0.2));
	const cloudMid = Math.min(100, 100 * (band * 0.9 + 0.15));
	const cloudHigh = Math.min(100, 100 * Math.exp(-((r - 9) ** 2) / 20) * Math.max(0, Math.cos(ang)) + 10);
	const cloud = Math.min(100, Math.max(cloudLow, cloudMid * 0.8, cloudHigh * 0.6));
	const dewpoint = temp - (1 + 4 * (1 - cloud / 100));
	const rh = 100 * Math.exp((17.62 * dewpoint) / (243.12 + dewpoint)) / Math.exp((17.62 * temp) / (243.12 + temp));
	const sunUp = Math.max(0, Math.sin((2 * Math.PI * (hourUtc - 6)) / 24));
	const radiation = 250 * sunUp * (1 - (cloud / 100) * 0.75);
	const code = precip > 2.5 ? 65 : precip > 0.8 ? 63 : precip > 0.1 ? (showers > band ? 80 : 61) : cloud > 85 ? 3 : cloud > 45 ? 2 : cloud > 15 ? 1 : 0;
	return {
		temp,
		dewpoint,
		pressure: p,
		windSpeed: speed,
		windDir: dir,
		gust: speed * 1.45 + 4,
		precip,
		cloud,
		cloudLow,
		cloudMid,
		cloudHigh,
		visibility: precip > 1 ? 4000 : 20000,
		cape: showers > 0 ? 150 : 0,
		radiation,
		snow: temp < 1 ? precip * 0.7 : 0,
		rh,
		apparent: temp - speed * 0.08,
		code
	};
}

/** Model "skill" knobs: position error (deg per day of lead), timing error, temp bias, noise. */
function knobs(model: string) {
	const info = DET_MODELS.find((m) => m.id === model);
	const q = info ? info.prior[Math.min(1, info.prior.length - 1)] : 1.1; // ~0.8..1.2
	return {
		pos: 0.55 * q ** 3,
		timing: 1.2 * q ** 2,
		bias: (hash('bias', model) - 0.5) * 1.6 * q,
		noise: 0.35 * q
	};
}

function modelState(model: string, member: number, lat: number, lon: number, t: number, issued: number): State {
	const k = knobs(model);
	const leadDays = Math.max(0, (t - issued) / (24 * HOUR));
	const run = Math.floor(issued / (6 * HOUR));
	const g = (name: string) => gauss(model, member, run, name);
	const shiftLat = g('lat') * k.pos * (0.3 + leadDays);
	const shiftLon = g('lon') * k.pos * 1.5 * (0.3 + leadDays);
	const shiftT = g('t') * k.timing * (0.3 + leadDays) * HOUR;
	const s = truth(lat + shiftLat, lon + shiftLon, t + shiftT);
	const n = gauss(model, member, run, Math.floor(t / HOUR), Math.round(lat * 10), Math.round(lon * 10)) * k.noise;
	s.temp += k.bias + n;
	s.dewpoint += k.bias * 0.7 + n;
	s.windSpeed = Math.max(0, s.windSpeed * (1 + 0.08 * g('w')) + n * 2);
	s.gust = Math.max(s.windSpeed, s.gust * (1 + 0.1 * g('g')));
	s.pressure += g('p') * 0.6 * (0.3 + leadDays);
	s.precip = Math.max(0, s.precip * (1 + 0.3 * g('pr')));
	return s;
}

const KEYS: VarKey[] = ['temp', 'apparent', 'dewpoint', 'rh', 'precip', 'snow', 'cloud', 'cloudLow', 'cloudMid', 'cloudHigh', 'pressure', 'windSpeed', 'windDir', 'gust', 'visibility', 'cape', 'radiation', 'code'];

function hoursFrom(start: number, n: number) {
	return Array.from({ length: n }, (_, i) => start + i * HOUR);
}

function issuedNow(model: string) {
	const now = Date.now();
	const every = model.includes('2km') || model.includes('d2') || model.includes('harmonie') ? HOUR * 3 : HOUR * 6;
	return Math.floor((now - 3 * HOUR) / every) * every; // model output arrives ~3h after the run
}

function seriesFor(model: string, member: number | undefined, lat: number, lon: number, times: number[], vars: VarKey[], issued: number, kind: 'det' | 'ens', maxDays: number): Series {
	const values: Series['values'] = {};
	for (const v of vars) values[v] = [];
	for (const t of times) {
		const inRange = t - issued <= maxDays * 24 * HOUR;
		const s = inRange ? modelState(model, member ?? -1, lat, lon, t, issued) : null;
		for (const v of vars) values[v]!.push(s ? round(s[v as keyof State] as number) : null);
	}
	return { source: kind === 'det' ? 'open-meteo' : 'open-meteo', model, kind, member, times, values };
}

function round(x: number) {
	return Math.round(x * 100) / 100;
}

function inDomain(model: string, lat: number, lon: number) {
	if (model === 'icon_d2') return lat > 43 && lat < 56.5 && lon > -4 && lon < 20;
	if (model === 'meteofrance_arome_france_hd') return lat < 55.4 && lon > -12;
	if (model === 'ukmo_uk_deterministic_2km') return lat > 48 && lat < 62 && lon > -12 && lon < 5;
	return true;
}

export function mockDeterministic(lats: number[], lons: number[], models: string[], vars: VarKey[], days: number): Series[][] {
	const start = Math.floor(Date.now() / HOUR) * HOUR - 2 * HOUR;
	const times = hoursFrom(start, days * 24);
	return lats.map((lat, i) =>
		models
			.filter((m) => inDomain(m, lat, lons[i]))
			.map((m) => seriesFor(m, undefined, lat, lons[i], times, vars, issuedNow(m), 'det', DET_MODELS.find((x) => x.id === m)?.maxDays ?? 7))
	);
}

export function mockEnsemble(lat: number, lon: number, model: string, vars: VarKey[], days: number): Series[] {
	const info = ENS_MODELS.find((m) => m.id === model);
	const n = info?.members ?? 10;
	const start = Math.floor(Date.now() / HOUR) * HOUR - 2 * HOUR;
	const times = hoursFrom(start, days * 24);
	const issued = Math.floor((Date.now() - 6 * HOUR) / (12 * HOUR)) * 12 * HOUR;
	// Ensembles sample the parent model's error distribution.
	const parent = model.startsWith('ukmo') ? 'ukmo_global_deterministic_10km' : model.startsWith('icon') ? 'icon_global' : model.startsWith('gfs') ? 'gfs_global' : model.startsWith('gem') ? 'gem_global' : 'ecmwf_ifs025';
	return Array.from({ length: n }, (_, m) => {
		const s = seriesFor(parent, m, lat, lon, times, vars, issued, 'ens', info?.maxDays ?? 7);
		s.model = model;
		s.member = m;
		return s;
	});
}

export function mockMetNo(lat: number, lon: number): Series[] {
	const start = Math.floor(Date.now() / HOUR) * HOUR;
	const times = hoursFrom(start, 9 * 24);
	return [{ ...seriesFor('metno_locationforecast', undefined, lat, lon, times, KEYS, issuedNow('metno'), 'det', 9), source: 'met-norway' }];
}

export function mockSpot(lat: number, lon: number): Series[] {
	const start = Math.floor(Date.now() / HOUR) * HOUR;
	const times = hoursFrom(start, 7 * 24);
	return [{ ...seriesFor('metoffice_global_spot', undefined, lat, lon, times, KEYS, issuedNow('spot'), 'det', 7), source: 'met-office' }];
}

export function mockPreviousRuns(lat: number, lon: number, models: string[], vars: VarKey[], pastDays: number, maxLeadDay = 5) {
	const out: { model: string; var: VarKey; leadDay: number; t: number; value: number }[] = [];
	const now = Date.now();
	const start = Math.floor((now - pastDays * 24 * HOUR) / HOUR) * HOUR;
	for (const model of models) {
		if (!inDomain(model, lat, lon)) continue;
		const maxDays = DET_MODELS.find((x) => x.id === model)?.maxDays ?? 7;
		for (let t = start; t <= now; t += HOUR) {
			for (let d = 0; d <= Math.min(maxLeadDay, Math.floor(maxDays) - 1); d++) {
				const issued = Math.floor((t - d * 24 * HOUR - 4 * HOUR) / (6 * HOUR)) * 6 * HOUR;
				const s = modelState(model, -1, lat, lon, t, issued);
				for (const v of vars) out.push({ model, var: v, leadDay: d, t, value: round(s[v as keyof State] as number) });
			}
		}
	}
	return out;
}

export const MOCK_STATIONS = [
	['EGPH', 'Edinburgh', 55.95, -3.372],
	['EGPF', 'Glasgow', 55.872, -4.433],
	['EGPK', 'Prestwick', 55.509, -4.587],
	['EGPD', 'Aberdeen', 57.204, -2.2],
	['EGPE', 'Inverness', 57.543, -4.048],
	['EGPN', 'Dundee', 56.452, -3.026],
	['EGQL', 'Leuchars', 56.373, -2.869],
	['EGPO', 'Stornoway', 58.216, -6.331],
	['EGPC', 'Wick', 58.459, -3.093],
	['EGPB', 'Sumburgh', 59.879, -1.296],
	['EGNT', 'Newcastle', 55.038, -1.692],
	['EGNM', 'Leeds Bradford', 53.866, -1.661],
	['EGCC', 'Manchester', 53.354, -2.275],
	['EGGP', 'Liverpool', 53.334, -2.85],
	['EGAA', 'Belfast', 54.658, -6.216],
	['EGBB', 'Birmingham', 52.454, -1.748],
	['EGLL', 'London Heathrow', 51.477, -0.461],
	['EGGD', 'Bristol', 51.383, -2.719],
	['EGHH', 'Bournemouth', 50.78, -1.843],
	['EGFF', 'Cardiff', 51.397, -3.343],
	['EIDW', 'Dublin', 53.421, -6.27],
	['EGNX', 'East Midlands', 52.831, -1.328],
	['EGSH', 'Norwich', 52.676, 1.283],
	['EGDR', 'Culdrose', 50.086, -5.256]
] as const;

export function mockMetar(south: number, west: number, north: number, east: number, hours = 2): Observation[] {
	const now = Date.now();
	const out: Observation[] = [];
	for (const [id, name, lat, lon] of MOCK_STATIONS) {
		if (lat < south || lat > north || lon < west || lon > east) continue;
		for (let h = 0; h < hours; h++) {
			const t = Math.floor(now / (30 * 60_000)) * 30 * 60_000 - h * 30 * 60_000 - 10 * 60_000;
			out.push(mockOb(id, name, lat, lon, t));
		}
	}
	return out;
}

export function mockMetarHistory(ids: string[], hours: number): Observation[] {
	const now = Date.now();
	const out: Observation[] = [];
	for (const [id, name, lat, lon] of MOCK_STATIONS) {
		if (!ids.includes(id)) continue;
		for (let h = 0; h < hours; h++) {
			const t = Math.floor(now / HOUR) * HOUR - h * HOUR - 10 * 60_000;
			out.push(mockOb(id, name, lat, lon, t));
		}
	}
	return out;
}

function mockOb(id: string, name: string, lat: number, lon: number, t: number): Observation {
	const s = truth(lat, lon, t);
	const n = (k: string, sd: number) => gauss('ob', id, t, k) * sd;
	const temp = Math.round(s.temp + n('t', 0.3));
	return {
		station: id,
		name,
		lat,
		lon,
		t,
		temp,
		dewpoint: Math.round(s.dewpoint + n('d', 0.4)),
		windSpeed: Math.max(0, Math.round((s.windSpeed + n('w', 3)) / 1.852) * 1.852),
		windDir: Math.round(s.windDir / 10) * 10,
		gust: s.gust > s.windSpeed + 18 ? s.gust : s.windSpeed,
		pressure: Math.round(s.pressure + n('p', 0.3)),
		visibility: s.visibility > 9999 ? 10000 : s.visibility,
		cloud: s.cloud > 90 ? 100 : s.cloud > 60 ? 75 : s.cloud > 30 ? 44 : s.cloud > 8 ? 19 : 0,
		precipFlag: s.precip > 0.1 ? 1 : 0,
		wx: s.precip > 2 ? '+RA' : s.precip > 0.5 ? 'RA' : s.precip > 0.1 ? '-RA' : undefined,
		raw: `${id} ${new Date(t).toISOString().slice(8, 10)}${new Date(t).toISOString().slice(11, 13)}${new Date(t).toISOString().slice(14, 16)}Z (mock) ${temp}C`,
		source: 'metar'
	};
}

export function mockWarnings(): Warning[] {
	const c = lowCentre(Date.now());
	if (c.depth < 28) return [];
	return [
		{
			id: 'mock-1',
			title: 'Yellow warning of wind affecting Central, Tayside & Fife (mock)',
			level: 'yellow',
			type: 'wind',
			link: 'https://www.metoffice.gov.uk/weather/warnings-and-advice/uk-warnings',
			published: Date.now() - 3 * HOUR,
			description: 'Strong winds may lead to some disruption. This is mock data.',
			region: 'UK'
		}
	];
}
