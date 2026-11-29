import { error } from '@sveltejs/kit';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { RequestHandler } from './$types';
import { config } from '#lib/server/config.ts';

// Elevation tiles (Terrarium PNG, AWS Open Data "Terrain Tiles"), proxied and cached on disk
// forever: terrain doesn't change, and it keeps the map fast and independent of S3.
const UPSTREAM = 'https://elevation-tiles-prod.s3.amazonaws.com/terrarium';
const inflight = new Map<string, Promise<Buffer | null>>();

export const GET: RequestHandler = async ({ params }) => {
	const z = Number(params.z);
	const x = Number(params.x);
	const y = Number(String(params.y).replace(/\.png$/, ''));
	if (![z, x, y].every(Number.isInteger) || z < 0 || z > 13 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) error(400, 'bad tile');
	const file = path.join(config.dataDir, 'dem', String(z), String(x), `${y}.png`);
	let buf: Buffer | null = await fs.readFile(file).catch(() => null);
	if (!buf) {
		const key = `${z}/${x}/${y}`;
		let p = inflight.get(key);
		if (!p) {
			p = (async () => {
				const res = await fetch(`${UPSTREAM}/${key}.png`, { headers: { 'User-Agent': config.userAgent } });
				if (!res.ok) return null;
				const b = Buffer.from(await res.arrayBuffer());
				await fs.mkdir(path.dirname(file), { recursive: true });
				await fs.writeFile(file, b);
				return b;
			})()
				.catch(() => null)
				.finally(() => inflight.delete(key));
			inflight.set(key, p);
		}
		buf = await p;
	}
	if (!buf) error(502, 'elevation tile unavailable');
	return new Response(new Uint8Array(buf), {
		headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable' }
	});
};
