/**
 * Pure numeric helpers used by the risk engine. No I/O, no clock.
 */

import { BPS } from './constants.js';

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/** Plain median. Returns NaN for an empty list. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Weighted median: the smallest value v such that the total weight of values
 * <= v is at least half the total weight. This is what an attacker must move
 * to move the index: they have to shift pools holding >= 50% of the weight.
 *
 * Zero / negative / non-finite weights are ignored. Returns NaN when no
 * positive weight remains.
 */
export function weightedMedian(values: readonly number[], weights: readonly number[]): number {
  if (values.length !== weights.length) throw new Error('weightedMedian: length mismatch');
  const pts = values
    .map((v, i) => ({ v, w: weights[i]! }))
    .filter((p) => Number.isFinite(p.v) && Number.isFinite(p.w) && p.w > 0)
    .sort((a, b) => a.v - b.v);
  const total = pts.reduce((s, p) => s + p.w, 0);
  if (total <= 0) return Number.NaN;
  let cum = 0;
  for (const p of pts) {
    cum += p.w;
    if (cum >= total / 2) return p.v;
  }
  return pts[pts.length - 1]!.v; // unreachable except for float rounding
}

/**
 * Weighted mean absolute deviation of `values` around `center`:
 *   Σ w_i |v_i - center| / Σ w_i
 * Used as the pool-dispersion confidence interval.
 */
export function weightedMeanAbsDeviation(
  values: readonly number[],
  weights: readonly number[],
  center: number,
): number {
  if (values.length !== weights.length) throw new Error('weightedMeanAbsDeviation: length mismatch');
  let num = 0;
  let den = 0;
  values.forEach((v, i) => {
    const w = weights[i]!;
    if (w > 0 && Number.isFinite(v)) {
      num += w * Math.abs(v - center);
      den += w;
    }
  });
  return den > 0 ? num / den : 0;
}

/**
 * Volume-weighted mean of candle closes. Falls back to the simple mean when
 * total volume is zero (CoinGecko reports 0 volume for empty 5m buckets).
 * Returns NaN for no candles.
 */
export function volumeWeightedMeanClose(candles: readonly { c: number; v: number }[]): number {
  const valid = candles.filter((k) => Number.isFinite(k.c) && k.c > 0);
  if (valid.length === 0) return Number.NaN;
  const vol = valid.reduce((s, k) => s + Math.max(0, k.v), 0);
  if (vol > 0) return valid.reduce((s, k) => s + k.c * Math.max(0, k.v), 0) / vol;
  return valid.reduce((s, k) => s + k.c, 0) / valid.length;
}

/** Log returns ln(p_t / p_{t-1}) of a price series; non-positive prices are skipped. */
export function logReturns(prices: readonly number[]): number[] {
  const p = prices.filter((x) => Number.isFinite(x) && x > 0);
  const out: number[] = [];
  for (let i = 1; i < p.length; i++) out.push(Math.log(p[i]! / p[i - 1]!));
  return out;
}

/**
 * RiskMetrics EWMA volatility of a return series (per-period sigma):
 *
 *   σ²_0 = mean(r²)                       (seed: unconditional variance of the window)
 *   σ²_t = λ σ²_{t-1} + (1 - λ) r_t²      for each return, oldest -> newest
 *
 * Seeding with the window's mean square (instead of r_0²) keeps one outlier at
 * the start of the window from dominating. Mean is assumed zero, as is
 * standard for short-horizon returns. Returns 0 for an empty series.
 */
export function ewmaVolatility(returns: readonly number[], lambda: number): number {
  if (!(lambda > 0 && lambda < 1)) throw new Error('ewmaVolatility: lambda must be in (0,1)');
  if (returns.length === 0) return 0;
  let variance = returns.reduce((s, r) => s + r * r, 0) / returns.length;
  for (const r of returns) variance = lambda * variance + (1 - lambda) * r * r;
  return Math.sqrt(variance);
}

/**
 * USD needed to push a constant-product pool's price UP by fraction `m`.
 *
 * Model the pool as x·y = k with quote reserve Q = reserveUsd / 2 (TVL split
 * evenly at the marginal price). Price p = Q/x ∝ Q², so raising p by (1+m)
 * requires Q' = Q·sqrt(1+m), i.e. the attacker deposits
 *
 *   ΔQ = Q · (sqrt(1 + m) - 1).
 *
 * Concentrated-liquidity pools are cheaper to move inside a tight range, so
 * this is an upper bound on cost per pool; we compensate by taking only half
 * of it (OI_DEPTH_FRACTION) when sizing open interest.
 */
export function depthToMove(reserveUsd: number, m: number): number {
  if (!(reserveUsd > 0) || !(m > 0)) return 0;
  return (reserveUsd / 2) * (Math.sqrt(1 + m) - 1);
}

/**
 * Cost to move the liquidity-weighted median by `m`: walk pools from deepest
 * to shallowest, summing depthToMove, until the pools moved carry at least
 * `weightTarget` of the total index weight.
 */
export function indexDepthToMove(
  pools: readonly { reserveUsd: number }[],
  m: number,
  weightTarget: number,
): number {
  const total = pools.reduce((s, p) => s + Math.max(0, p.reserveUsd), 0);
  if (total <= 0) return 0;
  const sorted = [...pools].sort((a, b) => b.reserveUsd - a.reserveUsd);
  let cumWeight = 0;
  let cost = 0;
  for (const p of sorted) {
    if (cumWeight >= weightTarget) break;
    cost += depthToMove(p.reserveUsd, m);
    cumWeight += p.reserveUsd / total;
  }
  return cost;
}

/**
 * Fraction -> bps, rounded UP. A tiny epsilon absorbs float noise so that
 * exactly 0.03 gives 300, not 301.
 */
export function fractionToBpsCeil(f: number): number {
  const bps = Math.ceil(f * BPS - 1e-9);
  return bps === 0 ? 0 : bps; // normalise -0
}
