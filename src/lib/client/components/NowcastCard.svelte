<script lang="ts" module>
	export interface PointRadar {
		latestObservation: number;
		observed: { t: number; rate: number | null }[];
		nowcast: { t: number; lead: number; p: number; pHeavy: number; p50: number; p90: number; mean: number; unknown: number }[];
		motion: { speedKmh: number | null; directionFrom: number | null };
		coverage: boolean;
	}
</script>

<script lang="ts">
	import { compass, fmtHour } from '../scales.ts';
	import { intensityWord } from '../radar.ts';

	let { lat, lon, onselect }: { lat: number; lon: number; onselect?: (t: number) => void } = $props();

	let data = $state<PointRadar | null>(null);
	let failed = $state(false);
	let now = $state(Date.now());

	$effect(() => {
		const la = lat;
		const lo = lon;
		let alive = true;
		const load = () =>
			fetch(`/api/radar/point?lat=${la.toFixed(4)}&lon=${lo.toFixed(4)}`)
				.then((r) => r.json())
				.then((j) => {
					if (alive) {
						data = j;
						failed = false;
						now = Date.now();
					}
				})
				.catch(() => alive && (failed = true));
		load();
		const t = setInterval(load, 3 * 60_000);
		return () => {
			alive = false;
			clearInterval(t);
		};
	});

	// Only the part of the nowcast that is still in the future.
	const ahead = $derived(data ? data.nowcast.filter((n) => n.t >= now - 2.5 * 60_000) : []);

	const summary = $derived.by(() => {
		if (!data) return null;
		if (!data.coverage) return { head: 'Outside radar coverage', sub: 'The next-two-hours view needs Met Office radar, which covers the UK and Ireland.' };
		const pts = ahead.filter((n) => Number.isFinite(n.p));
		if (!pts.length) return { head: 'Radar is updating', sub: '' };
		const first = pts[0];
		const wet = (p: number) => p >= 0.5;
		const at = (t: number) => fmtHour.format(t);
		const peak = pts.reduce((a, b) => (b.p > a.p ? b : a), pts[0]);
		const heaviest = pts.reduce((a, b) => (b.p50 > a.p50 ? b : a), pts[0]);
		if (wet(first.p)) {
			const stop = pts.findIndex((n, i) => n.p < 0.3 && (pts[i + 1]?.p ?? 0) < 0.3);
			const kind = intensityWord(Math.max(first.p50, 0.15)).toLowerCase();
			if (stop === -1) return { head: `${intensityWord(Math.max(first.p50, 0.15))} for the next 2 hours`, sub: heaviest.p50 >= 2 ? `Heaviest around ${at(heaviest.t)}.` : '' };
			return { head: `${kind.charAt(0).toUpperCase() + kind.slice(1)} stopping around ${at(pts[stop].t)}`, sub: `${Math.round((1 - pts[stop].p) * 100)}% chance it's dry by then.` };
		}
		const start = pts.findIndex((n) => wet(n.p));
		if (start >= 0) {
			const s = pts[start];
			const mins = Math.max(5, Math.round((s.t - now) / 60000 / 5) * 5);
			const after = pts.slice(start);
			const peakRate = Math.max(...after.map((n) => n.p50));
			const end = after.findIndex((n, i) => i > 0 && n.p < 0.3);
			return {
				head: `${intensityWord(Math.max(peakRate, 0.15))} starting in about ${mins} min`,
				sub: `${Math.round(s.p * 100)}% chance by ${at(s.t)}${end > 0 ? `, easing around ${at(after[end].t)}` : ''}.`
			};
		}
		if (peak.p >= 0.2) return { head: `Chance of a shower around ${at(peak.t)}`, sub: `Up to ${Math.round(peak.p * 100)}% chance. Showers nearby could clip you.` };
		return { head: 'No rain for the next 2 hours', sub: peak.p > 0.05 ? `Small chance (${Math.round(peak.p * 100)}%) around ${at(peak.t)}.` : '' };
	});

	// ---- chart ----
	let width = $state(330);
	const H = 92;
	const pad = { l: 4, r: 4, t: 6, b: 18 };
	// Intensity axis is logarithmic-ish so drizzle is visible next to downpours.
	const levels = [
		{ r: 0.5, label: 'Light' },
		{ r: 4, label: 'Moderate' },
		{ r: 16, label: 'Heavy' }
	];
	const yOf = (r: number) => {
		const f = Math.log1p(Math.max(0, r) * 2) / Math.log1p(32 * 2);
		return pad.t + (1 - Math.min(1, f)) * (H - pad.t - pad.b);
	};
	const t0 = $derived(ahead[0]?.t ?? now);
	const t1 = $derived(ahead[ahead.length - 1]?.t ?? now + 7200000);
	const xOf = (t: number) => pad.l + ((t - t0) / (t1 - t0 || 1)) * (width - pad.l - pad.r);
	const bw = $derived(Math.max(2, (width - pad.l - pad.r) / Math.max(1, ahead.length) - 2));
	const ticks = $derived(ahead.filter((n) => new Date(n.t).getUTCMinutes() % 30 === 0));
	let hover = $state<number | null>(null);
	function move(e: PointerEvent) {
		const r = (e.currentTarget as SVGElement).getBoundingClientRect();
		const t = t0 + ((e.clientX - r.left - pad.l) / (width - pad.l - pad.r)) * (t1 - t0);
		let best = 0;
		ahead.forEach((n, i) => {
			if (Math.abs(n.t - t) < Math.abs(ahead[best].t - t)) best = i;
		});
		hover = best;
	}
</script>

<section class="nowcast" aria-label="Next two hours">
	{#if failed}
		<p class="sub">Radar nowcast unavailable right now.</p>
	{:else if !data}
		<p class="sub">Loading radar…</p>
	{:else if summary}
		<h3>{summary.head}</h3>
		{#if summary.sub}<p class="sub">{summary.sub}</p>{/if}
		{#if data.coverage && ahead.length}
			<div class="chart" bind:clientWidth={width}>
				<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
				<svg
					{width}
					height={H}
					role="img"
					aria-label="Rain intensity and probability over the next two hours"
					onpointermove={move}
					onpointerleave={() => (hover = null)}
					onclick={() => hover !== null && onselect?.(ahead[hover].t)}
					onkeydown={() => {}}
				>
					{#each levels as l (l.r)}
						<line class="lvl" x1={pad.l} x2={width - pad.r} y1={yOf(l.r)} y2={yOf(l.r)} />
						<text class="lvl-t" x={width - pad.r - 2} y={yOf(l.r) - 3}>{l.label}</text>
					{/each}
					{#each ahead as n (n.t)}
						{@const x = xOf(n.t)}
						<!-- Probability as bar opacity, likely intensity as height, wetter case as a cap -->
						<rect class="p90" x={x - bw / 2} y={yOf(n.p90)} width={bw} height={Math.max(0, yOf(0) - yOf(n.p90))} />
						<rect class="bar" x={x - bw / 2} y={yOf(n.mean)} width={bw} height={Math.max(0, yOf(0) - yOf(n.mean))} style="opacity:{0.25 + 0.75 * n.p}" />
					{/each}
					<line class="base" x1={pad.l} x2={width - pad.r} y1={yOf(0)} y2={yOf(0)} />
					{#each ticks as tk (tk.t)}
						<text class="tick" x={xOf(tk.t)} y={H - 4}>{fmtHour.format(tk.t)}</text>
					{/each}
					{#if hover !== null}
						<line class="hov" x1={xOf(ahead[hover].t)} x2={xOf(ahead[hover].t)} y1={pad.t} y2={yOf(0)} />
					{/if}
				</svg>
				{#if hover !== null}
					{@const n = ahead[hover]}
					<div class="tip" style="left:{Math.min(xOf(n.t) + 8, width - 150)}px">
						<b>{fmtHour.format(n.t)}</b>
						{intensityWord(n.mean)}, {Math.round(n.p * 100)}% chance
						{#if n.p90 >= 0.1}<span>up to {n.p90.toFixed(1)} mm/h</span>{/if}
					</div>
				{/if}
			</div>
			<p class="foot">
				Met Office radar at {fmtHour.format(data.latestObservation)}{#if data.motion.speedKmh}, rain moving from the {compass(data.motion.directionFrom ?? 0)} at {data.motion.speedKmh} km/h{/if}.
				Bar shade is the chance of rain.
			</p>
		{/if}
	{/if}
</section>

<style>
	.nowcast {
		margin: 4px 0 6px;
		padding: 12px 12px 8px;
		border-radius: 10px;
		background: color-mix(in srgb, var(--cold) 7%, transparent);
		border: 1px solid color-mix(in srgb, var(--cold) 18%, transparent);
	}
	h3 {
		margin: 0;
		font-size: 1rem;
		font-weight: 650;
	}
	.sub {
		margin: 2px 0 0;
		font-size: 0.85rem;
		color: var(--ink-2);
	}
	.chart {
		position: relative;
		margin-top: 8px;
	}
	svg {
		display: block;
		overflow: visible;
		cursor: crosshair;
	}
	.lvl {
		stroke: var(--rule);
	}
	.lvl-t {
		fill: var(--ink-3);
		font-size: 9.5px;
		text-anchor: end;
	}
	.bar {
		fill: var(--cold);
	}
	.p90 {
		fill: color-mix(in srgb, var(--cold) 16%, transparent);
	}
	.base {
		stroke: var(--rule-strong);
	}
	.tick {
		fill: var(--ink-3);
		font-size: 10px;
		text-anchor: middle;
		font-variant-numeric: tabular-nums;
	}
	.hov {
		stroke: var(--ink-3);
	}
	.tip {
		position: absolute;
		top: -6px;
		pointer-events: none;
		background: var(--surface-solid);
		border: 1px solid var(--rule-strong);
		border-radius: 6px;
		padding: 4px 8px;
		font-size: 12px;
		box-shadow: var(--shadow-sm);
		display: flex;
		flex-direction: column;
		min-width: 130px;
	}
	.tip span {
		color: var(--ink-3);
	}
	.foot {
		margin: 6px 0 0;
		font-size: 0.72rem;
		color: var(--ink-3);
		line-height: 1.4;
	}
</style>
