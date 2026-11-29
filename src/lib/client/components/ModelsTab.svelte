<script lang="ts">
	import type { PointForecast, VarKey } from '#lib/shared/types.ts';
	import TimeChart, { type Layer } from './TimeChart.svelte';

	let { forecast, selected, onselect }: { forecast: PointForecast; selected: number; onselect: (t: number) => void } = $props();

	const VARS: { id: VarKey; label: string; unit: string }[] = [
		{ id: 'temp', label: 'Temperature', unit: '°C' },
		{ id: 'precip', label: 'Rain', unit: 'mm' },
		{ id: 'windSpeed', label: 'Wind', unit: 'km/h' },
		{ id: 'gust', label: 'Gusts', unit: 'km/h' },
		{ id: 'cloud', label: 'Cloud', unit: '%' },
		{ id: 'pressure', label: 'Pressure', unit: 'hPa' }
	];
	let v = $state<VarKey>('temp');
	let highlight = $state<string | null>(null);
	const hours = $derived(forecast.hours.slice(0, 7 * 24));
	const times = $derived(hours.map((h) => h.t));

	const PALETTE = ['#2f5fd0', '#c8362f', '#2c8c6a', '#b0781f', '#7a4cc2', '#1f8fb0', '#b04a83', '#5b6878', '#6f8f1f', '#d06a2f', '#3f4fb0', '#8a1e5a', '#3e7c8c', '#9b6b4a', '#4d6b2a', '#a35bb3', '#287a99', '#7c6a12', '#5a5ad6'];
	const colourOf = (m: string) => PALETTE[forecast.models.findIndex((x) => x.model === m) % PALETTE.length];

	const blended = $derived(
		hours.map((h) => {
			const q = h[v as keyof typeof h] as { mean?: number } | number | undefined;
			return typeof q === 'number' ? q : (q?.mean ?? null);
		})
	);
	const layers = $derived<Layer[]>([
		...forecast.models
			.filter((m) => m.values[v]?.some((x) => x !== null))
			.map((m) => ({
				kind: 'line' as const,
				values: m.values[v]!,
				times: m.times,
				colour: colourOf(m.model),
				width: highlight === m.model ? 2.2 : 1,
				faint: highlight !== null && highlight !== m.model,
				label: highlight === m.model ? m.label : undefined
			})),
		{ kind: 'line', values: blended, colour: 'var(--ink)', width: 2.6, label: 'Aether blend' }
	]);
	const unit = $derived(VARS.find((x) => x.id === v)!.unit);
	const maxW = $derived(Math.max(0.0001, ...forecast.weights.flatMap((w) => w.byLead)));
</script>

<div class="vars" role="group" aria-label="Variable">
	{#each VARS as x (x.id)}
		<button class:active={v === x.id} onclick={() => (v = x.id)}>{x.label}</button>
	{/each}
</div>

<p class="lede">Every raw model in thin lines, the Aether blend in bold. Hover a model below to pick it out.</p>
<TimeChart {times} {layers} {unit} height={220} {selected} {onselect} />

<h3>How much each model counts</h3>
<p class="lede">
	Share of the temperature blend by forecast day. Weights come from each model's verified error near here, so they shift as
	models have good or bad spells. Models from the same family share weight.
</p>
<table class="weights">
	<thead>
		<tr>
			<th scope="col">Model</th>
			{#each ['Today', '+1', '+2', '+3', '+4', '+5', '+6'] as d (d)}<th scope="col">{d}</th>{/each}
		</tr>
	</thead>
	<tbody>
		{#each forecast.weights as w (w.model)}
			<tr onpointerenter={() => (highlight = w.model)} onpointerleave={() => (highlight = null)} class:hl={highlight === w.model}>
				<th scope="row">
					<span class="sw" style="background:{colourOf(w.model)}"></span>
					{w.label}
					{#if !w.verified}<span class="prior" title="Not enough verification samples yet; using a prior">prior</span>{/if}
				</th>
				{#each w.byLead as x, i (i)}
					<td style="--a:{x / maxW}" title="{(x * 100).toFixed(1)}%">{x > 0 ? (x * 100).toFixed(0) : ''}</td>
				{/each}
			</tr>
		{/each}
	</tbody>
</table>

{#if forecast.ensembles.length}
	<h3>Ensembles in the mix</h3>
	<ul class="ens">
		{#each forecast.ensembles as e (e.model)}
			<li><b>{e.label}</b> {e.members} members</li>
		{/each}
	</ul>
{/if}

<style>
	.vars {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
		margin-top: 12px;
	}
	.vars button {
		border: 1px solid var(--rule-strong);
		background: none;
		color: var(--ink-2);
		border-radius: 999px;
		padding: 3px 10px;
		font: inherit;
		font-size: 0.8rem;
		cursor: pointer;
	}
	.vars button.active {
		background: var(--accent);
		border-color: var(--accent);
		color: white;
	}
	.lede {
		color: var(--ink-3);
		font-size: 0.8rem;
		line-height: 1.45;
		margin: 8px 0;
		max-width: 62ch;
	}
	h3 {
		font-size: 0.9rem;
		font-weight: 650;
		margin: 20px 0 0;
	}
	.weights {
		width: 100%;
		border-collapse: collapse;
		font-size: 0.8rem;
		font-variant-numeric: tabular-nums;
	}
	.weights th,
	.weights td {
		padding: 4px 4px;
		border-bottom: 1px solid var(--rule);
	}
	.weights thead th {
		font-weight: 500;
		color: var(--ink-3);
		text-align: center;
	}
	.weights thead th:first-child,
	.weights tbody th {
		text-align: left;
	}
	.weights tbody th {
		font-weight: 500;
		white-space: nowrap;
	}
	.weights td {
		text-align: center;
		width: 38px;
		background: color-mix(in srgb, var(--accent) calc(var(--a) * 55%), transparent);
		color: var(--ink);
	}
	tr.hl th {
		color: var(--accent);
	}
	.sw {
		display: inline-block;
		width: 8px;
		height: 8px;
		border-radius: 2px;
		margin-right: 4px;
	}
	.prior {
		font-size: 0.68rem;
		color: var(--ink-3);
		border: 1px solid var(--rule-strong);
		border-radius: 4px;
		padding: 0 4px;
		margin-left: 4px;
	}
	.ens {
		list-style: none;
		padding: 0;
		margin: 6px 0;
		display: flex;
		flex-wrap: wrap;
		gap: 6px 14px;
		font-size: 0.82rem;
		color: var(--ink-2);
	}
</style>
