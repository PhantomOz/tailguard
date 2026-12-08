/** Risk-engine constants. Values follow docs/DESIGN.md "Risk engine". */

/** A pool counts towards the index only if its TVL is at least this (USD). */
export const MIN_POOL_LIQ_USD = 25_000;
/**
 * ...and only if it traded at least this much in 24h (USD). GeckoTerminal keeps
 * reporting the last reserves and price of abandoned pools; with no trades those
 * prices go stale (live MEW pools with $7M TVL and zero volume quoted 10-28x the
 * real price). A pool nobody trades in is neither a price source nor depth.
 */
export const MIN_POOL_VOLUME_24H_USD = 1_000;
/** Listing gate: total eligible liquidity below this keeps the market paused (USD). */
export const MIN_TOTAL_LIQ_USD = 50_000;
/** Minimum number of hourly candles needed for a volatility estimate. */
export const MIN_HOURLY_CANDLES = 6;

/** RiskMetrics EWMA decay for hourly returns. */
export const EWMA_LAMBDA = 0.94;
/** One-sided 99.5% standard-normal quantile. */
export const Z_995 = 2.576;
/** Margin horizon in hours (the move MM must cover). */
export const MARGIN_HORIZON_HOURS = 1;
/** Maintenance-margin multiplier when mint or freeze authority is not renounced. */
export const AUTHORITY_MM_MULTIPLIER = 1.5;
/** Hard ceiling for maintenance margin (fraction). */
export const MAX_MM = 0.5;

/** Index weight that the manipulation-cost depth must cover (a weighted median moves at 50%). */
export const DEPTH_WEIGHT_TARGET = 0.5;
/** max OI <= this fraction of the cost to move the index by MM. */
export const OI_DEPTH_FRACTION = 0.5;
/** max OI <= this fraction of 24h volume. */
export const OI_VOLUME_FRACTION = 0.1;

/** Funding cap = clamp(FUNDING_SIGMA_FRACTION * sigma_1h * sqrt(24), min, max) per day. */
export const FUNDING_SIGMA_FRACTION = 0.5;
export const MIN_FUNDING_PER_DAY = 0.001;
export const MAX_FUNDING_PER_DAY = 0.05;

/** Hours per year, for annualising sigma_1h (crypto trades 24/7). */
export const HOURS_PER_YEAR = 24 * 365;

/** Fixed-point scales (DESIGN.md "Units and fixed point"). */
export const PRICE_DECIMALS = 12;
export const USD_DECIMALS = 6;
export const FUNDING_DECIMALS = 9;
export const BPS = 10_000;

/**
 * Risk-score weights (sum = 100). Each component is a 0..1 "riskiness" and the
 * score is the weighted sum, so 0 = safest, 100 = riskiest.
 */
export const RISK_WEIGHTS = {
  /** Thin liquidity: log-scaled between RISK_LIQ_LOW_USD (risk 1) and RISK_LIQ_HIGH_USD (risk 0). */
  liquidity: 35,
  /** Top-10 holder concentration. */
  concentration: 25,
  /** Mint / freeze authority not renounced. */
  authorities: 20,
  /** GeckoTerminal trust score (inverted). */
  gtScore: 20,
} as const;
export const RISK_LIQ_LOW_USD = 50_000;
export const RISK_LIQ_HIGH_USD = 10_000_000;
/** Risk used for a component whose input CoinGecko did not return. */
export const RISK_UNKNOWN = 0.5;
