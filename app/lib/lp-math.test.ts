/** Vectors copied from programs/tailguard/src/engine.rs tests (lp_share_math…, trigger_conditions, market_unrealized_pnl…). */
import { describe, expect, it } from "vitest";
import {
  LP_VIRTUAL,
  STOP_LOSS,
  TAKE_PROFIT,
  lpAssetsForShares,
  lpSharesForDeposit,
  maxWithdrawableUsd,
  navOf,
  tradersUnrealizedPnl,
  triggerDirectionError,
  triggerFires,
  triggerOrderVoid,
  withdrawKeepsExposure,
} from "./lp-math";
import { pnl } from "./perp-math";

const P = 1_000_000_000_000n;
const T = 1_000_000n;

describe("LP share math (engine.rs)", () => {
  it("empty pool is 1:1", () => {
    expect(lpSharesForDeposit(1_000_000n, 0n, 0n)).toBe(1_000_000n);
    expect(LP_VIRTUAL).toBe(1_000_000n);
  });

  it("deposit then withdraw at the same NAV never returns more than was put in", () => {
    const pairs: [bigint, bigint][] = [
      [0n, 0n],
      [1_000_000_000n, 900_000_000n],
      [7n, 3n],
      [250_000_000_000n, 250_000_000_000n],
    ];
    for (const [nav, supply] of pairs) {
      const a = 123_456_789n;
      const s = lpSharesForDeposit(a, nav, supply);
      const back = lpAssetsForShares(s, nav + a, supply + s);
      expect(back <= a).toBe(true);
    }
  });

  it("resists the first-depositor inflation attack", () => {
    const attacker = lpSharesForDeposit(1n, 0n, 0n);
    const nav = 1n + 10_000_000_000n;
    const victim = lpSharesForDeposit(1_000_000_000n, nav, attacker);
    expect(victim > 0n).toBe(true);
    expect(lpAssetsForShares(victim, nav + 1_000_000_000n, attacker + victim) >= 999_000_000n).toBe(true);
  });

  it("rounds down like u128 division", () => {
    // 10 * (3 + 1e6) / (7 + 1e6) = 9.99996… → 9
    expect(lpSharesForDeposit(10n, 7n, 3n)).toBe(9n);
    expect(lpAssetsForShares(10n, 3n, 7n)).toBe(9n);
  });
});

describe("traders' unrealized PnL (engine.rs)", () => {
  it("matches the sum of per-position PnL within one unit per position, rounded up", () => {
    // three traders: long 1000 @ 1.00, long 500 @ 1.05, short 700 @ 1.01
    const longs = [
      [1_000n * T, P],
      [500n * T, (P * 105n) / 100n],
    ] as const;
    const shorts = [[700n * T, (P * 101n) / 100n]] as const;
    const m = {
      indexPrice: 0n,
      oiLong: longs.reduce((a, [s]) => a + s, 0n),
      oiShort: shorts.reduce((a, [s]) => a + s, 0n),
      longEntrySum: longs.reduce((a, [s, e]) => a + s * e, 0n),
      shortEntrySum: shorts.reduce((a, [s, e]) => a + s * e, 0n),
    };
    for (const px of [P / 2n, (P * 93n) / 100n, P, (P * 131n) / 100n, 333_333_333_333n]) {
      m.indexPrice = px;
      const sum =
        longs.reduce((a, [s, e]) => a + pnl(s, e, px), 0n) + shorts.reduce((a, [s, e]) => a + pnl(-s, e, px), 0n);
      const agg = tradersUnrealizedPnl(m);
      expect(agg >= sum && agg - sum <= 3n).toBe(true);
    }
  });

  it("ceil on negative values truncates toward zero", () => {
    // raw = -1.5 units → ceil = -1
    expect(tradersUnrealizedPnl({ indexPrice: 0n, oiLong: 0n, oiShort: 0n, longEntrySum: 1_500_000_000_000n, shortEntrySum: 0n })).toBe(-1n);
  });
});

describe("NAV and the withdrawal exposure check (lp.rs)", () => {
  const market = { indexPrice: P, oiLong: 1_000n * T, oiShort: 0n, longEntrySum: 1_000n * T * ((P * 9n) / 10n), shortEntrySum: 0n };
  it("nets trader collateral and unrealized PnL", () => {
    // long 1000 entered at 0.90, index 1.00 → traders up $100
    const r = navOf(10_000_000_000n, 2_000_000_000n, [market, { ...market, oiLong: 0n, longEntrySum: 0n }]);
    expect(r.tradersUpnl).toBe(100_000_000n);
    expect(r.nav).toBe(10_000_000_000n - 2_000_000_000n - 100_000_000n);
    expect(r.totalOiNotional).toBe(1_000_000_000n);
  });

  it("exposure: remaining house liquidity must cover OI at the ratio", () => {
    const base = { vaultAmount: 10_000_000_000n, totalTraderCollateral: 2_000_000_000n, totalOiNotional: 4_000_000_000n, maxOiToVaultBps: 5_000 };
    const max = maxWithdrawableUsd(base);
    expect(max).toBe(0n); // house 8000, needs 8000
    const b2 = { ...base, totalOiNotional: 1_000_000_000n };
    const m2 = maxWithdrawableUsd(b2);
    expect(m2).toBe(6_000_000_000n);
    expect(withdrawKeepsExposure({ ...b2, amount: m2 })).toBe(true);
    expect(withdrawKeepsExposure({ ...b2, amount: m2 + 1n })).toBe(false);
  });
});

describe("trigger orders (engine.rs trigger_conditions)", () => {
  it("fires exactly at the boundary", () => {
    expect(triggerFires(TAKE_PROFIT, 1, 110n, 110n)).toBe(true);
    expect(triggerFires(TAKE_PROFIT, 1, 110n, 109n)).toBe(false);
    expect(triggerFires(STOP_LOSS, 1, 90n, 90n)).toBe(true);
    expect(triggerFires(STOP_LOSS, 1, 90n, 91n)).toBe(false);
    expect(triggerFires(TAKE_PROFIT, -1, 90n, 89n)).toBe(true);
    expect(triggerFires(TAKE_PROFIT, -1, 90n, 91n)).toBe(false);
    expect(triggerFires(STOP_LOSS, -1, 110n, 111n)).toBe(true);
    expect(triggerFires(STOP_LOSS, -1, 110n, 109n)).toBe(false);
    expect(triggerFires(7, 1, 1n, 1n)).toBe(false);
  });

  it("direction validation rejects orders that would fire immediately", () => {
    expect(triggerDirectionError(TAKE_PROFIT, 1, 110n, 100n)).toBeNull();
    expect(triggerDirectionError(TAKE_PROFIT, 1, 100n, 100n)).not.toBeNull();
    expect(triggerDirectionError(STOP_LOSS, 1, 90n, 100n)).toBeNull();
    expect(triggerDirectionError(STOP_LOSS, 1, 110n, 100n)).not.toBeNull();
    expect(triggerDirectionError(TAKE_PROFIT, -1, 90n, 100n)).toBeNull();
    expect(triggerDirectionError(STOP_LOSS, -1, 110n, 100n)).toBeNull();
    expect(triggerDirectionError(STOP_LOSS, -1, 90n, 100n)).not.toBeNull();
    expect(triggerDirectionError(TAKE_PROFIT, 1, 0n, 100n)).not.toBeNull();
  });
});

describe("triggerOrderVoid (execute_trigger_order void rule)", () => {
  const order = { side: 1, positionSeq: 2n };
  it("is live on the same position", () => {
    expect(triggerOrderVoid(order, { size: 5n, openSeq: 2n })).toBe(false);
  });
  it("is void when flat, flipped or reopened", () => {
    expect(triggerOrderVoid(order, { size: 0n, openSeq: 2n })).toBe(true);
    expect(triggerOrderVoid(order, null)).toBe(true);
    expect(triggerOrderVoid(order, { size: -5n, openSeq: 3n })).toBe(true);
    expect(triggerOrderVoid(order, { size: 5n, openSeq: 3n })).toBe(true);
  });
});

describe("withdraw exposure uses NAV when traders are in profit", () => {
  const base = { vaultAmount: 105_000n, totalTraderCollateral: 5_000n, totalOiNotional: 44_000n, maxOiToVaultBps: 5_000 };
  it("matches lp_withdraw_exposure_counts_what_winning_traders_are_owed", () => {
    expect(withdrawKeepsExposure({ ...base, amount: 10_000n })).toBe(true); // cash only
    expect(withdrawKeepsExposure({ ...base, amount: 10_000n, nav: 96_000n })).toBe(false);
    expect(maxWithdrawableUsd({ ...base, nav: 96_000n })).toBe(8_000n);
  });
});
