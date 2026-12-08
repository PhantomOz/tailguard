import type { MarketView } from "./market-state";
import type { PositionAccount } from "./program";
import {
  BPS,
  abs,
  fundingOwed,
  initialMargin,
  liquidationPrice,
  maintenanceMargin,
  notional,
  pnl,
  projectedCumFunding,
} from "./perp-math";

export interface PositionMetrics {
  size: bigint;
  notional: bigint;
  unrealizedPnl: bigint;
  /** Funding not yet settled into collateral (positive = you owe). */
  pendingFunding: bigint;
  equity: bigint;
  mm: bigint;
  im: bigint;
  liqPrice: bigint | null;
  /** MM / equity in bps; ≥ 10_000 means liquidatable. */
  marginRatioBps: number | null;
  leverage: number | null;
  /** Collateral you can withdraw now (on-chain rule: equity_after ≥ IM when open). */
  withdrawable: bigint;
  liquidatable: boolean;
}

export function positionMetrics(p: PositionAccount, m: MarketView, nowSec: number): PositionMetrics {
  const cum = projectedCumFunding(m.cumFunding, m.lastFundingTs, m.fundingRatePerDayE9, m.indexPrice, nowSec);
  const pending = p.size === 0n ? 0n : fundingOwed(p.size, cum, p.cumFundingSnapshot);
  const upnl = pnl(p.size, p.entryPrice, m.indexPrice);
  const eq = p.collateral - pending + upnl;
  const mm = maintenanceMargin(p.size, m.indexPrice, m.mmBps);
  const im = initialMargin(p.size, m.indexPrice, m.imBps);
  const n = notional(p.size, m.indexPrice);
  const settledColl = p.collateral - pending < 0n ? 0n : p.collateral - pending;
  let withdrawable: bigint;
  if (p.size === 0n) withdrawable = settledColl;
  else {
    const room = eq - im;
    withdrawable = room <= 0n ? 0n : room < settledColl ? room : settledColl;
  }
  return {
    size: p.size,
    notional: n,
    unrealizedPnl: upnl,
    pendingFunding: pending,
    equity: eq,
    mm,
    im,
    liqPrice: liquidationPrice(p.size, p.entryPrice, p.collateral, pending, m.mmBps),
    marginRatioBps: p.size === 0n ? null : eq <= 0n ? 99_999 : Number((mm * BPS) / eq),
    leverage: p.size === 0n || eq <= 0n ? null : Number(n) / Number(eq),
    withdrawable,
    liquidatable: p.size !== 0n && eq < mm,
  };
}

export interface TradingState {
  /** Can the market take any trade right now? */
  open: boolean;
  /** Only size-reducing trades are allowed. */
  reduceOnly: boolean;
  oracleAgeSec: number;
  stale: boolean;
  reasons: string[];
}

export function tradingState(m: MarketView, nowSec: number): TradingState {
  const reasons: string[] = [];
  const oracleAgeSec = m.lastOracleTs > 0 ? Math.max(0, nowSec - m.lastOracleTs) : Infinity;
  const stale = oracleAgeSec > m.maxStalenessSecs;
  let open = true;
  let reduceOnly = false;
  if (m.paused) {
    open = false;
    reasons.push("Market is paused until the keeper's first valid oracle update.");
  }
  if (stale) {
    open = false;
    reasons.push(
      Number.isFinite(oracleAgeSec)
        ? `Oracle is stale: last update ${oracleAgeSec}s ago, limit is ${m.maxStalenessSecs}s. Trading resumes with the next keeper push.`
        : "No oracle update yet.",
    );
  }
  if (m.confBps > m.maxConfBps) {
    reduceOnly = true;
    reasons.push(
      `Pool prices disagree by ${(m.confBps / 100).toFixed(2)}%, above the ${(m.maxConfBps / 100).toFixed(2)}% limit. Only reducing trades are allowed.`,
    );
  }
  if (m.maxOiUsd === 0n) {
    reduceOnly = true;
    reasons.push("Open-interest cap is 0 (market not eligible). Only reducing trades are allowed.");
  }
  return { open, reduceOnly, oracleAgeSec, stale, reasons };
}

export const absBig = abs;
