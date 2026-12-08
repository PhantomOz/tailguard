import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  computeRisk,
  maintenanceMargin,
  marginBps,
  maxFundingPerDay,
  priceToE12,
  riskScore,
  type Candle,
  type PoolSnapshot,
  type RiskInputs,
} from '../src/index.js';
import { CFG, MINTS, NOW, loadInputs } from './helpers.js';

/** Hourly candles with alternating ±r log returns => EWMA sigma = r exactly. */
function candles(n: number, r: number, start = 1): Candle[] {
  let p = start;
  return Array.from({ length: n }, (_, i) => {
    if (i > 0) p *= Math.exp(i % 2 === 0 ? r : -r);
    return { t: NOW - (n - i) * 3600, o: p, h: p, l: p, c: p, v: 1000 };
  });
}

function pool(reserveUsd: number, priceUsd = 1, volume24hUsd = reserveUsd * 5, i = 0): PoolSnapshot {
  return { address: `P${i}`, dex: 'raydium', name: `pool ${i}`, reserveUsd, priceUsd, volume24hUsd };
}

function synthetic(over: Partial<RiskInputs> = {}): RiskInputs {
  return {
    mint: 'MINT',
    symbol: 'TEST',
    pools: [pool(2_000_000, 1, 10_000_000, 0), pool(1_000_000, 1.002, 5_000_000, 1)],
    hourly: candles(48, 0.01),
    fiveMin: candles(12, 0.001).map((k, i) => ({ ...k, t: NOW - (12 - i) * 300 })),
    info: { mintAuthority: null, freezeAuthority: null, top10HolderPct: 20, holders: 50_000, gtScore: 90 },
    liqFeeBps: 50,
    minMmBps: 300,
    maxLeverage: 10,
    ...over,
  };
}

describe('margin helpers', () => {
  it('MM = 2.576σ + fee, floored at min and capped at 50%', () => {
    expect(maintenanceMargin(0.02, 50, 300, false)).toBeCloseTo(2.576 * 0.02 + 0.005);
    expect(maintenanceMargin(0, 50, 300, false)).toBe(0.03);
    expect(maintenanceMargin(1, 50, 300, false)).toBe(0.5);
  });
  it('authority multiplier applies after the floor and re-clamps', () => {
    expect(maintenanceMargin(0, 50, 300, true)).toBeCloseTo(0.045);
    expect(maintenanceMargin(0.15, 50, 300, true)).toBe(0.5);
  });
  it('IM = max(2·MM, 1/maxLev), leverage = floor(1/IM)', () => {
    expect(marginBps(0.03, 10)).toEqual({ mmBps: 300, imBps: 1000, maxLeverage: 10 });
    expect(marginBps(0.02, 10)).toEqual({ mmBps: 200, imBps: 1000, maxLeverage: 10 });
    expect(marginBps(0.0563, 10)).toEqual({ mmBps: 563, imBps: 1126, maxLeverage: 8 });
    expect(marginBps(0.5, 10)).toEqual({ mmBps: 5000, imBps: 10000, maxLeverage: 1 });
    expect(marginBps(0.01, 3)).toEqual({ mmBps: 100, imBps: 3334, maxLeverage: 2 });
  });
  it('funding cap clamps to [0.1%, 5%]', () => {
    expect(maxFundingPerDay(0)).toBe(0.001);
    expect(maxFundingPerDay(1)).toBe(0.05);
    expect(maxFundingPerDay(0.01)).toBeCloseTo(0.5 * 0.01 * Math.sqrt(24));
  });
});

describe('computeRisk on synthetic inputs', () => {
  it('produces internally consistent outputs', () => {
    const r = computeRisk(synthetic(), NOW);
    expect(r.eligible).toBe(true);
    expect(r.reasons).toEqual([]);
    expect(r.spot).toBe(1); // 2M pool at $1 holds 2/3 of weight
    expect(r.sigma1h).toBeCloseTo(0.01, 10);
    expect(r.mmBps).toBe(Math.ceil((2.576 * 0.01 + 0.005) * 1e4)); // 308
    expect(r.imBps).toBe(Math.max(2 * r.mmBps, 1000));
    expect(r.maxLeverage).toBe(Math.floor(10_000 / r.imBps));
    expect(r.imBps * r.maxLeverage).toBeLessThanOrEqual(10_000);
    expect(r.maxOiUsd).toBeLessThanOrEqual(0.5 * r.depthAtMmUsd);
    expect(r.maxOiUsd).toBeLessThanOrEqual(0.1 * r.volume24hUsd);
    expect(r.skewScaleUsd).toBe(Math.floor((2 * r.maxOiUsd) / (r.mmBps / 1e4)));
    expect(r.confBps).toBe(Math.ceil(((1 / 3) * 0.002) * 1e4)); // 7
    expect(r.computedAt).toBe(NOW);
    expect(r.explanation.map((e) => e.key)).toContain('maxOi');
    expect(r.pools.reduce((s, p) => s + p.weight, 0)).toBeCloseTo(1);
  });
  it('on-chain params agree with the report', () => {
    const r = computeRisk(synthetic(), NOW);
    expect(r.onchain.mmBps).toBe(r.mmBps);
    expect(r.onchain.imBps).toBe(r.imBps);
    expect(r.onchain.maxOiUsdE6).toBe(BigInt(r.maxOiUsd) * 1_000_000n);
    expect(r.onchain.skewScaleUsdE6).toBe(BigInt(r.skewScaleUsd) * 1_000_000n);
    expect(r.onchain.indexPriceE12).toBe(priceToE12(r.index));
    expect(r.onchain.maxFundingPerDayE9).toBe(BigInt(Math.round(r.maxFundingPerDay * 1e9)));
    expect(r.onchain.riskScore).toBe(r.riskScore);
  });
  it('is deterministic', () => {
    expect(computeRisk(synthetic(), NOW)).toEqual(computeRisk(synthetic(), NOW));
  });
  it('index is the median of spot, twap and last close (one bad input cannot move it)', () => {
    const fiveMin = candles(12, 0).map((k) => ({ ...k, c: 1 }));
    fiveMin[11] = { ...fiveMin[11]!, c: 50, v: 0 }; // manipulated last print, zero volume
    const r = computeRisk(synthetic({ fiveMin }), NOW);
    expect(r.lastClose).toBe(50);
    expect(r.index).toBe(1);
  });
});

describe('monotonicity', () => {
  it('more liquidity => higher (or equal) max OI', () => {
    fc.assert(
      fc.property(fc.double({ min: 60_000, max: 5e7, noNaN: true }), fc.double({ min: 1.1, max: 10, noNaN: true }), (liq, k) => {
        const vol = 1e12; // volume not binding
        const a = computeRisk(synthetic({ pools: [pool(liq, 1, vol)] }), NOW);
        const b = computeRisk(synthetic({ pools: [pool(liq * k, 1, vol)] }), NOW);
        expect(b.maxOiUsd).toBeGreaterThanOrEqual(a.maxOiUsd);
        expect(b.depthAtMmUsd).toBeGreaterThan(a.depthAtMmUsd);
      }),
    );
  });
  it('more volatility => higher (or equal) MM and lower (or equal) leverage', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 0.2, noNaN: true }), fc.double({ min: 1.05, max: 5, noNaN: true }), (s, k) => {
        const a = computeRisk(synthetic({ hourly: candles(48, s) }), NOW);
        const b = computeRisk(synthetic({ hourly: candles(48, s * k + 1e-4) }), NOW);
        expect(b.mmBps).toBeGreaterThanOrEqual(a.mmBps);
        expect(b.maxLeverage).toBeLessThanOrEqual(a.maxLeverage);
        expect(b.maxFundingPerDay).toBeGreaterThanOrEqual(a.maxFundingPerDay);
      }),
    );
  });
  it('a live mint or freeze authority raises MM', () => {
    const base = synthetic();
    const clean = computeRisk(base, NOW);
    const mint = computeRisk({ ...base, info: { ...base.info, mintAuthority: 'yes' } }, NOW);
    const freeze = computeRisk({ ...base, info: { ...base.info, freezeAuthority: 'Auth111' } }, NOW);
    expect(mint.mmBps).toBeGreaterThan(clean.mmBps);
    expect(freeze.mmBps).toBeGreaterThan(clean.mmBps);
    expect(mint.mmBps).toBe(Math.ceil(clean.mmBps * 1.5));
    expect(mint.riskScore).toBeGreaterThan(clean.riskScore);
  });
});

describe('eligibility', () => {
  it('ineligible below $50k total eligible liquidity, with zero OI', () => {
    const r = computeRisk(synthetic({ pools: [pool(30_000, 1, 1e6)] }), NOW);
    expect(r.eligible).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/listing minimum/);
    expect(r.maxOiUsd).toBe(0);
    expect(r.onchain.maxOiUsdE6).toBe(0n);
  });
  it('ineligible with no pools at all, without NaN', () => {
    const r = computeRisk(synthetic({ pools: [], fiveMin: [], hourly: [] }), NOW);
    expect(r.eligible).toBe(false);
    expect(r.reasons.length).toBeGreaterThanOrEqual(3);
    for (const v of [r.spot, r.index, r.confBps, r.mmBps, r.maxOiUsd, r.skewScaleUsd]) expect(Number.isNaN(v)).toBe(false);
    expect(r.onchain.indexPriceE12).toBe(0n);
  });
  it('ineligible with fewer than 6 hourly candles', () => {
    const r = computeRisk(synthetic({ hourly: candles(5, 0.01) }), NOW);
    expect(r.eligible).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/hourly candles/);
  });
  it('dust pools (< $25k) get no weight', () => {
    const r = computeRisk(synthetic({ pools: [pool(2e6, 1, 1e7, 0), pool(10_000, 5, 1e6, 1)] }), NOW);
    expect(r.spot).toBe(1);
    expect(r.confBps).toBe(0);
    expect(r.pools[1]).toMatchObject({ eligible: false, weight: 0 });
    expect(r.totalLiquidityUsd).toBe(2e6);
  });
});

describe('riskScore', () => {
  it('safe token scores low, risky token scores high', () => {
    const safe = riskScore(20_000_000, { mintAuthority: null, freezeAuthority: null, top10HolderPct: 10, holders: 1e6, gtScore: 100 });
    const risky = riskScore(40_000, { mintAuthority: 'yes', freezeAuthority: 'yes', top10HolderPct: 90, holders: 100, gtScore: 5 });
    expect(safe.score).toBeLessThan(10);
    expect(risky.score).toBeGreaterThan(90);
  });
  it('unknown inputs count as medium risk', () => {
    const r = riskScore(1e6, { mintAuthority: null, freezeAuthority: null, top10HolderPct: null, holders: null, gtScore: null });
    expect(r.concentration).toBe(0.5);
    expect(r.gtScore).toBe(0.5);
  });
});

describe('fixtures end to end', () => {
  it('BONK-like token: eligible, deep, renounced', async () => {
    const r = computeRisk(await loadInputs('bonk'), NOW);
    expect(r.eligible).toBe(true);
    expect(r.mint).toBe(MINTS.bonk);
    expect(r.pools).toHaveLength(4);
    expect(r.pools.filter((p) => p.eligible)).toHaveLength(3); // dust pool dropped
    expect(r.spot).toBe(0.00001834);
    expect(r.index).toBeGreaterThan(0.000017);
    expect(r.index).toBeLessThan(0.000019);
    expect(r.confBps).toBeLessThan(20);
    expect(r.sigma1h).toBeGreaterThan(0.005);
    expect(r.sigma1h).toBeLessThan(0.03);
    expect(r.mmBps).toBeGreaterThanOrEqual(CFG.minMmBps);
    expect(r.maxLeverage).toBeLessThanOrEqual(CFG.maxLeverage);
    // ~$8M deepest pool => ~$80k to move it by MM => cap ~$40k per side
    expect(r.maxOiUsd).toBeGreaterThan(20_000);
    expect(r.maxOiUsd).toBe(Math.floor(0.5 * r.depthAtMmUsd));
    expect(r.riskScore).toBeLessThan(30);
  });
  it('thin new memecoin: eligible but tight limits and higher margin', async () => {
    const bonk = computeRisk(await loadInputs('bonk'), NOW);
    const r = computeRisk(await loadInputs('newmeme', { liqFeeBps: 50, minMmBps: 500, maxLeverage: 5 }), NOW);
    expect(r.eligible).toBe(true);
    expect(r.totalLiquidityUsd).toBeCloseTo(61_250.4);
    expect(r.mmBps).toBeGreaterThan(bonk.mmBps);
    expect(r.maxLeverage).toBeLessThanOrEqual(5);
    expect(r.maxOiUsd).toBeLessThan(5_000);
    expect(r.maxOiUsd).toBeGreaterThan(0);
    expect(r.riskScore).toBeGreaterThan(50);
    expect(r.explanation.find((e) => e.key === 'mm')?.formula).toMatch(/authority not renounced/);
  });
  it('tiny token: ineligible with reasons', async () => {
    const r = computeRisk(await loadInputs('tiny'), NOW);
    expect(r.eligible).toBe(false);
    expect(r.reasons.some((x) => /listing minimum/.test(x))).toBe(true);
    expect(r.reasons.some((x) => /hourly candles/.test(x))).toBe(true);
    expect(r.maxOiUsd).toBe(0);
  });
});

describe('dead pools', () => {
  // Live MEW data (2026-12): $7M of pools with zero 24h trades still reported 10-28x stale prices.
  it('a pool with no 24h volume is excluded from spot, confidence and depth', () => {
    const live = pool(5_000_000, 1, 130_000, 0);
    const dead = [pool(3_900_000, 28, 0, 1), pool(1_500_000, 12, 0, 2), pool(600_000, 14, 0, 3)];
    const withDead = computeRisk(synthetic({ pools: [live, ...dead] }), NOW);
    const clean = computeRisk(synthetic({ pools: [live] }), NOW);
    expect(withDead.spot).toBeCloseTo(1);
    expect(withDead.confBps).toBe(clean.confBps);
    expect(withDead.depthAtMmUsd).toBeCloseTo(clean.depthAtMmUsd);
    expect(withDead.pools.filter((p) => p.eligible).map((p) => p.address)).toEqual(['P0']);
  });
  it('a market whose only deep pools are dead is not listed', () => {
    const r = computeRisk(synthetic({ pools: [pool(3_000_000, 1, 0, 0), pool(30_000, 1, 50_000, 1)] }), NOW);
    expect(r.eligible).toBe(false);
    expect(r.maxOiUsd).toBe(0);
  });
});
