// Self-tuning blend weights.
//
// Inverse-error weighting treats every model's errors as independent, but NWP errors are
// strongly correlated (most models start from similar analyses), so ten mediocre models end
// up outvoting one good one. Instead of trusting a formula, Aether backtests several weighting
// methods on its own verification history and uses whichever predicts held-out recent data
// best, separately for each variable and forecast day:
//
//   inverse-mse     w ∝ 1/MSE             (the original method)
//   inverse-mse²    w ∝ 1/MSE²            (sharper: favours the best models more)
//   top-5 / top-3   equal weights on the best N
//   best            the single best model
//   stacked         weights on the simplex (≥0, sum 1) minimising squared error, lightly
//                   regularised towards inverse-MSE. This learns correlation: two near-copies
//                   of one model share weight, and a model that's often wrong in a different
//                   direction from the others can earn weight even if it's not the best alone.
//
// Methods are compared on a time split (fit on the older 70%, score on the newest 30%), so a
// method only wins if it generalises forward in time. The winner is then refitted on all data.

export interface StackRow {
	model: string;
	station: string;
	t: number;
	fc: number;
	ob: number;
}

export type Method = 'inverse-mse' | 'inverse-mse²' | 'top-5' | 'top-3' | 'best' | 'stacked';

export interface StackResult {
	method: Method;
	weights: Record<string, number>;
	/** Held-out RMSE of each method. */
	test: Partial<Record<Method, number>>;
	bestSingle: { model: string; rmse: number };
	rows: number;
	models: number;
}

const K_BIAS = 20;

/** Euclidean projection onto the probability simplex (Duchi et al. 2008). */
export function projectSimplex(v: number[]): number[] {
	const u = [...v].sort((a, b) => b - a);
	let css = 0;
	let theta = 0;
	for (let i = 0; i < u.length; i++) {
		css += u[i];
		const t = (css - 1) / (i + 1);
		if (u[i] - t > 0) theta = t;
	}
	return v.map((x) => Math.max(0, x - theta));
}

/**
 * min ||Xw − y||²/n + λ||w − w0||² subject to w on the simplex (FISTA, accelerated projected
 * gradient). Because the weights sum to 1, subtracting one common constant from X and y leaves
 * the problem unchanged, and doing so (centring on mean(y)) makes it far better conditioned.
 */
export function simplexLeastSquares(X: number[][], y: number[], w0: number[], lambdaRel = 0.005, iters = 3000): number[] {
	const n = X.length;
	const m = w0.length;
	const ybar = y.reduce((a, b) => a + b, 0) / n;
	const G = Array.from({ length: m }, () => new Array<number>(m).fill(0));
	const c = new Array<number>(m).fill(0);
	for (let r = 0; r < n; r++) {
		const yr = y[r] - ybar;
		for (let i = 0; i < m; i++) {
			const xi = X[r][i] - ybar;
			c[i] += (xi * yr) / n;
			for (let j = 0; j < m; j++) G[i][j] += (xi * (X[r][j] - ybar)) / n;
		}
	}
	let trace = 0;
	for (let i = 0; i < m; i++) trace += G[i][i];
	const lambda = (lambdaRel * trace) / m;
	// Largest eigenvalue of G by power iteration, for the step size.
	let v = new Array<number>(m).fill(1 / Math.sqrt(m));
	let eig = trace;
	for (let k = 0; k < 50; k++) {
		const gv = G.map((row) => row.reduce((a, g, j) => a + g * v[j], 0));
		const norm = Math.sqrt(gv.reduce((a, x) => a + x * x, 0)) || 1;
		eig = norm;
		v = gv.map((x) => x / norm);
	}
	const L = 2 * eig + 2 * lambda;
	const grad = (w: number[]) =>
		w.map((_, i) => {
			let g = -c[i];
			for (let j = 0; j < m; j++) g += G[i][j] * w[j];
			return 2 * g + 2 * lambda * (w[i] - w0[i]);
		});
	let w = [...w0];
	let z = [...w0];
	let tk = 1;
	for (let k = 0; k < iters; k++) {
		const g = grad(z);
		const next = projectSimplex(z.map((x, i) => x - g[i] / L));
		const tn = (1 + Math.sqrt(1 + 4 * tk * tk)) / 2;
		z = next.map((x, i) => x + ((tk - 1) / tn) * (x - w[i]));
		w = next;
		tk = tn;
	}
	return w;
}

function rmseOf(X: number[][], y: number[], w: number[]) {
	let s = 0;
	for (let r = 0; r < X.length; r++) {
		let p = 0;
		for (let i = 0; i < w.length; i++) p += X[r][i] * w[i];
		s += (p - y[r]) ** 2;
	}
	return Math.sqrt(s / Math.max(1, X.length));
}

function normalise(w: number[]) {
	const s = w.reduce((a, b) => a + b, 0);
	return s > 0 ? w.map((x) => x / s) : w.map(() => 1 / w.length);
}

/** Weights for each method from a training matrix (columns already bias-corrected). */
function candidates(X: number[][], y: number[]): Record<Method, number[]> {
	const m = X[0].length;
	const mse = new Array<number>(m).fill(0);
	for (let r = 0; r < X.length; r++) for (let i = 0; i < m; i++) mse[i] += (X[r][i] - y[r]) ** 2 / X.length;
	const safe = mse.map((x) => Math.max(x, 1e-6));
	const order = safe.map((_, i) => i).sort((a, b) => safe[a] - safe[b]);
	const top = (k: number) => normalise(safe.map((_, i) => (order.indexOf(i) < k ? 1 : 0)));
	const inv1 = normalise(safe.map((x) => 1 / x));
	return {
		'inverse-mse': inv1,
		'inverse-mse²': normalise(safe.map((x) => 1 / (x * x))),
		'top-5': top(Math.min(5, m)),
		'top-3': top(Math.min(3, m)),
		best: top(1),
		stacked: simplexLeastSquares(X, y, inv1)
	};
}

function biases(models: string[], rows: { fc: Map<string, number>; ob: number }[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const m of models) {
		let s = 0;
		let n = 0;
		for (const r of rows) {
			const f = r.fc.get(m);
			if (f === undefined) continue;
			s += f - r.ob;
			n++;
		}
		out.set(m, n ? (n / (n + K_BIAS)) * (s / n) : 0);
	}
	return out;
}

export function fitStack(input: StackRow[], opts: { biasCorrect: boolean; minRows?: number } = { biasCorrect: true }): StackResult | null {
	const minRows = opts.minRows ?? 60;
	const byKey = new Map<string, { t: number; ob: number; fc: Map<string, number> }>();
	for (const r of input) {
		const k = `${r.station}|${r.t}`;
		let e = byKey.get(k);
		if (!e) byKey.set(k, (e = { t: r.t, ob: r.ob, fc: new Map() }));
		e.fc.set(r.model, r.fc);
	}
	const all = [...byKey.values()];
	if (all.length < minRows) return null;
	const coverage = new Map<string, number>();
	for (const r of all) for (const m of r.fc.keys()) coverage.set(m, (coverage.get(m) ?? 0) + 1);
	let models = [...coverage].filter(([, c]) => c >= Math.max(40, 0.6 * all.length)).map(([m]) => m);
	// Keep only rows where every chosen model is present; if that's too few, drop the
	// least-covered models until it isn't.
	let rows = all.filter((r) => models.every((m) => r.fc.has(m)));
	while (rows.length < minRows && models.length > 2) {
		models.sort((a, b) => coverage.get(b)! - coverage.get(a)!);
		models = models.slice(0, -1);
		rows = all.filter((r) => models.every((m) => r.fc.has(m)));
	}
	if (models.length < 2 || rows.length < minRows) return null;
	rows.sort((a, b) => a.t - b.t);
	const cut = Math.floor(rows.length * 0.7);
	const train = rows.slice(0, cut);
	const test = rows.slice(cut);

	const matrix = (rs: typeof rows, b: Map<string, number>) => ({
		X: rs.map((r) => models.map((m) => r.fc.get(m)! - (opts.biasCorrect ? b.get(m)! : 0))),
		y: rs.map((r) => r.ob)
	});
	const bTrain = biases(models, train);
	const tr = matrix(train, bTrain);
	const te = matrix(test, bTrain);
	const cands = candidates(tr.X, tr.y);
	const test_: Partial<Record<Method, number>> = {};
	for (const [k, w] of Object.entries(cands) as [Method, number[]][]) test_[k] = Math.round(rmseOf(te.X, te.y, w) * 1000) / 1000;

	// Prefer simpler methods unless a more complex one is clearly (>1%) better.
	const order: Method[] = ['inverse-mse', 'inverse-mse²', 'top-5', 'top-3', 'best', 'stacked'];
	let method: Method = 'inverse-mse';
	for (const k of order) if (test_[k]! < test_[method]! * 0.99) method = k;

	// Refit the chosen method on everything.
	const bAll = biases(models, rows);
	const full = matrix(rows, bAll);
	const w = candidates(full.X, full.y)[method];
	const weights: Record<string, number> = {};
	models.forEach((m, i) => (weights[m] = Math.round(w[i] * 1e4) / 1e4));

	// Best single model on the held-out part, for reference.
	let bestSingle = { model: models[0], rmse: Infinity };
	models.forEach((m, i) => {
		const r = rmseOf(
			te.X.map((x) => [x[i]]),
			te.y,
			[1]
		);
		if (r < bestSingle.rmse) bestSingle = { model: m, rmse: Math.round(r * 1000) / 1000 };
	});
	return { method, weights, test: test_, bestSingle, rows: rows.length, models: models.length };
}
