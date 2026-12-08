use anchor_lang::prelude::*;

#[event]
pub struct OracleUpdated {
    pub market: Pubkey,
    pub requested_price: u64,
    pub applied_price: u64,
    pub conf_bps: u16,
    pub mm_bps: u16,
    pub im_bps: u16,
    pub max_oi_usd: u64,
    pub skew_scale_usd: u64,
    pub funding_rate_per_day: i64,
    pub circuit_breaker: bool,
    pub publish_ts: i64,
}

#[event]
pub struct TradeExecuted {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub size_delta: i64,
    pub new_size: i64,
    pub fill_price: u64,
    pub index_price: u64,
    pub fee: u64,
    pub realized_pnl: i64,
    pub funding_paid: i64,
    pub collateral: u64,
    pub bad_debt: u64,
}

#[event]
pub struct Liquidated {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub liquidator: Pubkey,
    pub size: i64,
    pub index_price: u64,
    pub equity: i64,
    pub maintenance_margin: u64,
    pub liquidator_fee: u64,
    pub bad_debt: u64,
}

#[event]
pub struct CollateralChanged {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub delta: i64,
    pub collateral: u64,
}

#[event]
pub struct LpDeposited {
    pub owner: Pubkey,
    pub amount: u64,
    pub shares: u64,
    pub nav_before: u64,
    pub supply_before: u64,
}

#[event]
pub struct LpWithdrawn {
    pub owner: Pubkey,
    pub amount: u64,
    pub shares: u64,
    pub nav_before: u64,
    pub supply_before: u64,
}

#[event]
pub struct TriggerPlaced {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub kind: u8,
    pub side: i8,
    pub trigger_price: u64,
    pub size: u64,
}

#[event]
pub struct TriggerExecuted {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub executor: Pubkey,
    pub kind: u8,
    pub trigger_price: u64,
    pub index_price: u64,
    pub size_delta: i64,
    pub fill_price: u64,
}

#[event]
pub struct TriggerClosed {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub kind: u8,
    /// 0 = cancelled by owner, 1 = void (position closed or flipped)
    pub reason: u8,
}
