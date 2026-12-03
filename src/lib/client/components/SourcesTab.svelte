<script lang="ts">
	import type { PointForecast } from '#lib/shared/types.ts';
	import { ago } from '../scales.ts';

	let { forecast }: { forecast: PointForecast } = $props();

	type Status = {
		mock: boolean;
		sources: { id: string; label: string; ok: number; last_success: number | null; last_error: string | null; last_error_at: number | null; note: string | null }[];
		usage: { provider: string; calls: number; weight: number }[];
		openMeteoPausedUntil?: number;
		budget: { openMeteo: number; metOfficeSpot: number };
		grid: { points: number; step: number; models: string[]; estimatedCost: number };
		models: string[];
		ensembles: string[];
		keys: { metOfficeSpot: boolean; metOfficeObs: boolean; openMeteo: boolean };
		counts: { observations: number; errors: number; pending: number; stations: number };
	};
	let s = $state<Status | null>(null);
	$effect(() => {
		fetch('/api/status')
			.then((r) => r.json())
			.then((j) => (s = j));
	});
	const om = $derived(s?.usage.find((u) => u.provider === 'open-meteo'));
	const spot = $derived(s?.usage.find((u) => u.provider === 'met-office-spot'));
	const PURPOSE: Record<string, string> = {
		app: 'People using the app',
		grid: 'UK map grid',
		'grid-wide': 'Wide-area map grid',
		'saved locations': 'Saved places, refreshed',
		verification: 'Scoring models against observations',
		observations: 'Observations'
	};
	const byPurpose = $derived(
		(s?.usage ?? [])
			.filter((u) => u.provider.startsWith('open-meteo#'))
			.map((u) => ({ label: PURPOSE[u.provider.slice(11)] ?? u.provider.slice(11), weight: u.weight }))
			.sort((a, b) => b.weight - a.weight)
	);
</script>

{#if !s}
	<p class="msg">Loading source status…</p>
{:else}
	{#if s.mock}
		<p class="mock">Running on synthetic mock data. Set <code>AETHER_MOCK=0</code> to use live sources.</p>
	{/if}

	<h3>Today's API use</h3>
	<div class="meter">
		<span>Open-Meteo</span>
		<div class="bar"><div style="width:{Math.min(100, ((om?.weight ?? 0) / s.budget.openMeteo) * 100)}%"></div></div>
		<span class="num">{Math.round(om?.weight ?? 0).toLocaleString('en-GB')} of {s.budget.openMeteo.toLocaleString('en-GB')}</span>
	</div>
	{#if s.openMeteoPausedUntil}
		<p class="warn">Open-Meteo has refused more requests from this internet connection today, possibly because of other apps on the same network. Aether is showing its most recent forecasts until {new Date(s.openMeteoPausedUntil).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.</p>
	{/if}
	{#if byPurpose.length}
		<ul class="purpose">
			{#each byPurpose as p (p.label)}
				<li><span>{p.label}</span><span class="num">{Math.round(p.weight).toLocaleString('en-GB')}</span></li>
			{/each}
		</ul>
		<p class="note">Scheduled work stops at 80% of the budget so the rest is kept for opening forecasts.</p>
	{/if}
	{#if s.keys.metOfficeSpot}
		<div class="meter">
			<span>Met Office Spot</span>
			<div class="bar"><div style="width:{Math.min(100, ((spot?.calls ?? 0) / s.budget.metOfficeSpot) * 100)}%"></div></div>
			<span class="num">{spot?.calls ?? 0} of {s.budget.metOfficeSpot}</span>
		</div>
	{/if}
	<p class="lede">Open-Meteo counts are Aether's conservative estimate of weighted calls. The map grid costs about {s.grid.estimatedCost.toLocaleString('en-GB')} per refresh ({s.grid.points} points at {s.grid.step}°).</p>

	<h3>Feeds</h3>
	<ul class="feeds">
		{#each s.sources as src (src.id)}
			<li>
				<span class="dot" class:ok={src.ok} aria-label={src.ok ? 'working' : 'failing'}></span>
				<div>
					<b>{src.label}</b>
					<span class="meta">{src.ok ? `updated ${ago(src.last_success)}` : `failing since ${ago(src.last_error_at)}`}{src.note ? `, ${src.note}` : ''}</span>
					{#if !src.ok && src.last_error}<span class="err">{src.last_error}</span>{/if}
				</div>
			</li>
		{/each}
	</ul>

	<h3>Optional keys</h3>
	<ul class="keys">
		<li class:on={s.keys.metOfficeSpot}>Met Office Global Spot: {s.keys.metOfficeSpot ? 'connected' : 'not set. Add METOFFICE_SPOT_API_KEY for the strongest UK source.'}</li>
		<li class:on={s.keys.metOfficeObs}>Met Office land observations: {s.keys.metOfficeObs ? 'connected' : 'not set (METOFFICE_OBS_API_KEY).'}</li>
		<li class:on={s.keys.openMeteo}>Open-Meteo commercial key: {s.keys.openMeteo ? 'connected' : 'not needed for personal use.'}</li>
	</ul>

	<h3>This forecast</h3>
	<p class="lede">
		{forecast.models.length} deterministic models and {forecast.ensembles.reduce((a, e) => a + e.members, 0)} ensemble members.
		{s.counts.stations} observing stations known, {s.counts.errors.toLocaleString('en-GB')} verified forecast errors stored.
	</p>

	<h3>Attribution</h3>
	<p class="lede">
		Weather data from <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo</a> (CC BY 4.0) and the national
		services behind it, <a href="https://api.met.no/" target="_blank" rel="noreferrer">MET Norway</a> (CC BY 4.0), the
		<a href="https://www.metoffice.gov.uk/" target="_blank" rel="noreferrer">Met Office</a>, NOAA Aviation Weather Center METARs. Radar
		contains Met Office data © Crown copyright, from the
		<a href="https://registry.opendata.aws/met-office-uk-radar-observations/" target="_blank" rel="noreferrer">Registry of Open Data on AWS</a>,
		licensed <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noreferrer">CC BY-SA 4.0</a>; Aether's
		interpolated and nowcast frames are derived from it under the same licence. Map ©
		<a href="https://openfreemap.org/" target="_blank" rel="noreferrer">OpenFreeMap</a>, © OpenStreetMap contributors.
	</p>
{/if}

<style>
	.msg {
		color: var(--ink-2);
		margin-top: 16px;
	}
	.mock {
		margin-top: 14px;
		padding: 8px 10px;
		border-radius: 8px;
		background: color-mix(in srgb, var(--accent) 10%, transparent);
		font-size: 0.85rem;
	}
	h3 {
		font-size: 0.9rem;
		font-weight: 650;
		margin: 18px 0 6px;
	}
	.meter {
		display: grid;
		grid-template-columns: 110px 1fr auto;
		align-items: center;
		gap: 8px;
		font-size: 0.82rem;
		margin: 4px 0;
	}
	.bar {
		height: 8px;
		border-radius: 4px;
		background: var(--rule);
		overflow: hidden;
	}
	.bar div {
		height: 100%;
		background: var(--accent);
	}
	.num {
		font-variant-numeric: tabular-nums;
		color: var(--ink-2);
	}
	.lede {
		color: var(--ink-3);
		font-size: 0.8rem;
		line-height: 1.5;
		max-width: 64ch;
	}
	.lede a {
		color: var(--accent);
	}
	.feeds {
		list-style: none;
		padding: 0;
		margin: 0;
	}
	.feeds li {
		display: flex;
		gap: 10px;
		padding: 6px 0;
		border-bottom: 1px solid var(--rule);
		font-size: 0.85rem;
	}
	.feeds li div {
		display: flex;
		flex-direction: column;
		gap: 1px;
		min-width: 0;
	}
	.meta {
		color: var(--ink-3);
		font-size: 0.78rem;
	}
	.err {
		color: var(--warm);
		font-size: 0.75rem;
		overflow-wrap: anywhere;
	}
	.dot {
		flex: none;
		width: 8px;
		height: 8px;
		border-radius: 50%;
		margin-top: 6px;
		background: var(--warm);
	}
	.dot.ok {
		background: var(--good);
	}
	.keys {
		padding-left: 18px;
		margin: 0;
		font-size: 0.82rem;
		color: var(--ink-2);
		line-height: 1.6;
	}
	.keys li.on {
		color: var(--good);
	}
	code {
		font-size: 0.85em;
	}
	.purpose {
		list-style: none;
		padding: 0;
		margin: 6px 0 0 0;
		font-size: 0.82rem;
	}
	.purpose li {
		display: flex;
		justify-content: space-between;
		padding: 3px 0;
		border-bottom: 1px solid var(--rule);
		color: var(--ink-2);
	}
	.purpose .num {
		color: var(--ink);
		font-variant-numeric: tabular-nums;
	}
	.note {
		font-size: 0.75rem;
		color: var(--ink-2);
		margin: 4px 0 0;
	}
	.warn {
		font-size: 0.82rem;
		line-height: 1.45;
		border-left: 3px solid #d39b1c;
		padding: 4px 8px;
		margin: 8px 0;
	}
</style>
