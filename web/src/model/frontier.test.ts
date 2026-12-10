import { describe, expect, it } from 'vitest';

import { type FrontierCurve, isFits, isSummary, overOneAgent, rankHeldOut } from './frontier';

const curve: FrontierCurve = {
  curve: 'numpy/opus',
  task: 'numpy',
  model: 'A model',
  agents: [1, 8, 16, 32],
  speedup: [4, 16, 18, 20],
  laws: { usl: { single: 4, sigma: 0.12, kappa: 0.0014 } },
};

describe('frontier readers', () => {
  it('accepts the fits file by its schema and rejects a curve with uneven columns', () => {
    expect(isFits({ schema: 'dibs-model/frontier-fits/v1', curves: [curve] })).toBe(true);
    expect(isFits({ schema: 'dibs-model/frontier-fits/v1', curves: [{ ...curve, speedup: [1, 2] }] })).toBe(false);
    expect(isFits({ schema: 'something-else', curves: [curve] })).toBe(false);
    expect(isSummary({ schema: 'dibs-model/summary/v1' })).toBe(true);
    expect(isSummary([])).toBe(false);
  });

  it('divides by the one-agent point, and gives up without one', () => {
    expect(overOneAgent(curve)).toEqual([
      { agents: 1, speedup: 1 },
      { agents: 8, speedup: 4 },
      { agents: 16, speedup: 4.5 },
      { agents: 32, speedup: 5 },
    ]);
    expect(overOneAgent({ ...curve, agents: [2, 8, 16, 32] })).toBeNull();
  });

  it('ranks held-out predictors by log error and names them', () => {
    const ranked = rankHeldOut({
      usl: { rmse_log: 0.155, median_abs_pct: 6, worst_abs_pct: 38 },
      carry_forward: { rmse_log: 0.133, median_abs_pct: 4.7, worst_abs_pct: 66 },
      amdahl: { rmse_log: 0.176, median_abs_pct: 4, worst_abs_pct: 85 },
    });
    expect(ranked.map((row) => row.id)).toEqual(['carry_forward', 'usl', 'amdahl']);
    expect(ranked[0]?.name).toBe('Repeat the 16-agent value');
  });
});
