use crate::{
    constants::*, engine, error::TailguardError, events::*, instructions::*, math, state::*,
};
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

#[derive(Accounts)]
pub struct OpenPositionAccount<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [EXCHANGE_SEED], bump = exchange.bump)]
    pub exchange: Account<'info, Exchange>,
    #[account(has_one = exchange)]
    pub market: Account<'info, Market>,
    #[account(
        init,
        payer = owner,
        space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    pub system_program: Program<'info, System>,
}

pub fn handle_open_position_account(ctx: Context<OpenPositionAccount>) -> Result<()> {
    let p = &mut ctx.accounts.position;
    p.owner = ctx.accounts.owner.key();
    p.market = ctx.accounts.market.key();
    p.bump = ctx.bumps.position;
    p.cum_funding_snapshot = ctx.accounts.market.cum_funding;
    p.last_update_ts = Clock::get()?.unix_timestamp;
    Ok(())
}

/// Accounts shared by deposit / withdraw / trade.
#[derive(Accounts)]
pub struct TraderAction<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [EXCHANGE_SEED],
        bump = exchange.bump,
        has_one = vault,
        has_one = collateral_mint
    )]
    pub exchange: Box<Account<'info, Exchange>>,
    #[account(mut, has_one = exchange)]
    pub market: Box<Account<'info, Market>>,
    #[account(
        mut,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()],
        bump = position.bump,
        has_one = owner,
        has_one = market
    )]
    pub position: Box<Account<'info, Position>>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = collateral_mint, token::authority = owner)]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_deposit_collateral(ctx: Context<TraderAction>, amount: u64) -> Result<()> {
    require!(amount > 0, TailguardError::ZeroAmount);
    let a = &ctx.accounts;
    token::transfer_checked(
        CpiContext::new(
            a.token_program.key(),
            TransferChecked {
                from: a.owner_token.to_account_info(),
                mint: a.collateral_mint.to_account_info(),
                to: a.vault.to_account_info(),
                authority: a.owner.to_account_info(),
            },
        ),
        amount,
        a.collateral_mint.decimals,
    )?;
    let ex = &mut ctx.accounts.exchange;
    let p = &mut ctx.accounts.position;
    let before = p.collateral;
    p.collateral = before.checked_add(amount).ok_or(error!(TailguardError::MathOverflow))?;
    track_collateral(&mut ex.total_trader_collateral, before, p.collateral)?;
    emit!(CollateralChanged {
        market: p.market,
        owner: p.owner,
        delta: math::to_i64(amount as i128)?,
        collateral: p.collateral
    });
    Ok(())
}

pub fn handle_withdraw_collateral(ctx: Context<TraderAction>, amount: u64) -> Result<()> {
    require!(amount > 0, TailguardError::ZeroAmount);
    let now = Clock::get()?.unix_timestamp;
    {
        let ex = &mut ctx.accounts.exchange;
        let m = &mut ctx.accounts.market;
        let p = &mut ctx.accounts.position;
        let before = p.collateral;

        engine::accrue_funding(m, now)?;
        let (_, bad) = engine::settle_funding(p, m)?;
        ex.total_bad_debt = ex.total_bad_debt.saturating_add(bad);

        require!(p.collateral >= amount, TailguardError::InsufficientCollateral);
        p.collateral -= amount;

        if p.size != 0 {
            require_fresh(m, now, false)?;
            let eq = engine::equity(p, m.index_price)?;
            let im = math::margin_required(p.size as i128, m.index_price, m.im_bps)?;
            require!(eq >= im as i128, TailguardError::InsufficientInitialMargin);
        }
        track_collateral(&mut ex.total_trader_collateral, before, p.collateral)?;
        p.last_update_ts = now;
    }
    require!(ctx.accounts.vault.amount >= amount, TailguardError::VaultInsufficient);

    let a = &ctx.accounts;
    let bump = [a.exchange.bump];
    let seeds: &[&[u8]] = &[EXCHANGE_SEED, &bump];
    token::transfer_checked(
        CpiContext::new_with_signer(
            a.token_program.key(),
            TransferChecked {
                from: a.vault.to_account_info(),
                mint: a.collateral_mint.to_account_info(),
                to: a.owner_token.to_account_info(),
                authority: a.exchange.to_account_info(),
            },
            &[seeds],
        ),
        amount,
        a.collateral_mint.decimals,
    )?;
    emit!(CollateralChanged {
        market: a.position.market,
        owner: a.position.owner,
        delta: -math::to_i64(amount as i128)?,
        collateral: a.position.collateral
    });
    Ok(())
}

/// Open, increase, reduce or flip a position against the house.
/// `acceptable_price` bounds the fill: max price when buying, min when selling.
pub fn handle_trade(ctx: Context<TraderAction>, size_delta: i64, acceptable_price: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let vault_amount = ctx.accounts.vault.amount;
    let market_key = ctx.accounts.market.key();
    apply_trade(
        &mut ctx.accounts.exchange,
        &mut ctx.accounts.market,
        market_key,
        &mut ctx.accounts.position,
        size_delta,
        acceptable_price,
        vault_amount,
        now,
    )?;
    Ok(())
}

/// The full trade path: freshness, funding, fill, slippage, margin and exposure
/// checks. Shared by `trade` and trigger-order execution so both enforce the same rules.
#[allow(clippy::too_many_arguments)]
pub fn apply_trade(
    ex: &mut Exchange,
    m: &mut Market,
    market_key: Pubkey,
    p: &mut Position,
    size_delta: i64,
    acceptable_price: u64,
    vault_amount: u64,
    now: i64,
) -> Result<engine::TradeOutcome> {
    require!(size_delta != 0, TailguardError::ZeroAmount);
    require_fresh(m, now, false)?;
    engine::accrue_funding(m, now)?;

    let before = p.collateral;
    let size_before = p.size;
    let (funding_paid, bad_funding) = engine::settle_funding(p, m)?;
    let out = engine::execute_trade(m, p, size_delta, ex.taker_fee_bps)?;
    engine::note_open(p, size_before);

    if size_delta > 0 {
        require!(out.fill_price <= acceptable_price, TailguardError::SlippageExceeded);
    } else {
        require!(out.fill_price >= acceptable_price, TailguardError::SlippageExceeded);
    }

    track_collateral(&mut ex.total_trader_collateral, before, p.collateral)?;
    let bad = bad_funding.saturating_add(out.bad_debt);
    ex.total_bad_debt = ex.total_bad_debt.saturating_add(bad);

    let eq = engine::equity(p, m.index_price)?;
    if out.risk_increasing {
        require!(m.conf_bps <= m.limits.max_conf_bps, TailguardError::ConfidenceTooWide);
        let im = math::margin_required(p.size as i128, m.index_price, m.im_bps)?;
        require!(eq >= im as i128, TailguardError::InsufficientInitialMargin);

        // per-side OI cap from the risk engine (manipulation-cost bound)
        let side_oi = if p.size > 0 { m.oi_long } else { m.oi_short };
        let side_notional = math::notional(side_oi as i128, m.index_price)?;
        require!(side_notional <= m.max_oi_usd as u128, TailguardError::OpenInterestCapExceeded);

        // the house can't be exposed beyond a share of its own liquidity
        let house = vault_amount.saturating_sub(ex.total_trader_collateral) as u128;
        let total_oi = (m.oi_long as i128) + (m.oi_short as i128);
        let total_notional = math::notional(total_oi, m.index_price)?;
        require!(
            total_notional
                .checked_mul(BPS)
                .ok_or(error!(TailguardError::MathOverflow))?
                <= house
                    .checked_mul(ex.max_oi_to_vault_bps as u128)
                    .ok_or(error!(TailguardError::MathOverflow))?,
            TailguardError::VaultExposureExceeded
        );
    } else if p.size != 0 {
        let mm = math::margin_required(p.size as i128, m.index_price, m.mm_bps)?;
        require!(eq >= mm as i128, TailguardError::InsufficientMaintenanceMargin);
    }

    engine::refresh_funding_rate(m)?;
    p.last_update_ts = now;

    emit!(TradeExecuted {
        market: market_key,
        owner: p.owner,
        size_delta,
        new_size: p.size,
        fill_price: out.fill_price,
        index_price: m.index_price,
        fee: out.fee,
        realized_pnl: math::to_i64(out.realized_pnl)?,
        funding_paid: math::to_i64(funding_paid)?,
        collateral: p.collateral,
        bad_debt: bad,
    });
    Ok(out)
}
