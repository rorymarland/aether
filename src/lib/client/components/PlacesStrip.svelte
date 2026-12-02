<script lang="ts" module>
	export type PlaceChip = {
		id: number | 'here';
		name: string;
		isHome: boolean;
		temp?: number;
		code?: number;
		night?: boolean;
	};
</script>

<script lang="ts">
	import WeatherIcon from './WeatherIcon.svelte';
	import { temp } from '../scales.ts';

	let {
		places,
		active,
		locating = false,
		onpick,
		onlocate,
		onmanage
	}: {
		places: PlaceChip[];
		active: number | 'here' | null;
		locating?: boolean;
		onpick: (id: number | 'here') => void;
		onlocate: () => void;
		onmanage: () => void;
	} = $props();

	let strip: HTMLDivElement;

	// Keep the active chip in view when switching by swipe or keyboard.
	$effect(() => {
		void active;
		const el = strip?.querySelector<HTMLElement>('[aria-current="true"]');
		el?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
	});
</script>

<div class="strip" bind:this={strip} role="toolbar" aria-label="Favourite places">
	<button class="chip locate" class:active={active === 'here'} onclick={onlocate} aria-current={active === 'here'} aria-label="Forecast for my location" title="My location">
		<svg viewBox="0 0 20 20" width="16" height="16" class:spin={locating} aria-hidden="true">
			<circle cx="10" cy="10" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5" />
			<circle cx="10" cy="10" r="2" fill="currentColor" />
			<path d="M10 1.5v3M10 15.5v3M1.5 10h3M15.5 10h3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
		</svg>
	</button>
	{#each places.filter((p) => p.id !== 'here') as p (p.id)}
		<button class="chip" class:active={active === p.id} aria-current={active === p.id} onclick={() => onpick(p.id)}>
			{#if p.code !== undefined}<WeatherIcon code={p.code} night={p.night} size={20} />{/if}
			<span class="name">{p.name}</span>
			{#if p.temp !== undefined}<span class="t">{temp(p.temp)}°</span>{/if}
		</button>
	{/each}
	<button class="chip edit" onclick={onmanage} aria-label="Edit favourite places" title="Edit favourites">
		<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M13.5 3.5l3 3L7 16H4v-3z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /></svg>
	</button>
</div>

<style>
	.strip {
		display: flex;
		gap: 6px;
		overflow-x: auto;
		padding: 10px 14px 2px;
		scrollbar-width: none;
		scroll-snap-type: x proximity;
		-webkit-overflow-scrolling: touch;
	}
	.strip::-webkit-scrollbar {
		display: none;
	}
	.chip {
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		height: 32px;
		padding: 0 11px 0 7px;
		border: 1px solid var(--rule-strong);
		border-radius: 999px;
		background: none;
		color: var(--ink-2);
		font: inherit;
		font-size: 0.85rem;
		cursor: pointer;
		white-space: nowrap;
		scroll-snap-align: start;
	}
	.chip:hover {
		background: var(--hover);
		color: var(--ink);
	}
	.chip.active {
		background: var(--accent);
		border-color: var(--accent);
		color: white;
	}
	.chip.locate,
	.chip.edit {
		padding: 0 8px;
	}
	.chip:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.name {
		max-width: 14ch;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.t {
		font-variant-numeric: tabular-nums;
		font-weight: 600;
	}
	.spin {
		animation: spin 1s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.spin {
			animation: none;
			opacity: 0.5;
		}
	}
</style>
