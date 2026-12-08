pub mod admin;
pub mod faucet;
pub mod liquidate;
pub mod lp;
pub mod oracle;
pub mod trader;
pub mod trigger;

pub use admin::*;
pub use faucet::*;
pub use liquidate::*;
pub use lp::*;
pub use oracle::*;
pub use trader::*;
pub use trigger::*;

use crate::{error::TailguardError, state::Market};
use anchor_lang::prelude::*;

/// Trades, collateral withdrawals with open size, and liquidations all need a fresh oracle.
/// Liquidations pass `allow_paused = true` so an admin pause cannot shield underwater positions.
pub fn require_fresh(m: &Market, now: i64, allow_paused: bool) -> Result<()> {
    require!(allow_paused || !m.paused, TailguardError::MarketPaused);
    require!(m.last_oracle_ts > 0, TailguardError::StaleOracle);
    require!(
        now.saturating_sub(m.last_oracle_ts) <= m.limits.max_staleness_secs as i64,
        TailguardError::StaleOracle
    );
    Ok(())
}

/// Apply a change in a position's collateral to the exchange-wide trader total.
pub fn track_collateral(total: &mut u64, before: u64, after: u64) -> Result<()> {
    *total = if after >= before {
        total.checked_add(after - before)
    } else {
        total.checked_sub(before - after)
    }
    .ok_or(error!(TailguardError::MathOverflow))?;
    Ok(())
}
