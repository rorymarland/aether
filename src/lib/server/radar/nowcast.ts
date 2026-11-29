// Radar nowcasting: estimate how the rain is moving, then carry it forward.
//
// This is the classic "Lagrangian persistence" nowcast used operationally for the first one
// to two hours (it is the core of pySTEPS, the Met Office's own STEPS, and what Dark Sky did):
//
//   1. Motion: block-matching between consecutive radar frames on a 4 km version of the grid.
//      For each 64 km block we search ±40 km for the displacement that best explains the newer
//      frame, refine to sub-cell precision, then clean (median), fill gaps (normalised
//      convolution towards the domain median) and smooth the vector field.
//   2. Extrapolation: semi-Lagrangian. Every output pixel traces its trajectory backwards
//      through the motion field in 5-minute steps and samples the latest observed rain there.
//   3. Uncertainty: small-scale features are the least predictable, so the source is smoothed
//      progressively with lead time, and point probabilities pool an ensemble of perturbed
//      motions over a neighbourhood that widens with lead time.
//
// Units: positions are in source-grid cells (1 km); motion is in cells per minute.

export interface Field {
	w: number;
	h: number;
	/** Row-major; NaN where there's no radar coverage. */
	data: Float32Array;
}

export interface MotionField {
	nx: number;
	ny: number;
	/** Spacing of vectors and offset of the first one, in source cells. */
	spacing: number;
	origin: number;
	/** Cells per minute (x = east, y = south, i.e. down the rows). */
	u: Float32Array;
	v: Float32Array;
	valid: number;
	medianU: number;
	medianV: number;
}

// ---------------- field helpers ----------------

export function sample(f: Field, x: number, y: number): number {
	// Bilinear, NaN-aware: cell centres sit at integer + 0.5.
	const fx = x - 0.5;
	const fy = y - 0.5;
	const x0 = Math.floor(fx);
	const y0 = Math.floor(fy);
	if (x0 < -1 || y0 < -1 || x0 > f.w - 1 || y0 > f.h - 1) return NaN;
	const dx = fx - x0;
	const dy = fy - y0;
	let s = 0;
	let w = 0;
	const add = (xi: number, yi: number, wi: number) => {
		if (xi < 0 || yi < 0 || xi >= f.w || yi >= f.h || wi <= 0) return;
		const v = f.data[yi * f.w + xi];
		if (Number.isNaN(v)) return;
		s += v * wi;
		w += wi;
	};
	add(x0, y0, (1 - dx) * (1 - dy));
	add(x0 + 1, y0, dx * (1 - dy));
	add(x0, y0 + 1, (1 - dx) * dy);
	add(x0 + 1, y0 + 1, dx * dy);
	return w > 0.25 ? s / w : NaN;
}

export function downsample(f: Field, k: number): Field {
	const w = Math.floor(f.w / k);
	const h = Math.floor(f.h / k);
	const out = new Float32Array(w * h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			let s = 0;
			let n = 0;
			for (let j = 0; j < k; j++) {
				const row = (y * k + j) * f.w + x * k;
				for (let i = 0; i < k; i++) {
					const v = f.data[row + i];
					if (!Number.isNaN(v)) {
						s += v;
						n++;
					}
				}
			}
			out[y * w + x] = n * 2 >= k * k ? s / n : NaN;
		}
	}
	return { w, h, data: out };
}

/** Separable box blur (radius r cells), NaN-aware. Two passes approximate a Gaussian. */
export function blur(f: Field, r: number, passes = 2): Field {
	if (r <= 0) return f;
	let src = f.data;
	const tmp = new Float32Array(src.length);
	const out = new Float32Array(src.length);
	for (let p = 0; p < passes; p++) {
		// horizontal
		for (let y = 0; y < f.h; y++) {
			let s = 0;
			let n = 0;
			const base = y * f.w;
			for (let x = -r; x < f.w; x++) {
				const add = x + r;
				if (add < f.w) {
					const v = src[base + add];
					if (!Number.isNaN(v)) {
						s += v;
						n++;
					}
				}
				const sub = x - r - 1;
				if (sub >= 0) {
					const v = src[base + sub];
					if (!Number.isNaN(v)) {
						s -= v;
						n--;
					}
				}
				if (x >= 0) tmp[base + x] = Number.isNaN(src[base + x]) ? NaN : n > 0 ? s / n : 0;
			}
		}
		// vertical
		for (let x = 0; x < f.w; x++) {
			let s = 0;
			let n = 0;
			for (let y = -r; y < f.h; y++) {
				const add = y + r;
				if (add < f.h) {
					const v = tmp[add * f.w + x];
					if (!Number.isNaN(v)) {
						s += v;
						n++;
					}
				}
				const sub = y - r - 1;
				if (sub >= 0) {
					const v = tmp[sub * f.w + x];
					if (!Number.isNaN(v)) {
						s -= v;
						n--;
					}
				}
				if (y >= 0) out[y * f.w + x] = Number.isNaN(tmp[y * f.w + x]) ? NaN : n > 0 ? s / n : 0;
			}
		}
		src = out.slice();
	}
	return { w: f.w, h: f.h, data: src };
}

// ---------------- motion estimation ----------------

/** Rain rate → matching intensity. Log-like so light and heavy rain both carry structure. */
function intensity(r: number) {
	return Number.isNaN(r) ? NaN : Math.log1p(4 * r);
}

export interface MotionOpts {
	/** Downsampling factor for matching (source cells per matching cell). */
	factor: number;
	/** Half block size, matching cells. */
	half: number;
	/** Search radius, matching cells. */
	search: number;
	/** Block spacing, matching cells. */
	stride: number;
}

export const DEFAULT_MOTION: MotionOpts = { factor: 4, half: 8, search: 10, stride: 8 };

/**
 * Displacement field between two frames `dtMin` minutes apart, in source cells per minute.
 * Returns NaN for blocks without enough rain texture to match.
 */
export function blockMatch(prev: Field, curr: Field, dtMin: number, o: MotionOpts = DEFAULT_MOTION) {
	const A = downsample(prev, o.factor);
	const B = downsample(curr, o.factor);
	const W = A.w;
	const H = A.h;
	const a = A.data.map(intensity);
	const b = B.data.map(intensity);
	const wetThr = Math.log1p(4 * 0.15);
	const { half, search, stride } = o;
	const xs: number[] = [];
	const ys: number[] = [];
	for (let c = half + search; c < W - half - search; c += stride) xs.push(c);
	for (let c = half + search; c < H - half - search; c += stride) ys.push(c);
	const u = new Float32Array(xs.length * ys.length).fill(NaN);
	const v = new Float32Array(xs.length * ys.length).fill(NaN);
	for (let j = 0; j < ys.length; j++) {
		for (let i = 0; i < xs.length; i++) {
			const cx = xs[i];
			const cy = ys[j];
			// Texture and coverage checks on the newer frame's block.
			let wet = 0;
			let nan = 0;
			for (let y = cy - half; y < cy + half; y++)
				for (let x = cx - half; x < cx + half; x++) {
					const q = b[y * W + x];
					if (Number.isNaN(q)) nan++;
					else if (q > wetThr) wet++;
				}
			const n = 4 * half * half;
			if (wet < n * 0.06 || nan > n * 0.25) continue;
			// Full sum of squared differences for one candidate displacement.
			const full = (dx: number, dy: number): number => {
				if (Math.abs(dx) > search || Math.abs(dy) > search) return NaN;
				let s = 0;
				let cnt = 0;
				for (let y = cy - half; y < cy + half; y++) {
					const rb = y * W;
					const ra = (y - dy) * W - dx;
					for (let x = cx - half; x < cx + half; x++) {
						const qb = b[rb + x];
						const qa = a[ra + x];
						if (Number.isNaN(qb) || Number.isNaN(qa)) continue;
						const d = qb - qa;
						s += d * d;
						cnt++;
					}
				}
				return cnt > n * 0.5 ? s / cnt : Infinity;
			};
			// Search with early exit (scores of rejected candidates are lower bounds only).
			let best = Infinity;
			let bdx = 0;
			let bdy = 0;
			for (let dy = -search; dy <= search; dy++) {
				for (let dx = -search; dx <= search; dx++) {
					let s = 0;
					let cnt = 0;
					const limit = best * n;
					for (let y = cy - half; y < cy + half && s <= limit; y++) {
						const rb = y * W;
						const ra = (y - dy) * W - dx;
						for (let x = cx - half; x < cx + half; x++) {
							const qb = b[rb + x];
							const qa = a[ra + x];
							if (Number.isNaN(qb) || Number.isNaN(qa)) continue;
							const d = qb - qa;
							s += d * d;
							cnt++;
						}
					}
					if (s > limit) continue;
					const m = cnt > n * 0.5 ? s / cnt : Infinity;
					if (m < best) {
						best = m;
						bdx = dx;
						bdy = dy;
					}
				}
			}
			if (!Number.isFinite(best)) continue;
			// Reject flat optima: the best match must clearly beat displacements 3 cells away.
			const ring = [full(bdx + 3, bdy), full(bdx - 3, bdy), full(bdx, bdy + 3), full(bdx, bdy - 3)].filter(Number.isFinite);
			const ringMean = ring.reduce((x, y) => x + y, 0) / (ring.length || 1);
			if (ring.length && best > 0.8 * ringMean) continue;
			// Sub-cell refinement with a parabola through the (fully computed) neighbours.
			const para = (m1: number, z: number, p1: number) => {
				const den = m1 - 2 * z + p1;
				if (!Number.isFinite(den) || den <= 0) return 0;
				return Math.max(-0.5, Math.min(0.5, (0.5 * (m1 - p1)) / den));
			};
			const sx = para(full(bdx - 1, bdy), best, full(bdx + 1, bdy));
			const sy = para(full(bdx, bdy - 1), best, full(bdx, bdy + 1));
			u[j * xs.length + i] = ((bdx + sx) * o.factor) / dtMin;
			v[j * xs.length + i] = ((bdy + sy) * o.factor) / dtMin;
		}
	}
	return { nx: xs.length, ny: ys.length, spacing: stride * o.factor, origin: (half + search) * o.factor + o.factor / 2, u, v };
}

function median(a: number[]) {
	if (!a.length) return 0;
	const s = [...a].sort((x, y) => x - y);
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Combine several pair estimates, clean outliers, fill gaps and smooth. */
export function buildMotion(pairs: ReturnType<typeof blockMatch>[]): MotionField {
	const { nx, ny, spacing, origin } = pairs[0];
	const N = nx * ny;
	const u = new Float32Array(N).fill(NaN);
	const v = new Float32Array(N).fill(NaN);
	// Average available pair estimates (more recent pairs first in the list, weighted higher).
	for (let k = 0; k < N; k++) {
		let su = 0;
		let sv = 0;
		let sw = 0;
		pairs.forEach((p, i) => {
			if (Number.isNaN(p.u[k])) return;
			const w = 1 / (1 + i);
			su += p.u[k] * w;
			sv += p.v[k] * w;
			sw += w;
		});
		if (sw > 0) {
			u[k] = su / sw;
			v[k] = sv / sw;
		}
	}
	// Median filter (3×3) to knock out bad matches.
	const mu = new Float32Array(N).fill(NaN);
	const mv = new Float32Array(N).fill(NaN);
	for (let y = 0; y < ny; y++)
		for (let x = 0; x < nx; x++) {
			const k = y * nx + x;
			if (Number.isNaN(u[k])) continue;
			const us: number[] = [];
			const vs: number[] = [];
			for (let j = -1; j <= 1; j++)
				for (let i = -1; i <= 1; i++) {
					const xx = x + i;
					const yy = y + j;
					if (xx < 0 || yy < 0 || xx >= nx || yy >= ny) continue;
					const kk = yy * nx + xx;
					if (!Number.isNaN(u[kk])) {
						us.push(u[kk]);
						vs.push(v[kk]);
					}
				}
			if (us.length >= 3) {
				mu[k] = median(us);
				mv[k] = median(vs);
			} else {
				mu[k] = u[k];
				mv[k] = v[k];
			}
		}
	const validU: number[] = [];
	const validV: number[] = [];
	for (let k = 0; k < N; k++)
		if (!Number.isNaN(mu[k])) {
			validU.push(mu[k]);
			validV.push(mv[k]);
		}
	const medU = median(validU);
	const medV = median(validV);
	// Normalised convolution: fills gaps from nearby vectors, relaxing to the domain median far
	// from any rain, then a light smooth everywhere.
	const conv = (srcU: Float32Array, srcV: Float32Array, sigma: number, prior: number) => {
		const outU = new Float32Array(N);
		const outV = new Float32Array(N);
		const rad = Math.ceil(sigma * 2.5);
		for (let y = 0; y < ny; y++)
			for (let x = 0; x < nx; x++) {
				let su = prior * medU;
				let sv = prior * medV;
				let sw = prior;
				for (let j = -rad; j <= rad; j++)
					for (let i = -rad; i <= rad; i++) {
						const xx = x + i;
						const yy = y + j;
						if (xx < 0 || yy < 0 || xx >= nx || yy >= ny) continue;
						const kk = yy * nx + xx;
						if (Number.isNaN(srcU[kk])) continue;
						const w = Math.exp(-(i * i + j * j) / (2 * sigma * sigma));
						su += srcU[kk] * w;
						sv += srcV[kk] * w;
						sw += w;
					}
				outU[y * nx + x] = su / sw;
				outV[y * nx + x] = sv / sw;
			}
		return [outU, outV];
	};
	const [fu, fv] = conv(mu, mv, 2.5, 0.05);
	const [su, sv] = conv(fu, fv, 1, 0.0001);
	return { nx, ny, spacing, origin, u: su, v: sv, valid: validU.length, medianU: medU, medianV: medV };
}

/** Allocation-free variant for hot loops: writes [u, v] into `out`. */
export function motionInto(m: MotionField, x: number, y: number, out: Float64Array) {
	if (m.nx < 2 || m.ny < 2) {
		out[0] = m.medianU;
		out[1] = m.medianV;
		return;
	}
	let fx = (x - m.origin) / m.spacing;
	let fy = (y - m.origin) / m.spacing;
	fx = fx < 0 ? 0 : fx > m.nx - 1 ? m.nx - 1 : fx;
	fy = fy < 0 ? 0 : fy > m.ny - 1 ? m.ny - 1 : fy;
	let x0 = Math.floor(fx);
	let y0 = Math.floor(fy);
	if (x0 > m.nx - 2) x0 = m.nx - 2;
	if (y0 > m.ny - 2) y0 = m.ny - 2;
	const dx = fx - x0;
	const dy = fy - y0;
	const k = y0 * m.nx + x0;
	const w00 = (1 - dx) * (1 - dy);
	const w10 = dx * (1 - dy);
	const w01 = (1 - dx) * dy;
	const w11 = dx * dy;
	out[0] = m.u[k] * w00 + m.u[k + 1] * w10 + m.u[k + m.nx] * w01 + m.u[k + m.nx + 1] * w11;
	out[1] = m.v[k] * w00 + m.v[k + 1] * w10 + m.v[k + m.nx] * w01 + m.v[k + m.nx + 1] * w11;
}

/** Motion (cells/min) at a source-grid position, bilinear on the vector grid. */
export function motionAt(m: MotionField, x: number, y: number): [number, number] {
	const fx = Math.max(0, Math.min(m.nx - 1, (x - m.origin) / m.spacing));
	const fy = Math.max(0, Math.min(m.ny - 1, (y - m.origin) / m.spacing));
	const x0 = Math.min(m.nx - 2, Math.floor(fx));
	const y0 = Math.min(m.ny - 2, Math.floor(fy));
	if (m.nx < 2 || m.ny < 2) return [m.medianU, m.medianV];
	const dx = fx - x0;
	const dy = fy - y0;
	const k = y0 * m.nx + x0;
	const lerp = (arr: Float32Array) =>
		arr[k] * (1 - dx) * (1 - dy) + arr[k + 1] * dx * (1 - dy) + arr[k + m.nx] * (1 - dx) * dy + arr[k + m.nx + 1] * dx * dy;
	return [lerp(m.u), lerp(m.v)];
}

// ---------------- extrapolation ----------------

export interface Perturb {
	speed: number;
	/** Rotation, radians (positive = clockwise on the map). */
	angle: number;
}

/** Trace a point backwards through the motion field: where was this air `minutes` ago? */
export function backtrack(m: MotionField, x: number, y: number, minutes: number, step = 5, p: Perturb = { speed: 1, angle: 0 }): [number, number] {
	const c = Math.cos(p.angle);
	const s = Math.sin(p.angle);
	let px = x;
	let py = y;
	let left = minutes;
	while (left > 1e-6) {
		const dt = Math.min(step, left);
		const [u0, v0] = motionAt(m, px, py);
		// Midpoint method keeps curved trajectories accurate.
		const ux = (u0 * c - v0 * s) * p.speed;
		const vy = (u0 * s + v0 * c) * p.speed;
		const [u1, v1] = motionAt(m, px - (ux * dt) / 2, py - (vy * dt) / 2);
		px -= (u1 * c - v1 * s) * p.speed * dt;
		py -= (u1 * s + v1 * c) * p.speed * dt;
		left -= dt;
	}
	return [px, py];
}

/**
 * Resumable semi-Lagrangian extrapolation over an arbitrary set of target positions (e.g.
 * display pixels). Trajectories are integrated incrementally, so each further lead only costs
 * the extra steps, and callers can yield to the event loop between leads.
 */
export function makeExtrapolator(m: MotionField, cols: Float32Array, rows: Float32Array, step = 5) {
	const n = cols.length;
	const px = Float32Array.from(cols);
	const py = Float32Array.from(rows);
	const mv = new Float64Array(2);
	let done = 0;
	return {
		/** Advance trajectories to `lead` minutes and sample `src` (NaN outside coverage). */
		to(lead: number, src: Field): Float32Array {
			const dt = lead - done;
			if (dt < 0) throw new Error('extrapolator can only move forward');
			if (dt > 0) {
				for (let i = 0; i < n; i++) {
					let x = px[i];
					let y = py[i];
					let left = dt;
					while (left > 1e-6) {
						const h = Math.min(step, left);
						motionInto(m, x, y, mv);
						motionInto(m, x - (mv[0] * h) / 2, y - (mv[1] * h) / 2, mv);
						x -= mv[0] * h;
						y -= mv[1] * h;
						left -= h;
					}
					px[i] = x;
					py[i] = y;
				}
				done = lead;
			}
			const f = new Float32Array(n);
			for (let i = 0; i < n; i++) f[i] = sample(src, px[i], py[i]);
			return f;
		}
	};
}

/** Convenience wrapper: frames for several leads, choosing a source per lead. */
export function extrapolate(
	sources: { field: Field; untilLead: number }[],
	m: MotionField,
	cols: Float32Array,
	rows: Float32Array,
	leads: number[],
	step = 5
): Float32Array[] {
	const ex = makeExtrapolator(m, cols, rows, step);
	return leads.map((lead) => ex.to(lead, (sources.find((s) => lead <= s.untilLead) ?? sources[sources.length - 1]).field));
}

/**
 * Motion-compensated interpolation between two observed frames `dtMin` apart, at fraction a.
 * Much smoother than a cross-fade: showers glide rather than blink.
 */
export function interpolate(A: Field, B: Field, m: MotionField, cols: Float32Array, rows: Float32Array, a: number, dtMin: number): Float32Array {
	const n = cols.length;
	const out = new Float32Array(n);
	const mv = new Float64Array(2);
	for (let i = 0; i < n; i++) {
		motionInto(m, cols[i], rows[i], mv);
		const u = mv[0];
		const v = mv[1];
		const va = sample(A, cols[i] - u * dtMin * a, rows[i] - v * dtMin * a);
		const vb = sample(B, cols[i] + u * dtMin * (1 - a), rows[i] + v * dtMin * (1 - a));
		if (Number.isNaN(va) && Number.isNaN(vb)) out[i] = NaN;
		else if (Number.isNaN(va)) out[i] = vb;
		else if (Number.isNaN(vb)) out[i] = va;
		else out[i] = (1 - a) * va + a * vb;
	}
	return out;
}

// ---------------- point probabilities ----------------

export const PERTURBATIONS: Perturb[] = [];
for (const speed of [0.8, 1, 1.2]) for (const deg of [-15, 0, 15]) PERTURBATIONS.push({ speed, angle: (deg * Math.PI) / 180 });

/** Neighbourhood offsets (unit disk): centre plus two rings. */
const DISK: [number, number][] = [[0, 0]];
for (const [r, k] of [
	[0.5, 6],
	[1, 10]
] as const)
	for (let i = 0; i < k; i++) DISK.push([r * Math.cos((2 * Math.PI * i) / k), r * Math.sin((2 * Math.PI * i) / k)]);

export interface PointNowcast {
	lead: number;
	/** Probability (0–1) of at least 0.1 mm/h. */
	p: number;
	/** Probability of at least 2.5 mm/h (moderate rain). */
	pHeavy: number;
	p50: number;
	p90: number;
	mean: number;
	/** Fraction of samples that fell outside radar coverage. */
	unknown: number;
}

export function pointNowcast(latest: Field, m: MotionField, x: number, y: number, leads: number[]): PointNowcast[] {
	return leads.map((lead) => {
		// Neighbourhood grows with lead: position errors grow roughly linearly in time.
		const radius = 1.5 + 0.12 * lead;
		const vals: number[] = [];
		let unknown = 0;
		for (const p of PERTURBATIONS) {
			const [bx, by] = backtrack(m, x, y, lead, 5, p);
			for (const [dx, dy] of DISK) {
				const v = sample(latest, bx + dx * radius, by + dy * radius);
				if (Number.isNaN(v)) unknown++;
				else vals.push(v);
			}
		}
		const total = vals.length + unknown;
		if (vals.length === 0) return { lead, p: NaN, pHeavy: NaN, p50: NaN, p90: NaN, mean: NaN, unknown: 1 };
		vals.sort((a, b) => a - b);
		const q = (f: number) => vals[Math.min(vals.length - 1, Math.floor(f * vals.length))];
		return {
			lead,
			p: vals.filter((v) => v >= 0.1).length / vals.length,
			pHeavy: vals.filter((v) => v >= 2.5).length / vals.length,
			p50: q(0.5),
			p90: q(0.9),
			mean: vals.reduce((a, b) => a + b, 0) / vals.length,
			unknown: unknown / total
		};
	});
}
