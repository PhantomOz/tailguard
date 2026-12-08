export type {
  Candle,
  ExplanationRow,
  OnchainRiskParams,
  PoolSnapshot,
  RiskInputs,
  RiskReport,
  TokenInfo,
} from './types.js';
export * from './constants.js';
export {
  clamp,
  median,
  weightedMedian,
  weightedMeanAbsDeviation,
  volumeWeightedMeanClose,
  logReturns,
  ewmaVolatility,
  depthToMove,
  indexDepthToMove,
  fractionToBpsCeil,
} from './math.js';
export { toScaledBigInt, priceToE12, usdToE6, fundingToE9, type RoundingMode } from './fixed.js';
export { riskScore, liquidityRisk, type RiskScoreBreakdown } from './score.js';
export { computeRisk, isEligiblePool, maintenanceMargin, marginBps, maxFundingPerDay } from './engine.js';
export {
  CoinGeckoClient,
  CoinGeckoError,
  clientFromEnv,
  parsePools,
  parseOhlcv,
  parseTokenInfo,
  pickOhlcvPool,
  normalizeAuthority,
  NETWORK,
  PRO_BASE_URL,
  DEMO_BASE_URL,
  type CoinGeckoClientOptions,
} from './coingecko.js';
