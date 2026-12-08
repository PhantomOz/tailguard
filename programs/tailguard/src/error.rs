use anchor_lang::prelude::*;

#[error_code]
pub enum TailguardError {
    #[msg("Signer is not the exchange admin")]
    NotAdmin,
    #[msg("Signer is not the exchange keeper")]
    NotKeeper,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Invalid parameter")]
    InvalidParam,
    #[msg("Market is paused")]
    MarketPaused,
    #[msg("Oracle price is stale")]
    StaleOracle,
    #[msg("Oracle publish time is not newer than the stored one")]
    OracleNotNewer,
    #[msg("Oracle publish time is too far in the future")]
    OracleFromFuture,
    #[msg("Oracle confidence is too wide for risk-increasing trades")]
    ConfidenceTooWide,
    #[msg("Risk parameters violate the market's hard limits")]
    RiskParamsOutOfBounds,
    #[msg("Fill price is worse than the acceptable price")]
    SlippageExceeded,
    #[msg("Equity is below the initial margin requirement")]
    InsufficientInitialMargin,
    #[msg("Equity is below the maintenance margin requirement")]
    InsufficientMaintenanceMargin,
    #[msg("Open interest cap reached for this side")]
    OpenInterestCapExceeded,
    #[msg("Open interest would exceed the house liquidity limit")]
    VaultExposureExceeded,
    #[msg("Position is not liquidatable")]
    NotLiquidatable,
    #[msg("Insufficient collateral")]
    InsufficientCollateral,
    #[msg("Faucet is disabled")]
    FaucetDisabled,
    #[msg("Amount exceeds the faucet cap")]
    FaucetCapExceeded,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Vault does not hold enough tokens")]
    VaultInsufficient,
    #[msg("Pass every market of the exchange exactly once")]
    IncompleteMarketSet,
    #[msg("LP pool value is not positive")]
    LpNavNonPositive,
    #[msg("Trigger price not reached")]
    TriggerNotReached,
    #[msg("Invalid trigger order")]
    InvalidTriggerOrder,
}
