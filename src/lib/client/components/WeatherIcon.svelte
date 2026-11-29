<script lang="ts">
	import { describe } from '../scales.ts';

	let { code, night = false, size = 28 }: { code: number | undefined; night?: boolean; size?: number } = $props();
	const g = $derived(describe(code).glyph);
	const label = $derived(describe(code).text);
	const showSun = $derived(['clear', 'mostly-clear', 'partly', 'showers'].includes(g));
	const showCloud = $derived(g !== 'clear');
	const small = $derived(g === 'mostly-clear' || g === 'partly' || g === 'showers');
</script>

<svg class="wx" width={size} height={size} viewBox="0 0 32 32" role="img" aria-label={label}>
	{#if showSun}
		{#if night}
			<path class="moon" d={small ? 'M13 4.5a7 7 0 1 0 7.5 8.6A5.6 5.6 0 0 1 13 4.5z' : 'M15 6a9 9 0 1 0 10 11A7.2 7.2 0 0 1 15 6z'} />
		{:else}
			<g class="sun" transform={small ? 'translate(-4 -4) scale(0.8)' : ''}>
				<circle cx="16" cy="16" r="5.5" />
				{#each [0, 45, 90, 135, 180, 225, 270, 315] as a (a)}
					<line x1="16" y1="5.5" x2="16" y2="8.5" transform="rotate({a} 16 16)" />
				{/each}
			</g>
		{/if}
	{/if}
	{#if showCloud}
		<path
			class="cloud"
			class:dark={g === 'cloudy' || g === 'heavy-rain' || g === 'thunder' || g === 'rain' || g === 'sleet' || g === 'snow' || g === 'drizzle'}
			d={small ? 'M11 25h12.5a4.5 4.5 0 0 0 .6-9 6 6 0 0 0-11.5 1.3A3.9 3.9 0 0 0 11 25z' : 'M8.5 22h15a5 5 0 0 0 .6-10 7 7 0 0 0-13.4 1.6A4.3 4.3 0 0 0 8.5 22z'}
		/>
	{/if}
	{#if g === 'fog'}
		<g class="fog"><line x1="6" y1="25" x2="26" y2="25" /><line x1="9" y1="28.5" x2="23" y2="28.5" /></g>
	{/if}
	{#if g === 'drizzle'}
		<g class="drops"><line x1="12" y1="25" x2="11.5" y2="27" /><line x1="17" y1="25" x2="16.5" y2="27" /><line x1="22" y1="25" x2="21.5" y2="27" /></g>
	{/if}
	{#if g === 'rain' || g === 'showers'}
		<g class="drops"><line x1="12" y1="25" x2="10.5" y2="29" /><line x1="17" y1="25" x2="15.5" y2="29" /><line x1="22" y1="25" x2="20.5" y2="29" /></g>
	{/if}
	{#if g === 'heavy-rain'}
		<g class="drops heavy"><line x1="10" y1="25" x2="8" y2="30" /><line x1="14.5" y1="25" x2="12.5" y2="30" /><line x1="19" y1="25" x2="17" y2="30" /><line x1="23.5" y1="25" x2="21.5" y2="30" /></g>
	{/if}
	{#if g === 'sleet'}
		<g class="drops"><line x1="12" y1="25" x2="10.5" y2="29" /><line x1="21" y1="25" x2="19.5" y2="29" /></g>
		<circle class="flake" cx="16.5" cy="27.5" r="1.4" />
	{/if}
	{#if g === 'snow'}
		<circle class="flake" cx="11.5" cy="27" r="1.4" /><circle class="flake" cx="17" cy="28.5" r="1.4" /><circle class="flake" cx="22" cy="26.5" r="1.4" />
	{/if}
	{#if g === 'thunder'}
		<path class="bolt" d="M17 22l-4 6h3.5l-1.5 4 5-6.5h-3.5l2-3.5z" />
	{/if}
</svg>

<style>
	.wx {
		display: block;
		overflow: visible;
	}
	.sun circle {
		fill: #f2b632;
	}
	.sun line {
		stroke: #f2b632;
		stroke-width: 1.8;
		stroke-linecap: round;
	}
	.moon {
		fill: #9aa6c4;
	}
	.cloud {
		fill: var(--cloud-light);
		stroke: var(--cloud-edge);
		stroke-width: 1;
	}
	.cloud.dark {
		fill: var(--cloud-dark);
	}
	.drops line,
	.fog line {
		stroke-width: 1.8;
		stroke-linecap: round;
	}
	.drops line {
		stroke: var(--cold);
	}
	.drops.heavy line {
		stroke-width: 2.2;
	}
	.fog line {
		stroke: var(--ink-2);
	}
	.flake {
		fill: var(--snow);
		stroke: var(--cold);
		stroke-width: 0.8;
	}
	.bolt {
		fill: #f2b632;
		stroke: #b98100;
		stroke-width: 0.6;
	}
</style>
