<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import * as maplibregl from 'maplibre-gl';
	import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
	import type { Map as MLMap, StyleSpecification, GeoJSONSource } from 'maplibre-gl';
	import type { MarineForecast, Observation, PointForecast, SavedLocation } from '#lib/shared/types.ts';
	import { loadField, mergeFields, type Field, clearFieldCache } from '#lib/client/grid.ts';
	import { renderFieldInto, fieldCoords, isobars, WindParticles, isTouch } from '#lib/client/map/render.ts';
	import { addTerrain, set3D, setTerrainVisible, setupTerrainProtocols, tuneBasemap } from '#lib/client/map/terrain.ts';
	import { SCALES, DARK_CLOUD, WIND_UNITS, cssColour, temp, wind, fmtHour, ago, type WindUnit } from '#lib/client/scales.ts';
	import Panel from '#lib/client/components/Panel.svelte';
	import Timeline from '#lib/client/components/Timeline.svelte';
	import Legend from '#lib/client/components/Legend.svelte';
	import PlacesManager from '#lib/client/components/PlacesManager.svelte';
	import type { PlaceChip } from '#lib/client/components/PlacesStrip.svelte';
	import { solarElevation } from '#lib/shared/geo.ts';
	import { RadarFrames, makeLut, RADAR_LEGEND, intensityWord, type RadarMeta } from '#lib/client/radar.ts';
	import { loadSatMeta, registerSatProtocol, satTileUrl, type SatLayer, type SatMeta } from '#lib/client/satellite.ts';

	type LayerId = 'radar' | 'satellite' | 'temp' | 'precip' | 'windSpeed' | 'gust' | 'cloud' | 'pressure' | 'spread';
	type FieldLayer = Exclude<LayerId, 'radar' | 'satellite'>;
	/** The model field behind each layer: radar continues as model rain, satellite as model cloud. */
	const fieldOf = (l: LayerId): FieldLayer => (l === 'radar' ? 'precip' : l === 'satellite' ? 'cloud' : l);
	type Kind = 'obs' | 'interp' | 'nowcast' | 'model';
	const LAYERS: { id: LayerId; label: string }[] = [
		{ id: 'radar', label: 'Radar' },
		{ id: 'satellite', label: 'Satellite' },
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
	/** Coarse outer grid for the current layer, drawn underneath the UK field. */
	let fieldWide: Field | null = null;
	let wideCanvas: HTMLCanvasElement | null = null;
	let lastWideKey = '';
	let fieldU: Field | null = null;
	let fieldV: Field | null = null;
	let fieldP: Field | null = null;
	let timeIndex = $state(0);
	let playing = $state(false);
	// ---------- radar ----------
	const radar = new RadarFrames(isTouch ? 2 : 1);
	let radarMeta = $state<RadarMeta | null>(null);
	let radarCanvas: HTMLCanvasElement | null = null;
	let lut = makeLut(false);

	// ---------- satellite ----------
	let satMeta = $state<SatMeta | null>(null);
	let satLayer = $state<SatLayer>('ir');
	/** Frame times with a source on the map, for the current satellite layer and theme. */
	let satSources: { key: string; frames: number[] } = { key: '', frames: [] };
	let satShown = -1;
	const satFrames = $derived.by(() => {
		const f = satMeta?.layers[satLayer]?.frames ?? [];
		// Phones get every other frame: half the tiles, still a smooth loop.
		return isTouch ? f.filter((_, i) => (f.length - 1 - i) % 2 === 0) : f;
	});

	/** One timeline: radar frames (observed, interpolated, nowcast), then hourly model fields. */
	const timeline = $derived.by((): { t: number; kind: Kind }[] => {
		const model = (field?.times ?? []).map((t) => ({ t, kind: 'model' as Kind }));
		if (layer === 'satellite' && satFrames.length) {
			const end = satFrames[satFrames.length - 1];
			// Observed imagery, then the blended model cloud forecast.
			return [...satFrames.map((t) => ({ t, kind: 'obs' as Kind })), ...model.filter((m) => m.t > end + 30 * 60_000 && m.t <= end + 48 * 3600_000)];
		}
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
	// Favourites: forecasts are prefetched so flicking between places is instant.
	const placeKey = (lat: number, lon: number) => `${lat.toFixed(3)},${lon.toFixed(3)}`;
	let cache = $state<Record<string, { f: PointForecast; at: number }>>({});
	let here = $state<{ lat: number; lon: number } | null>(null);
	let locating = $state(false);
	let managing = $state(false);
	let manageFocus = $state<number | null>(null);
	let slideDir = $state(0);
	let pointSeq = 0;
	let marine = $state<MarineForecast | null>(null);
	const marineCache = new Map<string, { m: MarineForecast; at: number }>();
	/** Sea state for the point, fetched alongside the forecast; null inland. */
	async function loadMarine(lat: number, lon: number, seq: number) {
		const key = placeKey(lat, lon);
		const hit = marineCache.get(key);
		if (hit && Date.now() - hit.at < 15 * 60_000) {
			marine = hit.m.available ? hit.m : null;
			return;
		}
		if (!hit) marine = null;
		try {
			const r = await fetch(`/api/marine?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`);
			if (!r.ok) return;
			const m: MarineForecast = await r.json();
			marineCache.set(key, { m, at: Date.now() });
			if (seq === pointSeq) marine = m.available ? m : null;
		} catch {
			/* sea data is optional */
		}
	}
	let panelOpen = $state(true);
	// Phones: the panel is a bottom sheet, and overlay options live in a menu.
	let mobile = $state(false);
	let sheet = $state<'peek' | 'half' | 'full'>('peek');
	let showOptions = $state(false);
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
			fieldCanvas ??= document.createElement('canvas');
			map.addSource('field', {
				type: 'canvas',
				canvas: fieldCanvas,
				animate: false,
				coordinates: [
					[west, north],
					[east, north],
					[east, south],
					[west, south]
				]
			});
			map.addLayer({ id: 'field', type: 'raster', source: 'field', paint: { 'raster-opacity': 0.72, 'raster-resampling': 'linear', 'raster-fade-duration': 0 } }, before);
		}
		if (!map.getSource('field-wide')) {
			wideCanvas ??= document.createElement('canvas');
			map.addSource('field-wide', {
				type: 'canvas',
				canvas: wideCanvas,
				animate: false,
				coordinates: [
					[-30, 70],
					[24, 70],
					[24, 40],
					[-30, 40]
				]
			});
			map.addLayer(
				{ id: 'field-wide', type: 'raster', source: 'field-wide', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.72, 'raster-resampling': 'linear', 'raster-fade-duration': 0 } },
				'field'
			);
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
		satSources = { key: '', frames: [] };
		ensureSatSources();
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
		lastRadarDrawn = '';
		scheduleDraw(true);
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

	/** One raster source per satellite frame; only the current one is opaque, so looping is instant. */
	function ensureSatSources() {
		if (!map || !satMeta?.available) return;
		const style = satLayer === 'colour' ? 'raw' : theme;
		const key = `${satLayer}|${style}|${satFrames.join(',')}`;
		const exists = satSources.frames.length && map.getLayer(`sat-${satSources.frames[0]}`);
		if (key === satSources.key && exists) return;
		removeSatSources();
		const before = map.getLayer('topo-hillshade-over') ? 'topo-hillshade-over' : map.getLayer('coast-overlay') ? 'coast-overlay' : firstSymbolId();
		for (const t of satFrames) {
			map.addSource(`sat-${t}`, {
				type: 'raster',
				tiles: [satTileUrl(satLayer, style, t)],
				tileSize: 256,
				maxzoom: satMeta.maxZoom,
				attribution: satMeta.attribution
			});
			map.addLayer(
				{ id: `sat-${t}`, type: 'raster', source: `sat-${t}`, layout: { visibility: layer === 'satellite' ? 'visible' : 'none' }, paint: { 'raster-opacity': 0, 'raster-fade-duration': 0, 'raster-resampling': 'linear' } },
				before
			);
		}
		satSources = { key, frames: [...satFrames] };
		satShown = -1;
	}
	function removeSatSources() {
		if (!map) return;
		for (const t of satSources.frames) {
			if (map.getLayer(`sat-${t}`)) map.removeLayer(`sat-${t}`);
			if (map.getSource(`sat-${t}`)) map.removeSource(`sat-${t}`);
		}
		satSources = { key: '', frames: [] };
		satShown = -1;
	}
	/** Show the satellite frame for the current timeline position; false when it's a model hour. */
	function drawSatFrame(): boolean {
		if (!map) return false;
		const on = layer === 'satellite';
		const entry = timeline[timeIndex];
		const show = on && entry?.kind === 'obs' ? entry.t : -1;
		for (const t of satSources.frames) {
			const id = `sat-${t}`;
			if (!map.getLayer(id)) continue;
			map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
		}
		if (show !== satShown) {
			if (satShown > 0 && map.getLayer(`sat-${satShown}`)) map.setPaintProperty(`sat-${satShown}`, 'raster-opacity', 0);
			if (show > 0 && map.getLayer(`sat-${show}`)) map.setPaintProperty(`sat-${show}`, 'raster-opacity', satLayer === 'colour' ? 0.92 : 1);
			satShown = show;
		}
		return show > 0;
	}
	async function loadSatellite() {
		const m = await loadSatMeta();
		if (!m?.available) return;
		const keepT = times[timeIndex];
		satMeta = m;
		await Promise.resolve();
		ensureSatSources();
		if (layer === 'satellite') timeIndex = nearestIndex(keepT ?? Date.now());
		scheduleDraw();
	}
	function setSatLayer(l: SatLayer) {
		satLayer = l;
		persist('sat', l);
		queueMicrotask(() => {
			ensureSatSources();
			scheduleDraw(true);
		});
	}

	let lastRadarDrawn = '';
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
			radar.load(entry.t).then(() => {
				if (times[timeIndex] === entry.t) scheduleDraw();
			});
			return true;
		}
		if (lastRadarDrawn !== `${entry.t}|${theme}`) {
			lastRadarDrawn = `${entry.t}|${theme}`;
			radar.draw(radarCanvas, data, lut);
			refreshCanvasSource('radar');
		}
		return true;
	}

	// ---------- redraw scheduling ----------
	// Everything that changes the map picture goes through one requestAnimationFrame, and each
	// piece is skipped if its inputs haven't changed. Previously every radar frame arriving in
	// the background re-rendered the field and re-contoured the isobars.
	let drawQueued = false;
	let lastFieldKey = '';
	let lastIsobarKey = '';
	const isobarCache = new Map<string, GeoJSON.FeatureCollection>();
	let fieldCanvas: HTMLCanvasElement | null = null;
	function scheduleDraw(force = false) {
		if (force) lastFieldKey = lastIsobarKey = lastWideKey = '';
		if (drawQueued) return;
		drawQueued = true;
		requestAnimationFrame(() => {
			drawQueued = false;
			drawField();
			if (fieldU && particles) particles.setTime(fieldU.timeIndex(times[timeIndex] ?? Date.now()));
			drawIsobars();
		});
	}

	/** Push a canvas's new pixels to its MapLibre canvas source. */
	function refreshCanvasSource(id: string) {
		const src = map?.getSource(id) as maplibregl.CanvasSource | undefined;
		if (!src) return;
		src.play();
		requestAnimationFrame(() => src.pause());
	}

	function drawField() {
		if (!map || !field) return;
		if (!map.getSource('field')) return;
		const satOn = drawSatFrame();
		if (satOn) {
			for (const id of ['field', 'field-wide', 'radar']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
			return;
		}
		if (layer === 'radar') {
			if (drawRadarFrame() && currentKind !== 'model') {
				if (map.getLayer('field-wide')) map.setLayoutProperty('field-wide', 'visibility', 'none');
				return;
			}
		} else {
			if (map.getLayer('radar')) map.setLayoutProperty('radar', 'visibility', 'none');
			if (map.getLayer('field')) map.setLayoutProperty('field', 'visibility', 'visible');
		}
		const fl: FieldLayer = fieldOf(layer);
		// In radar mode the model segment uses the radar palette, so the hand-over is seamless.
		const stops = layer === 'radar' ? RADAR_LEGEND.stops : fl === 'cloud' && theme === 'dark' ? DARK_CLOUD : SCALES[fl].stops;
		const t = times[timeIndex] ?? Date.now();
		drawWide(stops, t);
		const ti = field.timeIndex(t);
		const key = `${fl}|${layer === 'radar'}|${theme}|${field.meta.generatedAt}|${ti}|${!!fieldWide}`;
		if (key === lastFieldKey) return;
		lastFieldKey = key;
		// With the outer grid underneath, fade the UK field's edges into it.
		renderFieldInto(fieldCanvas!, field, ti, stops, undefined, fieldWide ? { rect: field.meta, featherDeg: 1.25, side: 'inner' } : undefined);
		const src = map.getSource('field') as maplibregl.CanvasSource;
		src.setCoordinates(fieldCoords(field));
		refreshCanvasSource('field');
	}

	function drawWide(stops: (typeof SCALES)['temp']['stops'], t: number) {
		if (!map?.getLayer('field-wide') || !wideCanvas) return;
		const wi = fieldWide ? fieldWide.timeIndex(t) : -1;
		const ok = !!fieldWide && Math.abs(fieldWide.times[wi] - t) <= 90 * 60_000;
		map.setLayoutProperty('field-wide', 'visibility', ok ? 'visible' : 'none');
		if (!ok) return;
		const key = `${layer}|${theme}|${fieldWide!.meta.generatedAt}|${wi}|${field?.meta.generatedAt}`;
		if (key === lastWideKey) return;
		lastWideKey = key;
		// A soft-edged hole where the detailed UK field is drawn, so the two never double up.
		renderFieldInto(wideCanvas, fieldWide!, wi, stops, isTouch ? 260 : 420, field ? { rect: field.meta, featherDeg: 1.25, side: 'outer' } : undefined);
		(map.getSource('field-wide') as maplibregl.CanvasSource).setCoordinates(fieldCoords(fieldWide!));
		refreshCanvasSource('field-wide');
	}

	function drawIsobars() {
		if (!map || !fieldP || !showIsobars) return;
		const src = map.getSource('isobars') as GeoJSONSource | undefined;
		if (!src) return;
		// Pressure is hourly, so the 5-minute radar steps mostly map to the same isobars.
		const ti = fieldP.timeIndex(times[timeIndex] ?? Date.now());
		const key = `${fieldP.meta.generatedAt}|${ti}`;
		if (key === lastIsobarKey) return;
		lastIsobarKey = key;
		let fc = isobarCache.get(key);
		if (!fc) {
			fc = isobars(fieldP, ti);
			if (isobarCache.size > 80) isobarCache.delete(isobarCache.keys().next().value!);
			isobarCache.set(key, fc);
		}
		src.setData(fc);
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
		const v = fieldOf(id);
		// Model spread needs several models; the outer grid has one, so it stays UK-only.
		const [f, w] = await Promise.all([loadField(v), v === 'spread' ? Promise.resolve(null) : loadField(v, false, 'wide')]);
		gridMissing = !f;
		if (!f) return;
		fieldWide = w;
		lastWideKey = '';
		field = f;
		await Promise.resolve();
		timeIndex = nearestIndex(keepT ?? Date.now());
		scheduleDraw();
	}

	async function loadSupport() {
		const [u, v, p, wu, wv, wp] = await Promise.all([
			loadField('windU'),
			loadField('windV'),
			loadField('pressure'),
			loadField('windU', false, 'wide'),
			loadField('windV', false, 'wide'),
			loadField('pressure', false, 'wide')
		]);
		// Isobars and wind flow run across the whole area, detailed over the UK.
		fieldU = mergeFields(u, wu);
		fieldV = mergeFields(v, wv);
		fieldP = mergeFields(p, wp);
		isobarCache.clear();
		lastIsobarKey = '';
		if (particles) {
			particles.setFields(fieldU, fieldV, fieldU?.timeIndex(times[timeIndex] ?? Date.now()) ?? 0);
			applyVisibility();
		}
		scheduleDraw();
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
		lastRadarDrawn = '';
		radar.preload(Date.now(), (t) => {
			if (times[timeIndex] === t) scheduleDraw();
		});
	}

	async function loadLocations(fetchList = true) {
		if (fetchList) locations = await (await fetch('/api/locations')).json();
		prefetchFavourites();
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

	async function openPoint(lat: number, lon: number, name?: string, dir = 0) {
		slideDir = dir;
		panelOpen = true;
		pointError = null;
		const seq = ++pointSeq;
		const key = placeKey(lat, lon);
		loadMarine(lat, lon, seq);
		const hit = cache[key];
		// Show a cached forecast straight away; refresh it underneath if it's getting old.
		if (hit) {
			forecast = name ? { ...hit.f, name } : hit.f;
			loadingPoint = false;
		} else loadingPoint = true;
		try {
			localStorage.setItem('aether:last', JSON.stringify({ lat, lon, name }));
		} catch {
			/* private mode */
		}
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
		if (hit && Date.now() - hit.at < 5 * 60_000) return;
		try {
			const r = await fetch(`/api/point?${qs}`);
			if (!r.ok) throw new Error((await r.text()) || `HTTP ${r.status}`);
			const f: PointForecast = await r.json();
			cache[key] = { f, at: Date.now() };
			if (seq === pointSeq) forecast = f;
		} catch (e) {
			if (seq === pointSeq && !hit) pointError = (e as Error).message;
		} finally {
			if (seq === pointSeq) loadingPoint = false;
		}
	}

	/** Fetch every favourite in the background, a couple at a time. */
	async function prefetchFavourites() {
		const todo = locations.filter((l) => {
			const c = cache[placeKey(l.lat, l.lon)];
			return !c || Date.now() - c.at > 10 * 60_000;
		});
		const worker = async () => {
			for (let l = todo.shift(); l; l = todo.shift()) {
				try {
					const r = await fetch(`/api/point?${new URLSearchParams({ lat: l.lat.toFixed(4), lon: l.lon.toFixed(4), name: l.name, saved: '1' })}`);
					if (r.ok) cache[placeKey(l.lat, l.lon)] = { f: await r.json(), at: Date.now() };
				} catch {
					/* try again next round */
				}
			}
		};
		await Promise.all([worker(), worker()]);
	}

	function sameSpot(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
		return Math.abs(a.lat - b.lat) < 0.01 && Math.abs(a.lon - b.lon) < 0.01;
	}
	const activePlace = $derived.by((): number | 'here' | null => {
		if (!forecast) return null;
		const l = locations.find((x) => sameSpot(x, forecast!));
		if (l) return l.id;
		if (here && sameSpot(here, forecast)) return 'here';
		return null;
	});
	function nowOf(f: PointForecast | undefined) {
		if (!f) return {};
		const t = Date.now();
		let best = f.hours[0];
		for (const h of f.hours) if (Math.abs(h.t - t) < Math.abs(best.t - t)) best = h;
		return best ? { temp: best.temp?.mean, code: best.code, night: solarElevation(f.lat, f.lon, best.t) < -0.8 } : {};
	}
	const placeChips = $derived<PlaceChip[]>(
		locations.map((l) => ({ id: l.id, name: l.name, isHome: l.isHome, ...nowOf(cache[placeKey(l.lat, l.lon)]?.f) }))
	);

	function goTo(lat: number, lon: number, name?: string, dir = 0) {
		map?.easeTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 7), duration: 600 });
		openPoint(lat, lon, name, dir);
	}
	function pickPlace(id: number | 'here') {
		if (id === 'here') return locate();
		const i = locations.findIndex((l) => l.id === id);
		const cur = locations.findIndex((l) => l.id === activePlace);
		const l = locations[i];
		if (l) goTo(l.lat, l.lon, l.name, cur < 0 ? 0 : Math.sign(i - cur));
	}
	function stepPlace(dir: -1 | 1) {
		if (!locations.length) return;
		const cur = locations.findIndex((l) => l.id === activePlace);
		const i = cur < 0 ? (dir > 0 ? 0 : locations.length - 1) : (cur + dir + locations.length) % locations.length;
		const l = locations[i];
		goTo(l.lat, l.lon, l.name, dir);
	}
	function locate() {
		if (!navigator.geolocation) {
			pointError = 'This browser cannot share its location.';
			return;
		}
		locating = true;
		navigator.geolocation.getCurrentPosition(
			(p) => {
				locating = false;
				here = { lat: p.coords.latitude, lon: p.coords.longitude };
				const saved = locations.find((l) => sameSpot(l, here!));
				goTo(here.lat, here.lon, saved?.name ?? 'My location');
			},
			(e) => {
				locating = false;
				panelOpen = true;
				pointError = e.code === e.PERMISSION_DENIED ? 'Location access is turned off for this site. Allow it in your browser settings to use My location.' : 'Could not find your location just now.';
			},
			{ enableHighAccuracy: false, timeout: 12_000, maximumAge: 5 * 60_000 }
		);
	}

	async function patchLocations(body: unknown) {
		const r = await fetch('/api/locations', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
		if (r.ok) {
			locations = await r.json();
			await loadLocations(false);
		}
	}
	async function renamePlace(id: number, name: string) {
		const l = locations.find((x) => x.id === id);
		await patchLocations({ id, name });
		if (l && forecast && sameSpot(l, forecast)) forecast = { ...forecast, name };
		if (l) {
			const c = cache[placeKey(l.lat, l.lon)];
			if (c) cache[placeKey(l.lat, l.lon)] = { ...c, f: { ...c.f, name } };
		}
	}
	async function movePlace(id: number, dir: -1 | 1) {
		const ids = locations.map((l) => l.id);
		const i = ids.indexOf(id);
		const j = i + dir;
		if (i < 0 || j < 0 || j >= ids.length) return;
		[ids[i], ids[j]] = [ids[j], ids[i]];
		locations = ids.map((x) => locations.find((l) => l.id === x)!);
		await patchLocations({ order: ids });
	}
	async function removePlace(id: number) {
		await fetch(`/api/locations?id=${id}`, { method: 'DELETE' });
		await loadLocations();
	}
	function onKey(e: KeyboardEvent) {
		const t = e.target as HTMLElement;
		if (managing || t.closest('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
		if (e.key === '[') stepPlace(-1);
		else if (e.key === ']') stepPlace(1);
	}

	async function toggleSave() {
		if (!forecast) return;
		const existing = locations.find((l) => sameSpot(l, forecast!));
		if (existing) {
			if (existing.isHome) {
				manageFocus = null;
				managing = true;
				return;
			}
			await fetch(`/api/locations?id=${existing.id}`, { method: 'DELETE' });
			await loadLocations();
			return;
		}
		// Search results arrive named; a map tap or My location gets a provisional name to edit.
		const provisional = !forecast.name || forecast.name === 'My location';
		const name = provisional ? (forecast.nearestStation ? `Near ${forecast.nearestStation.name}` : `${forecast.lat.toFixed(2)}, ${forecast.lon.toFixed(2)}`) : forecast.name!;
		const r = await fetch('/api/locations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, lat: forecast.lat, lon: forecast.lon }) });
		if (!r.ok) return;
		const { id } = (await r.json()) as { id: number };
		cache[placeKey(forecast.lat, forecast.lon)] = { f: { ...forecast, name }, at: Date.now() };
		forecast = { ...forecast, name };
		await loadLocations();
		if (provisional) {
			manageFocus = id;
			managing = true;
		}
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
		void field;
		scheduleDraw();
		if (times[timeIndex]) selectedTime = times[timeIndex];
	});
	$effect(() => {
		void showIsobars;
		void showStations;
		void showParticles;
		void showTerrain;
		applyVisibility();
		if (showIsobars) scheduleDraw();
	});
	$effect(() => {
		if (playing) {
			// Radar frames are 5 minutes apart, so they play faster than hourly model frames.
			playTimer = setInterval(() => {
				timeIndex = (timeIndex + 1) % Math.max(1, times.length);
			}, layer === 'radar' ? 170 : layer === 'satellite' ? 260 : 450);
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
		await loadLayer(id, id === 'satellite' && satFrames.length ? satFrames[satFrames.length - 1] : keepT);
	}

	async function setTheme(t: 'light' | 'dark') {
		theme = t;
		persist('theme', t);
		document.documentElement.dataset.theme = t;
		lut = makeLut(t === 'dark');
		lastRadarDrawn = '';
		scheduleDraw(true);
		particles?.setColour(t === 'dark' ? 'rgba(240,245,250,0.4)' : 'rgba(27,36,48,0.32)');
		if (map) {
			const style = await styleFor(t);
			map.setStyle(style);
		}
	}

	onMount(() => {
		const mq = window.matchMedia('(max-width: 720px)');
		mobile = mq.matches;
		mq.addEventListener('change', (e) => (mobile = e.matches));
		theme = (stored('theme', 'light') as 'light' | 'dark') ?? 'light';
		document.documentElement.dataset.theme = theme;
		lut = makeLut(theme === 'dark');
		windUnit = stored('wind', 'kmh') as WindUnit;
		layer = stored('layer', 'radar') as LayerId;
		satLayer = stored('sat', 'ir') === 'colour' ? 'colour' : 'ir';
		showParticles = stored('particles', '1') === '1';
		showIsobars = stored('isobars', '1') === '1';
		showStations = stored('stations', '1') === '1';
		showTerrain = stored('terrain', '1') === '1';
		show3D = stored('3d', '0') === '1';

		maplibregl.setWorkerUrl(workerUrl);
		setupTerrainProtocols(maplibregl as never);
		registerSatProtocol(maplibregl as never);
		(async () => {
			const style = await styleFor(theme);
			const m = new maplibregl.Map({
				container: mapEl,
				style,
				bounds: [
					[-11, 49.5],
					[2.5, 61]
				],
				// Frame the UK in whatever part of the screen isn't covered by panels.
				fitBoundsOptions: {
					padding: mobile
						? { top: 64, bottom: 190 + 118, left: 8, right: 8 }
						: { top: 70, bottom: 110, left: 20, right: window.innerWidth > 900 ? 400 : 20 }
				},
				minZoom: 3,
				maxZoom: 12,
				attributionControl: false,
				// iPhones report 3×; rendering the map at 2× looks the same and is far cheaper.
				pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
				fadeDuration: isTouch ? 0 : 300
			});
			map = m;
			// Handy for debugging from the browser console.
			(window as unknown as { __aether: unknown }).__aether = { map: m };
			m.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Forecast data: Open-Meteo, MET Norway, Met Office, NOAA AWC. Radar: contains Met Office data © Crown copyright, CC BY-SA 4.0' }), 'bottom-left');
			if (!isTouch) m.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
			// The compact attribution starts open on narrow screens; start it collapsed.
			m.once('load', () => m.getContainer().querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));
			m.on('style.load', addOverlays);
			particles = new WindParticles(
				mapEl,
				(x, y) => m.unproject([x, y]),
				() => {
					const b = m.getBounds();
					return { west: b.getWest(), east: b.getEast(), north: b.getNorth(), south: b.getSouth(), flat: m.getPitch() < 1 && Math.abs(m.getBearing()) < 0.5 };
				}
			);
			particles.setColour(theme === 'dark' ? 'rgba(240,245,250,0.4)' : 'rgba(27,36,48,0.32)');
			m.on('movestart', () => particles?.pause());
			m.on('moveend', () => particles?.resume());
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
				const tt = times[timeIndex] ?? Date.now();
				let v = field.sample(e.lngLat.lng, e.lngLat.lat, field.timeIndex(tt));
				if (Number.isNaN(v) && fieldWide) v = fieldWide.sample(e.lngLat.lng, e.lngLat.lat, fieldWide.timeIndex(tt));
				if (Number.isNaN(v)) {
					hoverReadout = null;
					return;
				}
				if (layer === 'satellite' && currentKind === 'obs') {
					hoverReadout = null;
					return;
				}
				const fl: FieldLayer = fieldOf(layer);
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
			loadSatellite();
			await loadLocations();
			let last: { lat: number; lon: number; name?: string } | null = null;
			try {
				last = JSON.parse(localStorage.getItem('aether:last') ?? 'null');
			} catch {
				last = null;
			}
			const home = locations.find((l) => l.isHome) ?? locations[0];
			if (last && Number.isFinite(last.lat) && Number.isFinite(last.lon)) openPoint(last.lat, last.lon, last.name);
			else if (home) openPoint(home.lat, home.lon, home.name);
		})();

		// Keep the map fresh without a reload.
		const refresh = setInterval(() => {
			clearFieldCache();
			loadLayer(layer);
			loadSupport();
			loadObs();
			prefetchFavourites();
		}, 15 * 60_000);
		const radarRefresh = setInterval(() => {
			loadRadar();
			loadSatellite();
		}, 3 * 60_000);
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
			: fieldOf(layer) === 'cloud' && theme === 'dark'
				? { ...SCALES.cloud, stops: DARK_CLOUD }
				: SCALES[fieldOf(layer)]
	);
	const frameCaption = $derived.by(() => {
		if (layer === 'satellite' && satFrames.length) {
			const e = timeline[timeIndex];
			return e?.kind === 'obs' ? `Satellite, ${satLayer === 'ir' ? 'infrared' : 'colour'}` : 'Model cloud forecast';
		}
		if (layer !== 'radar' || !radarMeta?.available) return undefined;
		const e = timeline[timeIndex];
		if (!e) return undefined;
		if (e.kind === 'obs') return 'Radar, observed';
		if (e.kind === 'interp') return 'Radar, between scans';
		if (e.kind === 'nowcast') return `Nowcast +${Math.round((e.t - (radarMeta.latestObservation ?? e.t)) / 60000)} min`;
		return 'Model forecast';
	});
	const windConv = $derived((v: number) => v * WIND_UNITS[windUnit].f);
	const isSaved = $derived(!!forecast && locations.some((l) => sameSpot(l, forecast!)));
</script>

<svelte:window onkeydown={onKey} />

<div class="app" style="--sheet-h: {mobile && panelOpen ? `var(--sheet-${sheet})` : '0px'}">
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
				<button class:active={activePlace === l.id} onclick={() => pickPlace(l.id)}>{l.name}</button>
			{/each}
		</nav>
		<div class="prefs" class:collapsed={mobile}>
			{#if mobile}
				<button class="icon-btn" onclick={() => (showOptions = !showOptions)} aria-expanded={showOptions} aria-label="Map options" title="Map options">
					<svg viewBox="0 0 20 20" width="19" height="19"><path d="M3 6h14M3 10h14M3 14h14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /><circle cx="7" cy="6" r="1.8" fill="var(--surface-solid)" stroke="currentColor" stroke-width="1.4" /><circle cx="13" cy="10" r="1.8" fill="var(--surface-solid)" stroke="currentColor" stroke-width="1.4" /><circle cx="8" cy="14" r="1.8" fill="var(--surface-solid)" stroke="currentColor" stroke-width="1.4" /></svg>
				</button>
			{/if}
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
		{#if layer === 'satellite' && currentKind === 'obs'}
			<div class="sat-legend">
				<div class="seg" role="group" aria-label="Satellite imagery">
					<button class:active={satLayer === 'ir'} onclick={() => setSatLayer('ir')}>Infrared</button>
					<button class:active={satLayer === 'colour'} onclick={() => setSatLayer('colour')}>Colour</button>
				</div>
				<p>
					{satLayer === 'ir'
						? 'Cloud seen in infrared, day and night. Darker, more solid cloud is colder and higher: fronts and shower clouds.'
						: 'True colour by day; at night it switches to an infrared view.'}
					Meteosat, about half an hour behind real time.
				</p>
			</div>
		{:else if layer === 'satellite' && satMeta === null}
			<p class="radar-note">Satellite imagery is loading.</p>
		{/if}
		{#if field && !(layer === 'satellite' && currentKind === 'obs')}
			<Legend scale={legendScale} unit={layer === 'windSpeed' || layer === 'gust' ? WIND_UNITS[windUnit].label : legendScale.unit} convert={layer === 'windSpeed' || layer === 'gust' ? windConv : undefined} />
		{/if}
		{#if layer === 'radar' && radarMeta && !radarMeta.available}
			<p class="radar-note">Radar is loading. The first composites arrive within a few minutes of start-up.</p>
		{:else if layer === 'radar' && radarMeta?.latestObservation && Date.now() - radarMeta.latestObservation > 45 * 60_000}
			<p class="radar-note">Latest radar is from {fmtHour.format(radarMeta.latestObservation)}; the Met Office feed may be delayed.</p>
		{/if}
	</div>

	{#if mobile && showOptions}
		<div class="options" role="dialog" aria-label="Map options">
			<label><input type="checkbox" bind:checked={showParticles} onchange={() => persist('particles', showParticles ? '1' : '0')} />Wind flow</label>
			<label><input type="checkbox" bind:checked={showIsobars} onchange={() => persist('isobars', showIsobars ? '1' : '0')} />Isobars</label>
			<label><input type="checkbox" bind:checked={showStations} onchange={() => persist('stations', showStations ? '1' : '0')} />Stations</label>
			<label><input type="checkbox" bind:checked={showTerrain} onchange={() => persist('terrain', showTerrain ? '1' : '0')} />Terrain</label>
			<label><input type="checkbox" bind:checked={show3D} onchange={() => { persist('3d', show3D ? '1' : '0'); if (map) set3D(map, show3D); }} />3D terrain</label>
			<label class="units">Satellite
				<select value={satLayer} onchange={(e) => setSatLayer((e.currentTarget as HTMLSelectElement).value as SatLayer)}>
					<option value="ir">Infrared</option>
					<option value="colour">Colour</option>
				</select>
			</label>
			<label class="units">Wind units
				<select bind:value={windUnit} onchange={() => persist('wind', windUnit)}>
					{#each Object.entries(WIND_UNITS) as [k, u] (k)}<option value={k}>{u.label}</option>{/each}
				</select>
			</label>
			<button class="theme" onclick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? 'Light' : 'Dark'} theme</button>
		</div>
	{/if}

	<footer class="bottom" class:hidden={mobile && panelOpen && sheet === 'full'}>
		<div class="layers" role="radiogroup" aria-label="Map layer">
			{#each LAYERS as l (l.id)}
				<button role="radio" aria-checked={layer === l.id} class:active={layer === l.id} onclick={() => setLayer(l.id)}>{l.label}</button>
			{/each}
		</div>
		<Timeline {times} {kinds} caption={frameCaption} index={timeIndex} onindex={(i) => (timeIndex = i)} {playing} onplay={(p) => (playing = p)} />
		<div class="toggles" role="group" aria-label="Overlays" class:hide={mobile}>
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
			expanded={mobile ? sheet === 'full' : expanded}
			{sheet}
			onsheet={(v) => (sheet = v)}
			selected={selectedTime}
			{windUnit}
			saved={isSaved}
			onexpand={(v) => (mobile ? (sheet = v ? 'full' : 'half') : (expanded = v))}
			onclose={() => (panelOpen = false)}
			onselect={selectFromPanel}
			onsave={toggleSave}
			places={placeChips}
			{activePlace}
			{locating}
			onplace={pickPlace}
			onlocate={locate}
			onmanage={() => {
				manageFocus = null;
				managing = true;
			}}
			onstep={stepPlace}
			direction={slideDir}
			{marine}
		/>
	{/if}
	{#if managing}
		<PlacesManager
			{locations}
			focusId={manageFocus}
			onrename={renamePlace}
			onhome={(id) => patchLocations({ id, home: true })}
			onmove={movePlace}
			onremove={removePlace}
			onopen={(id) => {
				managing = false;
				pickPlace(id);
			}}
			onclose={() => {
				managing = false;
				manageFocus = null;
			}}
		/>
	{/if}
</div>

<style>
	.app {
		position: fixed;
		inset: 0;
		--sheet-peek: 232px;
		--sheet-half: 52vh;
		--sheet-full: 90vh;
	}
	.options {
		position: absolute;
		top: 64px;
		right: 8px;
		z-index: 7;
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding: 12px 14px;
		background: var(--surface-solid);
		border: 1px solid var(--rule-strong);
		border-radius: 12px;
		box-shadow: var(--shadow);
		font-size: 0.95rem;
	}
	.options label {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.options input {
		width: 18px;
		height: 18px;
		accent-color: var(--accent);
	}
	.options .units {
		justify-content: space-between;
		gap: 12px;
	}
	.options select {
		font: inherit;
		color: var(--ink);
		background: none;
		border: 1px solid var(--rule-strong);
		border-radius: 6px;
		padding: 2px 4px;
	}
	.options .theme {
		border: 1px solid var(--rule-strong);
		background: none;
		color: var(--ink);
		border-radius: 8px;
		padding: 6px 10px;
		font: inherit;
	}
	.toggles.hide,
	.bottom.hidden {
		display: none;
	}
	.prefs.collapsed select,
	.prefs.collapsed > :global(button[title='Switch theme']) {
		display: none;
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
	.places button.active {
		color: var(--ink);
		background: var(--hover);
		font-weight: 600;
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
	.sat-legend {
		background: var(--surface);
		border: 1px solid var(--rule);
		border-radius: 12px;
		padding: 8px 10px;
		max-width: 280px;
		box-shadow: var(--shadow);
	}
	.sat-legend p {
		margin: 6px 0 0;
		font-size: 0.78rem;
		line-height: 1.4;
		color: var(--ink-2);
	}
	.seg {
		display: inline-flex;
		border: 1px solid var(--rule-strong);
		border-radius: 999px;
		overflow: hidden;
	}
	.seg button {
		border: 0;
		background: none;
		color: var(--ink-2);
		font: inherit;
		font-size: 0.8rem;
		padding: 4px 11px;
		cursor: pointer;
	}
	.seg button.active {
		background: var(--accent);
		color: white;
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
		.top {
			top: calc(8px + env(safe-area-inset-top));
			left: 8px;
			right: 8px;
			gap: 6px;
		}
		.brand span {
			display: none;
		}
		.brand {
			padding: 7px 9px;
		}
		.search {
			flex: 1;
			min-width: 0;
		}
		.search input {
			width: 100%;
			box-sizing: border-box;
		}
		.results {
			width: calc(100vw - 16px);
			left: -48px;
		}
		.bottom {
			left: 6px;
			right: 6px;
			bottom: calc(var(--sheet-h) + 6px);
			padding: 8px 10px 4px;
			gap: 6px;
			transition: bottom 200ms ease;
		}
		.layers {
			overflow-x: auto;
			scrollbar-width: none;
		}
		.layers button {
			padding: 6px 9px;
		}
		.legend-wrap {
			display: none;
		}
		:global(.maplibregl-ctrl-bottom-right),
		:global(.maplibregl-ctrl-bottom-left) {
			bottom: calc(var(--sheet-h) + 122px);
		}
		.readout {
			display: none;
		}
	}
</style>
