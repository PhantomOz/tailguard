//! LP pool: anyone can provide the house liquidity and earn what the house earns
//! (taker fees, trader losses, liquidation remainders, net funding) and pay what
//! it pays (trader profits, bad debt).
//!
//! Share price = NAV / supply where
//!   NAV = vault − Σ trader collateral − Σ traders' unrealized PnL (all markets, at index).
//! Netting unrealized PnL stops LPs from front-running a known trader win or loss.
//! Every market must be passed in `remaining_accounts`, so none can be left out of NAV.

use crate::{constants::*, engine, error::TailguardError, events::*, instructions::require_fresh, math, state::*};
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, TransferChecked};

#[derive(Accounts)]
pub struct InitLpMint<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [EXCHANGE_SEED], bump = exchange.bump, has_one = admin @ TailguardError::NotAdmin)]
    pub exchange: Account<'info, Exchange>,
    #[account(
        init,
        payer = admin,
        seeds = [LP_MINT_SEED],
        bump,
        mint::decimals = LP_DECIMALS,
        mint::authority = exchange,
    )]
    pub lp_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_init_lp_mint(_ctx: Context<InitLpMint>) -> Result<()> {
    Ok(())
}

#[derive(Accounts)]
pub struct LpAction<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [EXCHANGE_SEED], bump = exchange.bump, has_one = vault, has_one = collateral_mint)]
    pub exchange: Box<Account<'info, Exchange>>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [LP_MINT_SEED], bump)]
    pub lp_mint: Box<Account<'info, Mint>>,
    #[account(mut, token::mint = collateral_mint, token::authority = owner)]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = lp_mint, token::authority = owner)]
    pub owner_lp: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

/// NAV of the pool and the total open-interest notional across markets.
pub struct PoolState {
    pub nav: u64,
    pub total_oi_notional: u128,
}

/// NAV (possibly non-positive) and OI notional. Validates the market set and,
/// for markets with open interest, oracle freshness.
fn pool_state_raw<'info>(
    exchange_key: &Pubkey,
    ex: &Exchange,
    vault_amount: u64,
    markets: &'info [AccountInfo<'info>],
    now: i64,
) -> Result<(i128, u128)> {
    require!(markets.len() == ex.market_count as usize, TailguardError::IncompleteMarketSet);
    let mut upnl: i128 = 0;
    let mut total_oi_notional: u128 = 0;
    for (i, info) in markets.iter().enumerate() {
        require!(
            markets[..i].iter().all(|o| o.key != info.key),
            TailguardError::IncompleteMarketSet
        );
        let m: Account<Market> = Account::try_from(info)?;
        require_keys_eq!(m.exchange, *exchange_key, TailguardError::IncompleteMarketSet);
        if m.oi_long > 0 || m.oi_short > 0 {
            // a stale price would let LPs enter or exit at a wrong NAV
            require_fresh(&m, now, true)?;
            upnl = upnl
                .checked_add(engine::traders_unrealized_pnl(&m)?)
                .ok_or(error!(TailguardError::MathOverflow))?;
            total_oi_notional = total_oi_notional
                .checked_add(math::notional(m.oi_long as i128 + m.oi_short as i128, m.index_price)?)
                .ok_or(error!(TailguardError::MathOverflow))?;
        }
    }
    let nav = (vault_amount as i128) - (ex.total_trader_collateral as i128) - upnl;
    Ok((nav, total_oi_notional))
}

pub fn pool_state<'info>(
    exchange_key: &Pubkey,
    ex: &Exchange,
    vault_amount: u64,
    markets: &'info [AccountInfo<'info>],
    now: i64,
) -> Result<PoolState> {
    let (nav, total_oi_notional) = pool_state_raw(exchange_key, ex, vault_amount, markets, now)?;
    require!(nav > 0, TailguardError::LpNavNonPositive);
    Ok(PoolState { nav: u64::try_from(nav).map_err(|_| error!(TailguardError::MathOverflow))?, total_oi_notional })
}

pub fn handle_lp_deposit<'info>(ctx: Context<'info, LpAction<'info>>, amount: u64) -> Result<()> {
    require!(amount > 0, TailguardError::ZeroAmount);
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    // Market-set and freshness checks always apply; only a zero NAV on a pool
    // that has never been funded (no house liquidity, no shares) is allowed.
    let (raw_nav, _) = pool_state_raw(&a.exchange.key(), &a.exchange, a.vault.amount, ctx.remaining_accounts, now)?;
    let empty = raw_nav == 0 && a.vault.amount == a.exchange.total_trader_collateral && a.lp_mint.supply == 0;
    require!(raw_nav > 0 || empty, TailguardError::LpNavNonPositive);
    let st = PoolState { nav: if empty { 0 } else { u64::try_from(raw_nav).map_err(|_| error!(TailguardError::MathOverflow))? }, total_oi_notional: 0 };
    let supply = a.lp_mint.supply;
    let shares = engine::lp_shares_for_deposit(amount, st.nav, supply)?;
    require!(shares > 0, TailguardError::ZeroAmount);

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
    let bump = [a.exchange.bump];
    let seeds: &[&[u8]] = &[EXCHANGE_SEED, &bump];
    token::mint_to(
        CpiContext::new_with_signer(
            a.token_program.key(),
            MintTo {
                mint: a.lp_mint.to_account_info(),
                to: a.owner_lp.to_account_info(),
                authority: a.exchange.to_account_info(),
            },
            &[seeds],
        ),
        shares,
    )?;
    emit!(LpDeposited { owner: a.owner.key(), amount, shares, nav_before: st.nav, supply_before: supply });
    Ok(())
}

pub fn handle_lp_withdraw<'info>(ctx: Context<'info, LpAction<'info>>, shares: u64) -> Result<()> {
    require!(shares > 0, TailguardError::ZeroAmount);
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let st = pool_state(&a.exchange.key(), &a.exchange, a.vault.amount, ctx.remaining_accounts, now)?;
    let supply = a.lp_mint.supply;
    let amount = engine::lp_assets_for_shares(shares, st.nav, supply)?;
    require!(amount > 0, TailguardError::ZeroAmount);

    // LPs can't pull liquidity out from under open positions: the remaining house
    // liquidity must still cover open interest at the exchange's exposure ratio.
    // House liquidity is net of what winning traders are owed (NAV), and never
    // credited with traders' unrealized losses beyond the cash actually held.
    let cash_house = a.vault.amount.saturating_sub(a.exchange.total_trader_collateral);
    let house_after = cash_house.min(st.nav).saturating_sub(amount) as u128;
    require!(
        st.total_oi_notional
            .checked_mul(BPS)
            .ok_or(error!(TailguardError::MathOverflow))?
            <= house_after
                .checked_mul(a.exchange.max_oi_to_vault_bps as u128)
                .ok_or(error!(TailguardError::MathOverflow))?,
        TailguardError::VaultExposureExceeded
    );

    token::burn(
        CpiContext::new(
            a.token_program.key(),
            Burn { mint: a.lp_mint.to_account_info(), from: a.owner_lp.to_account_info(), authority: a.owner.to_account_info() },
        ),
        shares,
    )?;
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
    emit!(LpWithdrawn { owner: a.owner.key(), amount, shares, nav_before: st.nav, supply_before: supply });
    Ok(())
}
