// Meteosat imagery on the map. Tiles come from Aether's own cached proxy; infrared tiles are
// turned into "clouds only" in the browser: warm ground and sea become transparent and cloud
// opacity rises with coldness (height), so the basemap and terrain stay visible underneath.

export type SatLayer = 'ir' | 'colour';
export interface SatMeta {
	available: boolean;
	step: number;
	maxZoom: number;
	layers: Partial<Record<SatLayer, { latest: number; frames: number[] }>>;
	attribution: string;
}

export async function loadSatMeta(): Promise<SatMeta | null> {
	try {
		const r = await fetch('/api/sat');
		return r.ok ? ((await r.json()) as SatMeta) : null;
	} catch {
		return null;
	}
}

/** Brightness → cloud colour and opacity, per theme. 256 entries of RGBA. */
function cloudLut(dark: boolean): Uint8ClampedArray {
	const lut = new Uint8ClampedArray(256 * 4);
	for (let v = 0; v < 256; v++) {
		// Below ~85 is clear ground or sea; the ramp to ~190 spans low cloud to cold tops.
		const x = Math.min(1, Math.max(0, (v - 85) / 105));
		const a = x * x * (3 - 2 * x);
		let r: number, g: number, b: number;
		if (dark) {
			// White cloud on a dark map, faintly blue at the coldest tops.
			r = 225 + 30 * (1 - x);
			g = 232 + 23 * (1 - x);
			b = 245 + 10 * (1 - x);
		} else {
			// On a light map white cloud vanishes, so use slate, darker for colder, higher tops.
			r = 150 - 95 * x;
			g = 163 - 93 * x;
			b = 184 - 89 * x;
		}
		lut.set([r, g, b, Math.round(a * (dark ? 235 : 215))], v * 4);
	}
	return lut;
}

const luts = { light: cloudLut(false), dark: cloudLut(true) };
let registered = false;

/**
 * Register the `aethersat://` protocol: aethersat://{layer}/{style}/{t}/{z}/{x}/{y}
 * where style is light | dark | raw.
 */
export function registerSatProtocol(ml: { addProtocol: (name: string, fn: never) => void }) {
	if (registered) return;
	registered = true;
	const handler = async (params: { url: string }, abort: AbortController) => {
		const [layer, style, t, z, x, y] = params.url.replace('aethersat://', '').split('/');
		const res = await fetch(`/api/sat/tile/${layer}/${t}/${z}/${x}/${y}`, { signal: abort.signal });
		if (!res.ok) throw new Error(`satellite tile ${res.status}`);
		const blob = await res.blob();
		if (style === 'raw' || typeof OffscreenCanvas === 'undefined') return { data: await blob.arrayBuffer() };
		const bmp = await createImageBitmap(blob);
		const c = new OffscreenCanvas(bmp.width, bmp.height);
		const ctx = c.getContext('2d')!;
		ctx.drawImage(bmp, 0, 0);
		bmp.close();
		const img = ctx.getImageData(0, 0, c.width, c.height);
		const d = img.data;
		const lut = style === 'dark' ? luts.dark : luts.light;
		for (let i = 0; i < d.length; i += 4) {
			if (d[i + 3] === 0) continue;
			const k = d[i] * 4;
			d[i] = lut[k];
			d[i + 1] = lut[k + 1];
			d[i + 2] = lut[k + 2];
			d[i + 3] = lut[k + 3];
		}
		ctx.putImageData(img, 0, 0);
		const out = await c.convertToBlob({ type: 'image/png' });
		return { data: await out.arrayBuffer() };
	};
	ml.addProtocol('aethersat', handler as never);
}

export function satTileUrl(layer: SatLayer, style: 'light' | 'dark' | 'raw', t: number) {
	return `aethersat://${layer}/${style}/${t}/{z}/{x}/{y}`;
}
