/**
 * LP pool and trigger-order math — a mirror of programs/tailguard/src/engine.rs
 * (traders_unrealized_pnl, lp_shares_for_deposit, lp_assets_for_shares, trigger_fires)
 * and instructions/lp.rs (pool_state, the withdrawal exposure check). Same rounding:
 * aggregate trader PnL rounds up (against LPs), shares and assets round down.
 */
import { BPS, PRICE_SCALE, divCeil, notional, pnl } from "./perp-math";

/** Virtual shares/assets (constants.rs LP_VIRTUAL). */
export const LP_VIRTUAL = 1_000_000n;
/** constants.rs MAX_TRIGGER_SLIPPAGE_BPS. */
export const MAX_TRIGGER_SLIPPAGE_BPS = 1_000;
export const TAKE_PROFIT = 0;
export const STOP_LOSS = 1;

export interface MarketPoolInputs {
  indexPrice: bigint;
  oiLong: bigint;
  oiShort: bigint;
  longEntrySum: bigint;
  shortEntrySum: bigint;
}

/** Traders' aggregate unrealized PnL at the index, USDC units, ceil. Positive = house owes traders. */
export function tradersUnrealizedPnl(m: MarketPoolInputs): bigint {
  const raw = m.oiLong * m.indexPrice - m.longEntrySum + (m.shortEntrySum - m.oiShort * m.indexPrice);
  return divCeil(raw, PRICE_SCALE);
}

export interface NavResult {
  /** vault − trader collateral − Σ traders' unrealized PnL (may be ≤ 0: the program then refuses). */
  nav: bigint;
  tradersUpnl: bigint;
  /** Σ notional(oi_long + oi_short) at index over markets with open interest. */
  totalOiNotional: bigint;
}

/** pool_state() in lp.rs. Markets without open interest contribute nothing. */
export function navOf(vaultAmount: bigint, totalTraderCollateral: bigint, markets: MarketPoolInputs[]): NavResult {
  let upnl = 0n;
  let oi = 0n;
  for (const m of markets) {
    if (m.oiLong === 0n && m.oiShort === 0n) continue;
    upnl += tradersUnrealizedPnl(m);
    oi += notional(m.oiLong + m.oiShort, m.indexPrice);
  }
  return { nav: vaultAmount - totalTraderCollateral - upnl, tradersUpnl: upnl, totalOiNotional: oi };
}

/** shares = floor(amount × (supply + 1e6) / (nav + 1e6)). */
export function lpSharesForDeposit(amount: bigint, nav: bigint, supply: bigint): bigint {
  return (amount * (supply + LP_VIRTUAL)) / (nav + LP_VIRTUAL);
}

/** assets = floor(shares × (nav + 1e6) / (supply + 1e6)). */
export function lpAssetsForShares(shares: bigint, nav: bigint, supply: bigint): bigint {
  return (shares * (nav + LP_VIRTUAL)) / (supply + LP_VIRTUAL);
}

/**
 * The withdrawal exposure check in lp_withdraw: house liquidity left after paying out
 * `amount` must still cover open interest at `max_oi_to_vault_bps`.
 */
export function withdrawKeepsExposure(args: {
  vaultAmount: bigint;
  totalTraderCollateral: bigint;
  amount: bigint;
  totalOiNotional: bigint;
  maxOiToVaultBps: number;
  /** Pool NAV; when below the cash house, the program counts NAV (traders' profits are owed). */
  nav?: bigint;
}): boolean {
  let houseAfter = args.vaultAmount - args.totalTraderCollateral;
  if (houseAfter < 0n) houseAfter = 0n;
  if (args.nav !== undefined && args.nav < houseAfter) houseAfter = args.nav < 0n ? 0n : args.nav;
  houseAfter -= args.amount;
  if (houseAfter < 0n) houseAfter = 0n;
  return args.totalOiNotional * BPS <= houseAfter * BigInt(args.maxOiToVaultBps);
}

/** Largest USDC payout that still passes the exposure check (before NAV / share limits). */
export function maxWithdrawableUsd(args: {
  vaultAmount: bigint;
  totalTraderCollateral: bigint;
  totalOiNotional: bigint;
  maxOiToVaultBps: number;
  nav?: bigint;
}): bigint {
  let house = args.vaultAmount - args.totalTraderCollateral;
  if (args.nav !== undefined && args.nav < house) house = args.nav;
  if (house <= 0n) return 0n;
  if (args.maxOiToVaultBps <= 0) return args.totalOiNotional === 0n ? house : 0n;
  const need = divCeil(args.totalOiNotional * BPS, BigInt(args.maxOiToVaultBps));
  return house > need ? house - need : 0n;
}

/**
 * execute_trigger_order's void rule: the order belongs to a position that no longer
 * exists when the position is flat, changed side, or was closed and reopened.
 */
export function triggerOrderVoid(order: { side: number; positionSeq: bigint }, position: { size: bigint; openSeq: bigint } | null): boolean {
  const size = position?.size ?? 0n;
  const side = size > 0n ? 1 : size < 0n ? -1 : 0;
  return side !== order.side || (position !== null && position.openSeq !== order.positionSeq);
}

/** engine::trigger_fires. side: 1 long, -1 short. */
export function triggerFires(kind: number, side: number, triggerPrice: bigint, index: bigint): boolean {
  const long = side > 0;
  if ((kind === TAKE_PROFIT && long) || (kind === STOP_LOSS && !long)) return index >= triggerPrice;
  if ((kind === TAKE_PROFIT && !long) || (kind === STOP_LOSS && long)) return index <= triggerPrice;
  return false;
}

/**
 * Client-side check before placing: a TP must be on the profitable side of the index and
 * an SL on the losing side, otherwise it would fire on the next crank.
 * Returns null when valid, or a sentence explaining why not.
 */
export function triggerDirectionError(kind: number, side: number, triggerPrice: bigint, index: bigint): string | null {
  if (triggerPrice <= 0n) return "Enter a price above zero.";
  const long = side > 0;
  const above = triggerPrice > index;
  const below = triggerPrice < index;
  if (kind === TAKE_PROFIT) {
    if (long && !above) return "A long's take-profit must be above the index price.";
    if (!long && !below) return "A short's take-profit must be below the index price.";
  } else {
    if (long && !below) return "A long's stop-loss must be below the index price.";
    if (!long && !above) return "A short's stop-loss must be above the index price.";
  }
  return null;
}

/** Estimated PnL of closing `size` (signed position size) at `exitPrice`, before fees and premium. */
export function pnlAt(size: bigint, entry: bigint, exitPrice: bigint): bigint {
  return pnl(size, entry, exitPrice);
}
