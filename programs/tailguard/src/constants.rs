use anchor_lang::prelude::*;

#[constant]
pub const EXCHANGE_SEED: &[u8] = b"exchange";
#[constant]
pub const VAULT_SEED: &[u8] = b"vault";
#[constant]
pub const FAUCET_SEED: &[u8] = b"faucet";
#[constant]
pub const MARKET_SEED: &[u8] = b"market";
#[constant]
pub const POSITION_SEED: &[u8] = b"position";
#[constant]
pub const LP_MINT_SEED: &[u8] = b"lp_mint";
#[constant]
pub const TRIGGER_SEED: &[u8] = b"trigger";

/// Virtual shares/assets added to the LP pool so the first depositor can't
/// inflate the share price and round later depositors down to zero.
pub const LP_VIRTUAL: u128 = 1_000_000;
/// LP token decimals (matches USDC).
pub const LP_DECIMALS: u8 = 6;
/// Max slippage a trigger order may allow (10%).
pub const MAX_TRIGGER_SLIPPAGE_BPS: u16 = 1_000;

/// Prices are USD per whole token, scaled by 1e12 so sub-cent memecoins keep precision.
pub const PRICE_SCALE: u128 = 1_000_000_000_000;
/// Position sizes are whole tokens scaled by 1e6 (synthetic; independent of the token's decimals).
pub const BASE_SCALE: u128 = 1_000_000;
/// Basis points denominator.
pub const BPS: u128 = 10_000;
/// 1e9 = 100%. Used for funding rates (per day) and skew premiums.
pub const RATE_SCALE: i128 = 1_000_000_000;
/// Cumulative funding is stored as USD per whole token scaled by PRICE_SCALE * RATE_SCALE (1e21),
/// so per-second accrual on sub-cent prices does not round to zero.
pub const FUNDING_INDEX_SCALE: i128 = 1_000_000_000_000_000_000_000;
pub const SECONDS_PER_DAY: i128 = 86_400;

/// The skew premium applied to fills is clamped to ±5%.
pub const MAX_PREMIUM: i128 = 50_000_000;
/// Oracle publish times may be at most this far ahead of the cluster clock.
pub const MAX_FUTURE_PUBLISH_SECS: i64 = 30;
/// Faucet cap per call: 10,000 test USDC.
pub const FAUCET_MAX_PER_CALL: u64 = 10_000 * 1_000_000;
/// Absolute ceiling on leverage the admin can configure.
pub const MAX_LEVERAGE_CEILING: u16 = 50;
/// Absolute floor on maintenance margin the admin can configure (0.5%).
pub const MIN_MM_FLOOR_BPS: u16 = 50;
