import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_DATA_DIR, loadDataset } from "../../src/data/csv.js";
import { loadPlans } from "../../src/stats/plans.js";
import { userRevenue } from "../../src/stats/rpi.js";
import { cFor, lookEnd, planData } from "../../src/stats/verdict.js";

const K = 15;
const SHUFFLES = 4_000;

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The calibration tests check c with the simulator that produced it, so a wrong model of WHEN users start to count
// would pass them. Here the real user selection decides that: arms are shuffled inside the real test (so there is
// no true difference) and every crossing is a false win.
describe.skipIf(!existsSync(DEFAULT_DATA_DIR))("boundary on real data with shuffled arms", () => {
  it("AC-CALIB Onboarding false wins are about 5% at its own c, and clearly more at the no-horizon c", async () => {
    const data = await loadDataset();
    const plan = loadPlans().find((p) => p.title.startsWith("Onboarding"));
    if (!plan) throw new Error("no Onboarding plan");
    const pd = planData(plan, data);
    const all = pd.users.flat();
    const shareB = pd.users[1].length / all.length;

    // Values of the users who become eligible at each look. With a horizon a user's value is final from then on.
    const seen = new Set<string>();
    const entering: number[][] = [];
    for (let k = 1; k <= K; k++) {
      const eligible = userRevenue(all, data.txns, { cutoff: lookEnd(pd, k), horizonDays: plan.horizonDays });
      entering.push([...eligible].filter(([id]) => !seen.has(id)).map(([, value]) => value));
      for (const id of eligible.keys()) seen.add(id);
    }

    const rand = seeded(5);
    const maxScaled: number[] = [];
    for (let s = 0; s < SHUFFLES; s++) {
      let nA = 0, sumA = 0, sqA = 0, nB = 0, sumB = 0, sqB = 0, max = 0;
      entering.forEach((values, i) => {
        for (const x of values) {
          if (rand() < shareB) { nB++; sumB += x; sqB += x * x; } else { nA++; sumA += x; sqA += x * x; }
        }
        if (nA < 2 || nB < 2) return;
        const varA = (sqA - (sumA * sumA) / nA) / (nA - 1);
        const varB = (sqB - (sumB * sumB) / nB) / (nB - 1);
        const z = Math.abs(sumB / nB - sumA / nA) / Math.sqrt(varA / nA + varB / nB);
        max = Math.max(max, z * Math.sqrt((i + 1) / K));
      });
      maxScaled.push(max);
    }
    const falseWins = (c: number): number => maxScaled.filter((m) => m >= c).length / SHUFFLES;
    expect(Math.abs(falseWins(cFor(K, plan.horizonDays)) - 0.05)).toBeLessThan(0.01);
    expect(falseWins(cFor(K, null))).toBeGreaterThan(0.06);
  }, 30_000);
});
