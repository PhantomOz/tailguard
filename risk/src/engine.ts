/**
 * computeRisk: CoinGecko-derived inputs -> per-market risk parameters.
 *
 * Pure and deterministic: same inputs and `nowSec` give the same report. Every
 * intermediate value is kept in the report and explained in `explanation[]`
 * so the app can show the work. Spec: docs/DESIGN.md "Risk engine".
 */

import {
  AUTHORITY_MM_MULTIPLIER,
  BPS,
  DEPTH_WEIGHT_TARGET,
  EWMA_LAMBDA,
  FUNDING_SIGMA_FRACTION,
  HOURS_PER_YEAR,
  MARGIN_HORIZON_HOURS,
  MAX_FUNDING_PER_DAY,
  MAX_MM,
  MIN_FUNDING_PER_DAY,
  MIN_HOURLY_CANDLES,
  MIN_POOL_LIQ_USD,
  MIN_POOL_VOLUME_24H_USD,
  MIN_TOTAL_LIQ_USD,
  OI_DEPTH_FRACTION,
  OI_VOLUME_FRACTION,
  Z_995,
} from './constants.js';
import { fundingToE9, priceToE12, usdToE6 } from './fixed.js';
import {
  clamp,
  ewmaVolatility,
  fractionToBpsCeil,
  indexDepthToMove,
  logReturns,
  median,
  volumeWeightedMeanClose,
  weightedMeanAbsDeviation,
  weightedMedian,
} from './math.js';
import { riskScore } from './score.js';
import type { ExplanationRow, PoolSnapshot, RiskInputs, RiskReport } from './types.js';

/** A pool is usable for the index if it is deep enough, actually trades, and reports a sane price. */
export function isEligiblePool(p: PoolSnapshot): boolean {
  return (
    p.reserveUsd >= MIN_POOL_LIQ_USD &&
    p.volume24hUsd >= MIN_POOL_VOLUME_24H_USD &&
    Number.isFinite(p.priceUsd) &&
    p.priceUsd > 0
  );
}

/**
 * Maintenance margin (fraction) from hourly sigma:
 *   mm = clamp(Z_995 · σ_1h · sqrt(H) + liqFee, minMm, 50%)
 *   if mint/freeze authority is live: mm = min(1.5 · mm, 50%)
 * The authority multiplier is applied after the floor, so it always bites.
 */
export function maintenanceMargin(
  sigma1h: number,
  liqFeeBps: number,
  minMmBps: number,
  authorityLive: boolean,
): number {
  const base = clamp(Z_995 * sigma1h * Math.sqrt(MARGIN_HORIZON_HOURS) + liqFeeBps / BPS, minMmBps / BPS, MAX_MM);
  return authorityLive ? Math.min(base * AUTHORITY_MM_MULTIPLIER, MAX_MM) : base;
}

/**
 * Margins in bps, rounded UP (conservative):
 *   mmBps = ceil(mm · 1e4)
 *   imBps = min(max(2 · mmBps, ceil(1e4 / maxLeverage)), 1e4)
 *   effective leverage = floor(1e4 / imBps)
 */
export function marginBps(
  mm: number,
  maxLeverage: number,
): { mmBps: number; imBps: number; maxLeverage: number } {
  const mmBps = Math.min(fractionToBpsCeil(mm), BPS);
  const levFloorBps = Math.ceil(BPS / Math.max(1, maxLeverage));
  const imBps = Math.min(Math.max(2 * mmBps, levFloorBps), BPS);
  return { mmBps, imBps, maxLeverage: Math.floor(BPS / imBps) };
}

/** max funding per day = clamp(0.5 · σ_1h · sqrt(24), 0.1%, 5%). */
export function maxFundingPerDay(sigma1h: number): number {
  return clamp(FUNDING_SIGMA_FRACTION * sigma1h * Math.sqrt(24), MIN_FUNDING_PER_DAY, MAX_FUNDING_PER_DAY);
}

const usd = (x: number): string =>
  `$${(x >= 100 ? Math.floor(x) : x).toLocaleString('en-US', { maximumFractionDigits: x >= 100 ? 0 : 2 })}`;
const pct = (x: number, digits = 2): string => `${(x * 100).toFixed(digits)}%`;
const px = (x: number): string => (Number.isFinite(x) ? `$${x.toPrecision(6)}` : 'n/a');

export function computeRisk(inputs: RiskInputs, nowSec: number): RiskReport {
  const reasons: string[] = [];
  const { info } = inputs;

  // ---- Pools & weights ------------------------------------------------------
  const eligiblePools = inputs.pools.filter(isEligiblePool);
  const totalLiquidityUsd = eligiblePools.reduce((s, p) => s + p.reserveUsd, 0);
  const pools = inputs.pools.map((p) => {
    const eligible = isEligiblePool(p);
    return { ...p, eligible, weight: eligible && totalLiquidityUsd > 0 ? p.reserveUsd / totalLiquidityUsd : 0 };
  });
  // 24h volume over the pools that make up the index (ignores dust pools whose volume may be wash).
  const volume24hUsd = eligiblePools.reduce((s, p) => s + Math.max(0, p.volume24hUsd), 0);

  if (eligiblePools.length === 0) reasons.push(`no pool with liquidity >= ${usd(MIN_POOL_LIQ_USD)} that traded >= ${usd(MIN_POOL_VOLUME_24H_USD)} in 24h`);
  if (totalLiquidityUsd < MIN_TOTAL_LIQ_USD)
    reasons.push(`eligible liquidity ${usd(totalLiquidityUsd)} < listing minimum ${usd(MIN_TOTAL_LIQ_USD)}`);
  if (inputs.hourly.length < MIN_HOURLY_CANDLES)
    reasons.push(`only ${inputs.hourly.length} hourly candles (need >= ${MIN_HOURLY_CANDLES}) for a volatility estimate`);

  // ---- Prices ----------------------------------------------------------------
  // Spot: liquidity-weighted median of eligible pool prices. Display-only fallback
  // to all priced pools when none are eligible (the market stays paused anyway).
  const pricePools = eligiblePools.length > 0 ? eligiblePools : inputs.pools.filter((p) => p.priceUsd > 0);
  const spotRaw = weightedMedian(
    pricePools.map((p) => p.priceUsd),
    pricePools.map((p) => Math.max(p.reserveUsd, 0)),
  );
  const spot = Number.isFinite(spotRaw) ? spotRaw : 0;

  // Confidence: liquidity-weighted mean absolute deviation of pool prices from spot, in bps of spot.
  const mad = weightedMeanAbsDeviation(
    pricePools.map((p) => p.priceUsd),
    pricePools.map((p) => Math.max(p.reserveUsd, 0)),
    spot,
  );
  const confBps = spot > 0 ? Math.min(fractionToBpsCeil(mad / spot), BPS) : 0;

  // TWAP: volume-weighted mean of the last hour of 5m closes on the deepest pool.
  const twapRaw = volumeWeightedMeanClose(inputs.fiveMin);
  const twap = Number.isFinite(twapRaw) ? twapRaw : spot;
  const lastCandle = inputs.fiveMin[inputs.fiveMin.length - 1] ?? inputs.hourly[inputs.hourly.length - 1];
  const lastClose = lastCandle && lastCandle.c > 0 ? lastCandle.c : spot;

  // Index: median of three independent-ish estimates. One manipulated input cannot move it.
  const idxInputs = [spot, twap, lastClose].filter((x) => x > 0);
  const index = idxInputs.length > 0 ? median(idxInputs) : 0;
  if (!(index > 0)) reasons.push('no usable price');

  // ---- Volatility -------------------------------------------------------------
  const returns = logReturns(inputs.hourly.map((k) => k.c));
  const sigma1h = ewmaVolatility(returns, EWMA_LAMBDA);
  const sigmaAnnual = sigma1h * Math.sqrt(HOURS_PER_YEAR);

  // ---- Margin -----------------------------------------------------------------
  const authorityLive = info.mintAuthority !== null || info.freezeAuthority !== null;
  const mmRaw = Z_995 * sigma1h * Math.sqrt(MARGIN_HORIZON_HOURS) + inputs.liqFeeBps / BPS;
  const mm = maintenanceMargin(sigma1h, inputs.liqFeeBps, inputs.minMmBps, authorityLive);
  const { mmBps, imBps, maxLeverage } = marginBps(mm, inputs.maxLeverage);
  const mmFrac = mmBps / BPS; // use the rounded value so on-chain and off-chain agree

  // ---- Open interest ------------------------------------------------------------
  // Cost to move the pools holding >= 50% of index weight by the MM distance.
  const depthAtMmUsd = indexDepthToMove(eligiblePools, mmFrac, DEPTH_WEIGHT_TARGET);
  const oiByDepth = OI_DEPTH_FRACTION * depthAtMmUsd;
  const oiByVolume = OI_VOLUME_FRACTION * volume24hUsd;
  const uncappedOi = Math.floor(Math.min(oiByDepth, oiByVolume));
  // skew_scale = 2·maxOI/MM: a one-sided book at the cap pays MM/2 as premium.
  const skewScaleUsd = mmFrac > 0 ? Math.floor((2 * uncappedOi) / mmFrac) : 0;
  const eligible = reasons.length === 0;
  // Belt and braces: an ineligible market gets zero OI even if a keeper pushes it.
  const maxOiUsd = eligible ? uncappedOi : 0;

  // ---- Funding & score ------------------------------------------------------------
  const fundingCap = maxFundingPerDay(sigma1h);
  const score = riskScore(totalLiquidityUsd, info);

  const explanation: ExplanationRow[] = [
    {
      key: 'liquidity',
      label: 'Eligible liquidity',
      formula: `Σ reserve of pools with reserve >= ${usd(MIN_POOL_LIQ_USD)} and 24h volume >= ${usd(MIN_POOL_VOLUME_24H_USD)}`,
      value: `${eligiblePools.length}/${inputs.pools.length} pools, ${usd(totalLiquidityUsd)}`,
    },
    {
      key: 'spot',
      label: 'Spot',
      formula: 'liquidity-weighted median of pool prices',
      value: `${pricePools.map((p) => `${p.dex} ${px(p.priceUsd)}`).join(', ') || 'none'} → ${px(spot)}`,
    },
    {
      key: 'conf',
      label: 'Confidence',
      formula: 'Σ w·|p_i − spot| / Σ w / spot',
      value: `${px(mad)} / ${px(spot)} → ${confBps} bps`,
    },
    {
      key: 'twap',
      label: 'TWAP (60m)',
      formula: 'Σ close·volume / Σ volume over 12 × 5m candles',
      value: `${inputs.fiveMin.length} candles → ${px(twap)}`,
    },
    { key: 'lastClose', label: 'Last 5m close', formula: 'close of newest 5m candle', value: px(lastClose) },
    {
      key: 'index',
      label: 'Index price',
      formula: 'median(spot, twap, last close)',
      value: `median(${px(spot)}, ${px(twap)}, ${px(lastClose)}) = ${px(index)}`,
    },
    {
      key: 'sigma1h',
      label: 'Hourly volatility σ₁ₕ',
      formula: `EWMA(λ=${EWMA_LAMBDA}) of hourly log returns`,
      value: `${returns.length} returns → ${pct(sigma1h)} (annualised ${pct(sigmaAnnual, 0)})`,
    },
    {
      key: 'mm',
      label: 'Maintenance margin',
      formula: `clamp(${Z_995}·σ₁ₕ·√${MARGIN_HORIZON_HOURS} + liq fee, min MM, ${pct(MAX_MM, 0)})${authorityLive ? ` × ${AUTHORITY_MM_MULTIPLIER} (authority not renounced)` : ''}`,
      value: `${Z_995}·${pct(sigma1h)} + ${pct(inputs.liqFeeBps / BPS)} = ${pct(mmRaw)}; floor ${pct(inputs.minMmBps / BPS)}${authorityLive ? ` × ${AUTHORITY_MM_MULTIPLIER}` : ''} → ${mmBps} bps`,
    },
    {
      key: 'im',
      label: 'Initial margin',
      formula: 'max(2·MM, 1/max leverage), ≤ 100%',
      value: `max(${2 * mmBps}, ${Math.ceil(BPS / Math.max(1, inputs.maxLeverage))}) → ${imBps} bps`,
    },
    {
      key: 'maxLeverage',
      label: 'Max leverage',
      formula: 'floor(1 / IM)',
      value: `floor(10000 / ${imBps}) = ${maxLeverage}x (admin cap ${inputs.maxLeverage}x)`,
    },
    {
      key: 'depth',
      label: 'Cost to move index by MM',
      formula: 'Σ (reserve/2)·(√(1+MM) − 1) over deepest pools until ≥ 50% weight',
      value: `MM ${pct(mmFrac)} → ${usd(depthAtMmUsd)}`,
    },
    {
      key: 'maxOi',
      label: 'Max open interest (per side)',
      formula: `min(${OI_DEPTH_FRACTION}·depth, ${pct(OI_VOLUME_FRACTION, 0)} of 24h volume)`,
      value: `min(${usd(Math.floor(oiByDepth))}, ${usd(Math.floor(oiByVolume))}) → ${usd(maxOiUsd)}${eligible ? '' : ' (ineligible: 0)'}`,
    },
    {
      key: 'skewScale',
      label: 'Skew scale',
      formula: '2·max OI / MM',
      value: `2·${usd(uncappedOi)} / ${pct(mmFrac)} = ${usd(skewScaleUsd)}`,
    },
    {
      key: 'funding',
      label: 'Max funding / day',
      formula: `clamp(${FUNDING_SIGMA_FRACTION}·σ₁ₕ·√24, ${pct(MIN_FUNDING_PER_DAY, 1)}, ${pct(MAX_FUNDING_PER_DAY, 0)})`,
      value: `${FUNDING_SIGMA_FRACTION}·${pct(sigma1h)}·√24 → ${pct(fundingCap, 3)}`,
    },
    {
      key: 'riskScore',
      label: 'Risk score',
      formula: '35·liquidity + 25·top-10 concentration + 20·authorities + 20·(1 − gt_score/100)',
      value: `35·${score.liquidity.toFixed(2)} + 25·${score.concentration.toFixed(2)} + 20·${score.authorities.toFixed(2)} + 20·${score.gtScore.toFixed(2)} = ${score.score}`,
    },
  ];

  return {
    mint: inputs.mint,
    symbol: inputs.symbol,
    eligible,
    reasons,
    spot,
    twap,
    lastClose,
    index,
    confBps,
    sigma1h,
    sigmaAnnual,
    mmBps,
    imBps,
    maxLeverage,
    depthAtMmUsd,
    maxOiUsd,
    skewScaleUsd,
    maxFundingPerDay: fundingCap,
    riskScore: score.score,
    totalLiquidityUsd,
    volume24hUsd,
    pools,
    explanation,
    onchain: {
      indexPriceE12: index > 0 ? priceToE12(index) : 0n,
      confBps,
      mmBps,
      imBps,
      maxOiUsdE6: usdToE6(maxOiUsd),
      skewScaleUsdE6: usdToE6(skewScaleUsd),
      maxFundingPerDayE9: fundingToE9(fundingCap),
      riskScore: score.score,
    },
    computedAt: nowSec,
  };
}
