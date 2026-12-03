<script lang="ts">
	import type { BlendedHour, PointForecast } from '#lib/shared/types.ts';
	import { solarElevation } from '#lib/shared/geo.ts';
	import { compass, dayLabel, describe, fmtDayLong, fmtHour, temp, wind, WIND_UNITS, ago, cssColour, SCALES, type WindUnit } from '../scales.ts';
	import WeatherIcon from './WeatherIcon.svelte';
	import ChartsTab from './ChartsTab.svelte';
	import ModelsTab from './ModelsTab.svelte';
	import AccuracyTab from './AccuracyTab.svelte';
	import SourcesTab from './SourcesTab.svelte';
	import NowcastCard from './NowcastCard.svelte';
	import PlacesStrip, { type PlaceChip } from './PlacesStrip.svelte';
	import SeaCard from './SeaCard.svelte';
	import type { MarineForecast } from '#lib/shared/types.ts';

	let {
		forecast,
		loading,
		error,
		expanded,
		selected,
		windUnit,
		saved,
		onexpand,
		onclose,
		onselect,
		onsave,
		sheet = 'half',
		onsheet,
		places = [],
		activePlace = null,
		locating = false,
		onplace,
		onlocate,
		onmanage,
		onstep,
		direction = 0,
		marine = null
	}: {
		forecast: PointForecast | null;
		loading: boolean;
		error: string | null;
		expanded: boolean;
		selected: number;
		windUnit: WindUnit;
		saved: boolean;
		onexpand: (v: boolean) => void;
		onclose: () => void;
		onselect: (t: number) => void;
		onsave: () => void;
		/** Phone bottom-sheet height. Ignored on wider screens. */
		sheet?: 'peek' | 'half' | 'full';
		onsheet?: (s: 'peek' | 'half' | 'full') => void;
		places?: PlaceChip[];
		activePlace?: number | 'here' | null;
		locating?: boolean;
		onplace?: (id: number | 'here') => void;
		onlocate?: () => void;
		onmanage?: () => void;
		/** Move to the previous (-1) or next (1) favourite. */
		onstep?: (dir: -1 | 1) => void;
		/** Direction of the last switch, for the slide. */
		direction?: number;
		/** Sea state when the point is at sea or on the coast. */
		marine?: MarineForecast | null;
	} = $props();

	// Horizontal swipe on the header or current conditions flicks between favourites.
	let swipe: { x: number; y: number; t: number } | null = null;
	function swipeDown(e: PointerEvent) {
		if (e.pointerType === 'mouse' || !onstep) return;
		swipe = { x: e.clientX, y: e.clientY, t: performance.now() };
	}
	function swipeUp(e: PointerEvent) {
		if (!swipe) return;
		const dx = e.clientX - swipe.x;
		const dy = e.clientY - swipe.y;
		const fast = performance.now() - swipe.t < 600;
		swipe = null;
		if (fast && Math.abs(dx) > 50 && Math.abs(dx) > 1.5 * Math.abs(dy)) onstep?.(dx < 0 ? 1 : -1);
	}
	const placeKey = $derived(forecast ? `${forecast.lat.toFixed(3)},${forecast.lon.toFixed(3)}` : '');

	// Bottom-sheet handle: tap to cycle, drag up/down to grow/shrink.
	const ORDER = ['peek', 'half', 'full'] as const;
	let dragY: number | null = null;
	function handleDown(e: PointerEvent) {
		dragY = e.clientY;
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
	}
	function handleUp(e: PointerEvent) {
		if (dragY === null) return;
		const dy = e.clientY - dragY;
		dragY = null;
		const i = ORDER.indexOf(sheet);
		if (Math.abs(dy) < 8) onsheet?.(ORDER[(i + 1) % ORDER.length]);
		else if (dy < 0) onsheet?.(ORDER[Math.min(2, i + 1)]);
		else onsheet?.(ORDER[Math.max(0, i - 1)]);
	}

	type Tab = 'forecast' | 'charts' | 'models' | 'accuracy' | 'sources';
	let tab = $state<Tab>('forecast');
	const tabs: { id: Tab; label: string }[] = [
		{ id: 'forecast', label: 'Forecast' },
		{ id: 'charts', label: 'Charts' },
		{ id: 'models', label: 'Models' },
		{ id: 'accuracy', label: 'Accuracy' },
		{ id: 'sources', label: 'Sources' }
	];

	const cur = $derived.by(() => {
		if (!forecast) return null;
		let best: BlendedHour | null = null;
		for (const h of forecast.hours) if (!best || Math.abs(h.t - selected) < Math.abs(best.t - selected)) best = h;
		return best;
	});
	const night = (t: number) => (forecast ? solarElevation(forecast.lat, forecast.lon, t) < -0.8 : false);
	const next48 = $derived(forecast ? forecast.hours.slice(0, 48) : []);

	// Common temperature scale for the daily range bars.
	const dayRange = $derived.by(() => {
		if (!forecast?.days.length) return [0, 10];
		const lo = Math.min(...forecast.days.map((d) => d.tMin.p10));
		const hi = Math.max(...forecast.days.map((d) => d.tMax.p90));
		return [Math.floor(lo), Math.ceil(hi)];
	});
	const pct = (v: number) => ((v - dayRange[0]) / (dayRange[1] - dayRange[0] || 1)) * 100;

	function confidenceWord(c: number) {
		return c >= 75 ? 'High' : c >= 50 ? 'Moderate' : 'Low';
	}
	const wu = $derived(WIND_UNITS[windUnit].label);
	const tStops = SCALES.temp.stops;
</script>

<aside class="panel sheet-{sheet}" class:expanded aria-label="Forecast panel">
	<button class="handle" aria-label="Resize forecast sheet" onpointerdown={handleDown} onpointerup={handleUp}><span></span></button>
	{#if onplace}
		<PlacesStrip {places} active={activePlace} {locating} onpick={onplace} onlocate={() => onlocate?.()} onmanage={() => onmanage?.()} />
	{/if}
	<!-- Swipe is a touch shortcut; the places strip and [ ] keys do the same thing. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<header class="head" onpointerdown={swipeDown} onpointerup={swipeUp} onpointercancel={() => (swipe = null)}>
		{#key placeKey}
		<div class="place" style="--from:{direction * 24}px">
			<h2>{forecast?.name ?? (forecast ? `${forecast.lat.toFixed(3)}, ${forecast.lon.toFixed(3)}` : 'Forecast')}</h2>
			{#if forecast}
				<p class="sub">
					{forecast.lat.toFixed(3)}, {forecast.lon.toFixed(3)}
					{#if forecast.nearestStation}<span class="sep">near {forecast.nearestStation.name} ({forecast.nearestStation.distKm} km)</span>{/if}
				</p>
			{/if}
		</div>
		{/key}
		<div class="head-actions">
			{#if forecast}
				<button class="icon-btn" onclick={onsave} aria-pressed={saved} title={saved ? 'Saved location' : 'Save this location'}>
					<svg viewBox="0 0 20 20" width="18" height="18"><path d="M10 2.5l2.3 4.8 5.2.7-3.8 3.6.9 5.2L10 14.3l-4.6 2.5.9-5.2L2.5 8l5.2-.7z" fill={saved ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" /></svg>
				</button>
			{/if}
			<button class="icon-btn" onclick={() => onexpand(!expanded)} title={expanded ? 'Collapse panel' : 'Expand panel'} aria-expanded={expanded}>
				<svg viewBox="0 0 20 20" width="18" height="18"><path d={expanded ? 'M8 5l5 5-5 5' : 'M12 5l-5 5 5 5'} fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
			</button>
			<button class="icon-btn" onclick={onclose} title="Hide panel">
				<svg viewBox="0 0 20 20" width="18" height="18"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
			</button>
		</div>
	</header>

	{#if expanded}
		<nav class="tabs" aria-label="Panel sections">
			{#each tabs as t (t.id)}
				<button class:active={tab === t.id} onclick={() => (tab = t.id)}>{t.label}</button>
			{/each}
		</nav>
	{/if}

	<div class="body">
		{#if error}
			<p class="msg">Couldn't load this forecast: {error}. Aether retries automatically on the next refresh; you can also click the map again.</p>
		{:else if !forecast}
			<p class="msg">{loading ? 'Blending forecasts for this spot…' : 'Click anywhere on the map for a blended forecast.'}</p>
		{:else if !expanded || tab === 'forecast'}
			{#if cur}
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<section class="now" onpointerdown={swipeDown} onpointerup={swipeUp} onpointercancel={() => (swipe = null)}>
					<div class="now-main">
						<WeatherIcon code={cur.code} night={night(cur.t)} size={56} />
						<div class="reading">
							<span class="big">{temp(cur.temp?.mean)}°</span>
							<span class="cond">{describe(cur.code).text}</span>
						</div>
						<div class="when">
							<span>{Math.abs(cur.t - Date.now()) < 3600000 ? 'Now' : fmtDayLong.format(cur.t)}</span>
							<span class="when-h">{fmtHour.format(cur.t)}</span>
						</div>
					</div>
					{#if cur.temp}
						<div class="range" title="80% of the blended distribution falls in this range">
							<div class="range-track">
								<div class="range-iqr" style="left:{((cur.temp.p25 - cur.temp.p10) / (cur.temp.p90 - cur.temp.p10 || 1)) * 100}%; right:{((cur.temp.p90 - cur.temp.p75) / (cur.temp.p90 - cur.temp.p10 || 1)) * 100}%"></div>
								<div class="range-mid" style="left:{((cur.temp.mean - cur.temp.p10) / (cur.temp.p90 - cur.temp.p10 || 1)) * 100}%"></div>
							</div>
							<span class="range-text">Likely {temp(cur.temp.p10, 1)}° to {temp(cur.temp.p90, 1)}°</span>
						</div>
					{/if}
					<dl class="facts">
						<div><dt>Feels like</dt><dd>{temp(cur.apparent)}°</dd></div>
						<div>
							<dt>Wind {compass(cur.windDir)}</dt>
							<dd>
								<svg class="arrow" viewBox="0 0 12 12" width="12" height="12" style="transform: rotate({(cur.windDir ?? 0) + 180}deg)" aria-hidden="true"><path d="M6 1l3.5 9L6 8 2.5 10z" fill="currentColor" /></svg>
								{wind(cur.windSpeed?.mean, windUnit)} {wu}
							</dd>
						</div>
						<div><dt>Gusts</dt><dd>{wind(cur.gust?.mean, windUnit)} {wu}</dd></div>
						<div><dt>Rain chance</dt><dd>{cur.pop ?? '–'}%</dd></div>
						<div><dt>Rain</dt><dd>{cur.precip ? cur.precip.mean.toFixed(1) : '–'} mm</dd></div>
						<div><dt>Cloud</dt><dd>{cur.cloud ? Math.round(cur.cloud.mean) : '–'}%</dd></div>
						<div><dt>Pressure</dt><dd>{cur.pressure ? Math.round(cur.pressure.mean) : '–'} hPa</dd></div>
						<div><dt>Humidity</dt><dd>{cur.rh !== undefined ? Math.round(cur.rh) : '–'}%</dd></div>
					</dl>
					<p class="agree">
						<span class="conf conf-{confidenceWord(cur.confidence).toLowerCase()}">{confidenceWord(cur.confidence)} confidence</span>
						from {cur.nModels} models and {cur.nMembers} ensemble members
					</p>
				</section>
			{/if}

			<NowcastCard lat={forecast.lat} lon={forecast.lon} {onselect} />

			{#if forecast.warnings?.length}
				<section class="warnings">
					{#each forecast.warnings as w (w.id)}
						<a class="warning lvl-{w.level}" href={w.link} target="_blank" rel="noreferrer">
							<strong>{w.title}</strong>
							<span>{w.description}</span>
						</a>
					{/each}
				</section>
			{/if}

			<section>
				<h3>Next 48 hours</h3>
				<div class="hours">
					{#each next48 as h (h.t)}
						<button class="hour" class:sel={Math.abs(h.t - selected) < 1800000} onclick={() => onselect(h.t)}>
							<span class="h-time">{fmtHour.format(h.t).slice(0, 2)}</span>
							<WeatherIcon code={h.code} night={night(h.t)} size={26} />
							<span class="h-temp" style="--c:{cssColour(tStops, h.temp?.mean ?? 0, 1)}">{temp(h.temp?.mean)}°</span>
							<span class="h-pop" style="opacity:{0.35 + Math.min(1, (h.pop ?? 0) / 70) * 0.65}">{h.pop ?? 0}%</span>
							<span class="h-pop-bar" style="height:{Math.min(100, (h.precip?.mean ?? 0) * 25)}%"></span>
						</button>
					{/each}
				</div>
			</section>

			{#if marine?.available}
				<SeaCard {marine} {selected} {onselect} />
			{/if}

			<section>
				<h3>Daily</h3>
				<ul class="days">
					{#each forecast.days as d (d.date)}
						<li>
							<span class="d-name">{dayLabel(d.date)}</span>
							<WeatherIcon code={d.code} size={26} />
							<span class="d-pop" class:wet={d.pop >= 40}>{d.pop}%{#if d.precipTotal.p50 >= 0.5}<small>{d.precipTotal.p50.toFixed(1)} mm</small>{/if}</span>
							<span class="d-min">{temp(d.tMin.mean)}°</span>
							<span class="d-bar" title="Min {temp(d.tMin.p10)} to {temp(d.tMin.p90)}°, max {temp(d.tMax.p10)} to {temp(d.tMax.p90)}°">
								<span class="d-unc" style="left:{pct(d.tMin.p10)}%; width:{pct(d.tMax.p90) - pct(d.tMin.p10)}%"></span>
								<span class="d-core" style="left:{pct(d.tMin.mean)}%; width:{Math.max(2, pct(d.tMax.mean) - pct(d.tMin.mean))}%; background: linear-gradient(90deg, {cssColour(tStops, d.tMin.mean, 1)}, {cssColour(tStops, d.tMax.mean, 1)})"></span>
							</span>
							<span class="d-max">{temp(d.tMax.mean)}°</span>
							<span class="d-wind">{wind(d.gustMax, windUnit)}</span>
						</li>
					{/each}
				</ul>
				<p class="foot">Bars show the likely range of the day's low and high. Last column is peak gust in {wu}. Updated {ago(forecast.generatedAt)}.{#if forecast.budgetLimited} Today's weather-data allowance is running low, so this is the most recent forecast rather than a fresh one.{/if}</p>
			</section>
		{:else if tab === 'charts'}
			<ChartsTab {forecast} {selected} {onselect} {windUnit} />
		{:else if tab === 'models'}
			<ModelsTab {forecast} {selected} {onselect} />
		{:else if tab === 'accuracy'}
			<AccuracyTab />
		{:else if tab === 'sources'}
			<SourcesTab {forecast} />
		{/if}
	</div>
</aside>

<style>
	.panel {
		position: absolute;
		top: 72px;
		right: 12px;
		bottom: 96px;
		width: 372px;
		display: flex;
		flex-direction: column;
		background: var(--surface);
		backdrop-filter: blur(14px) saturate(1.2);
		-webkit-backdrop-filter: blur(14px) saturate(1.2);
		border: 1px solid var(--rule-strong);
		border-radius: 14px;
		box-shadow: var(--shadow);
		z-index: 5;
		transition: width 220ms ease;
		overflow: hidden;
	}
	.panel.expanded {
		width: min(640px, calc(100vw - 24px));
	}
	.head {
		display: flex;
		align-items: flex-start;
		gap: 8px;
		padding: 14px 14px 8px 18px;
	}
	.place {
		flex: 1;
		min-width: 0;
		animation: slide-in 220ms ease-out;
	}
	@keyframes slide-in {
		from {
			opacity: 0.2;
			transform: translateX(var(--from, 0));
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.place {
			animation: none;
		}
	}
	.head,
	.now {
		touch-action: pan-y;
	}
	h2 {
		font-size: 1.2rem;
		font-weight: 650;
		margin: 0;
		letter-spacing: -0.01em;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.sub {
		margin: 2px 0 0;
		color: var(--ink-3);
		font-size: 0.8rem;
		font-variant-numeric: tabular-nums;
	}
	.sep {
		margin-left: 6px;
	}
	.head-actions {
		display: flex;
		gap: 2px;
	}
	.tabs {
		display: flex;
		gap: 2px;
		padding: 0 14px;
		border-bottom: 1px solid var(--rule);
	}
	.tabs button {
		border: 0;
		background: none;
		padding: 8px 10px 9px;
		color: var(--ink-2);
		font: inherit;
		font-size: 0.9rem;
		border-bottom: 2px solid transparent;
		cursor: pointer;
	}
	.tabs button.active {
		color: var(--ink);
		border-bottom-color: var(--accent);
		font-weight: 600;
	}
	.body {
		overflow-y: auto;
		padding: 4px 18px 18px;
		flex: 1;
	}
	.msg {
		color: var(--ink-2);
		line-height: 1.5;
	}
	h3 {
		font-size: 0.85rem;
		font-weight: 650;
		color: var(--ink-2);
		margin: 18px 0 8px;
	}
	.now-main {
		display: flex;
		align-items: center;
		gap: 12px;
	}
	.reading {
		display: flex;
		flex-direction: column;
	}
	.big {
		font-size: 3.4rem;
		font-weight: 300;
		line-height: 1;
		letter-spacing: -0.04em;
		font-variant-numeric: tabular-nums;
	}
	.cond {
		color: var(--ink-2);
		font-size: 0.95rem;
	}
	.when {
		margin-left: auto;
		text-align: right;
		display: flex;
		flex-direction: column;
		color: var(--ink-2);
		font-size: 0.85rem;
	}
	.when-h {
		font-size: 1.1rem;
		color: var(--ink);
		font-variant-numeric: tabular-nums;
	}
	.range {
		display: flex;
		align-items: center;
		gap: 10px;
		margin: 12px 0 4px;
	}
	.range-track {
		position: relative;
		width: 120px;
		height: 8px;
		border-radius: 4px;
		background: color-mix(in srgb, var(--accent) 16%, transparent);
	}
	.range-iqr {
		position: absolute;
		top: 0;
		bottom: 0;
		border-radius: 4px;
		background: color-mix(in srgb, var(--accent) 45%, transparent);
	}
	.range-mid {
		position: absolute;
		top: -3px;
		width: 2px;
		height: 14px;
		margin-left: -1px;
		background: var(--ink);
	}
	.range-text {
		font-size: 0.85rem;
		color: var(--ink-2);
		font-variant-numeric: tabular-nums;
	}
	.facts {
		display: grid;
		grid-template-columns: repeat(4, 1fr);
		gap: 10px 8px;
		margin: 14px 0 6px;
	}
	.facts div {
		min-width: 0;
	}
	.facts dt {
		font-size: 0.72rem;
		color: var(--ink-3);
	}
	.facts dd {
		margin: 1px 0 0;
		font-size: 0.92rem;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
		display: flex;
		align-items: center;
		gap: 3px;
	}
	.arrow {
		color: var(--ink-2);
	}
	.agree {
		font-size: 0.8rem;
		color: var(--ink-3);
		margin: 8px 0 0;
	}
	.conf {
		font-weight: 600;
	}
	.conf-high {
		color: var(--good);
	}
	.conf-moderate {
		color: var(--ink-2);
	}
	.conf-low {
		color: var(--warm);
	}
	.warnings {
		margin-top: 12px;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.warning {
		display: flex;
		flex-direction: column;
		gap: 2px;
		text-decoration: none;
		color: var(--ink);
		padding: 8px 10px;
		border-radius: 8px;
		border-left: 4px solid;
		font-size: 0.85rem;
		background: var(--surface-solid);
	}
	.warning span {
		color: var(--ink-2);
	}
	.lvl-yellow {
		border-color: #e8c22b;
	}
	.lvl-amber {
		border-color: #ee8a1b;
	}
	.lvl-red,
	.lvl-unknown {
		border-color: var(--warm);
	}
	.hours {
		display: flex;
		overflow-x: auto;
		gap: 2px;
		padding-bottom: 6px;
		scrollbar-width: thin;
	}
	.hour {
		flex: none;
		width: 44px;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 3px;
		padding: 6px 0 4px;
		border: 1px solid transparent;
		border-radius: 8px;
		background: none;
		color: inherit;
		font: inherit;
		cursor: pointer;
		position: relative;
	}
	.hour:hover {
		background: var(--hover);
	}
	.hour.sel {
		border-color: var(--accent);
		background: color-mix(in srgb, var(--accent) 8%, transparent);
	}
	.h-time {
		font-size: 0.75rem;
		color: var(--ink-3);
		font-variant-numeric: tabular-nums;
	}
	.h-temp {
		font-weight: 600;
		font-variant-numeric: tabular-nums;
		border-bottom: 3px solid var(--c);
		padding-bottom: 1px;
	}
	.h-pop {
		font-size: 0.72rem;
		color: var(--cold);
		font-variant-numeric: tabular-nums;
	}
	.h-pop-bar {
		position: absolute;
		left: 50%;
		bottom: 0;
		width: 3px;
		max-height: 10px;
		margin-left: -1.5px;
		background: var(--cold);
		border-radius: 2px;
	}
	.days {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.days li {
		display: grid;
		grid-template-columns: 76px 30px 58px 30px 1fr 30px 28px;
		align-items: center;
		gap: 6px;
		padding: 5px 0;
		border-bottom: 1px solid var(--rule);
		font-variant-numeric: tabular-nums;
	}
	.d-name {
		font-weight: 550;
	}
	.d-pop {
		font-size: 0.8rem;
		color: var(--ink-3);
		display: flex;
		flex-direction: column;
		line-height: 1.15;
	}
	.d-pop.wet {
		color: var(--cold);
		font-weight: 600;
	}
	.d-pop small {
		font-weight: 400;
		font-size: 0.7rem;
	}
	.d-min {
		color: var(--ink-2);
		text-align: right;
	}
	.d-max {
		font-weight: 600;
	}
	.d-wind {
		font-size: 0.78rem;
		color: var(--ink-3);
		text-align: right;
	}
	.d-bar {
		position: relative;
		height: 8px;
		border-radius: 4px;
		background: var(--rule);
	}
	.d-unc {
		position: absolute;
		top: 0;
		bottom: 0;
		border-radius: 4px;
		background: color-mix(in srgb, var(--ink-3) 30%, transparent);
	}
	.d-core {
		position: absolute;
		top: 0;
		bottom: 0;
		border-radius: 4px;
	}
	.foot {
		font-size: 0.75rem;
		color: var(--ink-3);
		margin-top: 8px;
		line-height: 1.45;
	}
	.handle {
		display: none;
	}
	@media (max-width: 720px) {
		.panel,
		.panel.expanded {
			top: auto;
			left: 0;
			right: 0;
			bottom: 0;
			width: auto;
			border-radius: 16px 16px 0 0;
			background: var(--surface-solid);
			transition: height 200ms ease;
			padding-bottom: env(safe-area-inset-bottom);
		}
		.panel.sheet-peek {
			height: var(--sheet-peek);
		}
		.panel.sheet-half {
			height: var(--sheet-half);
		}
		.panel.sheet-full {
			height: var(--sheet-full);
		}
		.panel.sheet-peek .body {
			overflow: hidden;
		}
		.handle {
			display: grid;
			place-items: center;
			width: 100%;
			height: 22px;
			border: 0;
			background: none;
			padding: 0;
			cursor: grab;
			touch-action: none;
			flex: none;
		}
		.handle span {
			width: 40px;
			height: 5px;
			border-radius: 3px;
			background: var(--rule-strong);
		}
		.head {
			padding-top: 0;
		}
		.facts {
			grid-template-columns: repeat(2, 1fr);
		}
		.tabs {
			overflow-x: auto;
		}
	}
</style>
