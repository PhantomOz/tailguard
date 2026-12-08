use anchor_lang::prelude::*;

/// Global configuration. The vault holds trader collateral *and* house liquidity;
/// `house_liquidity = vault.amount - total_trader_collateral`. The house is the
/// counterparty to every position.
#[account]
#[derive(InitSpace)]
pub struct Exchange {
    pub admin: Pubkey,
    pub keeper: Pubkey,
    pub collateral_mint: Pubkey,
    pub vault: Pubkey,
    pub bump: u8,
    pub vault_bump: u8,
    pub faucet_bump: u8,
    pub taker_fee_bps: u16,
    pub liq_fee_bps: u16,
    /// Total open interest notional of a market may not exceed this share of house liquidity.
    pub max_oi_to_vault_bps: u32,
    pub faucet_enabled: bool,
    /// Sum of every position's `collateral` (trader claims on the vault).
    pub total_trader_collateral: u64,
    /// Losses the house absorbed because a position went below zero equity.
    pub total_bad_debt: u64,
    pub market_count: u32,
}

/// Admin-set hard limits. The keeper's pushes must stay inside these, so a
/// compromised keeper cannot set 0% margin or teleport the price.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq, InitSpace)]
pub struct MarketLimits {
    /// Floor for the maintenance margin the keeper may set.
    pub min_mm_bps: u16,
    /// Ceiling on leverage: the keeper's initial margin must be >= 1 / max_leverage.
    pub max_leverage: u16,
    /// Circuit breaker: max price move applied per oracle update.
    pub max_move_bps: u16,
    /// Trades and liquidations need an oracle update at most this old.
    pub max_staleness_secs: u32,
    /// Risk-increasing trades are refused when pool dispersion exceeds this.
    pub max_conf_bps: u16,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub exchange: Pubkey,
    /// The token's real mainnet mint. Used as the market id and the CoinGecko key.
    pub base_mint: Pubkey,
    pub symbol: [u8; 16],
    pub bump: u8,
    pub limits: MarketLimits,
    pub paused: bool,

    // ---- pushed by the keeper (risk engine output) ----
    pub index_price: u64,
    pub conf_bps: u16,
    pub last_oracle_ts: i64,
    pub mm_bps: u16,
    pub im_bps: u16,
    /// Per-side open interest cap, USD (1e6).
    pub max_oi_usd: u64,
    /// Skew (USD, 1e6) at which the premium / funding reach 100%.
    pub skew_scale_usd: u64,
    /// Funding rate cap per day, RATE_SCALE (1e9 = 100%).
    pub max_funding_per_day: i64,
    pub risk_score: u8,

    // ---- state ----
    /// Open interest in base units (BASE_SCALE).
    pub oi_long: u64,
    pub oi_short: u64,
    /// Cumulative funding per whole token, FUNDING_INDEX_SCALE. Longs pay when it rises.
    pub cum_funding: i128,
    pub last_funding_ts: i64,
    /// Current funding rate per day, RATE_SCALE. Positive = longs pay shorts.
    pub funding_rate_per_day: i64,
    pub circuit_breaker_hits: u32,

    // ---- accounting for the LP pool ----
    /// Σ |size| × entry_price over open longs (BASE_SCALE × PRICE_SCALE). With `oi_long`
    /// this gives traders' unrealized PnL, which the LP share price must net out.
    pub long_entry_sum: u128,
    /// Σ |size| × entry_price over open shorts.
    pub short_entry_sum: u128,

    // ---- stats ----
    /// Cumulative traded notional, USD (1e6), trades and liquidations.
    pub cum_volume_usd: u64,
    /// Cumulative taker fees, USD (1e6). Paid to the vault, i.e. to LPs.
    pub cum_fees_usd: u64,
    pub trade_count: u64,
}

impl Market {
    pub fn skew(&self) -> i128 {
        self.oi_long as i128 - self.oi_short as i128
    }
}

/// Isolated-margin position: one per owner per market. A blowup in one
/// long-tail market cannot touch the owner's other positions.
#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub bump: u8,
    /// Signed size in whole tokens × BASE_SCALE. Positive = long.
    pub size: i64,
    /// Average entry price, PRICE_SCALE.
    pub entry_price: u64,
    /// Collateral in USDC (1e6), net of realized PnL, fees and funding.
    pub collateral: u64,
    pub cum_funding_snapshot: i128,
    pub realized_pnl: i64,
    pub last_update_ts: i64,
    /// Bumped each time the position opens from flat or flips side, so trigger
    /// orders placed on an earlier position can't fire on a later one.
    pub open_seq: u64,
}

/// Take-profit (kind 0) or stop-loss (kind 1) on a position. Anyone may execute
/// it once the index crosses `trigger_price`; it closes `size` (0 = the whole
/// position) reduce-only, within `max_slippage_bps` of the index.
#[account]
#[derive(InitSpace)]
pub struct TriggerOrder {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub position: Pubkey,
    pub bump: u8,
    pub kind: u8,
    /// `Position::open_seq` when the order was placed.
    pub position_seq: u64,
    /// Side of the position the order was placed on: 1 long, -1 short. If the
    /// position has since flipped, the order is void and only gets closed.
    pub side: i8,
    pub trigger_price: u64,
    /// Base units to close (BASE_SCALE); 0 = everything.
    pub size: u64,
    pub max_slippage_bps: u16,
    pub created_ts: i64,
}

pub const TRIGGER_TAKE_PROFIT: u8 = 0;
pub const TRIGGER_STOP_LOSS: u8 = 1;
