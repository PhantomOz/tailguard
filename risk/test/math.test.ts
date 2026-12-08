import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  depthToMove,
  ewmaVolatility,
  fractionToBpsCeil,
  indexDepthToMove,
  logReturns,
  median,
  volumeWeightedMeanClose,
  weightedMeanAbsDeviation,
  weightedMedian,
} from '../src/index.js';

describe('median', () => {
  it('handles odd, even, empty', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNaN();
  });
});

describe('weightedMedian', () => {
  it('returns the value where cumulative weight crosses half', () => {
    expect(weightedMedian([1, 2, 3], [1, 1, 1])).toBe(2);
    expect(weightedMedian([1, 2, 3], [10, 1, 1])).toBe(1);
    expect(weightedMedian([1, 2, 3], [1, 1, 10])).toBe(3);
  });
  it('ignores zero weights and is order independent', () => {
    expect(weightedMedian([100, 1, 2], [0, 1, 1])).toBe(1);
    expect(weightedMedian([3, 1, 2], [1, 10, 1])).toBe(1);
  });
  it('returns NaN with no positive weight', () => {
    expect(weightedMedian([1], [0])).toBeNaN();
  });
  it('a pool with < 50% of weight cannot move it outside the honest range', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.501, max: 2, noNaN: true }),
        fc.double({ min: 1e-6, max: 1e9, noNaN: true }),
        (honestW, attackPrice) => {
          // two honest pools at 1.0 holding a real majority (> 50.05%) against the attacker's 1.0; exactly 50% is a tie the lower median may give to either side
          const m = weightedMedian([1, 1, attackPrice], [honestW, honestW, 1]);
          expect(m).toBe(1);
        },
      ),
    );
  });
});

describe('weightedMeanAbsDeviation', () => {
  it('computes Σw|v-c|/Σw', () => {
    expect(weightedMeanAbsDeviation([1, 3], [1, 1], 2)).toBe(1);
    expect(weightedMeanAbsDeviation([1, 3], [3, 1], 1)).toBeCloseTo(0.5);
    expect(weightedMeanAbsDeviation([], [], 1)).toBe(0);
  });
});

describe('volumeWeightedMeanClose', () => {
  it('weights by volume', () => {
    expect(volumeWeightedMeanClose([{ c: 1, v: 1 }, { c: 2, v: 3 }])).toBeCloseTo(1.75);
  });
  it('falls back to simple mean when volume is 0', () => {
    expect(volumeWeightedMeanClose([{ c: 1, v: 0 }, { c: 2, v: 0 }])).toBe(1.5);
  });
  it('NaN when empty', () => {
    expect(volumeWeightedMeanClose([])).toBeNaN();
  });
});

describe('logReturns / ewmaVolatility', () => {
  it('log returns of a doubling series are ln 2', () => {
    const r = logReturns([1, 2, 4]);
    expect(r).toHaveLength(2);
    r.forEach((x) => expect(x).toBeCloseTo(Math.LN2));
  });
  it('constant returns of size r give sigma = |r|', () => {
    expect(ewmaVolatility(Array(50).fill(0.02), 0.94)).toBeCloseTo(0.02, 10);
    expect(ewmaVolatility(Array(50).fill(-0.03), 0.94)).toBeCloseTo(0.03, 10);
  });
  it('zero for flat price and empty input', () => {
    expect(ewmaVolatility(logReturns([5, 5, 5, 5]), 0.94)).toBe(0);
    expect(ewmaVolatility([], 0.94)).toBe(0);
  });
  it('weights recent returns more', () => {
    const calmThenWild = [...Array(40).fill(0.001), ...Array(5).fill(0.05)];
    const wildThenCalm = [...Array(5).fill(0.05), ...Array(40).fill(0.001)];
    expect(ewmaVolatility(calmThenWild, 0.94)).toBeGreaterThan(ewmaVolatility(wildThenCalm, 0.94));
  });
  it('scaling returns scales sigma linearly', () => {
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: -0.2, max: 0.2, noNaN: true }), { minLength: 1, maxLength: 60 }),
        fc.double({ min: 1.01, max: 10, noNaN: true }),
        (rs, k) => {
          const a = ewmaVolatility(rs, 0.94);
          const b = ewmaVolatility(rs.map((r) => r * k), 0.94);
          expect(b).toBeCloseTo(a * k, 9);
        },
      ),
    );
  });
  it('rejects a bad lambda', () => {
    expect(() => ewmaVolatility([0.1], 1)).toThrow();
  });
});

describe('depthToMove', () => {
  it('matches the constant-product closed form', () => {
    // $1M TVL => Q = $500k; +21% price needs Q·(1.1 - 1) = $50k
    expect(depthToMove(1_000_000, 0.21)).toBeCloseTo(50_000, 6);
  });
  it('is 0 for empty pools or no move', () => {
    expect(depthToMove(0, 0.1)).toBe(0);
    expect(depthToMove(1e6, 0)).toBe(0);
  });
  it('is increasing in liquidity and in move size', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 1e9, noNaN: true }),
        fc.double({ min: 0.001, max: 1, noNaN: true }),
        (r, m) => {
          expect(depthToMove(r * 2, m)).toBeGreaterThan(depthToMove(r, m));
          expect(depthToMove(r, m * 1.5)).toBeGreaterThan(depthToMove(r, m));
        },
      ),
    );
  });
});

describe('indexDepthToMove', () => {
  it('sums deepest pools until 50% of weight', () => {
    const pools = [{ reserveUsd: 1e6 }, { reserveUsd: 3e6 }, { reserveUsd: 1e6 }];
    // deepest (3M) is 60% of weight => only it counts
    expect(indexDepthToMove(pools, 0.21, 0.5)).toBeCloseTo(depthToMove(3e6, 0.21));
  });
  it('needs more pools when liquidity is spread', () => {
    const pools = [{ reserveUsd: 1e6 }, { reserveUsd: 1e6 }, { reserveUsd: 1e6 }];
    expect(indexDepthToMove(pools, 0.21, 0.5)).toBeCloseTo(2 * depthToMove(1e6, 0.21));
  });
  it('is 0 with no pools', () => {
    expect(indexDepthToMove([], 0.1, 0.5)).toBe(0);
  });
});

describe('fractionToBpsCeil', () => {
  it('rounds up but not on float noise', () => {
    expect(fractionToBpsCeil(0.03)).toBe(300);
    expect(fractionToBpsCeil(0.1 + 0.2)).toBe(3000);
    expect(fractionToBpsCeil(0.03001)).toBe(301);
  });
});
