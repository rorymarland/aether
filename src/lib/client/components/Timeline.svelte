<script lang="ts">
	import { fmtDay, fmtDayTime, fmtHour } from '../scales.ts';

	type Kind = 'obs' | 'interp' | 'nowcast' | 'model';
	let {
		times,
		index,
		onindex,
		playing,
		onplay,
		kinds,
		caption
	}: {
		times: number[];
		index: number;
		onindex: (i: number) => void;
		playing: boolean;
		onplay: (p: boolean) => void;
		/** Optional per-frame source, used to colour the rail (observed / nowcast / model). */
		kinds?: Kind[];
		caption?: string;
	} = $props();

	let trackWidth = $state(600);
	const pct = (i: number) => (times.length > 1 ? (i / (times.length - 1)) * 100 : 0);
	// Fractional position of "now" between frames.
	const nowPos = $derived.by(() => {
		const now = Date.now();
		const i = times.findIndex((t) => t > now);
		if (i <= 0) return i === 0 ? 0 : -1;
		return i - 1 + (now - times[i - 1]) / (times[i] - times[i - 1]);
	});
	// Day labels first (always shown), then hour labels where there's room between them.
	const ticks = $derived.by(() => {
		const out: { i: number; label: string; day: boolean }[] = [];
		const xs = (i: number) => (pct(i) / 100) * trackWidth;
		times.forEach((t, i) => {
			if (fmtHour.format(t) === '00:00') out.push({ i, label: fmtDay.format(t + 12 * 3600000), day: true });
		});
		const taken = out.map((d) => xs(d.i));
		times.forEach((t, i) => {
			const hm = fmtHour.format(t);
			if (!hm.endsWith(':00') || hm === '00:00') return;
			const x = xs(i);
			if (taken.some((p) => Math.abs(p - x) < 40)) return;
			taken.push(x);
			out.push({ i, label: hm.slice(0, 2), day: false });
		});
		return out;
	});
	const COLOURS: Record<Kind, string> = { obs: 'var(--ink-2)', interp: 'var(--ink-2)', nowcast: 'var(--accent)', model: 'var(--rule-strong)' };
	const rail = $derived.by(() => {
		if (!kinds || kinds.length !== times.length || times.length < 2) return '';
		const stops: string[] = [];
		let start = 0;
		for (let i = 1; i <= kinds.length; i++) {
			if (i === kinds.length || COLOURS[kinds[i]] !== COLOURS[kinds[start]]) {
				const a = pct(start);
				const b = pct(Math.min(i, kinds.length - 1));
				stops.push(`${COLOURS[kinds[start]]} ${a}% ${b}%`);
				start = i;
			}
		}
		return `linear-gradient(90deg, ${stops.join(', ')})`;
	});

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
			{#if caption}<span class="cap">{caption}</span>{/if}
		{/if}
	</div>
	<div
		class="track"
		bind:this={track}
		bind:clientWidth={trackWidth}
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
		<div class="rail" style={rail ? `background:${rail}` : ''}></div>
		{#each ticks as tk (tk.i)}
			<span class="tick" class:day={tk.day} style="left:{pct(tk.i)}%"><span>{tk.label}</span></span>
		{/each}
		{#if nowPos >= 0}<span class="now" style="left:{(nowPos / Math.max(1, times.length - 1)) * 100}%" title="Now"></span>{/if}
		{#if !rail}<span class="fill" style="width:{pct(index)}%"></span>{/if}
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
		width: 84px;
		display: flex;
		flex-direction: column;
		line-height: 1.1;
	}
	.day {
		font-size: 0.78rem;
		color: var(--ink-2);
	}
	.cap {
		font-size: 0.72rem;
		color: var(--accent);
		white-space: nowrap;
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
	.tick {
		height: 8px;
		top: 8px;
	}
	.tick.day {
		height: 12px;
		top: 6px;
		background: var(--ink-3);
	}
	.tick span {
		position: absolute;
		top: 12px;
		left: 0;
		transform: translateX(-50%);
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
