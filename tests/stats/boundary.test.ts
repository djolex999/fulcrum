import { describe, expect, it } from "vitest";
import { boundary, calibrateC, C_TABLE, simulateFalseWins } from "../../src/stats/boundary.js";
import { cFor } from "../../src/stats/verdict.js";

describe("boundary", () => {
  it("AC-CALIB AC-6 boundary false-win rate is about 5%", () => {
    const rate = simulateFalseWins({ K: 15, rule: { kind: "boundary", c: cFor(15, null) }, sims: 20_000, seed: 1 });
    expect(rate).toBeGreaterThan(0.05 - 0.015);
    expect(rate).toBeLessThan(0.05 + 0.015);
  });

  it("AC-CALIB AC-6 naive peeking false-win rate is at least 20%", () => {
    const rate = simulateFalseWins({ K: 15, rule: { kind: "naive" }, sims: 20_000, seed: 1 });
    expect(rate).toBeGreaterThanOrEqual(0.2);
  });

  it("is deterministic for a given seed", () => {
    const o = { K: 15, rule: { kind: "naive" } as const, sims: 2_000, seed: 7 };
    expect(simulateFalseWins(o)).toBe(simulateFalseWins(o));
  });

  it("boundary at week 9", () => {
    expect(Math.abs(boundary(2.1, 15, 9) - 2.711)).toBeLessThan(0.001);
  });

  it("boundary validates inputs", () => {
    expect(() => boundary(2.1, 15, 0)).toThrow();
    expect(() => boundary(2.1, 15, 16)).toThrow();
    expect(() => boundary(2.1, 15, 1.5)).toThrow();
    expect(() => boundary(2.1, 0, 1)).toThrow();
    expect(() => boundary(2.1, 2.5, 1)).toThrow();
    expect(boundary(2.1, 15, 15)).toBeCloseTo(2.1, 12);
  });

  // A horizon leaves the first looks empty and the later ones uneven, so one c for every goal gives more than 5%.
  it.each([null, 7, 14, 30, 60])("AC-CALIB false wins are 5% ± 0.5 points with a %s-day horizon", (h) => {
    const rate = simulateFalseWins({ K: 15, horizonDays: h, rule: { kind: "boundary", c: cFor(15, h) }, sims: 100_000, seed: 3 });
    expect(Math.abs(rate - 0.05)).toBeLessThan(0.005);
  });

  it("AC-CALIB the no-horizon constant is too low for a 60-day goal (about 7.5% false wins)", () => {
    const rate = simulateFalseWins({ K: 15, horizonDays: 60, rule: { kind: "boundary", c: cFor(15, null) }, sims: 100_000, seed: 3 });
    expect(rate).toBeGreaterThan(0.065);
  });

  it("calibrateC agrees with the precomputed table within its 40k-sim noise", () => {
    for (const [h, c] of Object.entries(C_TABLE[15] ?? {})) expect(Math.abs(calibrateC(15, Number(h)) - c)).toBeLessThan(0.03);
  });

  it("a K outside the table is calibrated for the horizon too", () => {
    expect(cFor(12, 60)).toBeGreaterThan(cFor(12, null) + 0.05);
  });

  it("a horizon longer than the whole plan falls back to the no-horizon constant (no look can be judged)", () => {
    expect(cFor(8, 60)).toBe(cFor(8, null));
  });
});
