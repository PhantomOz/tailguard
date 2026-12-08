//! Tailguard: perpetual futures for long-tail Solana tokens.
//!
//! Each market's price, margin, open-interest cap, skew scale and funding cap are
//! produced off-chain by a risk engine that reads CoinGecko onchain pool data,
//! and pushed by a keeper. This program enforces admin-set hard limits on every
//! push, so the keeper is bounded: it cannot set margin below the floor,
//! leverage above the ceiling, or move the price more than `max_move_bps` per update.
//! See docs/DESIGN.md.

pub mod constants;
pub mod engine;
pub mod error;
pub mod events;
pub mod instructions;
pub mod math;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("2Q7nm4YKuMp856QMy1KZAXi33Wbd6pgpBSEZss8562eP");

#[program]
pub mod tailguard {
    use super::*;

    pub fn initialize_exchange(ctx: Context<InitializeExchange>, params: ExchangeParams) -> Result<()> {
        instructions::admin::handle_initialize_exchange(ctx, params)
    }

    pub fn update_exchange(ctx: Context<UpdateExchange>, params: ExchangeParams) -> Result<()> {
        instructions::admin::handle_update_exchange(ctx, params)
    }

    pub fn create_market(
        ctx: Context<CreateMarket>,
        base_mint: Pubkey,
        symbol: [u8; 16],
        limits: MarketLimits,
    ) -> Result<()> {
        instructions::admin::handle_create_market(ctx, base_mint, symbol, limits)
    }

    pub fn update_market_limits(
        ctx: Context<UpdateMarketLimits>,
        limits: MarketLimits,
        paused: bool,
    ) -> Result<()> {
        instructions::admin::handle_update_market_limits(ctx, limits, paused)
    }

    pub fn fund_vault(ctx: Context<FundVault>, amount: u64) -> Result<()> {
        instructions::admin::handle_fund_vault(ctx, amount)
    }

    pub fn push_oracle(ctx: Context<PushOracle>, update: OracleUpdate) -> Result<()> {
        instructions::oracle::handle_push_oracle(ctx, update)
    }

    pub fn faucet(ctx: Context<Faucet>, amount: u64) -> Result<()> {
        instructions::faucet::handle_faucet(ctx, amount)
    }

    pub fn open_position_account(ctx: Context<OpenPositionAccount>) -> Result<()> {
        instructions::trader::handle_open_position_account(ctx)
    }

    pub fn deposit_collateral(ctx: Context<TraderAction>, amount: u64) -> Result<()> {
        instructions::trader::handle_deposit_collateral(ctx, amount)
    }

    pub fn withdraw_collateral(ctx: Context<TraderAction>, amount: u64) -> Result<()> {
        instructions::trader::handle_withdraw_collateral(ctx, amount)
    }

    pub fn trade(ctx: Context<TraderAction>, size_delta: i64, acceptable_price: u64) -> Result<()> {
        instructions::trader::handle_trade(ctx, size_delta, acceptable_price)
    }

    pub fn liquidate(ctx: Context<Liquidate>) -> Result<()> {
        instructions::liquidate::handle_liquidate(ctx)
    }

    pub fn init_lp_mint(ctx: Context<InitLpMint>) -> Result<()> {
        instructions::lp::handle_init_lp_mint(ctx)
    }

    /// Provide house liquidity. Pass every market as a remaining account.
    pub fn lp_deposit<'info>(ctx: Context<'info, LpAction<'info>>, amount: u64) -> Result<()> {
        instructions::lp::handle_lp_deposit(ctx, amount)
    }

    /// Redeem LP shares. Pass every market as a remaining account.
    pub fn lp_withdraw<'info>(ctx: Context<'info, LpAction<'info>>, shares: u64) -> Result<()> {
        instructions::lp::handle_lp_withdraw(ctx, shares)
    }

    pub fn place_trigger_order(
        ctx: Context<PlaceTriggerOrder>,
        kind: u8,
        trigger_price: u64,
        size: u64,
        max_slippage_bps: u16,
    ) -> Result<()> {
        instructions::trigger::handle_place_trigger_order(ctx, kind, trigger_price, size, max_slippage_bps)
    }

    pub fn cancel_trigger_order(ctx: Context<CancelTriggerOrder>) -> Result<()> {
        instructions::trigger::handle_cancel_trigger_order(ctx)
    }

    pub fn execute_trigger_order(ctx: Context<ExecuteTriggerOrder>) -> Result<()> {
        instructions::trigger::handle_execute_trigger_order(ctx)
    }
}
