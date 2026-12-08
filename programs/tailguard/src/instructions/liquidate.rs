use crate::{constants::*, engine, error::TailguardError, events::*, instructions::*, math};
use crate::state::*;
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

/// Permissionless: anyone can close a position whose equity is below maintenance margin.
#[derive(Accounts)]
pub struct Liquidate<'info> {
    pub liquidator: Signer<'info>,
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
        seeds = [POSITION_SEED, market.key().as_ref(), position.owner.as_ref()],
        bump = position.bump,
        has_one = market
    )]
    pub position: Box<Account<'info, Position>>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = collateral_mint)]
    pub liquidator_token: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_liquidate(ctx: Context<Liquidate>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let out;
    {
        let ex = &mut ctx.accounts.exchange;
        let m = &mut ctx.accounts.market;
        let p = &mut ctx.accounts.position;
        require_fresh(m, now, true)?;
        engine::accrue_funding(m, now)?;

        let before = p.collateral;
        let (_, bad_funding) = engine::settle_funding(p, m)?;
        out = engine::liquidate(m, p, ex.liq_fee_bps).map_err(|e| error!(e))?;
        track_collateral(&mut ex.total_trader_collateral, before, p.collateral)?;
        ex.total_bad_debt = ex
            .total_bad_debt
            .saturating_add(bad_funding)
            .saturating_add(out.bad_debt);
        engine::refresh_funding_rate(m)?;
        p.last_update_ts = now;
    }

    if out.liquidator_fee > 0 {
        require!(ctx.accounts.vault.amount >= out.liquidator_fee, TailguardError::VaultInsufficient);
        let a = &ctx.accounts;
        let bump = [a.exchange.bump];
        let seeds: &[&[u8]] = &[EXCHANGE_SEED, &bump];
        token::transfer_checked(
            CpiContext::new_with_signer(
                a.token_program.key(),
                TransferChecked {
                    from: a.vault.to_account_info(),
                    mint: a.collateral_mint.to_account_info(),
                    to: a.liquidator_token.to_account_info(),
                    authority: a.exchange.to_account_info(),
                },
                &[seeds],
            ),
            out.liquidator_fee,
            a.collateral_mint.decimals,
        )?;
    }

    let a = &ctx.accounts;
    emit!(Liquidated {
        market: a.market.key(),
        owner: a.position.owner,
        liquidator: a.liquidator.key(),
        size: out.size,
        index_price: a.market.index_price,
        equity: math::to_i64(out.equity)?,
        maintenance_margin: out.maintenance_margin,
        liquidator_fee: out.liquidator_fee,
        bad_debt: out.bad_debt,
    });
    Ok(())
}
