// Colour scales, unit formatting and weather-code descriptions for the UI.
import type { GridVar } from '#lib/shared/types.ts';

export type RGBA = [number, number, number, number];
export interface Scale {
	stops: [number, RGBA][];
	unit: string;
	label: string;
	legend: number[];
}

const hex = (h: string, a = 255): RGBA => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), a];

export const SCALES: Record<Exclude<GridVar, 'windU' | 'windV'>, Scale> = {
	temp: {
		label: 'Temperature',
		unit: '°C',
		legend: [-10, -5, 0, 5, 10, 15, 20, 25],
		stops: [
			[-15, hex('#3b2a7a')],
			[-8, hex('#3f4fb0')],
			[-2, hex('#4f8fd6')],
			[2, hex('#86c6e0')],
			[6, hex('#b8e2c3')],
			[10, hex('#e6e79c')],
			[14, hex('#f4c56b')],
			[18, hex('#ee9150')],
			[24, hex('#d9533b')],
			[32, hex('#a3233a')]
		]
	},
	precip: {
		label: 'Rain',
		unit: 'mm/h',
		legend: [0.1, 0.5, 1, 2, 4, 8],
		stops: [
			[0.05, hex('#8fbfea', 0)],
			[0.1, hex('#8fbfea', 120)],
			[0.5, hex('#4a90d9', 200)],
			[1.5, hex('#2f5fd0', 225)],
			[4, hex('#6a3fc0', 235)],
			[10, hex('#c13a9a', 240)],
			[20, hex('#f0c419', 245)]
		]
	},
	windSpeed: {
		label: 'Wind',
		unit: 'km/h',
		legend: [10, 20, 30, 45, 60, 80],
		stops: [
			[0, hex('#dbeef3', 60)],
			[10, hex('#b4dde4', 150)],
			[20, hex('#86cbbd', 190)],
			[32, hex('#d9d27a', 210)],
			[45, hex('#ef9d55', 225)],
			[65, hex('#d9493b', 235)],
			[95, hex('#8a1e5a', 240)]
		]
	},
	gust: {
		label: 'Gusts',
		unit: 'km/h',
		legend: [20, 40, 60, 80, 100],
		stops: [
			[0, hex('#dbeef3', 60)],
			[20, hex('#b4dde4', 150)],
			[35, hex('#86cbbd', 190)],
			[50, hex('#d9d27a', 210)],
			[70, hex('#ef9d55', 225)],
			[90, hex('#d9493b', 235)],
			[120, hex('#8a1e5a', 240)]
		]
	},
	cloud: {
		label: 'Cloud',
		unit: '%',
		legend: [20, 40, 60, 80, 100],
		stops: [
			[5, hex('#6d7889', 0)],
			[30, hex('#6d7889', 60)],
			[70, hex('#59647a', 130)],
			[100, hex('#454f63', 175)]
		]
	},
	pressure: {
		label: 'Pressure',
		unit: 'hPa',
		legend: [970, 990, 1010, 1030],
		stops: [
			[960, hex('#5b6fc8', 190)],
			[990, hex('#a9b7e4', 150)],
			[1013, hex('#eef0f2', 40)],
			[1030, hex('#e8b78f', 150)],
			[1045, hex('#d27f4f', 190)]
		]
	},
	spread: {
		label: 'Model disagreement',
		unit: '°C',
		legend: [0.5, 1, 2, 3, 4],
		stops: [
			[0.3, hex('#d6efe0', 0)],
			[0.8, hex('#b9e0a8', 120)],
			[1.6, hex('#f2d46b', 180)],
			[2.6, hex('#e9884b', 210)],
			[4, hex('#c23b4e', 230)]
		]
	}
};

/** Dark theme: cloud should brighten rather than darken the map. */
export const DARK_CLOUD: Scale['stops'] = [
	[5, hex('#dfe6ef', 0)],
	[30, hex('#dfe6ef', 45)],
	[70, hex('#e9eef5', 110)],
	[100, hex('#f4f7fa', 165)]
];

export function colourAt(stops: Scale['stops'], v: number): RGBA {
	if (!Number.isFinite(v)) return [0, 0, 0, 0];
	if (v <= stops[0][0]) return stops[0][1];
	for (let i = 1; i < stops.length; i++) {
		const [b, cb] = stops[i];
		if (v <= b) {
			const [a, ca] = stops[i - 1];
			const f = (v - a) / (b - a);
			return [ca[0] + (cb[0] - ca[0]) * f, ca[1] + (cb[1] - ca[1]) * f, ca[2] + (cb[2] - ca[2]) * f, ca[3] + (cb[3] - ca[3]) * f];
		}
	}
	return stops[stops.length - 1][1];
}

export function cssColour(stops: Scale['stops'], v: number, alpha?: number) {
	const [r, g, b, a] = colourAt(stops, v);
	return `rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${alpha ?? (a / 255).toFixed(2)})`;
}

// ---------- units ----------

export type WindUnit = 'kmh' | 'mph' | 'kt' | 'ms';
export const WIND_UNITS: Record<WindUnit, { label: string; f: number }> = {
	kmh: { label: 'km/h', f: 1 },
	mph: { label: 'mph', f: 0.621371 },
	kt: { label: 'kt', f: 0.539957 },
	ms: { label: 'm/s', f: 1 / 3.6 }
};

export function wind(kmh: number | undefined, u: WindUnit) {
	if (kmh === undefined || !Number.isFinite(kmh)) return '–';
	return String(Math.round(kmh * WIND_UNITS[u].f));
}

export function temp(c: number | undefined, digits = 0) {
	if (c === undefined || !Number.isFinite(c)) return '–';
	const v = digits ? c.toFixed(digits) : String(Math.round(c));
	return v === '-0' ? '0' : v.replace('-', '−');
}

export function compass(deg: number | undefined) {
	if (deg === undefined) return '';
	const pts = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
	return pts[Math.round(deg / 22.5) % 16];
}

const TZ = 'Europe/London';
export const fmtHour = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const fmtDay = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short' });
export const fmtDayLong = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'short' });
export const fmtDayTime = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function dayLabel(date: string, today = new Date()) {
	const t = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(today);
	const tm = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(today.getTime() + 86400000));
	if (date === t) return 'Today';
	if (date === tm) return 'Tomorrow';
	return fmtDay.format(new Date(date + 'T12:00:00Z'));
}

export function ago(t: number | undefined | null) {
	if (!t) return 'never';
	const m = Math.round((Date.now() - t) / 60000);
	if (m < 1) return 'just now';
	if (m < 60) return `${m} min ago`;
	const h = Math.round(m / 60);
	if (h < 48) return `${h} h ago`;
	return `${Math.round(h / 24)} days ago`;
}

// ---------- weather codes ----------

export type Glyph = 'clear' | 'mostly-clear' | 'partly' | 'cloudy' | 'fog' | 'drizzle' | 'rain' | 'heavy-rain' | 'showers' | 'sleet' | 'snow' | 'thunder';

export function describe(code: number | undefined): { text: string; glyph: Glyph } {
	switch (code) {
		case 0:
			return { text: 'Clear', glyph: 'clear' };
		case 1:
			return { text: 'Mostly clear', glyph: 'mostly-clear' };
		case 2:
			return { text: 'Partly cloudy', glyph: 'partly' };
		case 3:
			return { text: 'Cloudy', glyph: 'cloudy' };
		case 45:
		case 48:
			return { text: 'Fog', glyph: 'fog' };
		case 51:
		case 53:
		case 55:
			return { text: 'Drizzle', glyph: 'drizzle' };
		case 61:
			return { text: 'Light rain', glyph: 'rain' };
		case 63:
			return { text: 'Rain', glyph: 'rain' };
		case 65:
			return { text: 'Heavy rain', glyph: 'heavy-rain' };
		case 66:
		case 67:
			return { text: 'Sleet', glyph: 'sleet' };
		case 71:
			return { text: 'Light snow', glyph: 'snow' };
		case 73:
			return { text: 'Snow', glyph: 'snow' };
		case 75:
		case 77:
			return { text: 'Heavy snow', glyph: 'snow' };
		case 80:
			return { text: 'Light showers', glyph: 'showers' };
		case 81:
			return { text: 'Showers', glyph: 'showers' };
		case 82:
			return { text: 'Heavy showers', glyph: 'showers' };
		case 85:
		case 86:
			return { text: 'Snow showers', glyph: 'snow' };
		case 95:
		case 96:
		case 99:
			return { text: 'Thunderstorms', glyph: 'thunder' };
		default:
			return { text: '–', glyph: 'cloudy' };
	}
}
