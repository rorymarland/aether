// Weighted statistics used by the blender.

export function weightedMean(xs: number[], ws: number[]): number {
	let s = 0;
	let w = 0;
	for (let i = 0; i < xs.length; i++) {
		s += xs[i] * ws[i];
		w += ws[i];
	}
	return w > 0 ? s / w : NaN;
}

/** Weighted empirical quantiles (linear interpolation on the weighted CDF). */
export function weightedQuantiles(xs: number[], ws: number[], qs: number[]): number[] {
	const idx = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
	const total = ws.reduce((a, b) => a + b, 0);
	if (total <= 0 || xs.length === 0) return qs.map(() => NaN);
	// Midpoint CDF positions, so a single sample sits at 0.5.
	const pos: number[] = [];
	let acc = 0;
	for (const i of idx) {
		pos.push((acc + ws[i] / 2) / total);
		acc += ws[i];
	}
	return qs.map((q) => {
		if (q <= pos[0]) return xs[idx[0]];
		if (q >= pos[pos.length - 1]) return xs[idx[idx.length - 1]];
		let k = 0;
		while (k < pos.length - 1 && pos[k + 1] < q) k++;
		const f = (q - pos[k]) / (pos[k + 1] - pos[k] || 1);
		return xs[idx[k]] + f * (xs[idx[k + 1]] - xs[idx[k]]);
	});
}

function erf(x: number): number {
	// Abramowitz & Stegun 7.1.26, |error| < 1.5e-7
	const s = Math.sign(x);
	const a = Math.abs(x);
	const t = 1 / (1 + 0.3275911 * a);
	const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
	return s * y;
}

export function normCdf(x: number, mu: number, sigma: number): number {
	return 0.5 * (1 + erf((x - mu) / (sigma * Math.SQRT2)));
}

/**
 * Quantiles of a Gaussian mixture: each input forecast x_i is treated as N(x_i, σ_i²) with
 * weight w_i. This is the Bayesian Model Averaging predictive distribution (Raftery et al.
 * 2005), except that weights come from verification error rather than EM fitting.
 */
export function mixtureQuantiles(xs: number[], sigmas: number[], ws: number[], qs: number[]): number[] {
	const total = ws.reduce((a, b) => a + b, 0);
	if (total <= 0 || xs.length === 0) return qs.map(() => NaN);
	let lo = Infinity;
	let hi = -Infinity;
	for (let i = 0; i < xs.length; i++) {
		lo = Math.min(lo, xs[i] - 4 * sigmas[i]);
		hi = Math.max(hi, xs[i] + 4 * sigmas[i]);
	}
	const cdf = (x: number) => {
		let s = 0;
		for (let i = 0; i < xs.length; i++) s += ws[i] * normCdf(x, xs[i], sigmas[i]);
		return s / total;
	};
	return qs.map((q) => {
		let a = lo;
		let b = hi;
		for (let k = 0; k < 28; k++) {
			const m = (a + b) / 2;
			if (cdf(m) < q) a = m;
			else b = m;
		}
		return (a + b) / 2;
	});
}

/** Weighted mean direction (degrees, meteorological "from"), weighting vectors by speed. */
export function circularMean(dirs: number[], speeds: number[], ws: number[]): number {
	let u = 0;
	let v = 0;
	for (let i = 0; i < dirs.length; i++) {
		const r = (dirs[i] * Math.PI) / 180;
		const m = (speeds[i] || 1) * ws[i];
		u += Math.sin(r) * m;
		v += Math.cos(r) * m;
	}
	const d = (Math.atan2(u, v) * 180) / Math.PI;
	return (d + 360) % 360;
}

export function clamp(x: number, lo: number, hi: number) {
	return Math.min(hi, Math.max(lo, x));
}
