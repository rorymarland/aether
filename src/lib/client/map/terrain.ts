// Topographic styling: hypsometric tint, hillshade, contours and peaks, plus optional 3D.
// Elevation comes from the AWS Open Data "Terrain Tiles" (Terrarium encoding, SRTM-derived
// ~30 m over the UK), so no API key is needed. Contour lines are generated in the browser from
// the same tiles by maplibre-contour, so they never disagree with the shading.
import type { Map as MLMap, LayerSpecification } from 'maplibre-gl';
import mlcontour from 'maplibre-contour';

/** Served by Aether's own cached proxy (see /api/dem). */
const demUrl = () => `${location.origin}/api/dem/{z}/{x}/{y}.png`;

let demSource: InstanceType<typeof mlcontour.DemSource> | null = null;

export function setupTerrainProtocols(maplibregl: { addProtocol: (id: string, fn: never) => void }) {
	if (demSource) return;
	demSource = new mlcontour.DemSource({ url: demUrl(), encoding: 'terrarium', maxzoom: 13, worker: true, cacheSize: 200 });
	// Contour tracing runs in maplibre-contour's own (inline) web worker, off the main thread.
	demSource.setupMaplibre(maplibregl as never);
}

const ids = {
	relief: 'topo-relief',
	shadeBase: 'topo-hillshade',
	shadeOver: 'topo-hillshade-over',
	contours: 'topo-contours',
	contourLabels: 'topo-contour-labels',
	peaks: 'topo-peaks'
};

/** Hypsometric tint tuned for UK relief (Ben Nevis is 1,345 m). */
function reliefRamp(dark: boolean): unknown[] {
	const light: [number, string][] = [
		[-50, 'rgba(0,0,0,0)'],
		[0, '#eef2e9'],
		[60, '#e6eedb'],
		[200, '#dde7cc'],
		[400, '#dcdcbf'],
		[600, '#d8ceae'],
		[850, '#cfbe9e'],
		[1100, '#c7b6a3'],
		[1300, '#e9e4de']
	];
	const darkRamp: [number, string][] = [
		[-50, 'rgba(0,0,0,0)'],
		[0, '#1a2430'],
		[150, '#1d2a2c'],
		[400, '#25302b'],
		[700, '#30322b'],
		[1000, '#3a3631'],
		[1300, '#4a4744']
	];
	const ramp = dark ? darkRamp : light;
	return ['interpolate', ['linear'], ['elevation'], ...ramp.flat()];
}

export interface TerrainOpts {
	dark: boolean;
	/** Layer id to insert base layers (tint, shade) beneath, usually the basemap water. */
	baseBefore?: string;
	/** Layer id to insert the over-weather relief and contours beneath (e.g. the coastline). */
	overBefore?: string;
}

export function addTerrain(map: MLMap, o: TerrainOpts) {
	if (!demSource) return;
	if (!map.getSource('dem')) {
		map.addSource('dem', { type: 'raster-dem', tiles: [demSource.sharedDemProtocolUrl], encoding: 'terrarium', tileSize: 256, maxzoom: 13 });
	}
	if (!map.getSource('dem-3d')) {
		// MapLibre recommends a separate source for 3D terrain.
		map.addSource('dem-3d', { type: 'raster-dem', tiles: [demSource.sharedDemProtocolUrl], encoding: 'terrarium', tileSize: 256, maxzoom: 13 });
	}
	if (!map.getSource('contours')) {
		map.addSource('contours', {
			type: 'vector',
			tiles: [
				demSource.contourProtocolUrl({
					thresholds: { 9: [100, 500], 10: [50, 250], 11: [50, 250], 12: [25, 100], 13: [10, 50], 14: [10, 50] },
					contourLayer: 'contours',
					elevationKey: 'ele',
					levelKey: 'level',
					extent: 4096,
					buffer: 1
				})
			],
			minzoom: 9,
			maxzoom: 14
		});
	}
	const add = (spec: LayerSpecification, before?: string) => {
		if (map.getLayer(spec.id)) return;
		map.addLayer(spec, before && map.getLayer(before) ? before : undefined);
	};
	const d = o.dark;
	add(
		{
			id: ids.relief,
			type: 'color-relief',
			source: 'dem',
			paint: { 'color-relief-color': reliefRamp(d) as never, 'color-relief-opacity': d ? 0.9 : 0.85 }
		} as LayerSpecification,
		o.baseBefore
	);
	add(
		{
			id: ids.shadeBase,
			type: 'hillshade',
			source: 'dem',
			paint: {
				'hillshade-method': 'igor',
				'hillshade-exaggeration': 0.55,
				'hillshade-shadow-color': d ? 'rgba(0,0,0,0.55)' : 'rgba(60,72,88,0.55)',
				'hillshade-highlight-color': d ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.35)',
				'hillshade-accent-color': 'rgba(0,0,0,0)'
			}
		} as LayerSpecification,
		o.baseBefore
	);
	// Faint relief on top of the weather layers so mountains still read through the colours.
	add(
		{
			id: ids.shadeOver,
			type: 'hillshade',
			source: 'dem',
			paint: {
				'hillshade-method': 'igor',
				'hillshade-exaggeration': 0.35,
				'hillshade-shadow-color': d ? 'rgba(0,0,0,0.35)' : 'rgba(20,30,45,0.3)',
				'hillshade-highlight-color': 'rgba(255,255,255,0.12)',
				'hillshade-accent-color': 'rgba(0,0,0,0)'
			}
		} as LayerSpecification,
		o.overBefore
	);
	add(
		{
			id: ids.contours,
			type: 'line',
			source: 'contours',
			'source-layer': 'contours',
			paint: {
				'line-color': d ? 'rgba(220,200,170,0.35)' : 'rgba(128,96,64,0.42)',
				'line-width': ['match', ['get', 'level'], 1, 1, 0.45]
			}
		},
		o.overBefore
	);
	if (map.getStyle().glyphs) {
		add({
			id: ids.contourLabels,
			type: 'symbol',
			source: 'contours',
			'source-layer': 'contours',
			filter: ['>', ['get', 'level'], 0],
			layout: {
				'symbol-placement': 'line',
				'text-size': 10,
				'text-field': ['concat', ['number-format', ['get', 'ele'], {}], ' m'],
				'text-font': ['Noto Sans Regular']
			},
			paint: { 'text-color': d ? '#d8c8b0' : '#7a5f42', 'text-halo-color': d ? '#1a2430' : '#f4f2ec', 'text-halo-width': 1.2 }
		});
		// Named summits from the OpenMapTiles data the basemap already loads.
		const omt = Object.entries(map.getStyle().sources).find(([, s]) => (s as { type: string }).type === 'vector' && JSON.stringify(s).includes('openmaptiles'))?.[0] ?? 'openmaptiles';
		if (map.getSource(omt)) {
			add({
				id: ids.peaks,
				type: 'symbol',
				source: omt,
				'source-layer': 'mountain_peak',
				minzoom: 8,
				filter: ['all', ['has', 'name'], ['has', 'ele']],
				layout: {
					'text-field': ['format', ['get', 'name'], { 'font-scale': 1 }, '\n', {}, ['concat', ['to-string', ['get', 'ele']], ' m'], { 'font-scale': 0.85 }],
					'text-size': 11,
					'text-font': ['Noto Sans Italic'],
					'text-anchor': 'top',
					'text-offset': [0, 0.3],
					'symbol-sort-key': ['-', 0, ['to-number', ['get', 'ele'], 0]]
				},
				paint: { 'text-color': d ? '#e6d9c5' : '#5d4a36', 'text-halo-color': d ? '#1a2430' : '#f6f3ee', 'text-halo-width': 1.4 }
			});
		}
	}
}

export function setTerrainVisible(map: MLMap, on: boolean) {
	for (const id of Object.values(ids)) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
}

export function set3D(map: MLMap, on: boolean) {
	if (on && map.getSource('dem-3d')) {
		map.setTerrain({ source: 'dem-3d', exaggeration: 1.6 });
		if (map.getPitch() < 30) map.easeTo({ pitch: 55, duration: 900 });
	} else {
		map.setTerrain(null);
		if (map.getPitch() > 0) map.easeTo({ pitch: 0, bearing: 0, duration: 700 });
	}
}

/** Gentle basemap tweaks so it reads like a topographic map rather than a road map. */
export function tuneBasemap(map: MLMap, dark: boolean) {
	const set = (id: string, prop: string, v: unknown) => {
		if (map.getLayer(id)) {
			try {
				map.setPaintProperty(id, prop as never, v as never);
			} catch {
				/* layer type mismatch in another style */
			}
		}
	};
	if (!dark) {
		set('background', 'background-color', '#f1f3ef');
		set('water', 'fill-color', '#c9dceb');
		set('waterway', 'line-color', '#a9c8e0');
		set('landcover_wood', 'fill-color', 'rgba(150,180,130,0.18)');
		set('park', 'fill-color', 'rgba(170,200,150,0.15)');
	}
}
