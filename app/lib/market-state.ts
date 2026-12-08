/**
 * Joins the three sources a market view needs: config (hard limits), the risk engine's
 * current report, and the on-chain Market account. When the program isn't deployed yet
 * (or the market isn't created) we synthesize an on-chain-shaped view from the report so
 * the UI is still legible; `source` says which one you're looking at.
 */
import { PublicKey } from "@solana/web3.js";
import type { MarketState } from "./program";
import { fundingRate, priceToE12 } from "./perp-math";
import type { MarketConfig, MarketDefaults, RiskReportJson } from "./types";

export type MarketSource = "chain" | "preview";

export interface MarketView extends MarketState {
  source: MarketSource;
}

function hashFrac(s: string, salt: number): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10_000) / 10_000;
}

export function previewMarket(
  cfg: MarketConfig,
  defaults: MarketDefaults,
  report: RiskReportJson,
): MarketView {
  const o = report.onchain;
  const index = BigInt(o.indexPriceE12);
  const maxOi = BigInt(o.maxOiUsdE6);
  const skewScale = BigInt(o.skewScaleUsdE6);
  const maxFunding = BigInt(o.maxFundingPerDayE9);
  // Illustrative open interest so the bars aren't empty in preview mode.
  const oiFrac = (salt: number) => BigInt(Math.round((0.15 + 0.5 * hashFrac(cfg.symbol, salt)) * 1e4));
  const toBase = (usdE6: bigint) => (index > 0n ? (usdE6 * 1_000_000_000_000n) / index : 0n);
  const oiLong = toBase((maxOi * oiFrac(1)) / 10_000n);
  const oiShort = toBase((maxOi * oiFrac(2)) / 10_000n);
  return {
    source: "preview",
    address: PublicKey.default,
    baseMint: new PublicKey(cfg.mint),
    symbol: cfg.symbol,
    minMmBps: cfg.minMmBps,
    maxLeverage: cfg.maxLeverage,
    maxMoveBps: defaults.maxMoveBps,
    maxStalenessSecs: defaults.maxStalenessSecs,
    maxConfBps: defaults.maxConfBps,
    indexPrice: index > 0n ? index : priceToE12(report.index),
    confBps: o.confBps,
    lastOracleTs: report.computedAt,
    mmBps: o.mmBps,
    imBps: o.imBps,
    maxOiUsd: maxOi,
    skewScaleUsd: skewScale,
    maxFundingPerDayE9: maxFunding,
    riskScore: o.riskScore,
    oiLong,
    oiShort,
    cumFunding: 0n,
    lastFundingTs: report.computedAt,
    fundingRatePerDayE9: fundingRate(oiLong - oiShort, index, skewScale, maxFunding),
    circuitBreakerHits: 0,
    paused: !report.eligible,
    longEntrySum: 0n,
    shortEntrySum: 0n,
    cumVolumeUsd: 0n,
    cumFeesUsd: 0n,
    tradeCount: 0,
  };
}

export function marketView(
  cfg: MarketConfig,
  defaults: MarketDefaults,
  report: RiskReportJson,
  chain: MarketState | undefined,
): MarketView {
  return chain ? { ...chain, source: "chain" } : previewMarket(cfg, defaults, report);
}

/** Effective max leverage on-chain: min(admin cap, floor(1/IM)). */
export function effectiveMaxLeverage(m: Pick<MarketState, "imBps" | "maxLeverage">): number {
  if (m.imBps <= 0) return m.maxLeverage;
  return Math.max(1, Math.min(m.maxLeverage, Math.floor(10_000 / m.imBps)));
}
