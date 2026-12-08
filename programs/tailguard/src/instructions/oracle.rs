use crate::{constants::*, engine, error::TailguardError, events::*, math, state::*};
use anchor_lang::prelude::*;

/// Output of the off-chain risk engine for one market.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct OracleUpdate {
    pub price: u64,
    pub conf_bps: u16,
    pub publish_ts: i64,
    pub mm_bps: u16,
    pub im_bps: u16,
    pub max_oi_usd: u64,
    pub skew_scale_usd: u64,
    pub max_funding_per_day: i64,
    pub risk_score: u8,
}

#[derive(Accounts)]
pub struct PushOracle<'info> {
    pub keeper: Signer<'info>,
    #[account(seeds = [EXCHANGE_SEED], bump = exchange.bump, has_one = keeper @ TailguardError::NotKeeper)]
    pub exchange: Account<'info, Exchange>,
    #[account(mut, has_one = exchange)]
    pub market: Account<'info, Market>,
}

pub fn handle_push_oracle(ctx: Context<PushOracle>, u: OracleUpdate) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let m = &mut ctx.accounts.market;

    require!(u.price > 0, TailguardError::InvalidParam);
    require!(u.publish_ts > m.last_oracle_ts, TailguardError::OracleNotNewer);
    require!(u.publish_ts <= now + MAX_FUTURE_PUBLISH_SECS, TailguardError::OracleFromFuture);
    require!(
        engine::check_risk_params(&m.limits, u.mm_bps, u.im_bps),
        TailguardError::RiskParamsOutOfBounds
    );
    require!(u.skew_scale_usd > 0, TailguardError::InvalidParam);
    require!(
        u.max_funding_per_day >= 0 && (u.max_funding_per_day as i128) <= RATE_SCALE,
        TailguardError::InvalidParam
    );

    // 1. funding accrues at the old rate and old price up to now
    engine::accrue_funding(m, now)?;

    // 2. circuit breaker: a single print can move the price at most max_move_bps
    let first = m.last_oracle_ts == 0;
    let (applied, clamped) = if first {
        (u.price, false)
    } else {
        math::circuit_breaker(m.index_price, u.price, m.limits.max_move_bps)?
    };
    if clamped {
        m.circuit_breaker_hits = m.circuit_breaker_hits.saturating_add(1);
    }

    m.index_price = applied;
    m.conf_bps = u.conf_bps;
    m.last_oracle_ts = u.publish_ts;
    m.mm_bps = u.mm_bps;
    m.im_bps = u.im_bps;
    m.max_oi_usd = u.max_oi_usd;
    m.skew_scale_usd = u.skew_scale_usd;
    m.max_funding_per_day = u.max_funding_per_day;
    m.risk_score = u.risk_score;
    if first {
        m.paused = false;
    }

    // 3. new funding rate from the current skew at the new price
    engine::refresh_funding_rate(m)?;

    emit!(OracleUpdated {
        market: m.key(),
        requested_price: u.price,
        applied_price: applied,
        conf_bps: u.conf_bps,
        mm_bps: u.mm_bps,
        im_bps: u.im_bps,
        max_oi_usd: u.max_oi_usd,
        skew_scale_usd: u.skew_scale_usd,
        funding_rate_per_day: m.funding_rate_per_day,
        circuit_breaker: clamped,
        publish_ts: u.publish_ts,
    });
    Ok(())
}
