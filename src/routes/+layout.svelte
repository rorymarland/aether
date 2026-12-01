<script lang="ts">
	import '@fontsource-variable/instrument-sans/wdth.css';
	import 'maplibre-gl/dist/maplibre-gl.css';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();
</script>

<svelte:head>
	<title>Aether</title>
	<meta name="description" content="Self-hosted multi-model weather forecasts" />
	<link rel="icon" href="/favicon.svg" />
	<meta name="theme-color" content="#f7f9fb" />
</svelte:head>

{@render children()}

<style>
	:global(:root) {
		--ink: #1b2430;
		--ink-2: #4c596a;
		--ink-3: #6f7b8b;
		--surface: rgba(247, 249, 251, 0.9);
		--surface-solid: #f7f9fb;
		--rule: rgba(27, 36, 48, 0.09);
		--rule-strong: rgba(27, 36, 48, 0.16);
		--hover: rgba(27, 36, 48, 0.05);
		--accent: #2f5fd0;
		--cold: #2f5fd0;
		--warm: #c8362f;
		--good: #2c8c6a;
		--snow: #ffffff;
		--cloud-light: #ffffff;
		--cloud-dark: #c9d1db;
		--cloud-edge: #8d99a8;
		--band-outer: rgba(47, 95, 208, 0.13);
		--band-inner: rgba(47, 95, 208, 0.22);
		--shadow: 0 10px 30px rgba(27, 36, 48, 0.14), 0 1px 3px rgba(27, 36, 48, 0.08);
		--shadow-sm: 0 4px 12px rgba(27, 36, 48, 0.12);
		--particles: rgba(27, 36, 48, 0.5);
		color-scheme: light;
	}
	:global(:root[data-theme='dark']) {
		--ink: #e6ecf3;
		--ink-2: #b3bfcd;
		--ink-3: #8794a5;
		--surface: rgba(22, 30, 41, 0.88);
		--surface-solid: #18212d;
		--rule: rgba(230, 236, 243, 0.09);
		--rule-strong: rgba(230, 236, 243, 0.17);
		--hover: rgba(230, 236, 243, 0.06);
		--accent: #6f95f0;
		--cold: #79a2ff;
		--warm: #f0715f;
		--good: #4fc49a;
		--snow: #e8eef7;
		--cloud-light: #d9e0ea;
		--cloud-dark: #8a97a8;
		--cloud-edge: #5b6878;
		--band-outer: rgba(111, 149, 240, 0.16);
		--band-inner: rgba(111, 149, 240, 0.28);
		--shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
		--shadow-sm: 0 4px 12px rgba(0, 0, 0, 0.4);
		--particles: rgba(240, 245, 250, 0.55);
		color-scheme: dark;
	}
	:global(html, body) {
		margin: 0;
		height: 100%;
		overflow: hidden;
		background: var(--surface-solid);
		color: var(--ink);
		font-family: 'Instrument Sans Variable', system-ui, sans-serif;
		font-size: 15px;
		-webkit-font-smoothing: antialiased;
	}
	:global(button) {
		font-family: inherit;
	}
	:global(:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	:global(.icon-btn) {
		display: inline-grid;
		place-items: center;
		width: 32px;
		height: 32px;
		border: 0;
		border-radius: 8px;
		background: none;
		color: var(--ink-2);
		cursor: pointer;
	}
	:global(.icon-btn:hover) {
		background: var(--hover);
		color: var(--ink);
	}
	:global(.icon-btn[aria-pressed='true']) {
		color: #e0a31a;
	}
	/* Frosted-glass blur over a live WebGL map is very expensive on phones (iOS re-blurs every
	   frame the map moves). Use solid panels there instead. */
	@media (hover: none) and (pointer: coarse) {
		:global(:root) {
			--surface: rgba(247, 249, 251, 0.97);
		}
		:global(:root[data-theme='dark']) {
			--surface: rgba(22, 30, 41, 0.97);
		}
		:global(*) {
			backdrop-filter: none !important;
			-webkit-backdrop-filter: none !important;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		:global(*) {
			transition: none !important;
		}
	}
</style>
