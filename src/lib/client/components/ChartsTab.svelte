<script lang="ts">
	import type { PointForecast } from '#lib/shared/types.ts';
	import TimeChart, { type Layer } from './TimeChart.svelte';
	import { WIND_UNITS, type WindUnit } from '../scales.ts';

	let { forecast, selected, onselect, windUnit }: { forecast: PointForecast; selected: number; onselect: (t: number) => void; windUnit: WindUnit } = $props();

	let span = $state<2 | 5 | 10>(5);
	const hours = $derived(forecast.hours.slice(0, span * 24));
	const times = $derived(hours.map((h) => h.t));
	const f = $derived(WIND_UNITS[windUnit].f);
	const pick = <T,>(fn: (h: (typeof hours)[number]) => T | undefined) => hours.map((h) => (fn(h) ?? null) as T | null);

	const tempLayers = $derived<Layer[]>([
		{ kind: 'band', lo: pick((h) => h.temp?.p10), hi: pick((h) => h.temp?.p90), colour: 'var(--band-outer)', label: '80% range' },
		{ kind: 'band', lo: pick((h) => h.temp?.p25), hi: pick((h) => h.temp?.p75), colour: 'var(--band-inner)', label: '50% range' },
		{ kind: 'line', values: pick((h) => h.dewpoint?.mean), colour: 'var(--good)', width: 1.2, dash: '4 3', label: 'Dew point' },
		{ kind: 'line', values: pick((h) => h.apparent), colour: 'var(--ink-3)', width: 1, dash: '1 3', label: 'Feels like' },
		{ kind: 'line', values: pick((h) => h.temp?.mean), colour: 'var(--warm)', width: 2, label: 'Temperature' }
	]);
	const rainLayers = $derived<Layer[]>([
		{ kind: 'bars', values: pick((h) => h.precip?.mean), whisker: pick((h) => h.precip?.p90), colour: 'var(--cold)', label: 'Rain' }
	]);
	const popLayers = $derived<Layer[]>([{ kind: 'area', values: pick((h) => h.pop), colour: 'color-mix(in srgb, var(--cold) 30%, transparent)', label: 'Chance of rain' }]);
	const windLayers = $derived<Layer[]>([
		{ kind: 'band', lo: pick((h) => (h.gust ? h.gust.p25 * f : undefined)), hi: pick((h) => (h.gust ? h.gust.p90 * f : undefined)), colour: 'var(--band-outer)', label: 'Gust range' },
		{ kind: 'line', values: pick((h) => (h.gust ? h.gust.mean * f : undefined)), colour: 'var(--ink-2)', width: 1.2, dash: '3 2', label: 'Gusts' },
		{ kind: 'line', values: pick((h) => (h.windSpeed ? h.windSpeed.mean * f : undefined)), colour: 'var(--accent)', width: 2, label: 'Wind' }
	]);
	const cloudLayers = $derived<Layer[]>([
		{ kind: 'area', values: pick((h) => h.cloudLow), colour: 'color-mix(in srgb, var(--ink-2) 55%, transparent)', label: 'Low' },
		{ kind: 'area', values: pick((h) => h.cloudMid), base: pick((h) => h.cloudLow), colour: 'color-mix(in srgb, var(--ink-3) 40%, transparent)', label: 'Mid' },
		{ kind: 'area', values: pick((h) => h.cloudHigh), base: pick((h) => (h.cloudLow ?? 0) + (h.cloudMid ?? 0)), colour: 'color-mix(in srgb, var(--ink-3) 18%, transparent)', label: 'High' }
	]);
	const pressureLayers = $derived<Layer[]>([
		{ kind: 'band', lo: pick((h) => h.pressure?.p10), hi: pick((h) => h.pressure?.p90), colour: 'var(--band-outer)', label: '80% range' },
		{ kind: 'line', values: pick((h) => h.pressure?.mean), colour: 'var(--ink)', width: 1.8, label: 'Pressure' }
	]);
</script>

<div class="span" role="group" aria-label="Chart range">
	{#each [2, 5, 10] as d (d)}
		<button class:active={span === d} onclick={() => (span = d as 2 | 5 | 10)}>{d} days</button>
	{/each}
</div>

<section>
	<h3>Temperature <span>°C, with the range the blend thinks is likely</span></h3>
	<TimeChart {times} layers={tempLayers} unit="°" height={170} {selected} {onselect} />
</section>
<section>
	<h3>Rain <span>mm per hour; whiskers show a wetter outcome (90th percentile)</span></h3>
	<TimeChart {times} layers={rainLayers} unit="mm" height={110} yMin={0} {selected} {onselect} right={{ values: pick((h) => h.pop), unit: '%', label: 'Chance' }} />
	<TimeChart {times} layers={popLayers} unit="%" height={70} yMin={0} yMax={100} {selected} {onselect} />
</section>
<section>
	<h3>Wind <span>{WIND_UNITS[windUnit].label}</span></h3>
	<TimeChart {times} layers={windLayers} unit={WIND_UNITS[windUnit].label} height={140} yMin={0} {selected} {onselect} />
</section>
<section>
	<h3>Cloud layers <span>low, mid and high, % cover stacked</span></h3>
	<TimeChart {times} layers={cloudLayers} unit="%" height={110} yMin={0} {selected} {onselect} />
</section>
<section>
	<h3>Pressure <span>hPa at sea level</span></h3>
	<TimeChart {times} layers={pressureLayers} unit="hPa" height={110} {selected} {onselect} />
</section>

<style>
	.span {
		display: flex;
		gap: 4px;
		margin: 12px 0 0;
	}
	.span button {
		border: 1px solid var(--rule-strong);
		background: none;
		color: var(--ink-2);
		border-radius: 999px;
		padding: 3px 10px;
		font: inherit;
		font-size: 0.8rem;
		cursor: pointer;
	}
	.span button.active {
		background: var(--accent);
		border-color: var(--accent);
		color: white;
	}
	h3 {
		font-size: 0.9rem;
		font-weight: 650;
		margin: 18px 0 4px;
	}
	h3 span {
		font-weight: 400;
		color: var(--ink-3);
		font-size: 0.78rem;
		margin-left: 4px;
	}
</style>
