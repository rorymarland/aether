// Geometry for the Met Office 1 km UK radar composite and Aether's display raster.
//
// Source grid: British National Grid (EPSG:27700), 1725 columns × 2175 rows of 1 km cells.
// Row 0 is the northern edge; the upper-left corner is at easting −405 km, northing 1550 km.
//
// Display raster: a Web Mercator–aligned image over the UK, so MapLibre can place it with four
// corner coordinates without distortion. Each display pixel stores its position on the BNG grid
// (a lookup table computed once), which lets the nowcast sample the source directly per pixel.
import proj4 from 'proj4';

export const BNG =
	'+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +units=m +no_defs';

export interface SourceGrid {
	cols: number;
	rows: number;
	/** Easting of the western edge of column 0, metres. */
	x0: number;
	/** Northing of the northern edge of row 0, metres. */
	y0: number;
	cell: number;
}

export const UK_1KM: SourceGrid = { cols: 1725, rows: 2175, x0: -405000, y0: 1550000, cell: 1000 };

const toBng = proj4('WGS84', BNG);

/** Fractional source-grid position (col, row) of a lon/lat; cell centres are at integer + 0.5. */
export function lonLatToGrid(lon: number, lat: number, g: SourceGrid = UK_1KM): [number, number] {
	const [x, y] = toBng.forward([lon, lat]);
	return [(x - g.x0) / g.cell, (g.y0 - y) / g.cell];
}

export function gridToLonLat(col: number, row: number, g: SourceGrid = UK_1KM): [number, number] {
	const x = g.x0 + col * g.cell;
	const y = g.y0 - row * g.cell;
	return toBng.inverse([x, y]) as [number, number];
}

export interface DisplayGrid {
	west: number;
	east: number;
	south: number;
	north: number;
	width: number;
	height: number;
	/** For each display pixel, its fractional source column and row. */
	col: Float32Array;
	row: Float32Array;
}

const R = 6378137;
const mercY = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const invMercY = (y: number) => (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * (180 / Math.PI);

/** Build the display raster. `kmPerPixel` is the pixel size at the middle latitude. */
export function makeDisplayGrid(west: number, south: number, east: number, north: number, kmPerPixel = 1.0, g: SourceGrid = UK_1KM): DisplayGrid {
	const midLat = (south + north) / 2;
	const degPerPx = kmPerPixel / (111.32 * Math.cos((midLat * Math.PI) / 180));
	const width = Math.round((east - west) / degPerPx);
	const xSpan = ((east - west) * Math.PI * R) / 180;
	const yS = mercY(south);
	const yN = mercY(north);
	const height = Math.round((width * (yN - yS)) / xSpan);
	const col = new Float32Array(width * height);
	const row = new Float32Array(width * height);
	for (let py = 0; py < height; py++) {
		const lat = invMercY(yN - ((py + 0.5) / height) * (yN - yS));
		for (let px = 0; px < width; px++) {
			const lon = west + ((px + 0.5) / width) * (east - west);
			const [c, r] = lonLatToGrid(lon, lat, g);
			col[py * width + px] = c;
			row[py * width + px] = r;
		}
	}
	return { west, east, south, north, width, height, col, row };
}

// ---------- rain-rate quantisation for transport to the browser ----------
// 0 = dry, 255 = no radar coverage, 1..254 = log-spaced 0.03 – 150 mm/h.

export const Q_DRY = 0;
export const Q_NODATA = 255;
const RMIN = 0.03;
const RMAX = 150;
const LN = Math.log(RMAX / RMIN);

export function quantise(r: number): number {
	if (Number.isNaN(r)) return Q_NODATA;
	if (r < RMIN) return Q_DRY;
	return Math.min(254, 1 + Math.round((253 * Math.log(r / RMIN)) / LN));
}

export function dequantise(q: number): number {
	if (q === Q_NODATA) return NaN;
	if (q === Q_DRY) return 0;
	return RMIN * Math.exp(((q - 1) / 253) * LN);
}
