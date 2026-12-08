/**
 * Risk score 0-100 (higher = riskier), shown on the market card and stored
 * on-chain as `risk_score: u8`. It is informational: it does not feed margin
 * or OI, which are derived from volatility and depth directly.
 *
 * score = Σ weight_k · risk_k, with each risk_k in [0, 1]:
 *   liquidity     (35) 1 at <= $50k, 0 at >= $10M, log-linear in between
 *   concentration (25) top-10 holder % / 100
 *   authorities   (20) 0.6 if mint authority live + 0.4 if freeze authority live
 *   gtScore       (20) 1 - gt_score / 100
 * Missing inputs count as RISK_UNKNOWN (0.5): unknown is not safe.
 */

import {
  RISK_LIQ_HIGH_USD,
  RISK_LIQ_LOW_USD,
  RISK_UNKNOWN,
  RISK_WEIGHTS,
} from './constants.js';
import { clamp } from './math.js';
import type { TokenInfo } from './types.js';

export interface RiskScoreBreakdown {
  liquidity: number;
  concentration: number;
  authorities: number;
  gtScore: number;
  score: number;
}

export function liquidityRisk(totalLiquidityUsd: number): number {
  if (!(totalLiquidityUsd > RISK_LIQ_LOW_USD)) return 1;
  const t = Math.log(totalLiquidityUsd / RISK_LIQ_LOW_USD) / Math.log(RISK_LIQ_HIGH_USD / RISK_LIQ_LOW_USD);
  return clamp(1 - t, 0, 1);
}

export function riskScore(totalLiquidityUsd: number, info: TokenInfo): RiskScoreBreakdown {
  const liquidity = liquidityRisk(totalLiquidityUsd);
  const concentration =
    info.top10HolderPct === null ? RISK_UNKNOWN : clamp(info.top10HolderPct / 100, 0, 1);
  const authorities = (info.mintAuthority !== null ? 0.6 : 0) + (info.freezeAuthority !== null ? 0.4 : 0);
  const gtScore = info.gtScore === null ? RISK_UNKNOWN : clamp(1 - info.gtScore / 100, 0, 1);
  const raw =
    RISK_WEIGHTS.liquidity * liquidity +
    RISK_WEIGHTS.concentration * concentration +
    RISK_WEIGHTS.authorities * authorities +
    RISK_WEIGHTS.gtScore * gtScore;
  return { liquidity, concentration, authorities, gtScore, score: clamp(Math.round(raw), 0, 100) };
}
