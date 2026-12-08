/**
 * Fixed-point perp math — a line-for-line mirror of programs/tailguard/src/math.rs and
 * engine.rs (execute_trade). Keep rounding identical: Rust `/` on i128 truncates toward
 * zero (bigint `/` does too); div_floor / div_ceil / u128::div_ceil are reproduced below.
 *
 * Units
 *   price            USD per whole token x PRICE_SCALE (1e12)
 *   size             whole tokens x BASE_SCALE (1e6), signed (long > 0)
 *   collateral / USD USDC native units (1e6)
 *   bps              1e4 = 100%
 *   rates, premium   RATE_SCALE (1e9 = 100%; funding is per day)
 *   cum funding      USD per whole token x FUNDING_INDEX_SCALE (1e21)
 */

export const PRICE_SCALE = 1_000_000_000_000n;
export const BASE_SCALE = 1_000_000n;
export const USDC_SCALE = 1_000_000n;
export const RATE_SCALE = 1_000_000_000n;
export const FUNDING_INDEX_SCALE = 1_000_000_000_000_000_000_000n;
export const BPS = 10_000n;
export const SECONDS_PER_DAY = 86_400n;
/** Premium cap: ±5% in RATE_SCALE. */
export const MAX_PREMIUM = 50_000_000n;

export const abs = (x: bigint): bigint => (x < 0n ? -x : x);
export const clamp = (x: bigint, lo: bigint, hi: bigint): bigint => (x < lo ? lo : x > hi ? hi : x);
export const sign = (x: bigint): bigint => (x > 0n ? 1n : x < 0n ? -1n : 0n);

export function divFloor(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

export function divCeil(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n === b < 0n ? q + 1n : q;
}

/** |size| * price / 1e12 → USDC units (floor). */
export function notional(size: bigint, price: bigint): bigint {
  return (abs(size) * price) / PRICE_SCALE;
}

/** Signed USD value, floored. */
export function signedValue(size: bigint, price: bigint): bigint {
  return divFloor(size * price, PRICE_SCALE);
}

/** pnl = floor(size * (exit - entry) / 1e12) — rounds against the trader. */
export function pnl(size: bigint, entry: bigint, exit: bigint): bigint {
  return divFloor(size * (exit - entry), PRICE_SCALE);
}

/** ceil(|size| * price * bps / (1e12 * 1e4)) — margins round up. */
export function marginRequired(size: bigint, price: bigint, bps: bigint | number): bigint {
  return divCeil(abs(size) * price * BigInt(bps), PRICE_SCALE * BPS);
}

/** premium = clamp(trunc(trunc(skew*price/1e12) * 1e9 / skew_scale), ±5e7). */
export function premium(skew: bigint, price: bigint, skewScaleUsd: bigint): bigint {
  if (skewScaleUsd === 0n) return 0n;
  const skewUsd = (skew * price) / PRICE_SCALE;
  return clamp((skewUsd * RATE_SCALE) / skewScaleUsd, -MAX_PREMIUM, MAX_PREMIUM);
}

/** index * (1 + avg(premium before, after)); buys round up, sells down. */
export function fillPrice(
  index: bigint,
  skewBefore: bigint,
  skewAfter: bigint,
  skewScaleUsd: bigint,
  isBuy: boolean,
): bigint {
  const avg = (premium(skewBefore, index, skewScaleUsd) + premium(skewAfter, index, skewScaleUsd)) / 2n;
  const num = index * (RATE_SCALE + avg);
  return isBuy ? divCeil(num, RATE_SCALE) : divFloor(num, RATE_SCALE);
}

/** fee = ceil(ceil(|delta| * fill / 1e12) * fee_bps / 1e4). */
export function takerFee(sizeDelta: bigint, fill: bigint, feeBps: bigint | number): bigint {
  const tradedNotional = divCeil(abs(sizeDelta) * fill, PRICE_SCALE);
  return divCeil(tradedNotional * BigInt(feeBps), BPS);
}

/** rate/day = clamp(skew_usd/skew_scale, ±1) * max_funding_per_day (RATE_SCALE). */
export function fundingRate(skew: bigint, price: bigint, skewScaleUsd: bigint, maxFundingPerDay: bigint): bigint {
  if (skewScaleUsd === 0n) return 0n;
  const skewUsd = (skew * price) / PRICE_SCALE;
  const ratio = clamp((skewUsd * RATE_SCALE) / skewScaleUsd, -RATE_SCALE, RATE_SCALE);
  return (ratio * maxFundingPerDay) / RATE_SCALE;
}

/** Δcum = trunc(rate * dt * price / 86400), in FUNDING_INDEX_SCALE. */
export function fundingIndexDelta(ratePerDay: bigint, dtSecs: bigint, price: bigint): bigint {
  return (ratePerDay * dtSecs * price) / SECONDS_PER_DAY;
}

/** Cum funding projected to `nowSec` (what the program will see when it next accrues). */
export function projectedCumFunding(
  cumFunding: bigint,
  lastFundingTs: number,
  ratePerDay: bigint,
  index: bigint,
  nowSec: number,
): bigint {
  if (lastFundingTs === 0) return cumFunding;
  const dt = BigInt(Math.max(0, Math.floor(nowSec - lastFundingTs)));
  return dt > 0n ? cumFunding + fundingIndexDelta(ratePerDay, dt, index) : cumFunding;
}

/** owed = ceil(size * (cum_now - snapshot) / 1e21); positive = trader pays. */
export function fundingOwed(size: bigint, cumNow: bigint, snapshot: bigint): bigint {
  return divCeil(size * (cumNow - snapshot), FUNDING_INDEX_SCALE);
}

/** On-chain equity (after funding is settled into collateral): collateral + pnl at index. */
export function equity(collateral: bigint, size: bigint, entry: bigint, index: bigint, pendingFunding = 0n): bigint {
  return collateral + pnl(size, entry, index) - pendingFunding;
}

export const maintenanceMargin = (size: bigint, index: bigint, mmBps: bigint | number) =>
  marginRequired(size, index, mmBps);
export const initialMargin = (size: bigint, index: bigint, imBps: bigint | number) =>
  marginRequired(size, index, imBps);

/**
 * Index price at which equity == MM, holding (collateral - pending funding) fixed.
 *   long : P = (s*E - net*1e12) * 1e4 / (s * (1e4 - mm))
 *   short: P = (a*E + net*1e12) * 1e4 / (a * (1e4 + mm)),  a = |s|
 * null when flat; 0 when a long can't be liquidated.
 */
export function liquidationPrice(
  size: bigint,
  entry: bigint,
  collateral: bigint,
  pendingFunding: bigint,
  mmBps: bigint | number,
): bigint | null {
  if (size === 0n) return null;
  const mm = BigInt(mmBps);
  const net = collateral - pendingFunding;
  if (size > 0n) {
    const den = size * (BPS - mm);
    if (den <= 0n) return null;
    const p = ((size * entry - net * PRICE_SCALE) * BPS) / den;
    return p < 0n ? 0n : p;
  }
  const a = -size;
  const p = ((a * entry + net * PRICE_SCALE) * BPS) / (a * (BPS + mm));
  return p < 0n ? 0n : p;
}

export interface PositionState {
  size: bigint;
  entryPrice: bigint;
  collateral: bigint;
}

export interface TradeSim {
  fill: bigint;
  fee: bigint;
  newSize: bigint;
  newEntry: bigint;
  realizedPnl: bigint;
  collateralAfter: bigint;
  badDebt: bigint;
  equityAfter: bigint;
  imRequired: bigint;
  mmRequired: bigint;
  riskIncreasing: boolean;
  liqPrice: bigint | null;
  /** Side open interest notional after the trade (USDC units), for the OI-cap check. */
  sideOiAfter: bigint;
}

/**
 * Off-chain preview of `trade(size_delta)`, mirroring engine::execute_trade.
 * `position.collateral` should already have pending funding subtracted.
 */
export function simulateTrade(args: {
  position: PositionState;
  sizeDelta: bigint;
  index: bigint;
  oiLong: bigint;
  oiShort: bigint;
  skewScaleUsd: bigint;
  takerFeeBps: bigint | number;
  mmBps: bigint | number;
  imBps: bigint | number;
}): TradeSim {
  const { position, sizeDelta, index, skewScaleUsd, takerFeeBps, mmBps, imBps } = args;
  const old = position.size;
  const nw = old + sizeDelta;

  const skewBefore = args.oiLong - args.oiShort;
  let oiL = args.oiLong;
  let oiS = args.oiShort;
  if (old > 0n) oiL -= old;
  else if (old < 0n) oiS -= -old;
  if (nw > 0n) oiL += nw;
  else if (nw < 0n) oiS += -nw;
  const skewAfter = oiL - oiS;

  const isBuy = sizeDelta > 0n;
  const fill = fillPrice(index, skewBefore, skewAfter, skewScaleUsd, isBuy);
  const fee = takerFee(sizeDelta, fill, takerFeeBps);

  const flips = old !== 0n && nw !== 0n && old > 0n !== nw > 0n;
  const reduces = old !== 0n && (nw === 0n || flips || abs(nw) < abs(old));
  const realized = reduces ? pnl(flips || nw === 0n ? old : old - nw, position.entryPrice, fill) : 0n;

  let newEntry: bigint;
  if (nw === 0n) newEntry = 0n;
  else if (old === 0n || flips) newEntry = fill;
  else if (abs(nw) > abs(old)) {
    const num = abs(old) * position.entryPrice + abs(sizeDelta) * fill;
    newEntry = nw > 0n ? divCeil(num, abs(nw)) : num / abs(nw);
  } else newEntry = position.entryPrice;

  let coll = position.collateral + realized - fee;
  let badDebt = 0n;
  if (coll < 0n) {
    badDebt = -coll;
    coll = 0n;
  }

  return {
    fill,
    fee,
    newSize: nw,
    newEntry,
    realizedPnl: realized,
    collateralAfter: coll,
    badDebt,
    equityAfter: equity(coll, nw, newEntry, index),
    imRequired: initialMargin(nw, index, imBps),
    mmRequired: maintenanceMargin(nw, index, mmBps),
    riskIncreasing: flips || abs(nw) > abs(old),
    liqPrice: liquidationPrice(nw, newEntry, coll, 0n, mmBps),
    sideOiAfter: notional(nw >= 0n ? oiL : oiS, index),
  };
}

/** Size (base, 1e6) for a USD notional (USDC units) at a price. */
export function sizeForNotional(notionalUsd: bigint, price: bigint): bigint {
  if (price <= 0n) return 0n;
  return (notionalUsd * PRICE_SCALE) / price;
}

/** Acceptable price with slippage: max fill for buys, min fill for sells. */
export function acceptablePrice(fill: bigint, isBuy: boolean, slippageBps: bigint): bigint {
  return isBuy ? divCeil(fill * (BPS + slippageBps), BPS) : (fill * (BPS - slippageBps)) / BPS;
}

// ---------- float <-> fixed helpers for display ----------

export function priceToE12(p: number): bigint {
  if (!Number.isFinite(p) || p <= 0) return 0n;
  const [m, e] = p.toExponential(15).split("e");
  const digits = BigInt(m!.replace(".", ""));
  const exp = Number(e) - 15 + 12;
  return exp >= 0 ? digits * 10n ** BigInt(exp) : digits / 10n ** BigInt(-exp);
}

export const e12ToNumber = (x: bigint): number => Number(x) / 1e12;
export const usdcToNumber = (x: bigint): number => Number(x) / 1e6;
export const baseToNumber = (x: bigint): number => Number(x) / 1e6;
export function numberToUsdc(x: number): bigint {
  if (!Number.isFinite(x)) return 0n;
  return BigInt(Math.round(x * 1e6));
}
