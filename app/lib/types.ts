import type { Candle, RiskReport } from "@tailguard/risk";

export type { Candle, ExplanationRow, PoolSnapshot } from "@tailguard/risk";

/** bigint fields become decimal strings over JSON. */
export type Jsonify<T> = T extends bigint
  ? string
  : T extends (infer U)[]
    ? Jsonify<U>[]
    : T extends object
      ? { [K in keyof T]: Jsonify<T[K]> }
      : T;

export type RiskReportJson = Jsonify<RiskReport>;

/** "live" = CoinGecko; "demo" = synthetic fixtures; "fallback" = live failed, serving fixtures. */
export type DataMode = "live" | "demo" | "fallback";

export interface MarketConfig {
  symbol: string;
  mint: string;
  maxLeverage: number;
  minMmBps: number;
}

export interface MarketDefaults {
  maxMoveBps: number;
  maxStalenessSecs: number;
  maxConfBps: number;
  liqFeeBps: number;
  takerFeeBps: number;
}

export interface MarketSummary {
  config: MarketConfig;
  report: RiskReportJson;
  change24h: number | null;
  /** Last 24 hourly closes for the sparkline. */
  spark: number[];
}

export interface MarketsResponse {
  mode: DataMode;
  error?: string;
  defaults: MarketDefaults;
  markets: MarketSummary[];
}

export interface RiskResponse {
  mode: DataMode;
  error?: string;
  config: MarketConfig;
  defaults: MarketDefaults;
  report: RiskReportJson;
  change24h: number | null;
}

export interface OhlcvResponse {
  mode: DataMode;
  error?: string;
  pool: { address: string; dex: string; name: string } | null;
  candles: Candle[];
}
