// Why a stopping boundary: if you check an A/B test every week and stop the first time p < 0.05,
// you will call a winner on pure noise about 22% of the time (15 looks), not 5%.
// The fix is a bar that is very strict early and relaxes late: |z| must beat c * sqrt(K / k).
// This file builds that bar and PROVES the claim by simulating thousands of A/A tests
// (no real difference), which is how c is chosen so false winners stay near 5%.

/**
 * O'Brien-Fleming style stopping boundary and the peeking simulation behind AC-CALIB.
 *
 * Model: K equally spaced looks, independent N(0,1) increments under the null,
 * S_k = sum of the first k increments, z_k = S_k / sqrt(k). A false win is any look
 * k in 1..K with |z_k| > threshold_k (naive: 1.96; boundary: c * sqrt(K/k)).
 * With a horizon of H days only users installed at least H days before a look count, so look k holds
 * max(0, k - H/7) weeks of installs: early looks are empty, the first valid one is small, and c must be higher.
 */

const NAIVE_THRESHOLD = 1.96;
/** Sims used by calibrateC. Fixed so the result is deterministic. */
export const CALIBRATION_SIMS = 40_000;
const C_LOW = 1.5;
const C_HIGH = 4;
const BISECTIONS = 40;

// The bar at look k of K. With c = 2.11 and K = 15: look 1 needs |z| >= 8.2 (nearly impossible, early
// data is noisy), look 9 needs 2.72, look 15 needs 2.11. Late looks have more data, so we trust them more.
export function boundary(c: number, K: number, k: number): number {
  if (!Number.isInteger(K) || K < 1) throw new RangeError(`K must be an integer >= 1, got ${K}`);
  if (!Number.isInteger(k) || k < 1 || k > K) throw new RangeError(`k must be an integer in 1..${K}, got ${k}`);
  return c * Math.sqrt(K / k);
}

// Seeded random numbers on purpose: the same seed gives the same sequence on every machine, so
// the simulation, the c constants and the tests are reproducible instead of "usually about 5%".
/** mulberry32: small seeded PRNG returning floats in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal draws via Box-Muller (uses both values of each pair). */
function normalSource(rand: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const s = spare;
      spare = null;
      return s;
    }
    const u1 = 1 - rand(); // (0, 1], avoids log(0)
    const u2 = rand();
    const r = Math.sqrt(-2 * Math.log(u1));
    spare = r * Math.sin(2 * Math.PI * u2);
    return r * Math.cos(2 * Math.PI * u2);
  };
}

/**
 * Per-sim statistics under the null: max over k of |z_k| and max over k of |z_k| * sqrt(k/K).
 * A sim is a false win under the naive rule iff maxAbsZ > 1.96, and under the boundary
 * with constant c iff maxScaledZ > c (|z_k| > c*sqrt(K/k) <=> |z_k|*sqrt(k/K) > c).
 */
function simulateStats(K: number, horizonDays: number, sims: number, seed: number): { maxAbsZ: Float64Array; maxScaledZ: Float64Array } {
  if (!Number.isInteger(K) || K < 1) throw new RangeError(`K must be an integer >= 1, got ${K}`);
  if (!Number.isInteger(sims) || sims < 1) throw new RangeError(`sims must be an integer >= 1, got ${sims}`);
  if (!(horizonDays >= 0)) throw new RangeError(`horizonDays must be >= 0, got ${horizonDays}`);
  const normal = normalSource(mulberry32(seed));
  // Weeks of eligible installs at look k (assumes a steady install rate).
  const info = Array.from({ length: K }, (_, i) => Math.max(0, i + 1 - horizonDays / 7));
  const maxAbsZ = new Float64Array(sims);
  const maxScaledZ = new Float64Array(sims);
  for (let i = 0; i < sims; i++) {
    let s = 0;
    let prev = 0;
    let mz = 0;
    let ms = 0;
    for (let k = 1; k <= K; k++) {
      const n = info[k - 1] ?? 0;
      if (n === 0) continue; // nobody has the full horizon yet: not a look
      s += Math.sqrt(n - prev) * normal();
      prev = n;
      const z = Math.abs(s) / Math.sqrt(n);
      if (z > mz) mz = z;
      const sc = z * Math.sqrt(k / K);
      if (sc > ms) ms = sc;
    }
    maxAbsZ[i] = mz;
    maxScaledZ[i] = ms;
  }
  return { maxAbsZ, maxScaledZ };
}

// Share of simulated A/A tests that would have been called a (false) winner.
function fractionAbove(values: Float64Array, threshold: number): number {
  let n = 0;
  for (const v of values) if (v > threshold) n++;
  return n / values.length;
}

// The proof behind AC-CALIB: run it with the naive rule (|z| > 1.96 at any weekly look, about 22%
// false winners) and with the boundary (about 5%). Same simulated data, different stopping rule.
export function simulateFalseWins(opts: {
  K: number;
  /** The goal's horizon. Omitted or null: every install counts at once. */
  horizonDays?: number | null;
  rule: { kind: "boundary"; c: number } | { kind: "naive" };
  sims: number;
  seed: number;
}): number {
  const { maxAbsZ, maxScaledZ } = simulateStats(opts.K, opts.horizonDays ?? 0, opts.sims, opts.seed);
  return opts.rule.kind === "naive"
    ? fractionAbove(maxAbsZ, NAIVE_THRESHOLD)
    : fractionAbove(maxScaledZ, opts.rule.c);
}

// calibrateC answers "how high must c be so only 5% of A/A tests ever cross?". It is a binary
// search: try the middle value, if too many tests cross raise c, otherwise lower it.
/**
 * Finds c such that the boundary's false-win rate is the target, by fixed-iteration bisection
 * (BISECTIONS = 40, no tolerance exit) on [1.5, 4] over CALIBRATION_SIMS (40,000) seeded sims
 * reused across all iterations (common random numbers, so the rate is monotone in c).
 * Deterministic per seed.
 */
export function calibrateC(K: number, horizonDays = 0, target = 0.05, seed = 1): number {
  const { maxScaledZ } = simulateStats(K, horizonDays, CALIBRATION_SIMS, seed);
  let lo = C_LOW;
  let hi = C_HIGH;
  for (let i = 0; i < BISECTIONS; i++) {
    const mid = (lo + hi) / 2;
    if (fractionAbove(maxScaledZ, mid) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Precomputed constants: C_TABLE[K][horizon in days], 0 = no horizon. From 2M simulated A/A tests each
 * (good to about +/-0.002). Any other K or horizon is calibrated on first use at 40k sims (+/-0.02).
 */
export const C_TABLE: Readonly<Record<number, Readonly<Record<number, number>>>> = {
  15: { 0: 2.11, 7: 2.12, 14: 2.131, 30: 2.165, 60: 2.25 },
};
