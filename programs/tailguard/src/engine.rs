//! Pure state transitions for markets and positions. Instruction handlers do
//! account validation and token transfers; everything that decides *how much*
//! lives here so it can be unit-tested without a validator.

use crate::constants::*;
use crate::error::TailguardError;
use crate::math::*;
use crate::state::*;

/// Accrue funding at the current rate up to `now`.
pub fn accrue_funding(m: &mut Market, now: i64) -> MathResult<()> {
    if m.last_funding_ts == 0 {
        m.last_funding_ts = now;
        return Ok(());
    }
    let dt = now - m.last_funding_ts;
    if dt > 0 {
        let d = funding_index_delta(m.funding_rate_per_day, dt, m.index_price)?;
        m.cum_funding = m.cum_funding.checked_add(d).ok_or(TailguardError::MathOverflow)?;
        m.last_funding_ts = now;
    }
    Ok(())
}

/// Recompute the funding rate from the current skew and parameters.
pub fn refresh_funding_rate(m: &mut Market) -> MathResult<()> {
    m.funding_rate_per_day =
        funding_rate(m.skew(), m.index_price, m.skew_scale_usd, m.max_funding_per_day)?;
    Ok(())
}

/// Result of moving `collateral` by a signed amount. Losses beyond zero become bad debt.
pub fn apply_to_collateral(collateral: u64, delta: i128) -> MathResult<(u64, u64)> {
    let v = (collateral as i128)
        .checked_add(delta)
        .ok_or(TailguardError::MathOverflow)?;
    if v < 0 {
        Ok((0, u64::try_from(-v).map_err(|_| TailguardError::MathOverflow)?))
    } else {
        Ok((u64::try_from(v).map_err(|_| TailguardError::MathOverflow)?, 0))
    }
}

/// Settle accrued funding into the position's collateral.
/// Returns (funding paid by the trader (negative = received), bad debt).
pub fn settle_funding(p: &mut Position, m: &Market) -> MathResult<(i128, u64)> {
    let owed = funding_owed(p.size as i128, m.cum_funding, p.cum_funding_snapshot)?;
    p.cum_funding_snapshot = m.cum_funding;
    let (c, bad) = apply_to_collateral(p.collateral, -owed)?;
    p.collateral = c;
    Ok((owed, bad))
}

/// Equity at the index price: collateral + unrealized PnL. Assumes funding is settled.
pub fn equity(p: &Position, index: u64) -> MathResult<i128> {
    let u = pnl(p.size as i128, p.entry_price, index)?;
    Ok(p.collateral as i128 + u)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TradeOutcome {
    pub fill_price: u64,
    pub fee: u64,
    pub realized_pnl: i128,
    pub bad_debt: u64,
    /// True when |size| grows or the position flips side.
    pub risk_increasing: bool,
}

fn remove_from_oi(m: &mut Market, size: i64) -> MathResult<()> {
    if size > 0 {
        m.oi_long = m.oi_long.checked_sub(size as u64).ok_or(TailguardError::MathOverflow)?;
    } else if size < 0 {
        m.oi_short = m.oi_short.checked_sub(size.unsigned_abs()).ok_or(TailguardError::MathOverflow)?;
    }
    Ok(())
}

fn add_to_oi(m: &mut Market, size: i64) -> MathResult<()> {
    if size > 0 {
        m.oi_long = m.oi_long.checked_add(size as u64).ok_or(TailguardError::MathOverflow)?;
    } else if size < 0 {
        m.oi_short = m.oi_short.checked_add(size.unsigned_abs()).ok_or(TailguardError::MathOverflow)?;
    }
    Ok(())
}

fn entry_contribution(m: &mut Market, size: i64, entry: u64, add: bool) -> MathResult<()> {
    if size == 0 {
        return Ok(());
    }
    let c = (size.unsigned_abs() as u128)
        .checked_mul(entry as u128)
        .ok_or(TailguardError::MathOverflow)?;
    let slot = if size > 0 { &mut m.long_entry_sum } else { &mut m.short_entry_sum };
    *slot = if add { slot.checked_add(c) } else { slot.checked_sub(c) }.ok_or(TailguardError::MathOverflow)?;
    Ok(())
}

/// Traders' aggregate unrealized PnL at the index, USDC (1e6), rounded up (against LPs).
/// Positive means the house owes traders. Funding not yet settled is ignored: it is
/// bounded by the funding cap and settles on the next touch of each position.
pub fn traders_unrealized_pnl(m: &Market) -> MathResult<i128> {
    let px = m.index_price as i128;
    let long_value = (m.oi_long as i128).checked_mul(px).ok_or(TailguardError::MathOverflow)?;
    let short_value = (m.oi_short as i128).checked_mul(px).ok_or(TailguardError::MathOverflow)?;
    let long_entry = i128::try_from(m.long_entry_sum).map_err(|_| TailguardError::MathOverflow)?;
    let short_entry = i128::try_from(m.short_entry_sum).map_err(|_| TailguardError::MathOverflow)?;
    let raw = (long_value - long_entry)
        .checked_add(short_entry - short_value)
        .ok_or(TailguardError::MathOverflow)?;
    div_ceil(raw, PRICE_SCALE as i128)
}

/// LP shares minted for `amount` when the pool is worth `nav` with `supply` shares outstanding.
/// Virtual shares/assets make share-price inflation by a first depositor uneconomic. Rounds down.
pub fn lp_shares_for_deposit(amount: u64, nav: u64, supply: u64) -> MathResult<u64> {
    let s = (amount as u128)
        .checked_mul(supply as u128 + LP_VIRTUAL)
        .ok_or(TailguardError::MathOverflow)?
        / (nav as u128 + LP_VIRTUAL);
    u64::try_from(s).map_err(|_| TailguardError::MathOverflow)
}

/// USDC paid out for burning `shares`. Rounds down.
pub fn lp_assets_for_shares(shares: u64, nav: u64, supply: u64) -> MathResult<u64> {
    let a = (shares as u128)
        .checked_mul(nav as u128 + LP_VIRTUAL)
        .ok_or(TailguardError::MathOverflow)?
        / (supply as u128 + LP_VIRTUAL);
    u64::try_from(a).map_err(|_| TailguardError::MathOverflow)
}

/// Advance `open_seq` when a trade opens the position from flat or flips its side.
pub fn note_open(p: &mut Position, size_before: i64) {
    let opened = size_before == 0 && p.size != 0;
    let flipped = size_before != 0 && p.size != 0 && (size_before > 0) != (p.size > 0);
    if opened || flipped {
        p.open_seq = p.open_seq.wrapping_add(1);
    }
}

/// Whether a trigger order fires at `index` for a position on `side` (1 long, -1 short).
pub fn trigger_fires(kind: u8, side: i8, trigger_price: u64, index: u64) -> bool {
    match (kind, side > 0) {
        (TRIGGER_TAKE_PROFIT, true) | (TRIGGER_STOP_LOSS, false) => index >= trigger_price,
        (TRIGGER_TAKE_PROFIT, false) | (TRIGGER_STOP_LOSS, true) => index <= trigger_price,
        _ => false,
    }
}

/// Execute a trade of `size_delta` against the house at the skew-adjusted fill price.
/// Funding must already be accrued on the market and settled on the position.
pub fn execute_trade(
    m: &mut Market,
    p: &mut Position,
    size_delta: i64,
    taker_fee_bps: u16,
) -> MathResult<TradeOutcome> {
    if size_delta == 0 {
        return Err(TailguardError::ZeroAmount);
    }
    let old = p.size;
    let old_entry = p.entry_price;
    let new = old.checked_add(size_delta).ok_or(TailguardError::MathOverflow)?;

    let skew_before = m.skew();
    remove_from_oi(m, old)?;
    add_to_oi(m, new)?;
    let skew_after = m.skew();

    let is_buy = size_delta > 0;
    let fill = fill_price(m.index_price, skew_before, skew_after, m.skew_scale_usd, is_buy)?;

    // taker fee on traded notional, rounded up
    let traded_notional = {
        let n = (size_delta.unsigned_abs() as u128)
            .checked_mul(fill as u128)
            .ok_or(TailguardError::MathOverflow)?;
        n.div_ceil(PRICE_SCALE)
    };
    let fee = u64::try_from((traded_notional * taker_fee_bps as u128).div_ceil(BPS))
        .map_err(|_| TailguardError::MathOverflow)?;

    let flips = old != 0 && new != 0 && (old > 0) != (new > 0);
    let reduces = old != 0 && (new == 0 || flips || new.unsigned_abs() < old.unsigned_abs());

    // realize PnL on the closed quantity
    let realized = if reduces {
        let closed = if flips || new == 0 {
            old as i128
        } else {
            // same side, smaller: closed qty carries old's sign
            (old as i128) - (new as i128)
        };
        pnl(closed, p.entry_price, fill)?
    } else {
        0
    };

    // new entry price
    p.entry_price = if new == 0 {
        0
    } else if old == 0 || flips {
        fill
    } else if new.unsigned_abs() > old.unsigned_abs() {
        // weighted average, rounded against the trader (longs up, shorts down)
        let num = (old.unsigned_abs() as u128)
            .checked_mul(p.entry_price as u128)
            .and_then(|a| {
                (size_delta.unsigned_abs() as u128)
                    .checked_mul(fill as u128)
                    .and_then(|b| a.checked_add(b))
            })
            .ok_or(TailguardError::MathOverflow)?;
        let den = new.unsigned_abs() as u128;
        let avg = if new > 0 { num.div_ceil(den) } else { num / den };
        u64::try_from(avg).map_err(|_| TailguardError::MathOverflow)?
    } else {
        p.entry_price
    };

    let (c, bad) = apply_to_collateral(p.collateral, realized - fee as i128)?;
    p.collateral = c;
    p.size = new;

    entry_contribution(m, old, old_entry, false)?;
    entry_contribution(m, new, p.entry_price, true)?;
    m.cum_volume_usd = m.cum_volume_usd.saturating_add(u64::try_from(traded_notional).unwrap_or(u64::MAX));
    m.cum_fees_usd = m.cum_fees_usd.saturating_add(fee);
    m.trade_count = m.trade_count.saturating_add(1);
    p.realized_pnl = p
        .realized_pnl
        .checked_add(i64::try_from(realized).map_err(|_| TailguardError::MathOverflow)?)
        .ok_or(TailguardError::MathOverflow)?;

    let risk_increasing = flips || new.unsigned_abs() > old.unsigned_abs();
    Ok(TradeOutcome { fill_price: fill, fee, realized_pnl: realized, bad_debt: bad, risk_increasing })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiquidationOutcome {
    pub size: i64,
    pub equity: i128,
    pub maintenance_margin: u64,
    pub liquidator_fee: u64,
    pub bad_debt: u64,
}

/// Close an underwater position at the index price. Funding must already be settled.
/// The liquidator is paid `min(max(equity, 0), notional * liq_fee_bps)`; whatever
/// equity remains goes to the house; negative equity is bad debt.
pub fn liquidate(m: &mut Market, p: &mut Position, liq_fee_bps: u16) -> MathResult<LiquidationOutcome> {
    if p.size == 0 {
        return Err(TailguardError::NotLiquidatable);
    }
    let eq = equity(p, m.index_price)?;
    let mm = margin_required(p.size as i128, m.index_price, m.mm_bps)?;
    if eq >= mm as i128 {
        return Err(TailguardError::NotLiquidatable);
    }
    let size = p.size;
    let fee_cap = margin_required(size as i128, m.index_price, liq_fee_bps)?;
    let fee = if eq <= 0 { 0 } else { core::cmp::min(eq as u128, fee_cap) };
    let bad = if eq < 0 { u64::try_from(-eq).map_err(|_| TailguardError::MathOverflow)? } else { 0 };

    remove_from_oi(m, size)?;
    entry_contribution(m, size, p.entry_price, false)?;
    m.cum_volume_usd = m
        .cum_volume_usd
        .saturating_add(u64::try_from(notional(size as i128, m.index_price)?).unwrap_or(u64::MAX));
    m.trade_count = m.trade_count.saturating_add(1);
    let realized = eq - p.collateral as i128;
    p.realized_pnl = p
        .realized_pnl
        .checked_add(i64::try_from(realized).map_err(|_| TailguardError::MathOverflow)?)
        .ok_or(TailguardError::MathOverflow)?;
    p.size = 0;
    p.entry_price = 0;
    p.collateral = 0;

    Ok(LiquidationOutcome {
        size,
        equity: eq,
        maintenance_margin: u64::try_from(mm).map_err(|_| TailguardError::MathOverflow)?,
        liquidator_fee: u64::try_from(fee).map_err(|_| TailguardError::MathOverflow)?,
        bad_debt: bad,
    })
}

/// Validate keeper-supplied risk parameters against the market's hard limits.
pub fn check_risk_params(limits: &MarketLimits, mm_bps: u16, im_bps: u16) -> bool {
    let min_im_for_leverage = (BPS as u32).div_ceil(limits.max_leverage as u32);
    mm_bps >= limits.min_mm_bps
        && im_bps >= mm_bps
        && (im_bps as u32) >= min_im_for_leverage
        && (im_bps as u128) <= BPS
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::prelude::Pubkey;

    const P: u64 = 1_000_000_000_000; // $1.00
    const T: i64 = 1_000_000; // one whole token

    fn market() -> Market {
        Market {
            exchange: Pubkey::default(),
            base_mint: Pubkey::default(),
            symbol: [0; 16],
            bump: 0,
            limits: MarketLimits { min_mm_bps: 300, max_leverage: 10, max_move_bps: 1500, max_staleness_secs: 120, max_conf_bps: 300 },
            paused: false,
            index_price: P,
            conf_bps: 10,
            last_oracle_ts: 1,
            mm_bps: 500,
            im_bps: 1_000,
            max_oi_usd: 1_000_000_000_000,
            skew_scale_usd: 10_000_000_000_000, // $10M
            max_funding_per_day: 10_000_000,     // 1%
            risk_score: 50,
            oi_long: 0,
            oi_short: 0,
            cum_funding: 0,
            last_funding_ts: 0,
            funding_rate_per_day: 0,
            circuit_breaker_hits: 0,
            long_entry_sum: 0,
            short_entry_sum: 0,
            cum_volume_usd: 0,
            cum_fees_usd: 0,
            trade_count: 0,
        }
    }

    fn position(collateral: u64) -> Position {
        Position {
            owner: Pubkey::default(),
            market: Pubkey::default(),
            bump: 0,
            size: 0,
            entry_price: 0,
            collateral,
            cum_funding_snapshot: 0,
            realized_pnl: 0,
            last_update_ts: 0,
            open_seq: 0,
        }
    }

    #[test]
    fn open_seq_moves_on_open_and_flip_only() {
        let mut p = position(0);
        note_open(&mut p, 0);
        assert_eq!(p.open_seq, 0, "still flat");
        p.size = 5;
        note_open(&mut p, 0);
        assert_eq!(p.open_seq, 1, "opened");
        p.size = 9;
        note_open(&mut p, 5);
        assert_eq!(p.open_seq, 1, "increase");
        p.size = 0;
        note_open(&mut p, 9);
        assert_eq!(p.open_seq, 1, "close");
        p.size = 3;
        note_open(&mut p, 0);
        assert_eq!(p.open_seq, 2, "reopened");
        p.size = -2;
        note_open(&mut p, 3);
        assert_eq!(p.open_seq, 3, "flipped");
    }

    #[test]
    fn open_increase_reduce_close() {
        let mut m = market();
        let mut p = position(1_000_000_000); // $1,000
        let o = execute_trade(&mut m, &mut p, 1_000 * T, 10).unwrap();
        assert!(o.risk_increasing);
        assert_eq!(m.oi_long, 1_000 * T as u64);
        assert!(o.fill_price > P, "longs pay the skew premium");
        assert_eq!(p.entry_price, o.fill_price);
        assert_eq!(p.collateral, 1_000_000_000 - o.fee);

        // price +10%, close all
        m.index_price = P * 11 / 10;
        let c0 = p.collateral;
        let o2 = execute_trade(&mut m, &mut p, -1_000 * T, 10).unwrap();
        assert!(!o2.risk_increasing);
        assert_eq!(p.size, 0);
        assert_eq!(m.oi_long, 0);
        assert!(o2.realized_pnl > 99_000_000 && o2.realized_pnl < 101_000_000); // +10% minus entry premium plus exit premium
        assert_eq!(p.collateral as i128, c0 as i128 + o2.realized_pnl - o2.fee as i128);
    }

    #[test]
    fn round_trip_at_same_index_never_profits() {
        for size in [1i64, 7, 999, 123_456_789, 50_000 * T] {
            let mut m = market();
            let mut p = position(10_000_000_000);
            let c0 = p.collateral;
            execute_trade(&mut m, &mut p, size, 10).unwrap();
            execute_trade(&mut m, &mut p, -size, 10).unwrap();
            assert!(p.collateral <= c0, "size {size}: round trip must not profit");
            let mut p2 = position(10_000_000_000);
            execute_trade(&mut m, &mut p2, -size, 10).unwrap();
            execute_trade(&mut m, &mut p2, size, 10).unwrap();
            assert!(p2.collateral <= c0, "short size {size}: round trip must not profit");
        }
    }

    #[test]
    fn split_orders_do_not_beat_one_order() {
        let mut m1 = market();
        let mut a = position(10_000_000_000);
        execute_trade(&mut m1, &mut a, 10_000 * T, 0).unwrap();
        let mut m2 = market();
        let mut b = position(10_000_000_000);
        for _ in 0..10 {
            execute_trade(&mut m2, &mut b, 1_000 * T, 0).unwrap();
        }
        // same total premium paid (within rounding), never cheaper when split
        assert!(b.entry_price >= a.entry_price);
    }

    #[test]
    fn flip_realizes_and_reopens() {
        let mut m = market();
        let mut p = position(1_000_000_000);
        execute_trade(&mut m, &mut p, 100 * T, 0).unwrap();
        m.index_price = P * 9 / 10;
        let o = execute_trade(&mut m, &mut p, -300 * T, 0).unwrap();
        assert!(o.risk_increasing);
        assert_eq!(p.size, -200 * T);
        assert_eq!(p.entry_price, o.fill_price);
        assert_eq!(m.oi_long, 0);
        assert_eq!(m.oi_short, 200 * T as u64);
        assert!(o.realized_pnl < 0);
    }

    #[test]
    fn loss_beyond_collateral_is_bad_debt() {
        let mut m = market();
        let mut p = position(10_000_000); // $10
        execute_trade(&mut m, &mut p, 100 * T, 0).unwrap();
        m.index_price = P / 2; // -$50
        let o = execute_trade(&mut m, &mut p, -100 * T, 0).unwrap();
        assert_eq!(p.collateral, 0);
        assert!(o.bad_debt > 0);
    }

    #[test]
    fn funding_flows_from_longs_to_shorts() {
        let mut m = market();
        let mut long = position(1_000_000_000);
        let mut short = position(1_000_000_000);
        accrue_funding(&mut m, 1_000).unwrap();
        execute_trade(&mut m, &mut long, 10_000 * T, 0).unwrap();
        execute_trade(&mut m, &mut short, -5_000 * T, 0).unwrap();
        long.cum_funding_snapshot = m.cum_funding;
        short.cum_funding_snapshot = m.cum_funding;
        refresh_funding_rate(&mut m).unwrap();
        assert!(m.funding_rate_per_day > 0, "net long skew → longs pay");
        accrue_funding(&mut m, 1_000 + 86_400).unwrap();
        let cl = long.collateral;
        let cs = short.collateral;
        let (paid, _) = settle_funding(&mut long, &m).unwrap();
        let (recv, _) = settle_funding(&mut short, &m).unwrap();
        assert!(paid > 0 && recv < 0);
        assert_eq!(long.collateral as i128, cl as i128 - paid);
        assert_eq!(short.collateral as i128, cs as i128 - recv);
        // the house never pays out more funding than it collects (rounding favours the house)
        assert!(paid >= -recv / 2);
    }

    #[test]
    fn liquidation_paths() {
        let mut m = market();
        let mut p = position(100_000_000); // $100
        execute_trade(&mut m, &mut p, 1_000 * T, 0).unwrap(); // $1,000 notional, 10x
        assert!(matches!(liquidate(&mut m, &mut p, 50), Err(TailguardError::NotLiquidatable)));
        // -6% → equity ≈ $40 < MM 5% of $940 ≈ $47
        m.index_price = P * 94 / 100;
        let o = liquidate(&mut m, &mut p, 50).unwrap();
        assert!(o.equity > 0);
        assert_eq!(o.bad_debt, 0);
        assert!(o.liquidator_fee > 0 && (o.liquidator_fee as i128) <= o.equity);
        assert_eq!(p.size, 0);
        assert_eq!(m.oi_long, 0);

        // underwater: equity negative → bad debt, no fee
        let mut m = market();
        let mut p = position(100_000_000);
        execute_trade(&mut m, &mut p, 1_000 * T, 0).unwrap();
        m.index_price = P * 80 / 100;
        let o = liquidate(&mut m, &mut p, 50).unwrap();
        assert_eq!(o.liquidator_fee, 0);
        assert!(o.bad_debt > 0);
    }

    #[test]
    fn risk_param_bounds() {
        let l = market().limits; // min_mm 3%, max lev 10x
        assert!(check_risk_params(&l, 300, 1_000));
        assert!(!check_risk_params(&l, 299, 1_000)); // below MM floor
        assert!(!check_risk_params(&l, 300, 999)); // > 10x
        assert!(!check_risk_params(&l, 600, 500)); // IM < MM
        assert!(!check_risk_params(&l, 300, 10_001));
    }

    #[test]
    fn market_unrealized_pnl_matches_sum_of_positions() {
        let mut m = market();
        let mut ps: Vec<Position> = (0..4).map(|_| position(10_000_000_000)).collect();
        // open, increase, partial reduce, flip, close — across 4 traders
        let script: [(usize, i64, u64); 9] = [
            (0, 1_000 * T, P),
            (1, -700 * T, P * 101 / 100),
            (2, 333 * T, P * 99 / 100),
            (0, 500 * T, P * 105 / 100),
            (1, 200 * T, P * 97 / 100),
            (3, -1_234 * T, P),
            (2, -900 * T, P * 110 / 100), // flip
            (0, -1_500 * T, P * 102 / 100), // close
            (3, 34 * T, P * 95 / 100),
        ];
        for (i, d, px) in script {
            m.index_price = px;
            execute_trade(&mut m, &mut ps[i], d, 10).unwrap();
        }
        for px in [P / 2, P * 93 / 100, P, P * 131 / 100] {
            m.index_price = px;
            let sum: i128 = ps.iter().map(|p| pnl(p.size as i128, p.entry_price, px).unwrap()).sum();
            let agg = traders_unrealized_pnl(&m).unwrap();
            // per-position pnl floors; the aggregate rounds once (up): within one unit per position
            assert!(agg >= sum && agg - sum <= ps.len() as i128, "agg {agg} sum {sum}");
        }
        // liquidation removes the position's contribution
        let mut m2 = market();
        let mut p = position(100_000_000);
        execute_trade(&mut m2, &mut p, 1_000 * T, 0).unwrap();
        m2.index_price = P * 80 / 100;
        liquidate(&mut m2, &mut p, 50).unwrap();
        assert_eq!((m2.long_entry_sum, m2.short_entry_sum), (0, 0));
        assert_eq!(traders_unrealized_pnl(&m2).unwrap(), 0);
        assert!(m.cum_volume_usd > 0 && m.cum_fees_usd > 0 && m.trade_count == 9);
    }

    #[test]
    fn lp_share_math_round_trips_down_and_resists_inflation() {
        // empty pool: 1:1
        assert_eq!(lp_shares_for_deposit(1_000_000, 0, 0).unwrap(), 1_000_000);
        // deposit then withdraw at the same NAV never returns more than was put in
        for (nav, supply) in [(0u64, 0u64), (1_000_000_000, 900_000_000), (7, 3), (250_000_000_000, 250_000_000_000)] {
            let a = 123_456_789u64;
            let s = lp_shares_for_deposit(a, nav, supply).unwrap();
            let back = lp_assets_for_shares(s, nav + a, supply + s).unwrap();
            assert!(back <= a, "nav {nav} supply {supply}: got back {back} > {a}");
        }
        // inflation attack: attacker mints 1 share, donates $10k; victim deposits $1k
        let attacker_shares = lp_shares_for_deposit(1, 0, 0).unwrap();
        let nav = 1 + 10_000_000_000u64;
        let victim = lp_shares_for_deposit(1_000_000_000, nav, attacker_shares).unwrap();
        assert!(victim > 0, "victim must not round to zero");
        let victim_value = lp_assets_for_shares(victim, nav + 1_000_000_000, attacker_shares + victim).unwrap();
        assert!(victim_value >= 999_000_000, "victim loses < 0.1%: {victim_value}");
    }

    #[test]
    fn trigger_conditions() {
        // long: TP above, SL below
        assert!(trigger_fires(TRIGGER_TAKE_PROFIT, 1, 110, 110));
        assert!(!trigger_fires(TRIGGER_TAKE_PROFIT, 1, 110, 109));
        assert!(trigger_fires(TRIGGER_STOP_LOSS, 1, 90, 90));
        assert!(!trigger_fires(TRIGGER_STOP_LOSS, 1, 90, 91));
        // short: TP below, SL above
        assert!(trigger_fires(TRIGGER_TAKE_PROFIT, -1, 90, 89));
        assert!(!trigger_fires(TRIGGER_TAKE_PROFIT, -1, 90, 91));
        assert!(trigger_fires(TRIGGER_STOP_LOSS, -1, 110, 111));
        assert!(!trigger_fires(TRIGGER_STOP_LOSS, -1, 110, 109));
        assert!(!trigger_fires(7, 1, 1, 1));
    }
}
