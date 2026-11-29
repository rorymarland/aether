<script lang="ts">
	import { cssColour, type Scale } from '../scales.ts';

	let { scale, unit, convert = (v: number) => v }: { scale: Scale; unit: string; convert?: (v: number) => number } = $props();

	// Stops are spaced evenly rather than by value, so non-linear scales (rain) stay readable.
	const n = $derived(scale.stops.length - 1);
	const pos = (v: number) => {
		const s = scale.stops;
		if (v <= s[0][0]) return 0;
		for (let i = 1; i < s.length; i++) {
			if (v <= s[i][0]) return ((i - 1 + (v - s[i - 1][0]) / (s[i][0] - s[i - 1][0])) / n) * 100;
		}
		return 100;
	};
	const gradient = $derived(
		`linear-gradient(90deg, ${scale.stops.map(([v, c], i) => `${cssColour(scale.stops, v, Math.max(0.3, c[3] / 255))} ${(i / n) * 100}%`).join(', ')})`
	);
	const fmt = (v: number) => {
		const c = convert(v);
		return Math.abs(c) < 1 && c !== 0 ? c.toFixed(1) : String(Math.round(c)).replace('-', '−');
	};
</script>

<div class="legend" aria-label="{scale.label} legend">
	<span class="name">{scale.label} <small>{unit}</small></span>
	<div class="bar" style="background:{gradient}"></div>
	<div class="ticks">
		{#each scale.legend as v (v)}
			<span style="left:{pos(v)}%">{fmt(v)}</span>
		{/each}
	</div>
</div>

<style>
	.legend {
		width: 240px;
		padding: 8px 12px 18px;
		background: var(--surface);
		backdrop-filter: blur(10px);
		-webkit-backdrop-filter: blur(10px);
		border: 1px solid var(--rule-strong);
		border-radius: 10px;
		box-shadow: var(--shadow-sm);
		position: relative;
	}
	.name {
		font-size: 0.8rem;
		font-weight: 600;
	}
	.name small {
		font-weight: 400;
		color: var(--ink-3);
	}
	.bar {
		height: 8px;
		border-radius: 4px;
		margin-top: 5px;
		border: 1px solid var(--rule);
	}
	.ticks {
		position: relative;
		height: 10px;
	}
	.ticks span {
		position: absolute;
		top: 3px;
		transform: translateX(-50%);
		font-size: 0.7rem;
		color: var(--ink-3);
		font-variant-numeric: tabular-nums;
	}
</style>
