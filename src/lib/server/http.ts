// Small fetch wrapper: timeouts, one retry on transient failures, a proper User-Agent
// (MET Norway requires one), and API-usage accounting.
import { config } from './config.ts';
import { recordUsage } from './db.ts';

export class HttpError extends Error {
	status: number;
	body: string;
	constructor(status: number, body: string, url: string) {
		super(`HTTP ${status} from ${redact(url)}: ${body.slice(0, 200)}`);
		this.status = status;
		this.body = body;
	}
}

function redact(url: string) {
	return url.replace(/(apikey=)[^&]+/i, '$1***');
}

// ---------- rate limiting ----------
// Open-Meteo's free tier allows 600 calls/min, 5,000/hour and 10,000/day, where big requests
// count as several calls. Bursting through the map grid used to trip the per-minute limit, so
// every Open-Meteo request now waits for room in sliding minute and hour windows.

interface Window {
	ms: number;
	limit: number;
	log: { t: number; w: number }[];
}
const LIMITS: Record<string, Window[]> = {
	'open-meteo': [
		{ ms: 60_000, limit: 450, log: [] },
		{ ms: 3_600_000, limit: 4_200, log: [] }
	]
};

export async function acquire(provider: string, weight: number) {
	const windows = LIMITS[provider];
	if (!windows) return;
	for (;;) {
		const now = Date.now();
		let wait = 0;
		for (const w of windows) {
			w.log = w.log.filter((e) => e.t > now - w.ms);
			const used = w.log.reduce((a, e) => a + e.w, 0);
			// A single request bigger than the window is allowed through on an empty window.
			if (used > 0 && used + weight > w.limit) {
				let freed = 0;
				for (const e of w.log) {
					freed += e.w;
					if (used - freed + weight <= w.limit) {
						wait = Math.max(wait, e.t + w.ms - now + 250);
						break;
					}
				}
			}
		}
		if (wait === 0) {
			for (const w of windows) w.log.push({ t: now, w: weight });
			return;
		}
		await sleep(Math.min(wait, 60_000));
	}
}

export interface FetchOpts {
	headers?: Record<string, string>;
	timeoutMs?: number;
	provider?: string;
	weight?: number;
	retries?: number;
}

export async function fetchText(url: string, opts: FetchOpts = {}): Promise<{ text: string; headers: Headers }> {
	const retries = opts.retries ?? (opts.provider === 'open-meteo' ? 3 : 1);
	let lastErr: unknown;
	for (let attempt = 0; attempt <= retries; attempt++) {
		if (opts.provider) await acquire(opts.provider, opts.weight ?? 1);
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 20000);
		try {
			const res = await fetch(url, {
				headers: { 'User-Agent': config.userAgent, Accept: 'application/json, */*', ...opts.headers },
				signal: ctrl.signal
			});
			const text = await res.text();
			if (opts.provider) recordUsage(opts.provider, opts.weight ?? 1);
			if (!res.ok) {
				const err = new HttpError(res.status, text, url);
				// Retry only on 429/5xx. Rate limits get a proper cool-off.
				if (res.status === 429 || res.status >= 500) {
					lastErr = err;
					const ra = Number(res.headers.get('retry-after'));
					await sleep(res.status === 429 ? (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 65_000) : 1500 * (attempt + 1));
					continue;
				}
				throw err;
			}
			return { text, headers: res.headers };
		} catch (e) {
			lastErr = e;
			if (e instanceof HttpError && e.status < 500 && e.status !== 429) throw e;
			if (attempt < retries) await sleep(1000 * (attempt + 1));
		} finally {
			clearTimeout(timer);
		}
	}
	throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function fetchJson<T = unknown>(url: string, opts: FetchOpts = {}): Promise<T> {
	const { text } = await fetchText(url, opts);
	try {
		return JSON.parse(text) as T;
	} catch {
		throw new Error(`non-JSON response from ${redact(url).split('?')[0]}: ${text.slice(0, 200)}`);
	}
}

export function sleep(ms: number) {
	return new Promise((r) => setTimeout(r, ms));
}

export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
	return Object.entries(params)
		.filter(([, v]) => v !== undefined && v !== null && v !== '')
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
		.join('&');
}
