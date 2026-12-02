<script lang="ts">
	import type { SkillRow } from '#lib/shared/types.ts';
	import { ago } from '../scales.ts';

	type Blend = { variable: string; leadDay: number; method: string; rows: number; test: Record<string, number>; bestSingle: { model: string; rmse: number }; weights: Record<string, number> };
	type SkillResp = { rows: SkillRow[]; blend?: Blend[]; samples: number; since: number | null; stations: { id: string; name: string }[] };
	let data = $state<SkillResp | null>(null);
	let failed = $state(false);
	$effect(() => {
		fetch('/api/skill')
			.then((r) => r.json())
			.then((j) => (data = j))
			.catch(() => (failed = true));
	});

	const VARS = [
		{ id: 'temp', label: 'Temperature', unit: '°C' },
		{ id: 'dewpoint', label: 'Dew point', unit: '°C' },
		{ id: 'windSpeed', label: 'Wind', unit: 'km/h' },
		{ id: 'gust', label: 'Gusts', unit: 'km/h' },
		{ id: 'pressure', label: 'Pressure', unit: 'hPa' },
		{ id: 'cloud', label: 'Cloud', unit: '%' },
		{ id: 'precip', label: 'Rain yes/no', unit: '' }
	];
	let v = $state('temp');
	const LEADS = [0, 1, 2, 3, 4, 5];

	const table = $derived.by(() => {
		if (!data) return [];
		const rows = data.rows.filter((r) => r.variable === v);
		const models = [...new Set(rows.map((r) => r.model))];
		return models
			.map((m) => {
				const cells = LEADS.map((d) => rows.find((r) => r.model === m && r.leadDay === d));
				const label = cells.find(Boolean)?.label ?? m;
				return { model: m, label, cells, n: cells.reduce((a, c) => a + (c?.n ?? 0), 0) };
			})
			.sort((a, b) => (a.cells[1]?.mae ?? a.cells[0]?.mae ?? 99) - (b.cells[1]?.mae ?? b.cells[0]?.mae ?? 99));
	});
	const colBest = $derived(LEADS.map((_, i) => Math.min(...table.map((r) => r.cells[i]?.mae ?? Infinity))));
	const colWorst = $derived(LEADS.map((_, i) => Math.max(...table.map((r) => (r.cells[i]?.n ?? 0) > 0 ? r.cells[i]!.mae : -Infinity))));
	const rank = $derived.by(() => {
		const col = table.filter((r) => (r.cells[1]?.n ?? 0) >= 10).sort((a, b) => a.cells[1]!.mae - b.cells[1]!.mae);
		const i = col.findIndex((r) => r.model === 'aether');
		return i >= 0 ? { pos: i + 1, of: col.length } : null;
	});
	const METHOD: Record<string, string> = {
		'inverse-mse': 'skill-weighted average',
		'inverse-mse²': 'sharpened skill weights',
		'top-5': 'best five models',
		'top-3': 'best three models',
		best: 'single best model',
		stacked: 'fitted combination'
	};
	const blends = $derived(LEADS.map((d) => data?.blend?.find((b) => b.variable === v && b.leadDay === d)));
	const labelOf = (m: string) => data?.rows.find((r) => r.model === m)?.label ?? m;
	const topWeights = (b: Blend) =>
		Object.entries(b.weights)
			.filter(([, w]) => w >= 0.05)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 3)
			.map(([m, w]) => `${labelOf(m)} ${Math.round(w * 100)}%`)
			.join(', ');
	const gain = (b: Blend) => {
		const base = b.test['inverse-mse'];
		const got = b.test[b.method];
		return base && got ? Math.round((1 - got / base) * 100) : 0;
	};
	const unit = $derived(VARS.find((x) => x.id === v)!.unit);
	const shade = (mae: number | undefined, i: number) => {
		if (mae === undefined) return 0;
		const lo = colBest[i];
		const hi = colWorst[i];
		return hi > lo ? 1 - (mae - lo) / (hi - lo) : 1;
	};
</script>

{#if failed}
	<p class="msg">Couldn't load verification data. Check the server log.</p>
{:else if !data}
	<p class="msg">Loading verification…</p>
{:else if data.samples === 0}
	<p class="msg">
		No verification yet. Aether scores every model against METAR observations every few hours, and bootstraps from the last
		{10} days of model runs on first start. Check back in a few minutes.
	</p>
{:else}
	<div class="vars" role="group" aria-label="Variable">
		{#each VARS as x (x.id)}
			<button class:active={v === x.id} onclick={() => (v = x.id)}>{x.label}</button>
		{/each}
	</div>

	{#if rank}
		<p class="headline">
			Aether ranks <b>{rank.pos} of {rank.of}</b> for tomorrow's {VARS.find((x) => x.id === v)!.label.toLowerCase()}.
		</p>
	{/if}
	<p class="lede">
		Mean absolute error {unit ? `in ${unit}` : '(share of hours where rain was called wrongly)'} by forecast day, against
		{data.stations.length} observing stations. Recent errors count more. Sorted by tomorrow's accuracy; darker is better.
	</p>

	<table>
		<thead>
			<tr>
				<th scope="col">Source</th>
				{#each LEADS as d (d)}<th scope="col">{d === 0 ? 'Today' : `+${d}`}</th>{/each}
				<th scope="col" title="Average error sign at day 0: positive means forecasts run high">Bias</th>
			</tr>
		</thead>
		<tbody>
			{#each table as r (r.model)}
				<tr class:aether={r.model === 'aether'}>
					<th scope="row">{r.label}</th>
					{#each r.cells as c, i (i)}
						<td style="--a:{shade(c?.mae, i)}" title={c ? `${c.n} samples, RMSE ${c.rmse}` : 'no data'}>{c ? c.mae.toFixed(v === 'precip' ? 2 : 1) : ''}</td>
					{/each}
					<td class="bias">{r.cells[0] ? (r.cells[0].bias > 0 ? '+' : '') + r.cells[0].bias.toFixed(1) : ''}</td>
				</tr>
			{/each}
		</tbody>
	</table>
	{#if blends.some(Boolean)}
		<h4>How Aether blends {VARS.find((x) => x.id === v)!.label.toLowerCase()}</h4>
		<p class="lede">
			Every six hours Aether replays the last three weeks, tries six ways of combining the models, and keeps whichever scored
			best on days it hadn't seen.
		</p>
		<ul class="blends">
			{#each blends as b, d (d)}
				{#if b}
					<li>
						<span class="day">{d === 0 ? 'Today' : `+${d}`}</span>
						<span>
							<b>{METHOD[b.method] ?? b.method}</b>{#if gain(b) > 0}, {gain(b)}% lower error than plain skill weights{/if}.
							<span class="w">{topWeights(b)}</span>
						</span>
					</li>
				{/if}
			{/each}
		</ul>
	{/if}
	<p class="foot">
		{data.samples.toLocaleString('en-GB')} scored forecasts since {ago(data.since)}. Stations: {data.stations.map((s) => s.id).join(', ')}.
		Aether's own score starts once its first snapshots have verified, a few hours after start-up.
	</p>
{/if}

<style>
	.msg {
		color: var(--ink-2);
		line-height: 1.5;
		margin-top: 16px;
		max-width: 60ch;
	}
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
	h4 {
		margin: 20px 0 2px;
		font-size: 0.95rem;
	}
	.blends {
		list-style: none;
		padding: 0;
		margin: 8px 0;
		font-size: 0.85rem;
		line-height: 1.4;
	}
	.blends li {
		display: grid;
		grid-template-columns: 3.5em 1fr;
		gap: 8px;
		padding: 4px 0;
		border-top: 1px solid var(--rule);
	}
	.blends .day {
		color: var(--ink-2);
	}
	.blends .w {
		display: block;
		color: var(--ink-2);
	}
	.headline {
		font-size: 1.05rem;
		margin: 14px 0 4px;
	}
	.lede,
	.foot {
		color: var(--ink-3);
		font-size: 0.8rem;
		line-height: 1.45;
		max-width: 64ch;
	}
	table {
		width: 100%;
		border-collapse: collapse;
		font-size: 0.82rem;
		font-variant-numeric: tabular-nums;
	}
	th,
	td {
		padding: 5px 4px;
		border-bottom: 1px solid var(--rule);
	}
	thead th {
		font-weight: 500;
		color: var(--ink-3);
		text-align: center;
	}
	thead th:first-child,
	tbody th {
		text-align: left;
	}
	tbody th {
		font-weight: 500;
		white-space: nowrap;
	}
	td {
		text-align: center;
		background: color-mix(in srgb, var(--good) calc(var(--a) * 45%), transparent);
	}
	td.bias {
		background: none;
		color: var(--ink-2);
	}
	tr.aether th {
		font-weight: 700;
		color: var(--accent);
	}
	tr.aether td {
		font-weight: 700;
	}
</style>
