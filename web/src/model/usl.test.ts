import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { bestWholeTeam, curve, peakAgents, peakSpeedup, speedup } from './usl';

const usl = fc.record({ sigma: fc.double({ min: 0, max: 0.9, noNaN: true }), kappa: fc.double({ min: 0, max: 0.1, noNaN: true }) });

describe('the scaling law', () => {
  it('gives one agent a speedup of exactly one', () => {
    fc.assert(fc.property(usl, (params) => speedup(1, params) === 1));
  });

  it('is linear when nothing gets in the way', () => {
    for (const agents of [1, 2, 8, 64]) expect(speedup(agents, { sigma: 0, kappa: 0 })).toBe(agents);
  });

  it('never beats linear scaling', () => {
    fc.assert(
      fc.property(usl, fc.integer({ min: 1, max: 512 }), (params, agents) => {
        expect(speedup(agents, params)).toBeLessThanOrEqual(agents + 1e-9);
      }),
    );
  });

  it('approaches the ceiling 1 / sigma when there is no coupling', () => {
    expect(speedup(1e9, { sigma: 0.1, kappa: 0 })).toBeCloseTo(10, 4);
    expect(peakSpeedup({ sigma: 0.1, kappa: 0 })).toBeCloseTo(10, 12);
    expect(peakAgents({ sigma: 0.1, kappa: 0 })).toBe(Number.POSITIVE_INFINITY);
  });

  it('puts the peak at sqrt((1 - sigma) / kappa)', () => {
    expect(peakAgents({ sigma: 0.19, kappa: 0.01 })).toBeCloseTo(9, 12);
  });

  it('has no higher point than its peak', () => {
    fc.assert(
      fc.property(
        fc.record({ sigma: fc.double({ min: 0, max: 0.9, noNaN: true }), kappa: fc.double({ min: 1e-5, max: 0.1, noNaN: true }) }),
        fc.double({ min: 1, max: 2000, noNaN: true }),
        (params, agents) => {
          expect(speedup(agents, params)).toBeLessThanOrEqual(peakSpeedup(params) + 1e-9);
        },
      ),
    );
  });

  it('gets slower past the peak', () => {
    const params = { sigma: 0.05, kappa: 0.002 };
    const peak = peakAgents(params);
    expect(speedup(peak * 2, params)).toBeLessThan(speedup(peak, params));
    expect(speedup(peak * 4, params)).toBeLessThan(speedup(peak * 2, params));
  });

  it('finds the best whole team inside the limit', () => {
    fc.assert(
      fc.property(usl, fc.integer({ min: 1, max: 128 }), (params, limit) => {
        const best = bestWholeTeam(params, limit);
        expect(best.agents).toBeGreaterThanOrEqual(1);
        expect(best.agents).toBeLessThanOrEqual(limit);
        for (let agents = 1; agents <= limit; agents += 1) expect(speedup(agents, params)).toBeLessThanOrEqual(best.speedup + 1e-9);
      }),
    );
  });

  it('samples the curve at every whole number of agents', () => {
    const points = curve({ sigma: 0.1, kappa: 0.001 }, 5);
    expect(points.map((point) => point.x)).toEqual([1, 2, 3, 4, 5]);
    expect(points[0]?.y).toBe(1);
  });
});
