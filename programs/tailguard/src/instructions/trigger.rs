//! Take-profit / stop-loss orders. The owner places one of each per position; any
//! signer (the keeper, the app's crank, or a bot) may execute it once the index
//! crosses the trigger. Execution runs the normal trade path reduce-only, so it is
//! bound by the same freshness, slippage and margin rules as a manual close.

use crate::{constants::*, engine, error::TailguardError, events::*, instructions::apply_trade, state::*};
use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

#[derive(Accounts)]
#[instruction(kind: u8)]
pub struct PlaceTriggerOrder<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [EXCHANGE_SEED], bump = exchange.bump)]
    pub exchange: Box<Account<'info, Exchange>>,
    #[account(has_one = exchange)]
    pub market: Box<Account<'info, Market>>,
    #[account(
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()],
        bump = position.bump,
        has_one = owner,
        has_one = market
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(
        init,
        payer = owner,
        space = 8 + TriggerOrder::INIT_SPACE,
        seeds = [TRIGGER_SEED, position.key().as_ref(), &[kind]],
        bump
    )]
    pub order: Box<Account<'info, TriggerOrder>>,
    pub system_program: Program<'info, System>,
}

pub fn handle_place_trigger_order(
    ctx: Context<PlaceTriggerOrder>,
    kind: u8,
    trigger_price: u64,
    size: u64,
    max_slippage_bps: u16,
) -> Result<()> {
    let p = &ctx.accounts.position;
    require!(kind == TRIGGER_TAKE_PROFIT || kind == TRIGGER_STOP_LOSS, TailguardError::InvalidTriggerOrder);
    require!(trigger_price > 0, TailguardError::InvalidTriggerOrder);
    require!(
        max_slippage_bps > 0 && max_slippage_bps <= MAX_TRIGGER_SLIPPAGE_BPS,
        TailguardError::InvalidTriggerOrder
    );
    require!(p.size != 0, TailguardError::InvalidTriggerOrder);
    require!(size <= p.size.unsigned_abs(), TailguardError::InvalidTriggerOrder);

    let o = &mut ctx.accounts.order;
    o.owner = p.owner;
    o.market = p.market;
    o.position = p.key();
    o.bump = ctx.bumps.order;
    o.kind = kind;
    o.position_seq = p.open_seq;
    o.side = if p.size > 0 { 1 } else { -1 };
    o.trigger_price = trigger_price;
    o.size = size;
    o.max_slippage_bps = max_slippage_bps;
    o.created_ts = Clock::get()?.unix_timestamp;
    emit!(TriggerPlaced { market: o.market, owner: o.owner, kind, side: o.side, trigger_price, size });
    Ok(())
}

#[derive(Accounts)]
pub struct CancelTriggerOrder<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, close = owner)]
    pub order: Box<Account<'info, TriggerOrder>>,
}

pub fn handle_cancel_trigger_order(ctx: Context<CancelTriggerOrder>) -> Result<()> {
    let o = &ctx.accounts.order;
    emit!(TriggerClosed { market: o.market, owner: o.owner, kind: o.kind, reason: 0 });
    Ok(())
}

#[derive(Accounts)]
pub struct ExecuteTriggerOrder<'info> {
    pub executor: Signer<'info>,
    #[account(mut, seeds = [EXCHANGE_SEED], bump = exchange.bump, has_one = vault)]
    pub exchange: Box<Account<'info, Exchange>>,
    #[account(mut, has_one = exchange)]
    pub market: Box<Account<'info, Market>>,
    #[account(
        mut,
        seeds = [POSITION_SEED, market.key().as_ref(), position.owner.as_ref()],
        bump = position.bump,
        has_one = market
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, has_one = position, has_one = market, has_one = owner, close = owner)]
    pub order: Box<Account<'info, TriggerOrder>>,
    /// CHECK: receives the order's rent; constrained by `order.has_one = owner`.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    pub vault: Box<Account<'info, TokenAccount>>,
}

pub fn handle_execute_trigger_order(ctx: Context<ExecuteTriggerOrder>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let o = ctx.accounts.order.as_ref().clone();
    let size_now = ctx.accounts.position.size;

    // Position closed, flipped, or closed and reopened since the order was placed:
    // the order belongs to a position that no longer exists and is void.
    let side_now: i8 = if size_now > 0 { 1 } else if size_now < 0 { -1 } else { 0 };
    if side_now != o.side || ctx.accounts.position.open_seq != o.position_seq {
        emit!(TriggerClosed { market: o.market, owner: o.owner, kind: o.kind, reason: 1 });
        return Ok(());
    }

    let index = ctx.accounts.market.index_price;
    require!(engine::trigger_fires(o.kind, o.side, o.trigger_price, index), TailguardError::TriggerNotReached);

    let abs = size_now.unsigned_abs();
    let close = if o.size == 0 || o.size >= abs { abs } else { o.size };
    let close_i = i64::try_from(close).map_err(|_| error!(TailguardError::MathOverflow))?;
    let size_delta = if o.side > 0 { -close_i } else { close_i };
    let slip = o.max_slippage_bps as u128;
    let acceptable = if size_delta < 0 {
        (index as u128 * (BPS - slip)) / BPS
    } else {
        (index as u128 * (BPS + slip)).div_ceil(BPS)
    };
    let acceptable = u64::try_from(acceptable).map_err(|_| error!(TailguardError::MathOverflow))?;

    let vault_amount = ctx.accounts.vault.amount;
    let market_key = ctx.accounts.market.key();
    let out = apply_trade(
        &mut ctx.accounts.exchange,
        &mut ctx.accounts.market,
        market_key,
        &mut ctx.accounts.position,
        size_delta,
        acceptable,
        vault_amount,
        now,
    )?;
    emit!(TriggerExecuted {
        market: o.market,
        owner: o.owner,
        executor: ctx.accounts.executor.key(),
        kind: o.kind,
        trigger_price: o.trigger_price,
        index_price: index,
        size_delta,
        fill_price: out.fill_price,
    });
    Ok(())
}
