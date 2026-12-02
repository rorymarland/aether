<script lang="ts">
	import type { SavedLocation } from '#lib/shared/types.ts';

	let {
		locations,
		focusId = null,
		onrename,
		onhome,
		onmove,
		onremove,
		onopen,
		onclose
	}: {
		locations: SavedLocation[];
		/** A just-saved place to put straight into rename. */
		focusId?: number | null;
		onrename: (id: number, name: string) => void;
		onhome: (id: number) => void;
		onmove: (id: number, dir: -1 | 1) => void;
		onremove: (id: number) => void;
		onopen: (id: number) => void;
		onclose: () => void;
	} = $props();

	let editing = $state<number | null>(null);
	let draft = $state('');
	let dialog: HTMLDivElement;

	$effect(() => {
		if (focusId !== null) startEdit(locations.find((l) => l.id === focusId));
	});
	$effect(() => {
		dialog?.querySelector<HTMLElement>('button, input')?.focus();
	});

	function startEdit(l: SavedLocation | undefined) {
		if (!l) return;
		editing = l.id;
		draft = l.name;
		queueMicrotask(() => {
			const el = dialog?.querySelector<HTMLInputElement>('input.rename');
			el?.focus();
			el?.select();
		});
	}
	function commit() {
		if (editing !== null && draft.trim()) onrename(editing, draft.trim());
		editing = null;
	}
	function key(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			if (editing !== null) editing = null;
			else onclose();
		}
	}
</script>

<svelte:window onkeydown={key} />

<div class="scrim" onclick={onclose} role="presentation"></div>
<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="pm-title" bind:this={dialog}>
	<header>
		<h3 id="pm-title">Favourite places</h3>
		<button class="done" onclick={onclose}>Done</button>
	</header>
	<p class="hint">The home place opens when Aether starts and can't be removed. Swipe the forecast panel left or right to move between places.</p>
	<ol>
		{#each locations as l, i (l.id)}
			<li>
				{#if editing === l.id}
					<form class="rename-row" onsubmit={(e) => { e.preventDefault(); commit(); }}>
						<input class="rename" bind:value={draft} maxlength="80" aria-label="Name for this place" onblur={commit} />
					</form>
				{:else}
					<button class="name" onclick={() => onopen(l.id)} title="Show forecast">{l.name}{#if l.isHome}<span class="home-tag">Home</span>{/if}</button>
				{/if}
				<div class="actions">
					<button onclick={() => startEdit(l)} aria-label="Rename {l.name}" title="Rename">
						<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M13.5 3.5l3 3L7 16H4v-3z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /></svg>
					</button>
					<button onclick={() => onhome(l.id)} aria-pressed={l.isHome} aria-label="Make {l.name} home" title="Make home" disabled={l.isHome}>
						<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M3 9.5L10 3.5l7 6V17h-4.5v-4.5h-5V17H3z" fill={l.isHome ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /></svg>
					</button>
					<button onclick={() => onmove(l.id, -1)} disabled={i === 0} aria-label="Move {l.name} up" title="Move up">
						<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M5 12l5-5 5 5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
					</button>
					<button onclick={() => onmove(l.id, 1)} disabled={i === locations.length - 1} aria-label="Move {l.name} down" title="Move down">
						<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M5 8l5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
					</button>
					<button class="remove" onclick={() => onremove(l.id)} disabled={l.isHome} aria-label="Remove {l.name}" title={l.isHome ? 'Make another place home first' : 'Remove'}>
						<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M5 6h10M8 6V4h4v2M6.5 6l.7 10h5.6l.7-10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /></svg>
					</button>
				</div>
			</li>
		{/each}
	</ol>
	<p class="hint">Add a place by searching or tapping the map, then press the star.</p>
</div>

<style>
	.scrim {
		position: fixed;
		inset: 0;
		background: rgb(0 0 0 / 0.25);
		z-index: 40;
	}
	.sheet {
		position: fixed;
		z-index: 41;
		left: 50%;
		top: 50%;
		transform: translate(-50%, -50%);
		width: min(440px, calc(100vw - 24px));
		max-height: min(80vh, 640px);
		overflow: auto;
		background: var(--surface-solid);
		color: var(--ink);
		border-radius: 14px;
		box-shadow: var(--shadow);
		padding: 16px 18px 12px;
	}
	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	h3 {
		margin: 0;
		font-size: 1.1rem;
	}
	.done {
		border: 0;
		background: var(--accent);
		color: white;
		border-radius: 999px;
		padding: 6px 14px;
		font: inherit;
		font-size: 0.9rem;
		cursor: pointer;
	}
	.hint {
		color: var(--ink-2);
		font-size: 0.82rem;
		line-height: 1.45;
		margin: 8px 0;
	}
	ol {
		list-style: none;
		padding: 0;
		margin: 6px 0;
	}
	li {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 48px;
		border-top: 1px solid var(--rule);
	}
	.name {
		flex: 1;
		min-width: 0;
		text-align: left;
		border: 0;
		background: none;
		color: inherit;
		font: inherit;
		padding: 8px 0;
		cursor: pointer;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.home-tag {
		margin-left: 8px;
		font-size: 0.72rem;
		color: var(--ink-2);
		border: 1px solid var(--rule-strong);
		border-radius: 999px;
		padding: 1px 7px;
	}
	.rename-row {
		flex: 1;
		min-width: 0;
	}
	.rename {
		width: 100%;
		box-sizing: border-box;
		font: inherit;
		font-size: 16px;
		padding: 6px 8px;
		border: 1px solid var(--accent);
		border-radius: 8px;
		background: var(--surface-solid);
		color: var(--ink);
	}
	.actions {
		display: flex;
		gap: 2px;
	}
	.actions button {
		width: 34px;
		height: 34px;
		display: grid;
		place-items: center;
		border: 0;
		background: none;
		color: var(--ink-2);
		border-radius: 8px;
		cursor: pointer;
	}
	.actions button:hover:not(:disabled) {
		background: var(--hover);
		color: var(--ink);
	}
	.actions button:disabled {
		opacity: 0.3;
		cursor: default;
	}
	.actions button[aria-pressed='true'] {
		opacity: 1;
		color: var(--accent);
	}
	.actions .remove:hover:not(:disabled) {
		color: #c0392b;
	}
	button:focus-visible,
	.rename:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
</style>
