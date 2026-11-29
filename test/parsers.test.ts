import { describe, expect, it } from 'vitest';
import { parseDeterministic, parseEnsemble } from '../src/lib/server/sources/openmeteo.ts';
import { parseMetNo, symbolToWmo } from '../src/lib/server/sources/metno.ts';
import { parseMetar, cloudPct, precipFlag } from '../src/lib/server/sources/metar.ts';
import { parseSpot, parseWarningsRss } from '../src/lib/server/sources/metoffice.ts';

// Fixtures follow the documented response shapes of each API.

describe('open-meteo', () => {
	it('parses multi-model responses with model-suffixed columns, dropping out-of-domain models', () => {
		const resp = {
			latitude: 55.95,
			longitude: -3.19,
			hourly: {
				time: [1795950000, 1795953600],
				temperature_2m_ecmwf_ifs025: [5.1, 5.4],
				temperature_2m_icon_d2: [null, null],
				wind_speed_10m_ecmwf_ifs025: [20, 22],
				wind_speed_10m_icon_d2: [null, null]
			}
		};
		const s = parseDeterministic(resp, ['ecmwf_ifs025', 'icon_d2'], ['temp', 'windSpeed']);
		expect(s).toHaveLength(1);
		expect(s[0].model).toBe('ecmwf_ifs025');
		expect(s[0].times[0]).toBe(1795950000_000);
		expect(s[0].values.temp).toEqual([5.1, 5.4]);
	});

	it('parses single-model responses with plain columns', () => {
		const resp = { latitude: 1, longitude: 1, hourly: { time: [1], temperature_2m: [3] } };
		const s = parseDeterministic(resp, ['gfs_global'], ['temp']);
		expect(s[0].values.temp).toEqual([3]);
	});

	it('parses ensemble members (with and without model suffix)', () => {
		const resp = {
			latitude: 1,
			longitude: 1,
			hourly: {
				time: [1, 2],
				temperature_2m: [1, 2],
				temperature_2m_member01: [1.5, 2.5],
				temperature_2m_member02_gfs025: [0.5, 1.5],
				precipitation_member01: [0, 0.4]
			}
		};
		const s = parseEnsemble(resp, 'gfs025', ['temp', 'precip']);
		expect(s.map((x) => x.member)).toEqual([0, 1, 2]);
		expect(s[1].values.precip).toEqual([0, 0.4]);
		expect(s[2].values.temp).toEqual([0.5, 1.5]);
		expect(s.every((x) => x.kind === 'ens')).toBe(true);
	});
});

describe('met norway', () => {
	it('maps symbols and converts units', () => {
		expect(symbolToWmo('lightrainshowers_day')).toBe(80);
		expect(symbolToWmo('heavyrainandthunder')).toBe(95);
		const s = parseMetNo({
			properties: {
				timeseries: [
					{
						time: '2026-11-29T12:00:00Z',
						data: {
							instant: { details: { air_temperature: 6.2, wind_speed: 5, wind_from_direction: 240, air_pressure_at_sea_level: 1002.1, cloud_area_fraction: 80 } },
							next_1_hours: { summary: { symbol_code: 'rain' }, details: { precipitation_amount: 0.8, probability_of_precipitation: 70 } }
						}
					},
					{
						time: '2026-12-02T12:00:00Z',
						data: {
							instant: { details: { air_temperature: 3 } },
							next_6_hours: { summary: { symbol_code: 'cloudy' }, details: { precipitation_amount: 1.2 } }
						}
					}
				]
			}
		});
		expect(s.values.windSpeed![0]).toBeCloseTo(18);
		expect(s.values.precip![0]).toBe(0.8);
		expect(s.values.precip![1]).toBeCloseTo(0.2);
		expect(s.values.code).toEqual([63, 3]);
		expect(s.values.pop![0]).toBe(70);
	});
});

describe('metar', () => {
	it('parses an AWC JSON report', () => {
		const o = parseMetar({
			icaoId: 'EGPH',
			name: 'Edinburgh Arpt',
			lat: 55.95,
			lon: -3.372,
			obsTime: 1795950000,
			temp: 6,
			dewp: 4,
			wdir: 250,
			wspd: 14,
			wgst: 26,
			visib: '6+',
			altim: 1003,
			wxString: '-RA',
			clouds: [{ cover: 'FEW', base: 1500 }, { cover: 'BKN', base: 3000 }],
			rawOb: 'EGPH 291150Z 25014G26KT 9999 -RA FEW015 BKN030 06/04 Q1003'
		});
		expect(o.windSpeed).toBeCloseTo(25.93, 1);
		expect(o.gust).toBeCloseTo(48.15, 1);
		expect(o.cloud).toBe(75);
		expect(o.precipFlag).toBe(1);
		expect(o.pressure).toBe(1003);
		expect(o.t).toBe(1795950000_000);
	});
	it('handles CAVOK, vicinity showers and variable winds', () => {
		expect(cloudPct([], 'EGPH 291150Z 25010KT CAVOK 08/03 Q1020')).toBe(0);
		expect(precipFlag('VCSH')).toBe(0);
		expect(precipFlag('SHRA')).toBe(1);
		const o = parseMetar({ icaoId: 'X', lat: 0, lon: 0, obsTime: 1, wdir: 'VRB', wspd: 2 });
		expect(o.windDir).toBeUndefined();
	});
});

describe('met office', () => {
	it('parses Global Spot hourly', () => {
		const s = parseSpot({
			features: [
				{
					geometry: { coordinates: [-3.19, 55.95, 50] },
					properties: {
						location: { name: 'Edinburgh' },
						timeSeries: [
							{ time: '2026-11-29T12:00Z', screenTemperature: 6.5, windSpeed10m: 7, windGustSpeed10m: 14, mslp: 100210, significantWeatherCode: 12, totalPrecipAmount: 0.4, probOfPrecipitation: 60 }
						]
					}
				}
			]
		})!;
		expect(s.values.pressure![0]).toBeCloseTo(1002.1);
		expect(s.values.windSpeed![0]).toBeCloseTo(25.2);
		expect(s.values.code![0]).toBe(61);
		expect(s.values.pop![0]).toBe(60);
	});

	it('parses warnings RSS', () => {
		const xml = `<rss><channel><item><title>Yellow warning of wind affecting Central, Tayside &amp; Fife</title><link>https://www.metoffice.gov.uk/x</link><description><![CDATA[Strong winds expected]]></description><pubDate>Sun, 29 Nov 2026 09:00:00 GMT</pubDate><guid>abc</guid></item></channel></rss>`;
		const w = parseWarningsRss(xml, 'ta');
		expect(w).toHaveLength(1);
		expect(w[0].level).toBe('yellow');
		expect(w[0].type).toBe('wind');
		expect(w[0].title).toContain('Tayside & Fife');
	});
});
