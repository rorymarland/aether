<script lang="ts">
	import { fmtDay, fmtDayTime, fmtHour } from '../scales.ts';

	let {
		times,
		index,
		onindex,
		playing,
		onplay
	}: { times: number[]; index: number; onindex: (i: number) => void; playing: boolean; onplay: (p: boolean) => void } = $props();

	const dayStarts = $derived(
		times
			.map((t, i) => ({ t, i, h: Number(fmtHour.format(t).slice(0, 2)) }))
			.filter((x) => x.h === 0 || x.i === 0)
	);
	const pct = (i: number) => (times.length > 1 ? (i / (times.length - 1)) * 100 : 0);
	const nowI = $derived(times.findIndex((t) => t > Date.now()) - 1);

	function key(e: KeyboardEvent) {
		if (e.key === 'ArrowRight') onindex(Math.min(times.length - 1, index + (e.shiftKey ? 6 : 1)));
		else if (e.key === 'ArrowLeft') onindex(Math.max(0, index - (e.shiftKey ? 6 : 1)));
		else return;
		e.preventDefault();
	}
	let track: HTMLDivElement;
	function pointer(e: PointerEvent) {
		if (e.type === 'pointerdown') (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		else if (!(e.buttons & 1)) return;
		const r = track.getBoundingClientRect();
		const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
		onindex(Math.round(f * (times.length - 1)));
	}
</script>

<div class="timeline">
	<button class="play" onclick={() => onplay(!playing)} aria-label={playing ? 'Pause' : 'Play forecast'}>
		{#if playing}
			<svg viewBox="0 0 16 16" width="14" height="14"><rect x="3" y="2" width="3.5" height="12" rx="1" fill="currentColor" /><rect x="9.5" y="2" width="3.5" height="12" rx="1" fill="currentColor" /></svg>
		{:else}
			<svg viewBox="0 0 16 16" width="14" height="14"><path d="M4 2.5v11l9.5-5.5z" fill="currentColor" /></svg>
		{/if}
	</button>
	<div class="when">
		{#if times.length}
			<span class="day">{fmtDayTime.format(times[index]).split(' ')[0]}</span>
			<span class="hr">{fmtHour.format(times[index])}</span>
		{/if}
	</div>
	<div
		class="track"
		bind:this={track}
		role="slider"
		tabindex="0"
		aria-label="Forecast time"
		aria-valuemin={0}
		aria-valuemax={times.length - 1}
		aria-valuenow={index}
		aria-valuetext={times.length ? fmtDayTime.format(times[index]) : ''}
		onkeydown={key}
		onpointerdown={pointer}
		onpointermove={pointer}
	>
		<div class="rail"></div>
		{#each dayStarts as d (d.t)}
			<span class="tick" style="left:{pct(d.i)}%"><span>{fmtDay.format(d.t + 12 * 3600000)}</span></span>
		{/each}
		{#if nowI >= 0}<span class="now" style="left:{pct(nowI)}%" title="Now"></span>{/if}
		<span class="fill" style="width:{pct(index)}%"></span>
		<span class="thumb" style="left:{pct(index)}%"></span>
	</div>
</div>

<style>
	.timeline {
		display: flex;
		align-items: center;
		gap: 12px;
		flex: 1;
		min-width: 0;
	}
	.play {
		flex: none;
		width: 34px;
		height: 34px;
		border-radius: 50%;
		border: 0;
		background: var(--ink);
		color: var(--surface-solid);
		display: grid;
		place-items: center;
		cursor: pointer;
	}
	.when {
		flex: none;
		width: 74px;
		display: flex;
		flex-direction: column;
		line-height: 1.1;
	}
	.day {
		font-size: 0.78rem;
		color: var(--ink-2);
	}
	.hr {
		font-size: 1.15rem;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.track {
		position: relative;
		flex: 1;
		height: 34px;
		cursor: pointer;
		touch-action: none;
	}
	.rail {
		position: absolute;
		left: 0;
		right: 0;
		top: 10px;
		height: 4px;
		border-radius: 2px;
		background: var(--rule-strong);
	}
	.fill {
		position: absolute;
		left: 0;
		top: 10px;
		height: 4px;
		border-radius: 2px;
		background: var(--accent);
	}
	.tick {
		position: absolute;
		top: 6px;
		width: 1px;
		height: 12px;
		background: var(--rule-strong);
	}
	.tick span {
		position: absolute;
		top: 14px;
		left: 4px;
		font-size: 0.72rem;
		color: var(--ink-3);
		white-space: nowrap;
	}
	.now {
		position: absolute;
		top: 4px;
		width: 2px;
		height: 16px;
		margin-left: -1px;
		background: var(--warm);
	}
	.thumb {
		position: absolute;
		top: 4px;
		width: 16px;
		height: 16px;
		margin-left: -8px;
		border-radius: 50%;
		background: var(--surface-solid);
		border: 2px solid var(--accent);
		box-shadow: var(--shadow-sm);
	}
</style>
