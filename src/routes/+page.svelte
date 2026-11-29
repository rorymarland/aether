<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import * as maplibregl from 'maplibre-gl';
	import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
	import type { Map as MLMap, StyleSpecification, GeoJSONSource, ImageSource } from 'maplibre-gl';
	import type { Observation, PointForecast, SavedLocation } from '#lib/shared/types.ts';
	import { loadField, type Field, clearFieldCache } from '#lib/client/grid.ts';
	import { renderField, isobars, WindParticles } from '#lib/client/map/render.ts';
	import { addTerrain, set3D, setTerrainVisible, setupTerrainProtocols, tuneBasemap } from '#lib/client/map/terrain.ts';
	import { SCALES, DARK_CLOUD, WIND_UNITS, cssColour, temp, wind, fmtHour, ago, type WindUnit } from '#lib/client/scales.ts';
	import Panel from '#lib/client/components/Panel.svelte';
	import Timeline from '#lib/client/components/Timeline.svelte';
	import Legend from '#lib/client/components/Legend.svelte';
	import { RadarFrames, makeLut, RADAR_LEGEND, intensityWord, type RadarMeta } from '#lib/client/radar.ts';

	type LayerId = 'radar' | 'temp' | 'precip' | 'windSpeed' | 'gust' | 'cloud' | 'pressure' | 'spread';
	type FieldLayer = Exclude<LayerId, 'radar'>;
	type Kind = 'obs' | 'interp' | 'nowcast' | 'model';
	const LAYERS: { id: LayerId; label: string }[] = [
		{ id: 'radar', label: 'Radar' },
		{ id: 'temp', label: 'Temperature' },
		{ id: 'precip', label: 'Rain' },
		{ id: 'windSpeed', label: 'Wind' },
		{ id: 'gust', label: 'Gusts' },
		{ id: 'cloud', label: 'Cloud' },
		{ id: 'pressure', label: 'Pressure' },
		{ id: 'spread', label: 'Disagreement' }
	];

	// ---------- persisted UI preferences ----------
	const stored = (k: string, d: string) => {
		try {
			return localStorage.getItem(`aether:${k}`) ?? d;
		} catch {
			return d;
		}
	};
	const persist = (k: string, v: string) => {
		try {
			localStorage.setItem(`aether:${k}`, v);
		} catch {
			/* storage unavailable */
		}
	};

	let theme = $state<'light' | 'dark'>('light');
	let windUnit = $state<WindUnit>('kmh');
	let layer = $state<LayerId>('temp');
	let showParticles = $state(true);
	let showIsobars = $state(true);
	let showStations = $state(true);
	let showTerrain = $state(true);
	let show3D = $state(false);

	// ---------- data ----------
	let field = $state<Field | null>(null);
	let fieldU: Field | null = null;
	let fieldV: Field | null = null;
	let fieldP: Field | null = null;
	let timeIndex = $state(0);
	let playing = $state(false);
	// ---------- radar ----------
	const radar = new RadarFrames();
	let radarMeta = $state<RadarMeta | null>(null);
	let radarLoaded = $state(0); // bumps as frames arrive, to re-render
	let radarCanvas: HTMLCanvasElement | null = null;
	let lut = makeLut(false);

	/** One timeline: radar frames (observed, interpolated, nowcast), then hourly model fields. */
	const timeline = $derived.by((): { t: number; kind: Kind }[] => {
		const model = (field?.times ?? []).map((t) => ({ t, kind: 'model' as Kind }));
		if (layer !== 'radar' || !radarMeta?.available) return model;
		const frames = radarMeta.frames.map((f) => ({ t: f.t, kind: f.kind as Kind }));
		const end = frames[frames.length - 1]?.t ?? 0;
		// Continue with the blended model rain for the next day once the nowcast runs out.
		return [...frames, ...model.filter((m) => m.t > end && m.t <= end + 24 * 3600_000)];
	});
	let times = $derived(timeline.map((x) => x.t));
	let kinds = $derived(timeline.map((x) => x.kind));
	const currentKind = $derived(timeline[timeIndex]?.kind ?? 'model');
	let gridMissing = $state(false);

	let forecast = $state<PointForecast | null>(null);
	let loadingPoint = $state(false);
	let pointError = $state<string | null>(null);
	let panelOpen = $state(true);
	let expanded = $state(false);
	let selectedTime = $state(Date.now());
	let locations = $state<SavedLocation[]>([]);
	let obs = $state<(Observation & { verified: boolean })[]>([]);

	let query = $state('');
	let results = $state<{ name: string; lat: number; lon: number; admin?: string; country?: string }[]>([]);
	let hoverReadout = $state<{ x: number; y: number; text: string } | null>(null);

	let mapEl: HTMLDivElement;
	let map: MLMap | null = null;
	let particles: WindParticles | null = null;
	let pointMarker: maplibregl.Marker | null = null;
	let savedMarkers: maplibregl.Marker[] = [];
	let hasGlyphs = false;
	let playTimer: ReturnType<typeof setInterval> | null = null;

	// ---------- basemap ----------
	const STYLE_URL = { light: 'https://tiles.openfreemap.org/styles/positron', dark: 'https://tiles.openfreemap.org/styles/dark' };

	function fallbackStyle(dark: boolean): StyleSpecification {
		return {
			version: 8,
			sources: { land: { type: 'geojson', data: '/land-50m-europe.geojson' } },
			layers: [
				{ id: 'bg', type: 'background', paint: { 'background-color': dark ? '#0f1620' : '#dde6ee' } },
				{ id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': dark ? '#1b2533' : '#f5f6f4' } },
				{ id: 'coast', type: 'line', source: 'land', paint: { 'line-color': dark ? '#3c4a5c' : '#9aa6b3', 'line-width': 0.7 } }
			]
		};
	}

	async function styleFor(t: 'light' | 'dark'): Promise<StyleSpecification> {
		try {
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), 6000);
			const r = await fetch(STYLE_URL[t], { signal: ctrl.signal });
			clearTimeout(timer);
			if (!r.ok) throw new Error(String(r.status));
			return (await r.json()) as StyleSpecification;
		} catch {
			return fallbackStyle(t === 'dark');
		}
	}

	function firstSymbolId(): string | undefined {
		return map?.getStyle().layers.find((l) => l.type === 'symbol')?.id;
	}

	function addOverlays() {
		if (!map) return;
		hasGlyphs = !!map.getStyle().glyphs;
		const before = firstSymbolId();
		const { west, east, north, south } = field?.meta ?? { west: -11, east: 2.5, north: 61, south: 49.5 };
		if (!map.getSource('field')) {
			map.addSource('field', {
				type: 'image',
				url: 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==',
				coordinates: [
					[west, north],
					[east, north],
					[east, south],
					[west, south]
				]
			});
			map.addLayer({ id: 'field', type: 'raster', source: 'field', paint: { 'raster-opacity': 0.72, 'raster-resampling': 'linear', 'raster-fade-duration': 0 } }, before);
		}
		if (!map.getSource('coast')) {
			// Crisp coastline drawn above the field so land stays readable under any layer.
			map.addSource('coast', { type: 'geojson', data: '/land-50m-europe.geojson' });
			map.addLayer(
				{ id: 'coast-overlay', type: 'line', source: 'coast', paint: { 'line-color': theme === 'dark' ? 'rgba(230,236,243,0.55)' : 'rgba(27,36,48,0.45)', 'line-width': ['interpolate', ['linear'], ['zoom'], 4, 0.6, 9, 1.4] } },
				before
			);
		}
		ensureRadarSource();
		if (!map.getSource('isobars')) {
			map.addSource('isobars', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
			map.addLayer(
				{
					id: 'isobars',
					type: 'line',
					source: 'isobars',
					paint: {
						'line-color': theme === 'dark' ? 'rgba(230,236,243,0.6)' : 'rgba(27,36,48,0.55)',
						'line-width': ['case', ['get', 'major'], 1.3, 0.7]
					}
				},
				before
			);
			if (hasGlyphs) {
				map.addLayer({
					id: 'isobar-labels',
					type: 'symbol',
					source: 'isobars',
					filter: ['get', 'major'],
					layout: { 'symbol-placement': 'line', 'symbol-spacing': 260, 'text-field': ['to-string', ['get', 'hpa']], 'text-size': 10.5, 'text-font': ['Noto Sans Regular'] },
					paint: { 'text-color': theme === 'dark' ? '#e6ecf3' : '#1b2430', 'text-halo-color': theme === 'dark' ? '#0f1620' : '#ffffff', 'text-halo-width': 1.4 }
				});
			}
		}
		if (!map.getSource('stations')) {
			map.addSource('stations', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
			map.addLayer({
				id: 'stations',
				type: 'circle',
				source: 'stations',
				paint: {
					'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 4.5, 9, 9],
					'circle-color': ['get', 'colour'],
					'circle-stroke-color': theme === 'dark' ? '#e6ecf3' : '#1b2430',
					'circle-stroke-width': ['case', ['get', 'verified'], 1.6, 0.8]
				}
			});
			if (hasGlyphs) {
				map.addLayer({
					id: 'station-labels',
					type: 'symbol',
					source: 'stations',
					minzoom: 5.2,
					layout: { 'text-field': ['get', 'label'], 'text-size': 11, 'text-offset': [0, 1.15], 'text-font': ['Noto Sans Bold'], 'text-allow-overlap': false },
					paint: { 'text-color': theme === 'dark' ? '#e6ecf3' : '#1b2430', 'text-halo-color': theme === 'dark' ? '#0f1620' : '#ffffff', 'text-halo-width': 1.5 }
				});
			}
		}
		tuneBasemap(map, theme === 'dark');
		try {
			addTerrain(map, {
				dark: theme === 'dark',
				// Positron: under parks and water. Offline fallback: just above the land fill.
				baseBefore: map.getLayer('park') ? 'park' : map.getLayer('water') ? 'water' : 'coast',
				overBefore: 'coast-overlay'
			});
		} catch (e) {
			console.warn('terrain layers unavailable', e);
		}
		if (show3D) set3D(map, true);
		applyVisibility();
		drawField();
		drawIsobars();
		drawStations();
	}

	function applyVisibility() {
		if (!map) return;
		const vis = (id: string, on: boolean) => map!.getLayer(id) && map!.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
		vis('isobars', showIsobars);
		vis('isobar-labels', showIsobars);
		vis('stations', showStations);
		setTerrainVisible(map, showTerrain);
		vis('station-labels', showStations);
		if (particles) {
			if (showParticles && fieldU) particles.start();
			else particles.stop();
		}
	}

	// ---------- drawing ----------
	function ensureRadarSource() {
		if (!map || map.getSource('radar')) return;
		const coords = radar.coords();
		if (!coords) return;
		radarCanvas ??= document.createElement('canvas');
		map.addSource('radar', { type: 'canvas', canvas: radarCanvas, coordinates: coords, animate: false });
		map.addLayer(
			{ id: 'radar', type: 'raster', source: 'radar', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.9, 'raster-resampling': 'linear', 'raster-fade-duration': 0 } },
			map.getLayer('topo-hillshade-over') ? 'topo-hillshade-over' : map.getLayer('coast-overlay') ? 'coast-overlay' : firstSymbolId()
		);
	}

	/** Show the radar frame for the current timeline position (if it's a radar frame). */
	function drawRadarFrame(): boolean {
		if (!map || layer !== 'radar' || !radarMeta?.available) return false;
		const entry = timeline[timeIndex];
		const showRadarLayer = !!entry && entry.kind !== 'model';
		if (map.getLayer('radar')) map.setLayoutProperty('radar', 'visibility', showRadarLayer ? 'visible' : 'none');
		if (map.getLayer('field')) map.setLayoutProperty('field', 'visibility', showRadarLayer ? 'none' : 'visible');
		if (!showRadarLayer || !radarCanvas) return showRadarLayer;
		const data = radar.get(entry.t);
		if (!data) {
			radar.load(entry.t).then(() => radarLoaded++);
			return true;
		}
		radar.draw(radarCanvas, data, lut);
		const src = map.getSource('radar') as maplibregl.CanvasSource | undefined;
		if (src) {
			src.play();
			requestAnimationFrame(() => src.pause());
		}
		return true;
	}

	function drawField() {
		if (!map || !field) return;
		const src = map.getSource('field') as ImageSource | undefined;
		if (!src) return;
		if (layer === 'radar') {
			if (drawRadarFrame() && currentKind !== 'model') return;
		} else {
			if (map.getLayer('radar')) map.setLayoutProperty('radar', 'visibility', 'none');
			if (map.getLayer('field')) map.setLayoutProperty('field', 'visibility', 'visible');
		}
		const fl: FieldLayer = layer === 'radar' ? 'precip' : layer;
		// In radar mode the model segment uses the radar palette, so the hand-over is seamless.
		const stops = layer === 'radar' ? RADAR_LEGEND.stops : fl === 'cloud' && theme === 'dark' ? DARK_CLOUD : SCALES[fl].stops;
		const ti = field.timeIndex(times[timeIndex] ?? Date.now());
		const { url, coords } = renderField(field, ti, stops);
		src.updateImage({ url, coordinates: coords });
	}

	function drawIsobars() {
		if (!map || !fieldP || !showIsobars) return;
		const src = map.getSource('isobars') as GeoJSONSource | undefined;
		src?.setData(isobars(fieldP, fieldP.timeIndex(times[timeIndex] ?? Date.now())));
	}

	function drawStations() {
		if (!map) return;
		const src = map.getSource('stations') as GeoJSONSource | undefined;
		if (!src) return;
		src.setData({
			type: 'FeatureCollection',
			features: obs
				.filter((o) => o.temp !== undefined)
				.map((o) => ({
					type: 'Feature',
					geometry: { type: 'Point', coordinates: [o.lon, o.lat] },
					properties: {
						id: o.station,
						label: `${temp(o.temp)}°`,
						colour: cssColour(SCALES.temp.stops, o.temp!, 1),
						verified: o.verified
					}
				}))
		});
	}


	// ---------- loading ----------
	async function loadLayer(id: LayerId, at?: number) {
		const keepT = at ?? times[timeIndex];
		const f = await loadField(id === 'radar' ? 'precip' : id);
		gridMissing = !f;
		if (!f) return;
		field = f;
		await Promise.resolve();
		timeIndex = nearestIndex(keepT ?? Date.now());
		if (map?.getSource('field')) drawField();
	}

	async function loadSupport() {
		[fieldU, fieldV, fieldP] = await Promise.all([loadField('windU'), loadField('windV'), loadField('pressure')]);
		if (particles) {
			particles.setFields(fieldU, fieldV, fieldU?.timeIndex(times[timeIndex] ?? Date.now()) ?? 0);
			applyVisibility();
		}
		drawIsobars();
	}

	async function loadObs() {
		try {
			obs = await (await fetch('/api/obs')).json();
			drawStations();
		} catch {
			/* map still works without stations */
		}
	}

	function nearestIndex(t: number): number {
		let best = 0;
		for (let i = 0; i < times.length; i++) if (Math.abs(times[i] - t) < Math.abs(times[best] - t)) best = i;
		return best;
	}

	async function loadRadar() {
		const first = !radarMeta?.available;
		const keepT = times[timeIndex];
		const m = await radar.loadMeta();
		radarMeta = m;
		if (!m?.available) return;
		ensureRadarSource();
		const coords = radar.coords();
		if (map?.getSource('radar') && coords) (map.getSource('radar') as maplibregl.CanvasSource).setCoordinates(coords);
		// Keep the same wall-clock time selected across refreshes; start at "now" the first time.
		await Promise.resolve();
		if (layer === 'radar') timeIndex = nearestIndex(first || !keepT ? Date.now() : keepT);
		radar.preload(Date.now(), () => radarLoaded++);
	}

	async function loadLocations() {
		locations = await (await fetch('/api/locations')).json();
		for (const m of savedMarkers) m.remove();
		savedMarkers = [];
		if (!map) return;
		for (const l of locations) {
			const el = document.createElement('button');
			el.className = 'saved-marker';
			el.title = l.name;
			el.setAttribute('aria-label', `Forecast for ${l.name}`);
			el.innerHTML = `<span>${l.name}</span>`;
			el.addEventListener('click', (e) => {
				e.stopPropagation();
				openPoint(l.lat, l.lon, l.name);
			});
			savedMarkers.push(new maplibregl.Marker({ element: el, anchor: 'left', offset: [-6, 0] }).setLngLat([l.lon, l.lat]).addTo(map));
		}
	}

	async function openPoint(lat: number, lon: number, name?: string) {
		panelOpen = true;
		loadingPoint = true;
		pointError = null;
		if (map) {
			if (!pointMarker) {
				const el = document.createElement('div');
				el.className = 'point-marker';
				pointMarker = new maplibregl.Marker({ element: el });
			}
			pointMarker.setLngLat([lon, lat]).addTo(map);
		}
		const saved = locations.find((l) => Math.abs(l.lat - lat) < 0.01 && Math.abs(l.lon - lon) < 0.01);
		const qs = new URLSearchParams({ lat: lat.toFixed(4), lon: lon.toFixed(4) });
		if (name ?? saved?.name) qs.set('name', (name ?? saved?.name)!);
		if (saved) qs.set('saved', '1');
		try {
			const r = await fetch(`/api/point?${qs}`);
			if (!r.ok) throw new Error((await r.text()) || `HTTP ${r.status}`);
			forecast = await r.json();
		} catch (e) {
			pointError = (e as Error).message;
		} finally {
			loadingPoint = false;
		}
	}

	async function toggleSave() {
		if (!forecast) return;
		const existing = locations.find((l) => Math.abs(l.lat - forecast!.lat) < 0.01 && Math.abs(l.lon - forecast!.lon) < 0.01);
		if (existing) {
			if (existing.isHome) return;
			await fetch(`/api/locations?id=${existing.id}`, { method: 'DELETE' });
		} else {
			const name = forecast.name ?? prompt('Name this location', '') ?? '';
			if (!name.trim()) return;
			await fetch('/api/locations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, lat: forecast.lat, lon: forecast.lon }) });
			forecast = { ...forecast, name };
		}
		await loadLocations();
	}

	let searchTimer: ReturnType<typeof setTimeout>;
	function onSearch() {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(async () => {
			if (query.trim().length < 2) {
				results = [];
				return;
			}
			results = await (await fetch(`/api/search?q=${encodeURIComponent(query)}`)).json();
		}, 220);
	}
	function pick(r: (typeof results)[number]) {
		results = [];
		query = '';
		map?.flyTo({ center: [r.lon, r.lat], zoom: Math.max(map.getZoom(), 7.5), duration: 900 });
		openPoint(r.lat, r.lon, r.name);
	}

	// ---------- reactions ----------
	$effect(() => {
		// redraw on time or layer change
		void timeIndex;
		void layer;
		void radarLoaded;
		drawField();
		if (fieldU && particles) particles.setTime(fieldU.timeIndex(times[timeIndex] ?? Date.now()));
		drawIsobars();
		if (times[timeIndex]) selectedTime = times[timeIndex];
	});
	$effect(() => {
		void showIsobars;
		void showStations;
		void showParticles;
		void showTerrain;
		applyVisibility();
		if (showIsobars) drawIsobars();
	});
	$effect(() => {
		if (playing) {
			// Radar frames are 5 minutes apart, so they play faster than hourly model frames.
			playTimer = setInterval(() => {
				timeIndex = (timeIndex + 1) % Math.max(1, times.length);
			}, layer === 'radar' ? 170 : 450);
		}
		return () => {
			if (playTimer) clearInterval(playTimer);
		};
	});

	function selectFromPanel(t: number) {
		selectedTime = t;
		timeIndex = nearestIndex(t);
	}

	async function setLayer(id: LayerId) {
		// Remember the wall-clock time before the timeline changes shape underneath us.
		const keepT = times[timeIndex] ?? Date.now();
		layer = id;
		persist('layer', id);
		await loadLayer(id, keepT);
	}

	async function setTheme(t: 'light' | 'dark') {
		theme = t;
		persist('theme', t);
		document.documentElement.dataset.theme = t;
		lut = makeLut(t === 'dark');
		radarLoaded++;
		particles?.setColour(t === 'dark' ? 'rgba(240,245,250,0.4)' : 'rgba(27,36,48,0.32)');
		if (map) {
			const style = await styleFor(t);
			map.setStyle(style);
		}
	}

	onMount(() => {
		theme = (stored('theme', 'light') as 'light' | 'dark') ?? 'light';
		document.documentElement.dataset.theme = theme;
		lut = makeLut(theme === 'dark');
		windUnit = stored('wind', 'kmh') as WindUnit;
		layer = stored('layer', 'radar') as LayerId;
		showParticles = stored('particles', '1') === '1';
		showIsobars = stored('isobars', '1') === '1';
		showStations = stored('stations', '1') === '1';
		showTerrain = stored('terrain', '1') === '1';
		show3D = stored('3d', '0') === '1';

		maplibregl.setWorkerUrl(workerUrl);
		setupTerrainProtocols(maplibregl as never);
		(async () => {
			const style = await styleFor(theme);
			const m = new maplibregl.Map({
				container: mapEl,
				style,
				bounds: [
					[-11, 49.5],
					[2.5, 61]
				],
				fitBoundsOptions: { padding: { top: 70, bottom: 110, left: 20, right: window.innerWidth > 900 ? 400 : 20 } },
				minZoom: 3,
				maxZoom: 12,
				attributionControl: false
			});
			map = m;
			// Handy for debugging from the browser console.
			(window as unknown as { __aether: unknown }).__aether = { map: m };
			m.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Forecast data: Open-Meteo, MET Norway, Met Office, NOAA AWC. Radar: contains Met Office data © Crown copyright, CC BY-SA 4.0' }), 'bottom-left');
			m.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
			m.on('style.load', addOverlays);
			particles = new WindParticles(mapEl, (x, y) => m.unproject([x, y]));
			particles.setColour(theme === 'dark' ? 'rgba(240,245,250,0.4)' : 'rgba(27,36,48,0.32)');
			m.on('movestart', () => particles?.reset());
			m.on('moveend', () => particles?.reset());
			m.on('resize', () => particles?.resize());
			m.on('click', (e) => {
				const f = m.queryRenderedFeatures(e.point, { layers: m.getLayer('stations') ? ['stations'] : [] })[0];
				if (f && f.properties?.id) {
					const o = obs.find((x) => x.station === f.properties.id);
					if (o) {
						new maplibregl.Popup({ closeButton: true, maxWidth: '300px' })
							.setLngLat(e.lngLat)
							.setHTML(
								`<div class="obs-pop"><b>${o.name}</b><span>${o.station}, observed ${fmtHour.format(o.t)} (${ago(o.t)})</span>` +
									`<div>${temp(o.temp, 0)}°C, dew point ${temp(o.dewpoint)}°, wind ${wind(o.windSpeed, windUnit)} ${WIND_UNITS[windUnit].label}${o.gust && o.windSpeed && o.gust > o.windSpeed + 1 ? ` gusting ${wind(o.gust, windUnit)}` : ''}, ${o.pressure ?? '–'} hPa</div>` +
									(o.raw ? `<code>${o.raw.replace(/</g, '&lt;')}</code>` : '') +
									(o.verified ? '<em>Used to score the models</em>' : '') +
									'</div>'
							)
							.addTo(m);
						return;
					}
				}
				openPoint(e.lngLat.lat, e.lngLat.lng);
			});
			m.on('mousemove', (e) => {
				if (layer === 'radar' && currentKind !== 'model') {
					const d = radar.get(times[timeIndex]);
					const r = d ? radar.rateAt(d, e.lngLat.lng, e.lngLat.lat) : NaN;
					hoverReadout = Number.isNaN(r) ? null : { x: e.point.x, y: e.point.y, text: r < 0.05 ? 'Dry' : `${intensityWord(r)}, ${r.toFixed(r < 10 ? 1 : 0)} mm/h` };
					return;
				}
				if (!field) return;
				const v = field.sample(e.lngLat.lng, e.lngLat.lat, field.timeIndex(times[timeIndex] ?? Date.now()));
				if (Number.isNaN(v)) {
					hoverReadout = null;
					return;
				}
				const fl: FieldLayer = layer === 'radar' ? 'precip' : layer;
				const s = SCALES[fl];
				const text =
					fl === 'windSpeed' || fl === 'gust'
						? `${wind(v, windUnit)} ${WIND_UNITS[windUnit].label}`
						: fl === 'precip'
							? `${v.toFixed(1)} mm/h${layer === 'radar' ? ' (model)' : ''}`
							: fl === 'temp'
								? `${temp(v, 1)}°C`
								: `${fl === 'spread' ? '±' : ''}${v.toFixed(fl === 'spread' ? 1 : 0)} ${s.unit}`;
				hoverReadout = { x: e.point.x, y: e.point.y, text };
			});
			m.on('mouseout', () => (hoverReadout = null));

			await loadLayer(layer);
			if (map?.isStyleLoaded()) addOverlays();
			loadSupport();
			loadObs();
			loadRadar();
			await loadLocations();
			const home = locations.find((l) => l.isHome) ?? locations[0];
			if (home) openPoint(home.lat, home.lon, home.name);
		})();

		// Keep the map fresh without a reload.
		const refresh = setInterval(() => {
			clearFieldCache();
			loadLayer(layer);
			loadSupport();
			loadObs();
		}, 15 * 60_000);
		const radarRefresh = setInterval(loadRadar, 3 * 60_000);
		return () => {
			clearInterval(refresh);
			clearInterval(radarRefresh);
		};
	});

	onDestroy(() => {
		particles?.destroy();
		map?.remove();
	});

	const legendScale = $derived(
		layer === 'radar'
			? { label: currentKind === 'model' ? 'Rain (model blend)' : 'Rain rate', unit: 'mm/h', legend: RADAR_LEGEND.ticks, stops: RADAR_LEGEND.stops }
			: layer === 'cloud' && theme === 'dark'
				? { ...SCALES.cloud, stops: DARK_CLOUD }
				: SCALES[layer]
	);
	const frameCaption = $derived.by(() => {
		if (layer !== 'radar' || !radarMeta?.available) return undefined;
		const e = timeline[timeIndex];
		if (!e) return undefined;
		if (e.kind === 'obs') return 'Radar, observed';
		if (e.kind === 'interp') return 'Radar, between scans';
		if (e.kind === 'nowcast') return `Nowcast +${Math.round((e.t - (radarMeta.latestObservation ?? e.t)) / 60000)} min`;
		return 'Model forecast';
	});
	const windConv = $derived((v: number) => v * WIND_UNITS[windUnit].f);
	const isSaved = $derived(!!forecast && locations.some((l) => Math.abs(l.lat - forecast!.lat) < 0.01 && Math.abs(l.lon - forecast!.lon) < 0.01));
</script>

<div class="app">
	<div class="map" bind:this={mapEl}></div>

	{#if hoverReadout}
		<div class="readout" style="left:{hoverReadout.x + 14}px; top:{hoverReadout.y + 14}px">{hoverReadout.text}</div>
	{/if}

	<header class="top">
		<div class="brand">
			<svg viewBox="0 0 32 32" width="26" height="26" aria-hidden="true"><path d="M4 20c4-6 8-6 12-2s8 4 12-2" fill="none" stroke="#86c6e0" stroke-width="2.6" stroke-linecap="round" /><path d="M4 12c4-6 8-6 12-2s8 4 12-2" fill="none" stroke="#f4c56b" stroke-width="2.6" stroke-linecap="round" /></svg>
			<span>Aether</span>
		</div>
		<div class="search">
			<input type="search" placeholder="Search a place" bind:value={query} oninput={onSearch} aria-label="Search for a place" />
			{#if results.length}
				<ul class="results">
					{#each results as r (`${r.lat},${r.lon}`)}
						<li><button onclick={() => pick(r)}>{r.name}<small>{[r.admin, r.country].filter(Boolean).join(', ')}</small></button></li>
					{/each}
				</ul>
			{/if}
		</div>
		<nav class="places" aria-label="Saved locations">
			{#each locations as l (l.id)}
				<button onclick={() => { map?.flyTo({ center: [l.lon, l.lat], zoom: Math.max(map.getZoom(), 7), duration: 800 }); openPoint(l.lat, l.lon, l.name); }}>{l.name}</button>
			{/each}
		</nav>
		<div class="prefs">
			<select bind:value={windUnit} onchange={() => persist('wind', windUnit)} aria-label="Wind units">
				{#each Object.entries(WIND_UNITS) as [k, u] (k)}<option value={k}>{u.label}</option>{/each}
			</select>
			<button class="icon-btn" onclick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-label="Switch to {theme === 'dark' ? 'light' : 'dark'} theme" title="Switch theme">
				{#if theme === 'dark'}
					<svg viewBox="0 0 20 20" width="18" height="18"><circle cx="10" cy="10" r="4" fill="currentColor" /><g stroke="currentColor" stroke-width="1.5" stroke-linecap="round">{#each [0, 45, 90, 135, 180, 225, 270, 315] as a (a)}<line x1="10" y1="1.8" x2="10" y2="3.6" transform="rotate({a} 10 10)" />{/each}</g></svg>
				{:else}
					<svg viewBox="0 0 20 20" width="18" height="18"><path d="M15.5 12.5A6.5 6.5 0 0 1 7.5 4.5a6.5 6.5 0 1 0 8 8z" fill="currentColor" /></svg>
				{/if}
			</button>
			{#if !panelOpen}
				<button class="open-panel" onclick={() => (panelOpen = true)}>Forecast</button>
			{/if}
		</div>
	</header>

	{#if gridMissing}
		<div class="notice">The map fields are still being built. Point forecasts work already; the map fills in within a minute or two.</div>
	{/if}

	<div class="legend-wrap">
		{#if field}
			<Legend scale={legendScale} unit={layer === 'windSpeed' || layer === 'gust' ? WIND_UNITS[windUnit].label : legendScale.unit} convert={layer === 'windSpeed' || layer === 'gust' ? windConv : undefined} />
		{/if}
		{#if layer === 'radar' && radarMeta && !radarMeta.available}
			<p class="radar-note">Radar is loading. The first composites arrive within a few minutes of start-up.</p>
		{:else if layer === 'radar' && radarMeta?.latestObservation && Date.now() - radarMeta.latestObservation > 45 * 60_000}
			<p class="radar-note">Latest radar is from {fmtHour.format(radarMeta.latestObservation)}; the Met Office feed may be delayed.</p>
		{/if}
	</div>

	<footer class="bottom">
		<div class="layers" role="radiogroup" aria-label="Map layer">
			{#each LAYERS as l (l.id)}
				<button role="radio" aria-checked={layer === l.id} class:active={layer === l.id} onclick={() => setLayer(l.id)}>{l.label}</button>
			{/each}
		</div>
		<Timeline {times} {kinds} caption={frameCaption} index={timeIndex} onindex={(i) => (timeIndex = i)} {playing} onplay={(p) => (playing = p)} />
		<div class="toggles" role="group" aria-label="Overlays">
			<label><input type="checkbox" bind:checked={showParticles} onchange={() => persist('particles', showParticles ? '1' : '0')} />Wind flow</label>
			<label><input type="checkbox" bind:checked={showIsobars} onchange={() => persist('isobars', showIsobars ? '1' : '0')} />Isobars</label>
			<label><input type="checkbox" bind:checked={showStations} onchange={() => persist('stations', showStations ? '1' : '0')} />Stations</label>
			<label><input type="checkbox" bind:checked={showTerrain} onchange={() => persist('terrain', showTerrain ? '1' : '0')} />Terrain</label>
			<label><input type="checkbox" bind:checked={show3D} onchange={() => { persist('3d', show3D ? '1' : '0'); if (map) set3D(map, show3D); }} />3D</label>
		</div>
	</footer>

	{#if panelOpen}
		<Panel
			{forecast}
			loading={loadingPoint}
			error={pointError}
			{expanded}
			selected={selectedTime}
			{windUnit}
			saved={isSaved}
			onexpand={(v) => (expanded = v)}
			onclose={() => (panelOpen = false)}
			onselect={selectFromPanel}
			onsave={toggleSave}
		/>
	{/if}
</div>

<style>
	.app {
		position: fixed;
		inset: 0;
	}
	.map {
		position: absolute;
		inset: 0;
	}
	.top {
		position: absolute;
		top: 12px;
		left: 12px;
		right: 12px;
		display: flex;
		align-items: center;
		gap: 10px;
		z-index: 6;
		pointer-events: none;
	}
	.top > * {
		pointer-events: auto;
	}
	.brand,
	.search input,
	.places,
	.prefs {
		background: var(--surface);
		backdrop-filter: blur(12px);
		-webkit-backdrop-filter: blur(12px);
		border: 1px solid var(--rule-strong);
		border-radius: 12px;
		box-shadow: var(--shadow-sm);
	}
	.brand {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 7px 14px 7px 10px;
		font-weight: 700;
		font-size: 1.08rem;
		letter-spacing: 0.01em;
	}
	.search {
		position: relative;
	}
	.search input {
		width: 220px;
		padding: 10px 12px;
		font: inherit;
		color: var(--ink);
		outline: none;
	}
	.search input:focus-visible {
		border-color: var(--accent);
	}
	.results {
		position: absolute;
		top: calc(100% + 6px);
		left: 0;
		width: 280px;
		list-style: none;
		padding: 4px;
		margin: 0;
		background: var(--surface-solid);
		border: 1px solid var(--rule-strong);
		border-radius: 10px;
		box-shadow: var(--shadow);
	}
	.results button {
		width: 100%;
		text-align: left;
		border: 0;
		background: none;
		color: var(--ink);
		padding: 7px 10px;
		border-radius: 6px;
		font: inherit;
		cursor: pointer;
		display: flex;
		flex-direction: column;
	}
	.results button:hover {
		background: var(--hover);
	}
	.results small {
		color: var(--ink-3);
	}
	.places {
		display: flex;
		gap: 2px;
		padding: 4px;
		overflow-x: auto;
		max-width: 40vw;
	}
	.places:empty {
		display: none;
	}
	.places button {
		border: 0;
		background: none;
		color: var(--ink-2);
		padding: 6px 10px;
		border-radius: 8px;
		font: inherit;
		font-size: 0.88rem;
		cursor: pointer;
		white-space: nowrap;
	}
	.places button:hover {
		background: var(--hover);
		color: var(--ink);
	}
	.prefs {
		margin-left: auto;
		display: flex;
		align-items: center;
		gap: 4px;
		padding: 4px 4px 4px 8px;
	}
	.prefs select {
		border: 0;
		background: none;
		color: var(--ink-2);
		font: inherit;
		font-size: 0.85rem;
		cursor: pointer;
	}
	.open-panel {
		border: 0;
		background: var(--accent);
		color: white;
		border-radius: 8px;
		padding: 6px 12px;
		font: inherit;
		font-size: 0.85rem;
		cursor: pointer;
	}
	.notice {
		position: absolute;
		top: 70px;
		left: 50%;
		transform: translateX(-50%);
		background: var(--surface-solid);
		border: 1px solid var(--rule-strong);
		border-radius: 10px;
		padding: 8px 14px;
		font-size: 0.85rem;
		z-index: 6;
		box-shadow: var(--shadow-sm);
	}
	.legend-wrap {
		position: absolute;
		left: 12px;
		bottom: 128px;
		z-index: 4;
	}
	.radar-note {
		margin: 6px 0 0;
		font-size: 0.75rem;
		color: var(--ink-2);
		background: var(--surface);
		padding: 4px 8px;
		border-radius: 6px;
	}
	.bottom {
		position: absolute;
		left: 12px;
		right: 12px;
		bottom: 12px;
		display: grid;
		grid-template-columns: 1fr;
		gap: 8px;
		padding: 10px 14px 6px;
		background: var(--surface);
		backdrop-filter: blur(12px);
		-webkit-backdrop-filter: blur(12px);
		border: 1px solid var(--rule-strong);
		border-radius: 14px;
		box-shadow: var(--shadow-sm);
		z-index: 4;
	}
	.bottom {
		grid-template-columns: auto 1fr auto;
		align-items: center;
	}
	.layers {
		display: flex;
		gap: 2px;
		background: var(--hover);
		border-radius: 10px;
		padding: 3px;
	}
	.layers button {
		border: 0;
		background: none;
		color: var(--ink-2);
		padding: 6px 10px;
		border-radius: 8px;
		font: inherit;
		font-size: 0.85rem;
		cursor: pointer;
		white-space: nowrap;
	}
	.layers button.active {
		background: var(--surface-solid);
		color: var(--ink);
		font-weight: 600;
		box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
	}
	.toggles {
		display: flex;
		gap: 12px;
		font-size: 0.82rem;
		color: var(--ink-2);
	}
	.toggles label {
		display: flex;
		align-items: center;
		gap: 4px;
		cursor: pointer;
		white-space: nowrap;
	}
	.toggles input {
		accent-color: var(--accent);
	}
	.readout {
		position: absolute;
		z-index: 3;
		pointer-events: none;
		background: var(--surface-solid);
		border: 1px solid var(--rule-strong);
		border-radius: 6px;
		padding: 2px 7px;
		font-size: 0.8rem;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
		box-shadow: var(--shadow-sm);
	}
	:global(.point-marker) {
		width: 14px;
		height: 14px;
		border-radius: 50%;
		background: var(--accent);
		border: 3px solid white;
		box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.2), 0 2px 6px rgba(0, 0, 0, 0.3);
	}
	:global(.saved-marker) {
		display: flex;
		align-items: center;
		gap: 4px;
		border: 0;
		background: none;
		padding: 0;
		cursor: pointer;
		font: inherit;
	}
	:global(.saved-marker::before) {
		content: '';
		width: 9px;
		height: 9px;
		border-radius: 50%;
		background: var(--ink);
		border: 2px solid var(--surface-solid);
	}
	:global(.saved-marker span) {
		font-size: 0.78rem;
		font-weight: 600;
		color: var(--ink);
		text-shadow: 0 0 3px var(--surface-solid), 0 0 3px var(--surface-solid), 0 0 2px var(--surface-solid);
	}
	:global(.obs-pop) {
		display: flex;
		flex-direction: column;
		gap: 4px;
		font-family: 'Instrument Sans Variable', system-ui, sans-serif;
		font-size: 13px;
		color: #1b2430;
	}
	:global(.obs-pop span),
	:global(.obs-pop em) {
		color: #6f7b8b;
		font-size: 12px;
	}
	:global(.obs-pop code) {
		font-size: 11px;
		background: #eef1f4;
		padding: 4px 6px;
		border-radius: 4px;
		white-space: pre-wrap;
		word-break: break-all;
	}
	:global(.maplibregl-ctrl-bottom-right),
	:global(.maplibregl-ctrl-bottom-left) {
		bottom: 92px;
	}
	@media (max-width: 1100px) {
		.bottom {
			grid-template-columns: 1fr;
		}
		.toggles {
			flex-wrap: wrap;
		}
		.legend-wrap {
			bottom: 190px;
		}
		.places {
			display: none;
		}
	}
	@media (max-width: 720px) {
		.search input {
			width: 140px;
		}
		.layers {
			overflow-x: auto;
		}
		.bottom {
			bottom: calc(46vh + 8px);
		}
		.legend-wrap {
			display: none;
		}
		:global(.maplibregl-ctrl-bottom-right),
		:global(.maplibregl-ctrl-bottom-left) {
			bottom: calc(46vh + 150px);
		}
	}
</style>
