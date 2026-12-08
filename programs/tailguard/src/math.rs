//! Fixed-point primitives. All rounding is chosen against the trader
//! (in the house's favour) so repeated operations cannot drift value out.

use crate::constants::*;
use crate::error::TailguardError;
use anchor_lang::prelude::*;

pub type MathResult<T> = core::result::Result<T, TailguardError>;

#[inline]
fn ovf<T>(v: Option<T>) -> MathResult<T> {
    v.ok_or(TailguardError::MathOverflow)
}

/// Floor division for signed integers (rounds toward -inf).
pub fn div_floor(a: i128, b: i128) -> MathResult<i128> {
    let q = ovf(a.checked_div(b))?;
    if (a % b != 0) && ((a < 0) != (b < 0)) {
        ovf(q.checked_sub(1))
    } else {
        Ok(q)
    }
}

/// Ceiling division for signed integers (rounds toward +inf).
pub fn div_ceil(a: i128, b: i128) -> MathResult<i128> {
    let q = ovf(a.checked_div(b))?;
    if (a % b != 0) && ((a < 0) == (b < 0)) {
        ovf(q.checked_add(1))
    } else {
        Ok(q)
    }
}

/// USD notional (USDC 1e6) of `size` base units at `price`. Rounds down.
pub fn notional(size: i128, price: u64) -> MathResult<u128> {
    let abs = size.unsigned_abs();
    Ok(ovf(abs.checked_mul(price as u128))? / PRICE_SCALE)
}

/// Signed USD value (USDC 1e6) of `size` at `price`, rounded toward -inf.
pub fn signed_value(size: i128, price: u64) -> MathResult<i128> {
    div_floor(ovf(size.checked_mul(price as i128))?, PRICE_SCALE as i128)
}

/// PnL of `size` moving from `entry` to `exit`, rounded toward -inf (against the trader).
pub fn pnl(size: i128, entry: u64, exit: u64) -> MathResult<i128> {
    let diff = exit as i128 - entry as i128;
    div_floor(ovf(size.checked_mul(diff))?, PRICE_SCALE as i128)
}

/// Margin requirement for `size` at `price` and `bps`, rounded up.
pub fn margin_required(size: i128, price: u64, bps: u16) -> MathResult<u128> {
    let abs = size.unsigned_abs();
    let num = ovf(ovf(abs.checked_mul(price as u128))?.checked_mul(bps as u128))?;
    let den = PRICE_SCALE * BPS;
    Ok(num.div_ceil(den))
}

/// Skew premium (RATE_SCALE) for a given base skew: `skew_usd / skew_scale_usd`, clamped to ±MAX_PREMIUM.
pub fn premium(skew: i128, price: u64, skew_scale_usd: u64) -> MathResult<i128> {
    if skew_scale_usd == 0 {
        return Ok(0);
    }
    let skew_usd = ovf(skew.checked_mul(price as i128))? / PRICE_SCALE as i128;
    let p = ovf(skew_usd.checked_mul(RATE_SCALE))? / skew_scale_usd as i128;
    Ok(p.clamp(-MAX_PREMIUM, MAX_PREMIUM))
}

/// Fill price for a trade that moves the skew from `skew_before` to `skew_after`.
/// Uses the average premium across the move (Synthetix v2 style): you pay for the
/// skew you add and are paid for skew you remove. Buys round up, sells round down.
pub fn fill_price(
    index: u64,
    skew_before: i128,
    skew_after: i128,
    skew_scale_usd: u64,
    is_buy: bool,
) -> MathResult<u64> {
    let pb = premium(skew_before, index, skew_scale_usd)?;
    let pa = premium(skew_after, index, skew_scale_usd)?;
    let avg = (pb + pa) / 2;
    let num = ovf((index as i128).checked_mul(RATE_SCALE + avg))?;
    let px = if is_buy {
        div_ceil(num, RATE_SCALE)?
    } else {
        div_floor(num, RATE_SCALE)?
    };
    u64::try_from(px).map_err(|_| TailguardError::MathOverflow)
}

/// Funding rate per day (RATE_SCALE): `clamp(skew_usd / skew_scale_usd, -1, 1) * max_funding_per_day`.
pub fn funding_rate(
    skew: i128,
    price: u64,
    skew_scale_usd: u64,
    max_funding_per_day: i64,
) -> MathResult<i64> {
    if skew_scale_usd == 0 {
        return Ok(0);
    }
    let skew_usd = ovf(skew.checked_mul(price as i128))? / PRICE_SCALE as i128;
    let ratio = (ovf(skew_usd.checked_mul(RATE_SCALE))? / skew_scale_usd as i128)
        .clamp(-RATE_SCALE, RATE_SCALE);
    let r = ovf(ratio.checked_mul(max_funding_per_day as i128))? / RATE_SCALE;
    i64::try_from(r).map_err(|_| TailguardError::MathOverflow)
}

/// Funding index increment over `dt` seconds at `rate_per_day` and `price`
/// (FUNDING_INDEX_SCALE = USD × 1e21 per whole token).
pub fn funding_index_delta(rate_per_day: i64, dt: i64, price: u64) -> MathResult<i128> {
    let num = ovf(ovf((rate_per_day as i128).checked_mul(dt as i128))?.checked_mul(price as i128))?;
    // rate(1e9) * dt * price(1e12) / 86400 → USD × 1e21 per whole token
    Ok(num / SECONDS_PER_DAY)
}

/// Funding a position owes (positive) or is owed (negative), USDC 1e6.
/// size is BASE_SCALE (1e6 per token); index delta is 1e21 per token → divide by 1e21.
/// Owed amounts round up, receivable amounts round down.
pub fn funding_owed(size: i128, cum_now: i128, snapshot: i128) -> MathResult<i128> {
    let delta = ovf(cum_now.checked_sub(snapshot))?;
    let num = ovf(size.checked_mul(delta))?;
    div_ceil(num, FUNDING_INDEX_SCALE)
}

/// Move `old` toward `target` by at most `max_move_bps`. Returns (applied, clamped?).
pub fn circuit_breaker(old: u64, target: u64, max_move_bps: u16) -> MathResult<(u64, bool)> {
    if old == 0 {
        return Ok((target, false));
    }
    let max_delta = ovf((old as u128).checked_mul(max_move_bps as u128))? / BPS;
    let max_delta = u64::try_from(max_delta).map_err(|_| TailguardError::MathOverflow)?;
    if target > old && target - old > max_delta {
        Ok((ovf(old.checked_add(max_delta))?, true))
    } else if target < old && old - target > max_delta {
        Ok((old - max_delta, true))
    } else {
        Ok((target, false))
    }
}

pub fn to_u64(v: i128) -> Result<u64> {
    u64::try_from(v).map_err(|_| error!(TailguardError::MathOverflow))
}

pub fn to_i64(v: i128) -> Result<i64> {
    i64::try_from(v).map_err(|_| error!(TailguardError::MathOverflow))
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: u64 = 1_000_000_000_000; // $1.00

    #[test]
    fn rounding_helpers() {
        assert_eq!(div_floor(-7, 2).unwrap(), -4);
        assert_eq!(div_floor(7, 2).unwrap(), 3);
        assert_eq!(div_ceil(7, 2).unwrap(), 4);
        assert_eq!(div_ceil(-7, 2).unwrap(), -3);
    }

    #[test]
    fn notional_and_pnl() {
        // 1,000 tokens at $1 = $1,000
        let size = 1_000 * BASE_SCALE as i128;
        assert_eq!(notional(size, P).unwrap(), 1_000_000_000);
        // long 1,000 from $1 to $1.10 → +$100
        assert_eq!(pnl(size, P, P * 11 / 10).unwrap(), 100_000_000);
        // short loses the same
        assert_eq!(pnl(-size, P, P * 11 / 10).unwrap(), -100_000_000);
    }

    #[test]
    fn tiny_price_precision() {
        // BONK-like price $0.00001834 → 18_340_000 in PRICE_SCALE
        let px = 18_340_000u64;
        let size = 100_000_000 * BASE_SCALE as i128; // 100M tokens
        assert_eq!(notional(size, px).unwrap(), 1_834_000_000); // $1,834
    }

    #[test]
    fn pnl_rounds_against_trader() {
        // a sub-cent loss must round to at least -1 unit, gains round down
        assert_eq!(pnl(1, P, P - 1).unwrap(), -1);
        assert_eq!(pnl(1, P, P + 1).unwrap(), 0);
    }

    #[test]
    fn premium_and_fill() {
        let scale = 1_000_000_000_000u64; // $1M
        // skew of $100k long → 10% raw → clamped to 5%
        let skew = 100_000 * BASE_SCALE as i128;
        assert_eq!(premium(skew, P, scale).unwrap(), MAX_PREMIUM);
        // opening $10k long from flat: avg premium = (0 + 1%)/2 = 0.5%
        let f = fill_price(P, 0, 10_000 * BASE_SCALE as i128, scale, true).unwrap();
        assert_eq!(f, P + P / 200);
        // closing it pays back the same premium → no free round-trip
        let f2 = fill_price(P, 10_000 * BASE_SCALE as i128, 0, scale, false).unwrap();
        assert_eq!(f2, P + P / 200);
        // reducing skew (selling into long skew) gets a better price than index
        assert!(f2 > P);
    }

    #[test]
    fn funding_accrual_tiny_price_not_zero() {
        // 1%/day on a $0.00001834 token over 30s must not round to zero
        let d = funding_index_delta(10_000_000, 30, 18_340_000).unwrap();
        assert!(d > 0);
        // 100M tokens long owe a positive amount after one day at 1%: $1,834 * 1% = $18.34
        let day = funding_index_delta(10_000_000, 86_400, 18_340_000).unwrap();
        let owed = funding_owed(100_000_000 * BASE_SCALE as i128, day, 0).unwrap();
        assert_eq!(owed, 18_340_000);
        // shorts receive (rounded down in magnitude)
        let recv = funding_owed(-100_000_000 * BASE_SCALE as i128, day, 0).unwrap();
        assert_eq!(recv, -18_340_000);
    }

    #[test]
    fn funding_rate_clamps() {
        let scale = 1_000_000_000_000u64;
        let max = 20_000_000i64; // 2%/day
        assert_eq!(funding_rate(0, P, scale, max).unwrap(), 0);
        let huge = 10_000_000 * BASE_SCALE as i128;
        assert_eq!(funding_rate(huge, P, scale, max).unwrap(), max);
        assert_eq!(funding_rate(-huge, P, scale, max).unwrap(), -max);
    }

    #[test]
    fn breaker() {
        assert_eq!(circuit_breaker(P, P * 2, 1_500).unwrap(), (P * 115 / 100, true));
        assert_eq!(circuit_breaker(P, P / 2, 1_500).unwrap(), (P * 85 / 100, true));
        assert_eq!(circuit_breaker(P, P * 11 / 10, 1_500).unwrap(), (P * 11 / 10, false));
        assert_eq!(circuit_breaker(0, P, 1_500).unwrap(), (P, false));
    }

    #[test]
    fn margin_rounds_up() {
        assert_eq!(margin_required(1, P, 1).unwrap(), 1);
        let size = 1_000 * BASE_SCALE as i128;
        assert_eq!(margin_required(size, P, 1_000).unwrap(), 100_000_000);
    }
}
