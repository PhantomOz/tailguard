use crate::{constants::*, error::TailguardError, state::*};
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct ExchangeParams {
    pub keeper: Pubkey,
    pub taker_fee_bps: u16,
    pub liq_fee_bps: u16,
    pub max_oi_to_vault_bps: u32,
    pub faucet_enabled: bool,
}

fn validate(p: &ExchangeParams) -> Result<()> {
    require!(p.taker_fee_bps <= 100, TailguardError::InvalidParam); // ≤ 1%
    require!(p.liq_fee_bps <= 500, TailguardError::InvalidParam); // ≤ 5%
    require!(p.max_oi_to_vault_bps > 0, TailguardError::InvalidParam);
    Ok(())
}

fn validate_limits(l: &MarketLimits) -> Result<()> {
    require!(l.min_mm_bps >= MIN_MM_FLOOR_BPS, TailguardError::InvalidParam);
    require!(
        l.max_leverage >= 1 && l.max_leverage <= MAX_LEVERAGE_CEILING,
        TailguardError::InvalidParam
    );
    // MM must leave room under the leverage-implied IM
    require!(
        (l.min_mm_bps as u32) <= (BPS as u32) / (l.max_leverage as u32),
        TailguardError::InvalidParam
    );
    require!(l.max_move_bps > 0 && l.max_move_bps <= 5_000, TailguardError::InvalidParam);
    require!(l.max_staleness_secs > 0, TailguardError::InvalidParam);
    require!(l.max_conf_bps > 0, TailguardError::InvalidParam);
    Ok(())
}

#[derive(Accounts)]
pub struct InitializeExchange<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Exchange::INIT_SPACE, seeds = [EXCHANGE_SEED], bump)]
    pub exchange: Account<'info, Exchange>,
    pub collateral_mint: Account<'info, Mint>,
    #[account(
        init,
        payer = admin,
        seeds = [VAULT_SEED],
        bump,
        token::mint = collateral_mint,
        token::authority = exchange,
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_exchange(ctx: Context<InitializeExchange>, params: ExchangeParams) -> Result<()> {
    validate(&params)?;
    let (_, faucet_bump) = Pubkey::find_program_address(&[FAUCET_SEED], ctx.program_id);
    let ex = &mut ctx.accounts.exchange;
    ex.admin = ctx.accounts.admin.key();
    ex.keeper = params.keeper;
    ex.collateral_mint = ctx.accounts.collateral_mint.key();
    ex.vault = ctx.accounts.vault.key();
    ex.bump = ctx.bumps.exchange;
    ex.vault_bump = ctx.bumps.vault;
    ex.faucet_bump = faucet_bump;
    ex.taker_fee_bps = params.taker_fee_bps;
    ex.liq_fee_bps = params.liq_fee_bps;
    ex.max_oi_to_vault_bps = params.max_oi_to_vault_bps;
    ex.faucet_enabled = params.faucet_enabled;
    ex.total_trader_collateral = 0;
    ex.total_bad_debt = 0;
    ex.market_count = 0;
    Ok(())
}

#[derive(Accounts)]
pub struct UpdateExchange<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [EXCHANGE_SEED], bump = exchange.bump, has_one = admin @ TailguardError::NotAdmin)]
    pub exchange: Account<'info, Exchange>,
}

pub fn handle_update_exchange(ctx: Context<UpdateExchange>, params: ExchangeParams) -> Result<()> {
    validate(&params)?;
    let ex = &mut ctx.accounts.exchange;
    ex.keeper = params.keeper;
    ex.taker_fee_bps = params.taker_fee_bps;
    ex.liq_fee_bps = params.liq_fee_bps;
    ex.max_oi_to_vault_bps = params.max_oi_to_vault_bps;
    ex.faucet_enabled = params.faucet_enabled;
    Ok(())
}

#[derive(Accounts)]
#[instruction(base_mint: Pubkey)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [EXCHANGE_SEED], bump = exchange.bump, has_one = admin @ TailguardError::NotAdmin)]
    pub exchange: Account<'info, Exchange>,
    #[account(
        init,
        payer = admin,
        space = 8 + Market::INIT_SPACE,
        seeds = [MARKET_SEED, base_mint.as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    pub system_program: Program<'info, System>,
}

pub fn handle_create_market(
    ctx: Context<CreateMarket>,
    base_mint: Pubkey,
    symbol: [u8; 16],
    limits: MarketLimits,
) -> Result<()> {
    validate_limits(&limits)?;
    let m = &mut ctx.accounts.market;
    m.exchange = ctx.accounts.exchange.key();
    m.base_mint = base_mint;
    m.symbol = symbol;
    m.bump = ctx.bumps.market;
    m.limits = limits;
    // paused until the first oracle push supplies a price and risk params
    m.paused = true;
    ctx.accounts.exchange.market_count += 1;
    Ok(())
}

#[derive(Accounts)]
pub struct UpdateMarketLimits<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [EXCHANGE_SEED], bump = exchange.bump, has_one = admin @ TailguardError::NotAdmin)]
    pub exchange: Account<'info, Exchange>,
    #[account(mut, has_one = exchange)]
    pub market: Account<'info, Market>,
}

pub fn handle_update_market_limits(
    ctx: Context<UpdateMarketLimits>,
    limits: MarketLimits,
    paused: bool,
) -> Result<()> {
    validate_limits(&limits)?;
    let m = &mut ctx.accounts.market;
    m.limits = limits;
    m.paused = paused;
    Ok(())
}

/// Anyone can add house liquidity (the counterparty pool / insurance fund).
#[derive(Accounts)]
pub struct FundVault<'info> {
    pub funder: Signer<'info>,
    #[account(seeds = [EXCHANGE_SEED], bump = exchange.bump, has_one = vault, has_one = collateral_mint)]
    pub exchange: Account<'info, Exchange>,
    pub collateral_mint: Account<'info, Mint>,
    #[account(mut)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = collateral_mint, token::authority = funder)]
    pub funder_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_fund_vault(ctx: Context<FundVault>, amount: u64) -> Result<()> {
    require!(amount > 0, TailguardError::ZeroAmount);
    token::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.funder_token.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.funder.to_account_info(),
            },
        ),
        amount,
        ctx.accounts.collateral_mint.decimals,
    )
}
