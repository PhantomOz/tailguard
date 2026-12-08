use crate::{constants::*, error::TailguardError, state::*};
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount};

/// Devnet-only: mints test USDC so anyone can try the exchange. The mint's
/// authority must be the program's faucet PDA; disabled with `faucet_enabled`.
#[derive(Accounts)]
pub struct Faucet<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [EXCHANGE_SEED], bump = exchange.bump, has_one = collateral_mint)]
    pub exchange: Account<'info, Exchange>,
    #[account(mut, mint::authority = faucet_authority)]
    pub collateral_mint: Account<'info, Mint>,
    /// CHECK: PDA used only as the mint authority signer.
    #[account(seeds = [FAUCET_SEED], bump = exchange.faucet_bump)]
    pub faucet_authority: UncheckedAccount<'info>,
    #[account(mut, token::mint = collateral_mint, token::authority = user)]
    pub user_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_faucet(ctx: Context<Faucet>, amount: u64) -> Result<()> {
    require!(ctx.accounts.exchange.faucet_enabled, TailguardError::FaucetDisabled);
    require!(amount > 0, TailguardError::ZeroAmount);
    require!(amount <= FAUCET_MAX_PER_CALL, TailguardError::FaucetCapExceeded);
    let bump = [ctx.accounts.exchange.faucet_bump];
    let seeds: &[&[u8]] = &[FAUCET_SEED, &bump];
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            MintTo {
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.user_token.to_account_info(),
                authority: ctx.accounts.faucet_authority.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )
}
