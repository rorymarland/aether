<script lang="ts" module>
	export interface Band {
		kind: 'band';
		lo: (number | null)[];
		hi: (number | null)[];
		colour: string;
		label?: string;
	}
	export interface Line {
		kind: 'line';
		values: (number | null)[];
		colour: string;
		width?: number;
		dash?: string;
		label?: string;
		times?: number[];
		faint?: boolean;
	}
	export interface Bars {
		kind: 'bars';
		values: (number | null)[];
		colour: string;
		label?: string;
		whisker?: (number | null)[];
	}
	export interface Area {
		kind: 'area';
		values: (number | null)[];
		colour: string;
		base?: (number | null)[];
		label?: string;
	}
	export type Layer = Band | Line | Bars | Area;
</script>

<script lang="ts">
	import { fmtDay, fmtHour } from '../scales.ts';

	let {
		times,
		layers,
		height = 150,
		yMin,
		yMax,
		unit = '',
		selected,
		onselect,
		right
	}: {
		times: number[];
		layers: Layer[];
		height?: number;
		yMin?: number;
		yMax?: number;
		unit?: string;
		selected?: number;
		onselect?: (t: number) => void;
		/** Optional secondary axis readout, e.g. PoP %, shown on hover. */
		right?: { values: (number | null)[]; unit: string; label: string };
	} = $props();

	let width = $state(480);
	let hoverI = $state<number | null>(null);
	const pad = { l: 30, r: 8, t: 8, b: 20 };

	const t0 = $derived(times[0] ?? 0);
	const t1 = $derived(times[times.length - 1] ?? 1);
	const x = (t: number) => pad.l + ((t - t0) / (t1 - t0 || 1)) * (width - pad.l - pad.r);

	const domain = $derived.by(() => {
		let lo = Infinity;
		let hi = -Infinity;
		for (const l of layers) {
			const arrs = l.kind === 'band' ? [l.lo, l.hi] : l.kind === 'bars' ? [l.values, l.whisker ?? []] : [l.values];
			const lt = l.kind === 'line' ? l.times : undefined;
			for (const a of arrs)
				for (let i = 0; i < a.length; i++) {
					const v = a[i];
					if (v === null || v === undefined || !Number.isFinite(v)) continue;
					if (lt && (lt[i] < t0 || lt[i] > t1)) continue;
					lo = Math.min(lo, v);
					hi = Math.max(hi, v);
				}
		}
		if (!Number.isFinite(lo)) return [0, 1];
		if (yMin !== undefined) lo = Math.min(lo, yMin);
		if (yMax !== undefined) hi = Math.max(hi, yMax);
		const padv = (hi - lo) * 0.08 || 1;
		return [yMin !== undefined ? lo : lo - padv, hi + padv];
	});
	const y = (v: number) => pad.t + (1 - (v - domain[0]) / (domain[1] - domain[0] || 1)) * (height - pad.t - pad.b);

	function path(values: (number | null)[], ts = times) {
		let d = '';
		let pen = false;
		values.forEach((v, i) => {
			if (v === null || v === undefined || !Number.isFinite(v) || ts[i] === undefined || ts[i] < t0 || ts[i] > t1) {
				pen = false;
				return;
			}
			d += `${pen ? 'L' : 'M'}${x(ts[i]).toFixed(1)},${y(v).toFixed(1)}`;
			pen = true;
		});
		return d;
	}
	function bandPath(lo: (number | null)[], hi: (number | null)[]) {
		const pts: string[] = [];
		const back: string[] = [];
		lo.forEach((l, i) => {
			const h = hi[i];
			if (l === null || h === null || l === undefined || h === undefined) return;
			pts.push(`${x(times[i]).toFixed(1)},${y(h).toFixed(1)}`);
			back.unshift(`${x(times[i]).toFixed(1)},${y(l).toFixed(1)}`);
		});
		return pts.length ? `M${pts.join('L')}L${back.join('L')}Z` : '';
	}
	function areaPath(values: (number | null)[], base?: (number | null)[]) {
		return bandPath(base ?? values.map(() => domain[0]), values.map((v, i) => (v === null ? null : v + (base?.[i] ?? 0))));
	}

	const ticks = $derived.by(() => {
		const out: { t: number; label: string; major: boolean }[] = [];
		const span = t1 - t0;
		const stepH = span > 5 * 86400000 ? 24 : span > 2 * 86400000 ? 12 : 6;
		for (const t of times) {
			const h = Number(fmtHour.format(t).slice(0, 2));
			if (h % stepH !== 0 || new Date(t).getUTCMinutes() !== 0) continue;
			out.push({ t, label: h === 0 ? fmtDay.format(t) : fmtHour.format(t), major: h === 0 });
		}
		return out;
	});
	const yTicks = $derived.by(() => {
		const [lo, hi] = domain;
		const raw = (hi - lo) / 4;
		const mag = 10 ** Math.floor(Math.log10(raw || 1));
		const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
		const out: number[] = [];
		for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(Math.round(v * 100) / 100);
		return out;
	});
	const now = Date.now();
	const barW = $derived(Math.max(1, ((width - pad.l - pad.r) / Math.max(1, times.length)) * 0.75));

	function move(e: PointerEvent) {
		const r = (e.currentTarget as SVGElement).getBoundingClientRect();
		const px = e.clientX - r.left;
		const t = t0 + ((px - pad.l) / (width - pad.l - pad.r)) * (t1 - t0);
		let best = 0;
		for (let i = 0; i < times.length; i++) if (Math.abs(times[i] - t) < Math.abs(times[best] - t)) best = i;
		hoverI = best;
	}
	function fmt(v: number | null | undefined) {
		if (v === null || v === undefined || !Number.isFinite(v)) return '–';
		return Math.abs(v) < 10 && v % 1 !== 0 ? v.toFixed(1) : String(Math.round(v));
	}
</script>

<div class="chart" bind:clientWidth={width}>
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<svg
		{width}
		{height}
		role="img"
		aria-label="Forecast chart"
		tabindex="-1"
		onkeydown={() => {}}
		onpointermove={move}
		onpointerleave={() => (hoverI = null)}
		onclick={() => hoverI !== null && onselect?.(times[hoverI])}
	>
		{#each yTicks as v (v)}
			<line class="grid" x1={pad.l} x2={width - pad.r} y1={y(v)} y2={y(v)} />
			<text class="ylab" x={pad.l - 5} y={y(v) + 3.5}>{fmt(v)}</text>
		{/each}
		{#each ticks as tk (tk.t)}
			<line class="grid" class:major={tk.major} x1={x(tk.t)} x2={x(tk.t)} y1={pad.t} y2={height - pad.b} />
			<text class="xlab" class:major={tk.major} x={x(tk.t)} y={height - 5}>{tk.label}</text>
		{/each}
		{#each layers as l, li (li)}
			{#if l.kind === 'band'}
				<path d={bandPath(l.lo, l.hi)} fill={l.colour} />
			{:else if l.kind === 'area'}
				<path d={areaPath(l.values, l.base)} fill={l.colour} />
			{:else if l.kind === 'bars'}
				{#each l.values as v, i (i)}
					{#if v !== null && v > 0}
						<rect x={x(times[i]) - barW / 2} y={y(v)} width={barW} height={Math.max(0, y(domain[0]) - y(v))} fill={l.colour} />
					{/if}
					{#if l.whisker && l.whisker[i] !== null && (l.whisker[i] ?? 0) > (v ?? 0)}
						<line class="whisker" x1={x(times[i])} x2={x(times[i])} y1={y(l.whisker[i]!)} y2={y(v ?? 0)} />
					{/if}
				{/each}
			{:else}
				<path d={path(l.values, l.times)} fill="none" stroke={l.colour} stroke-width={l.width ?? 1.6} stroke-dasharray={l.dash} opacity={l.faint ? 0.45 : 1} stroke-linejoin="round" />
			{/if}
		{/each}
		{#if now > t0 && now < t1}
			<line class="now" x1={x(now)} x2={x(now)} y1={pad.t} y2={height - pad.b} />
		{/if}
		{#if selected && selected >= t0 && selected <= t1}
			<line class="sel" x1={x(selected)} x2={x(selected)} y1={pad.t} y2={height - pad.b} />
		{/if}
		{#if hoverI !== null}
			<line class="hover" x1={x(times[hoverI])} x2={x(times[hoverI])} y1={pad.t} y2={height - pad.b} />
		{/if}
	</svg>
	{#if hoverI !== null}
		{@const hx = x(times[hoverI])}
		<div class="tip" style="left:{Math.min(hx + 10, width - 150)}px">
			<div class="tip-time">{fmtDay.format(times[hoverI])} {fmtHour.format(times[hoverI])}</div>
			{#each layers.filter((l) => l.label && !(l.kind === 'line' && l.faint)) as l (l.label)}
				<div class="tip-row">
					<span class="sw" style="background:{l.colour}"></span>
					<span>{l.label}</span>
					<b>
						{#if l.kind === 'band'}
							{fmt(l.lo[hoverI])} to {fmt(l.hi[hoverI])}
						{:else if l.kind === 'line' && l.times}
							{fmt(l.values[l.times.indexOf(times[hoverI])])}
						{:else}
							{fmt(l.values[hoverI])}
						{/if}
						{unit}
					</b>
				</div>
			{/each}
			{#if right}
				<div class="tip-row"><span class="sw"></span><span>{right.label}</span><b>{fmt(right.values[hoverI])} {right.unit}</b></div>
			{/if}
		</div>
	{/if}
</div>

<style>
	.chart {
		position: relative;
		width: 100%;
		user-select: none;
	}
	svg {
		display: block;
		cursor: crosshair;
		overflow: visible;
	}
	.grid {
		stroke: var(--rule);
		stroke-width: 1;
	}
	.grid.major {
		stroke: var(--rule-strong);
	}
	.ylab,
	.xlab {
		fill: var(--ink-3);
		font-size: 10.5px;
		font-variant-numeric: tabular-nums;
	}
	.ylab {
		text-anchor: end;
	}
	.xlab {
		text-anchor: middle;
	}
	.xlab.major {
		fill: var(--ink-2);
		font-weight: 600;
	}
	.now {
		stroke: var(--warm);
		stroke-width: 1.2;
		stroke-dasharray: 3 3;
	}
	.sel {
		stroke: var(--accent);
		stroke-width: 1.5;
	}
	.hover {
		stroke: var(--ink-3);
		stroke-width: 1;
	}
	.whisker {
		stroke: var(--ink-3);
		stroke-width: 1;
	}
	.tip {
		position: absolute;
		top: 4px;
		pointer-events: none;
		background: var(--surface-solid);
		border: 1px solid var(--rule-strong);
		border-radius: 6px;
		padding: 6px 8px;
		font-size: 12px;
		min-width: 130px;
		box-shadow: var(--shadow-sm);
		z-index: 2;
	}
	.tip-time {
		color: var(--ink-2);
		margin-bottom: 3px;
	}
	.tip-row {
		display: flex;
		gap: 6px;
		align-items: center;
		white-space: nowrap;
	}
	.tip-row b {
		margin-left: auto;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.sw {
		width: 8px;
		height: 8px;
		border-radius: 2px;
		flex: none;
	}
</style>
