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

export interface FetchOpts {
	headers?: Record<string, string>;
	timeoutMs?: number;
	provider?: string;
	weight?: number;
	retries?: number;
}

export async function fetchText(url: string, opts: FetchOpts = {}): Promise<{ text: string; headers: Headers }> {
	const retries = opts.retries ?? 1;
	let lastErr: unknown;
	for (let attempt = 0; attempt <= retries; attempt++) {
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
				// Retry only on 429/5xx.
				if (res.status === 429 || res.status >= 500) {
					lastErr = err;
					await sleep(1500 * (attempt + 1));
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
	return JSON.parse(text) as T;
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
