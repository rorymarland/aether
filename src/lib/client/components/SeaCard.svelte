<script lang="ts">
	import type { MarineForecast, MarineHour, TideEvent } from '#lib/shared/types.ts';
	import { compass, fmtDay, fmtDayTime, fmtHour, temp } from '../scales.ts';

	let { marine, selected, onselect }: { marine: MarineForecast; selected: number; onselect: (t: number) => void } = $props();

	const HOUR = 3600_000;
	const now = $derived(Date.now());
	const cur = $derived.by((): MarineHour | null => {
		let best: MarineHour | null = null;
		for (const h of marine.hours) if (!best || Math.abs(h.t - selected) < Math.abs(best.t - selected)) best = h;
		return best;
	});
	const fmt1 = (v: number | undefined, d = 1) => (v === undefined ? '–' : v.toFixed(d));

	// ---------- tides ----------
	const tides = $derived(marine.tides);
	const upcoming = $derived((tides?.events ?? []).filter((e) => e.t > now - 30 * 60_000).slice(0, 4));
	const W = 320;
	const H = 92;
	/**
	 * Tide curve for the next 30 hours. The model gives hourly sea level; ADMIRALTY's free tier
	 * gives only high and low water, joined here with the usual half-cosine.
	 */
	const curve = $derived.by(() => {
		const from = now - 3 * HOUR;
		const to = now + 30 * HOUR;
		let pts: [number, number][] = [];
		const ev = tides?.events ?? [];
		if (tides?.source === 'admiralty' && ev.length >= 2) {
			for (let t = from; t <= to; t += 15 * 60_000) {
				const i = ev.findIndex((e) => e.t > t);
				if (i <= 0) continue;
				const a = ev[i - 1];
				const b = ev[i];
				const f = (t - a.t) / (b.t - a.t);
				pts.push([t, a.height + (b.height - a.height) * (1 - Math.cos(Math.PI * f)) / 2]);
			}
		} else {
			pts = marine.hours.filter((h) => h.seaLevel !== undefined && h.t >= from && h.t <= to).map((h) => [h.t, h.seaLevel!]);
		}
		if (pts.length < 4) return null;
		const lo = Math.min(...pts.map((p) => p[1]));
		const hi = Math.max(...pts.map((p) => p[1]));
		const x = (t: number) => ((t - from) / (to - from)) * W;
		const y = (v: number) => H - 14 - ((v - lo) / (hi - lo || 1)) * (H - 30);
		const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
		const area = `${d}L${x(pts[pts.length - 1][0]).toFixed(1)},${H}L${x(pts[0][0]).toFixed(1)},${H}Z`;
		const marks = ev.filter((e) => e.t >= from && e.t <= to).map((e) => ({ ...e, x: x(e.t), y: y(e.height) }));
		return { d, area, marks, nowX: x(now), selX: selected >= from && selected <= to ? x(selected) : null };
	});
	const tideWord = (e: TideEvent) => (e.type === 'high' ? 'High' : 'Low');

	// ---------- 48-hour strip ----------
	const strip = $derived(marine.hours.filter((h) => h.t >= Math.floor(now / (3 * HOUR)) * 3 * HOUR && h.t < now + 48 * HOUR && new Date(h.t).getUTCHours() % 3 === 0));
	const maxWave = $derived(Math.max(1, ...strip.map((h) => h.waveHeight ?? 0)));

	function seaWord(h: number | undefined) {
		if (h === undefined) return '';
		// Douglas sea state, by significant wave height.
		if (h < 0.1) return 'Calm';
		if (h < 0.5) return 'Smooth';
		if (h < 1.25) return 'Slight';
		if (h < 2.5) return 'Moderate';
		if (h < 4) return 'Rough';
		if (h < 6) return 'Very rough';
		if (h < 9) return 'High';
		return 'Very high';
	}
</script>

<section class="sea">
	<h3>Sea</h3>
	{#if cur}
		<dl class="facts">
			<div class="wide">
				<dt>Waves</dt>
				<dd>{fmt1(cur.waveHeight)} m <small>{seaWord(cur.waveHeight)}{cur.wavePeriod !== undefined ? `, ${Math.round(cur.wavePeriod)} s` : ''}</small></dd>
			</div>
			<div class="wide">
				<dt>Swell</dt>
				<dd>
					{#if cur.swellHeight !== undefined}
						<svg class="arrow" viewBox="0 0 12 12" width="12" height="12" style="transform: rotate({(cur.swellDir ?? 0) + 180}deg)" aria-hidden="true"><path d="M6 1l3.5 9L6 8 2.5 10z" fill="currentColor" /></svg>
						{fmt1(cur.swellHeight)} m at {Math.round(cur.swellPeakPeriod ?? cur.swellPeriod ?? 0)} s <small>from {compass(cur.swellDir)}</small>
					{:else}–{/if}
				</dd>
			</div>
			<div>
				<dt>Sea temp</dt>
				<dd>{temp(cur.sst, 1)}°</dd>
			</div>
			<div>
				<dt>Wind waves</dt>
				<dd>{fmt1(cur.windWaveHeight)} m</dd>
			</div>
			{#if (cur.swell2Height ?? 0) >= 0.2}
				<div>
					<dt>Second swell</dt>
					<dd>{fmt1(cur.swell2Height)} m, {Math.round(cur.swell2Period ?? 0)} s <small>{compass(cur.swell2Dir)}</small></dd>
				</div>
			{/if}
			{#if cur.current !== undefined}
				<div>
					<dt>Current</dt>
					<dd>
						<svg class="arrow" viewBox="0 0 12 12" width="12" height="12" style="transform: rotate({cur.currentDir ?? 0}deg)" aria-hidden="true"><path d="M6 1l3.5 9L6 8 2.5 10z" fill="currentColor" /></svg>
						{fmt1(cur.current)} kn <small>to {compass(cur.currentDir)}</small>
					</dd>
				</div>
			{/if}
		</dl>
	{/if}

	{#if tides && upcoming.length}
		<h4>Tides</h4>
		<ol class="tides">
			{#each upcoming as e (e.t)}
				<li class={e.type}>
					<span class="tw">{tideWord(e)}</span>
					<span class="tt">{fmtDay.format(e.t) === fmtDay.format(now) && e.t - now < 24 * HOUR ? fmtHour.format(e.t) : fmtDayTime.format(e.t)}</span>
					<span class="th">{e.height >= 0 && tides.datum === 'msl' ? '+' : ''}{e.height.toFixed(1)} m</span>
				</li>
			{/each}
		</ol>
		{#if curve}
			<svg class="curve" viewBox="0 0 {W} {H}" role="img" aria-label="Tide height over the next day">
				<path d={curve.area} class="fill" />
				<path d={curve.d} class="line" />
				<line x1={curve.nowX} x2={curve.nowX} y1="0" y2={H} class="now" />
				{#if curve.selX !== null && Math.abs(curve.selX - curve.nowX) > 2}
					<line x1={curve.selX} x2={curve.selX} y1="0" y2={H} class="sel" />
				{/if}
				{#each curve.marks as m (m.t)}
					<circle cx={m.x} cy={m.y} r="2.6" class="dot" />
					<text x={Math.min(W - 18, Math.max(18, m.x))} y={m.type === 'high' ? Math.max(10, m.y - 6) : Math.min(H - 2, m.y + 13)} text-anchor="middle">{fmtHour.format(m.t)}</text>
				{/each}
			</svg>
		{/if}
		<p class="foot">
			{#if tides.source === 'admiralty'}
				ADMIRALTY predictions for {tides.station?.name} ({tides.station?.distKm} km away), heights above chart datum.
			{:else}
				Estimated from modelled sea level, heights relative to mean sea level. Good for timing, approximate near complex coasts and in estuaries. Not for navigation.
			{/if}
		</p>
	{/if}

	{#if strip.length}
		<h4>Next 48 hours</h4>
		<div class="strip">
			{#each strip as h (h.t)}
				<button class="col" class:sel={Math.abs(h.t - selected) < 1.5 * HOUR} onclick={() => onselect(h.t)}>
					<span class="c-time">{fmtHour.format(h.t).slice(0, 2)}</span>
					<span class="c-bar"><span style="height:{((h.waveHeight ?? 0) / maxWave) * 100}%"></span></span>
					<span class="c-h">{fmt1(h.waveHeight)}</span>
					<svg class="arrow" viewBox="0 0 12 12" width="11" height="11" style="transform: rotate({(h.swellDir ?? h.waveDir ?? 0) + 180}deg)" aria-label="Swell from {compass(h.swellDir)}"><path d="M6 1l3.5 9L6 8 2.5 10z" fill="currentColor" /></svg>
					<span class="c-p">{h.swellPeakPeriod !== undefined ? `${Math.round(h.swellPeakPeriod)}s` : ''}</span>
				</button>
			{/each}
		</div>
		<p class="foot">Bars are significant wave height in metres; arrows show where the swell is heading, with its peak period. {#if marine.cell && marine.cell.distKm > 2}Sea data from the nearest sea point, {marine.cell.distKm} km away.{/if}</p>
	{/if}
</section>

<style>
	.sea h3 {
		font-size: 0.85rem;
		font-weight: 650;
		color: var(--ink-2);
		margin: 18px 0 8px;
	}
	h4 {
		font-size: 0.8rem;
		font-weight: 600;
		color: var(--ink-2);
		margin: 14px 0 6px;
	}
	.facts {
		display: grid;
		grid-template-columns: repeat(2, 1fr);
		gap: 8px 14px;
		margin: 0;
	}
	.facts .wide {
		grid-column: span 2;
	}
	.facts div {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		gap: 8px;
		border-bottom: 1px solid var(--rule);
		padding-bottom: 5px;
	}
	dt {
		color: var(--ink-2);
		font-size: 0.82rem;
	}
	dd {
		margin: 0;
		font-variant-numeric: tabular-nums;
		font-weight: 600;
		text-align: right;
	}
	dd small {
		font-weight: 400;
		color: var(--ink-2);
	}
	.arrow {
		vertical-align: -1px;
		color: var(--accent);
	}
	.tides {
		list-style: none;
		padding: 0;
		margin: 0;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
		gap: 4px 12px;
		font-variant-numeric: tabular-nums;
	}
	.tides li {
		display: flex;
		gap: 8px;
		align-items: baseline;
	}
	.tw {
		width: 2.6em;
		color: var(--ink-2);
		font-size: 0.82rem;
	}
	.high .tw {
		color: var(--accent);
	}
	.tt {
		font-weight: 600;
	}
	.th {
		color: var(--ink-2);
		font-size: 0.82rem;
	}
	.curve {
		width: 100%;
		height: auto;
		margin-top: 8px;
		display: block;
	}
	.curve .fill {
		fill: var(--accent);
		opacity: 0.12;
	}
	.curve .line {
		fill: none;
		stroke: var(--accent);
		stroke-width: 1.6;
	}
	.curve .now {
		stroke: var(--ink);
		stroke-width: 1;
		stroke-dasharray: 2 3;
	}
	.curve .sel {
		stroke: var(--ink-2);
		stroke-width: 1;
	}
	.curve .dot {
		fill: var(--accent);
	}
	.curve text {
		font-size: 9.5px;
		fill: var(--ink-2);
		font-variant-numeric: tabular-nums;
	}
	.strip {
		display: flex;
		gap: 2px;
		overflow-x: auto;
		padding-bottom: 6px;
		scrollbar-width: thin;
	}
	.col {
		flex: none;
		width: 38px;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 3px;
		border: 0;
		background: none;
		color: var(--ink);
		font: inherit;
		font-size: 0.78rem;
		padding: 4px 0;
		border-radius: 8px;
		cursor: pointer;
		font-variant-numeric: tabular-nums;
	}
	.col.sel {
		background: var(--hover);
	}
	.c-time,
	.c-p {
		color: var(--ink-2);
		font-size: 0.72rem;
	}
	.c-bar {
		width: 10px;
		height: 34px;
		display: flex;
		align-items: flex-end;
		background: var(--rule);
		border-radius: 3px;
		overflow: hidden;
	}
	.c-bar span {
		width: 100%;
		background: var(--accent);
		border-radius: 3px;
	}
	.foot {
		color: var(--ink-3, var(--ink-2));
		font-size: 0.75rem;
		line-height: 1.45;
		margin: 6px 0 0;
	}
	button:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
</style>
