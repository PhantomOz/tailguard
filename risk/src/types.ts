/**
 * Public data types of the Tailguard risk engine.
 *
 * These are a cross-package contract: the keeper and the app import them.
 * Keep names and shapes stable.
 */

/** One DEX pool that trades the token, as reported by CoinGecko onchain. */
export interface PoolSnapshot {
  address: string;
  dex: string;
  name: string;
  /** Total pool TVL in USD (both sides). */
  reserveUsd: number;
  /** Price of OUR token (not the pool's other token) in USD. */
  priceUsd: number;
  volume24hUsd: number;
}

/** OHLCV candle. `t` is the candle open time in unix seconds. */
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** Token-level metadata used for the risk score and the authority multiplier. */
export interface TokenInfo {
  /** null when renounced (or unknown). Any non-null value means "not renounced". */
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** Percent (0-100) of supply held by the top 10 holders. */
  top10HolderPct: number | null;
  holders: number | null;
  /** GeckoTerminal trust score, 0-100 (higher = better). */
  gtScore: number | null;
}

/** Everything `computeRisk` needs. Produced by `CoinGeckoClient.fetchRiskInputs`. */
export interface RiskInputs {
  mint: string;
  symbol: string;
  pools: PoolSnapshot[];
  /** Hourly candles of the deepest eligible pool, ascending by time. */
  hourly: Candle[];
  /** 5-minute candles of the deepest eligible pool, ascending by time. */
  fiveMin: Candle[];
  info: TokenInfo;
  /** Liquidation fee in bps (exchange config). */
  liqFeeBps: number;
  /** Admin hard floor on maintenance margin, bps. */
  minMmBps: number;
  /** Admin hard cap on leverage (x). */
  maxLeverage: number;
}

/** One line of the "show the work" risk card. */
export interface ExplanationRow {
  key: string;
  label: string;
  /** Human-readable formula. */
  formula: string;
  /** Formula with the numbers plugged in, and the result. */
  value: string;
}

/** Fixed-point values exactly as `push_oracle` expects them (see DESIGN.md "Units"). */
export interface OnchainRiskParams {
  /** USD per whole token x 1e12. */
  indexPriceE12: bigint;
  confBps: number;
  mmBps: number;
  imBps: number;
  /** USD x 1e6 (USDC native units). */
  maxOiUsdE6: bigint;
  skewScaleUsdE6: bigint;
  /** Fraction per day x 1e9 (1e9 = 100%/day). */
  maxFundingPerDayE9: bigint;
  riskScore: number;
}

export interface RiskReport {
  mint: string;
  symbol: string;
  /** false => the market must stay paused; `reasons` says why. */
  eligible: boolean;
  reasons: string[];
  spot: number;
  twap: number;
  lastClose: number;
  index: number;
  confBps: number;
  sigma1h: number;
  sigmaAnnual: number;
  mmBps: number;
  imBps: number;
  /** Effective max leverage = floor(1 / IM). */
  maxLeverage: number;
  depthAtMmUsd: number;
  maxOiUsd: number;
  skewScaleUsd: number;
  /** Fraction per day (0.01 = 1%/day). */
  maxFundingPerDay: number;
  riskScore: number;
  totalLiquidityUsd: number;
  volume24hUsd: number;
  pools: (PoolSnapshot & { weight: number; eligible: boolean })[];
  explanation: ExplanationRow[];
  onchain: OnchainRiskParams;
  computedAt: number;
}
