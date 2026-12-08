/**
 * Vectors marked "(math.rs)" / "(engine.rs)" are copied from the program's Rust unit
 * tests, so the TS preview and the on-chain result agree to the unit.
 */
import { describe, expect, it } from "vitest";
import {
  BASE_SCALE,
  BPS,
  MAX_PREMIUM,
  RATE_SCALE,
  acceptablePrice,
  divCeil,
  divFloor,
  equity,
  fillPrice,
  fundingIndexDelta,
  fundingOwed,
  fundingRate,
  liquidationPrice,
  maintenanceMargin,
  marginRequired,
  notional,
  pnl,
  premium,
  priceToE12,
  projectedCumFunding,
  simulateTrade,
  sizeForNotional,
  takerFee,
} from "./perp-math";

const P = 1_000_000_000_000n; // $1.00
const T = BASE_SCALE; // one whole token
const usd = (x: number) => BigInt(Math.round(x * 1e6));

describe("rounding helpers (math.rs)", () => {
  it("floor and ceil match Rust", () => {
    expect(divFloor(-7n, 2n)).toBe(-4n);
    expect(divFloor(7n, 2n)).toBe(3n);
    expect(divCeil(7n, 2n)).toBe(4n);
    expect(divCeil(-7n, 2n)).toBe(-3n);
  });
});

describe("notional and pnl (math.rs)", () => {
  it("notional_and_pnl", () => {
    const size = 1_000n * T;
    expect(notional(size, P)).toBe(1_000_000_000n);
    expect(pnl(size, P, (P * 11n) / 10n)).toBe(100_000_000n);
    expect(pnl(-size, P, (P * 11n) / 10n)).toBe(-100_000_000n);
  });

  it("tiny_price_precision", () => {
    expect(notional(100_000_000n * T, 18_340_000n)).toBe(1_834_000_000n);
  });

  it("pnl_rounds_against_trader", () => {
    expect(pnl(1n, P, P - 1n)).toBe(-1n);
    expect(pnl(1n, P, P + 1n)).toBe(0n);
  });

  it("margin_rounds_up", () => {
    expect(marginRequired(1n, P, 1)).toBe(1n);
    expect(marginRequired(1_000n * T, P, 1_000)).toBe(100_000_000n);
  });

  it("priceToE12 keeps precision on tiny prices", () => {
    expect(priceToE12(0.00002345)).toBe(23_450_000n);
    expect(priceToE12(1)).toBe(P);
  });

  it("sizeForNotional inverts notional", () => {
    const p = priceToE12(0.75);
    expect(notional(sizeForNotional(usd(1500), p), p)).toBe(usd(1500));
  });
});

describe("premium and fill (math.rs)", () => {
  const scale = 1_000_000_000_000n; // $1M

  it("premium_and_fill", () => {
    expect(premium(100_000n * T, P, scale)).toBe(MAX_PREMIUM);
    expect(fillPrice(P, 0n, 10_000n * T, scale, true)).toBe(P + P / 200n);
    const f2 = fillPrice(P, 10_000n * T, 0n, scale, false);
    expect(f2).toBe(P + P / 200n);
    expect(f2 > P).toBe(true);
  });

  it("is zero at zero skew and clamps both ways", () => {
    expect(premium(0n, P, scale)).toBe(0n);
    expect(premium(-100_000n * T, P, scale)).toBe(-MAX_PREMIUM);
    expect(premium(5n * T, P, 0n)).toBe(0n);
  });

  it("fee rounds up on both legs", () => {
    expect(takerFee(1_000n * T, 2n * P, 10)).toBe(2_000_000n);
    expect(takerFee(1n, 1n, 10)).toBe(1n);
  });
});

describe("funding (math.rs)", () => {
  it("funding_accrual_tiny_price_not_zero", () => {
    expect(fundingIndexDelta(10_000_000n, 30n, 18_340_000n) > 0n).toBe(true);
    const day = fundingIndexDelta(10_000_000n, 86_400n, 18_340_000n);
    expect(fundingOwed(100_000_000n * T, day, 0n)).toBe(18_340_000n);
    expect(fundingOwed(-100_000_000n * T, day, 0n)).toBe(-18_340_000n);
  });

  it("funding_rate_clamps", () => {
    const scale = 1_000_000_000_000n;
    const max = 20_000_000n;
    expect(fundingRate(0n, P, scale, max)).toBe(0n);
    expect(fundingRate(10_000_000n * T, P, scale, max)).toBe(max);
    expect(fundingRate(-10_000_000n * T, P, scale, max)).toBe(-max);
  });

  it("projects accrual since last_funding_ts", () => {
    const cum = projectedCumFunding(0n, 1_000, 10_000_000n, P, 1_000 + 86_400);
    expect(cum).toBe(fundingIndexDelta(10_000_000n, 86_400n, P));
    expect(projectedCumFunding(5n, 0, 10_000_000n, P, 99_999)).toBe(5n);
  });
});

describe("liquidation price", () => {
  it("long: equity == MM at the liquidation price (within rounding)", () => {
    const size = 1_000n * T;
    const liq = liquidationPrice(size, P, usd(200), 0n, 500)!;
    const gap = equity(usd(200), size, P, liq) - maintenanceMargin(size, liq, 500);
    expect(gap >= -2n && gap <= 2n).toBe(true);
    expect(Number(liq) / 1e12).toBeCloseTo(0.8421, 3);
  });

  it("short", () => {
    const liq = liquidationPrice(-1_000n * T, P, usd(200), 0n, 500)!;
    expect(Number(liq) / 1e12).toBeCloseTo(1.2 / 1.05, 4);
  });

  it("over-collateralized long can't be liquidated", () => {
    expect(liquidationPrice(10n * T, P, usd(100), 0n, 500)).toBe(0n);
  });
});

describe("simulateTrade (engine.rs)", () => {
  const market = { index: P, oiLong: 0n, oiShort: 0n, skewScaleUsd: 10_000_000_000_000n, mmBps: 500, imBps: 1_000 };

  it("open_increase_reduce_close", () => {
    const o = simulateTrade({ ...market, position: { size: 0n, entryPrice: 0n, collateral: 1_000_000_000n }, sizeDelta: 1_000n * T, takerFeeBps: 10 });
    expect(o.riskIncreasing).toBe(true);
    expect(o.fill > P).toBe(true);
    expect(o.newEntry).toBe(o.fill);
    expect(o.collateralAfter).toBe(1_000_000_000n - o.fee);

    const o2 = simulateTrade({
      ...market,
      index: (P * 11n) / 10n,
      oiLong: 1_000n * T,
      position: { size: o.newSize, entryPrice: o.newEntry, collateral: o.collateralAfter },
      sizeDelta: -1_000n * T,
      takerFeeBps: 10,
    });
    expect(o2.riskIncreasing).toBe(false);
    expect(o2.newSize).toBe(0n);
    expect(o2.realizedPnl > 99_000_000n && o2.realizedPnl < 101_000_000n).toBe(true);
    expect(o2.collateralAfter).toBe(o.collateralAfter + o2.realizedPnl - o2.fee);
  });

  it("round_trip_at_same_index_never_profits", () => {
    for (const size of [1n, 7n, 999n, 123_456_789n, 50_000n * T]) {
      for (const dir of [1n, -1n]) {
        const c0 = 10_000_000_000n;
        const a = simulateTrade({ ...market, position: { size: 0n, entryPrice: 0n, collateral: c0 }, sizeDelta: dir * size, takerFeeBps: 10 });
        const b = simulateTrade({
          ...market,
          oiLong: dir > 0n ? size : 0n,
          oiShort: dir < 0n ? size : 0n,
          position: { size: a.newSize, entryPrice: a.newEntry, collateral: a.collateralAfter },
          sizeDelta: -dir * size,
          takerFeeBps: 10,
        });
        expect(b.collateralAfter <= c0).toBe(true);
      }
    }
  });

  it("flip_realizes_and_reopens", () => {
    const o = simulateTrade({
      ...market,
      index: (P * 9n) / 10n,
      oiLong: 100n * T,
      position: { size: 100n * T, entryPrice: P, collateral: 1_000_000_000n },
      sizeDelta: -300n * T,
      takerFeeBps: 0,
    });
    expect(o.riskIncreasing).toBe(true);
    expect(o.newSize).toBe(-200n * T);
    expect(o.newEntry).toBe(o.fill);
    expect(o.realizedPnl < 0n).toBe(true);
    expect(o.sideOiAfter).toBe(notional(200n * T, (P * 9n) / 10n));
  });

  it("loss_beyond_collateral_is_bad_debt", () => {
    const o = simulateTrade({
      ...market,
      index: P / 2n,
      oiLong: 100n * T,
      position: { size: 100n * T, entryPrice: P, collateral: 10_000_000n },
      sizeDelta: -100n * T,
      takerFeeBps: 0,
    });
    expect(o.collateralAfter).toBe(0n);
    expect(o.badDebt > 0n).toBe(true);
  });
});

describe("acceptablePrice", () => {
  it("caps buys above and floors sells below", () => {
    expect(acceptablePrice(P, true, 100n)).toBe((P * (BPS + 100n)) / BPS);
    expect(acceptablePrice(P, false, 100n)).toBe((P * (BPS - 100n)) / BPS);
    expect(RATE_SCALE).toBe(1_000_000_000n);
  });
});
