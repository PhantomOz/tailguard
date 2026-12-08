//! End-to-end tests against the compiled program in LiteSVM.

use {
    anchor_lang::{
        prelude::{Clock, Pubkey},
        solana_program::{instruction::Instruction, system_instruction, system_program},
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    anchor_spl::token::spl_token,
    litesvm::LiteSVM,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    tailguard::{
        constants::*,
        state::{Exchange, Market, MarketLimits, Position},
        ExchangeParams, OracleUpdate,
    },
};

const USDC: u64 = 1_000_000;
const P: u64 = 1_000_000_000_000; // $1.00
const T: i64 = 1_000_000; // one whole token (BASE_SCALE)
const T0: i64 = 1_800_000_000;

struct Env {
    svm: LiteSVM,
    admin: Keypair,
    keeper: Keypair,
    mint: Pubkey,
    exchange: Pubkey,
    vault: Pubkey,
    faucet: Pubkey,
    market: Pubkey,
    base_mint: Pubkey,
}

fn pid() -> Pubkey {
    tailguard::id()
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &pid()).0
}

fn send(svm: &mut LiteSVM, ixs: &[Instruction], payer: &Keypair, signers: &[&Keypair]) -> Result<(), String> {
    svm.expire_blockhash();
    let bh = svm.latest_blockhash();
    let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &bh);
    let mut all: Vec<&Keypair> = vec![payer];
    all.extend(signers.iter().copied().filter(|k| k.pubkey() != payer.pubkey()));
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &all).unwrap();
    svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?}", e.meta.logs))
}

fn set_time(svm: &mut LiteSVM, ts: i64) {
    let mut c: Clock = svm.get_sysvar();
    c.unix_timestamp = ts;
    svm.set_sysvar(&c);
}

fn read<T: AccountDeserialize>(svm: &LiteSVM, k: &Pubkey) -> T {
    let a = svm.get_account(k).unwrap();
    T::try_deserialize(&mut a.data.as_slice()).unwrap()
}

fn token_balance(svm: &LiteSVM, k: &Pubkey) -> u64 {
    let a = svm.get_account(k).unwrap();
    u64::from_le_bytes(a.data[64..72].try_into().unwrap())
}

fn create_token_account(svm: &mut LiteSVM, payer: &Keypair, mint: &Pubkey, owner: &Pubkey) -> Pubkey {
    let acct = Keypair::new();
    let rent = svm.minimum_balance_for_rent_exemption(165);
    let ixs = [
        system_instruction::create_account(&payer.pubkey(), &acct.pubkey(), rent, 165, &spl_token::ID),
        spl_token::instruction::initialize_account3(&spl_token::ID, &acct.pubkey(), mint, owner).unwrap(),
    ];
    send(svm, &ixs, payer, &[&acct]).unwrap();
    acct.pubkey()
}

fn limits() -> MarketLimits {
    MarketLimits { min_mm_bps: 300, max_leverage: 10, max_move_bps: 1_500, max_staleness_secs: 120, max_conf_bps: 300 }
}

fn oracle(price: u64, ts: i64) -> OracleUpdate {
    OracleUpdate {
        price,
        conf_bps: 20,
        publish_ts: ts,
        mm_bps: 500,
        im_bps: 1_000,
        max_oi_usd: 50_000 * USDC,
        skew_scale_usd: 10_000_000 * USDC,
        max_funding_per_day: 10_000_000,
        risk_score: 40,
    }
}

fn push_ix(env: &Env, signer: &Pubkey, u: OracleUpdate) -> Instruction {
    Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::PushOracle { update: u }.data(),
        tailguard::accounts::PushOracle { keeper: *signer, exchange: env.exchange, market: env.market }
            .to_account_metas(None),
    )
}

fn push(env: &mut Env, u: OracleUpdate) -> Result<(), String> {
    let ix = push_ix(env, &env.keeper.pubkey(), u);
    let keeper = env.keeper.insecure_clone();
    send(&mut env.svm, &[ix], &keeper, &[])
}

fn setup() -> Env {
    let mut svm = LiteSVM::new();
    let bytes = include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/tailguard.so"));
    svm.add_program(pid(), bytes).unwrap();
    set_time(&mut svm, T0);

    let admin = Keypair::new();
    let keeper = Keypair::new();
    svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();
    svm.airdrop(&keeper.pubkey(), 10_000_000_000).unwrap();

    let exchange = pda(&[EXCHANGE_SEED]);
    let vault = pda(&[VAULT_SEED]);
    let faucet = pda(&[FAUCET_SEED]);

    // test USDC: mint authority is the program's faucet PDA
    let mint_kp = Keypair::new();
    let rent = svm.minimum_balance_for_rent_exemption(82);
    let ixs = [
        system_instruction::create_account(&admin.pubkey(), &mint_kp.pubkey(), rent, 82, &spl_token::ID),
        spl_token::instruction::initialize_mint2(&spl_token::ID, &mint_kp.pubkey(), &faucet, None, 6).unwrap(),
    ];
    send(&mut svm, &ixs, &admin, &[&mint_kp]).unwrap();
    let mint = mint_kp.pubkey();

    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::InitializeExchange {
            params: ExchangeParams {
                keeper: keeper.pubkey(),
                taker_fee_bps: 10,
                liq_fee_bps: 50,
                max_oi_to_vault_bps: 5_000,
                faucet_enabled: true,
            },
        }
        .data(),
        tailguard::accounts::InitializeExchange {
            admin: admin.pubkey(),
            exchange,
            collateral_mint: mint,
            vault,
            token_program: spl_token::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut svm, &[ix], &admin, &[]).unwrap();

    let base_mint = Pubkey::new_unique();
    let market = pda(&[MARKET_SEED, base_mint.as_ref()]);
    let mut symbol = [0u8; 16];
    symbol[..4].copy_from_slice(b"BONK");
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::CreateMarket { base_mint, symbol, limits: limits() }.data(),
        tailguard::accounts::CreateMarket {
            admin: admin.pubkey(),
            exchange,
            market,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut svm, &[ix], &admin, &[]).unwrap();

    Env { svm, admin, keeper, mint, exchange, vault, faucet, market, base_mint }
}

struct Trader {
    kp: Keypair,
    token: Pubkey,
    position: Pubkey,
}

fn faucet_ix(env: &Env, user: &Pubkey, token: &Pubkey, amount: u64) -> Instruction {
    Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::Faucet { amount }.data(),
        tailguard::accounts::Faucet {
            user: *user,
            exchange: env.exchange,
            collateral_mint: env.mint,
            faucet_authority: env.faucet,
            user_token: *token,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
    )
}

fn new_trader(env: &mut Env, usdc: u64) -> Trader {
    let kp = Keypair::new();
    env.svm.airdrop(&kp.pubkey(), 10_000_000_000).unwrap();
    let token = create_token_account(&mut env.svm, &kp, &env.mint, &kp.pubkey());
    let mut left = usdc;
    while left > 0 {
        let amt = left.min(FAUCET_MAX_PER_CALL);
        let ix = faucet_ix(env, &kp.pubkey(), &token, amt);
        send(&mut env.svm, &[ix], &kp, &[]).unwrap();
        left -= amt;
    }
    let position = pda(&[POSITION_SEED, env.market.as_ref(), kp.pubkey().as_ref()]);
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::OpenPositionAccount {}.data(),
        tailguard::accounts::OpenPositionAccount {
            owner: kp.pubkey(),
            exchange: env.exchange,
            market: env.market,
            position,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut env.svm, &[ix], &kp, &[]).unwrap();
    Trader { kp, token, position }
}

fn trader_accounts(env: &Env, t: &Trader) -> Vec<anchor_lang::solana_program::instruction::AccountMeta> {
    tailguard::accounts::TraderAction {
        owner: t.kp.pubkey(),
        exchange: env.exchange,
        market: env.market,
        position: t.position,
        collateral_mint: env.mint,
        vault: env.vault,
        owner_token: t.token,
        token_program: spl_token::ID,
    }
    .to_account_metas(None)
}

fn deposit(env: &mut Env, t: &Trader, amount: u64) -> Result<(), String> {
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::DepositCollateral { amount }.data(),
        trader_accounts(env, t),
    );
    send(&mut env.svm, &[ix], &t.kp, &[])
}

fn withdraw(env: &mut Env, t: &Trader, amount: u64) -> Result<(), String> {
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::WithdrawCollateral { amount }.data(),
        trader_accounts(env, t),
    );
    send(&mut env.svm, &[ix], &t.kp, &[])
}

fn trade(env: &mut Env, t: &Trader, size_delta: i64) -> Result<(), String> {
    let acceptable = if size_delta > 0 { u64::MAX } else { 0 };
    trade_px(env, t, size_delta, acceptable)
}

fn trade_px(env: &mut Env, t: &Trader, size_delta: i64, acceptable_price: u64) -> Result<(), String> {
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::Trade { size_delta, acceptable_price }.data(),
        trader_accounts(env, t),
    );
    send(&mut env.svm, &[ix], &t.kp, &[])
}

fn fund_house(env: &mut Env, amount: u64) {
    let lp = new_trader(env, amount);
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::FundVault { amount }.data(),
        tailguard::accounts::FundVault {
            funder: lp.kp.pubkey(),
            exchange: env.exchange,
            collateral_mint: env.mint,
            vault: env.vault,
            funder_token: lp.token,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
    );
    send(&mut env.svm, &[ix], &lp.kp, &[]).unwrap();
}

/// vault balance == trader claims + house liquidity, and house liquidity never goes negative
fn assert_solvent(env: &Env) {
    let ex: Exchange = read(&env.svm, &env.exchange);
    let vault = token_balance(&env.svm, &env.vault);
    assert!(vault >= ex.total_trader_collateral, "vault {vault} < trader claims {}", ex.total_trader_collateral);
}

fn ready_env() -> Env {
    let mut env = setup();
    fund_house(&mut env, 200_000 * USDC);
    push(&mut env, oracle(P, T0)).unwrap();
    env
}

#[test]
fn market_starts_paused_and_first_push_unpauses() {
    let mut env = setup();
    let m: Market = read(&env.svm, &env.market);
    assert!(m.paused);
    let t = new_trader(&mut env, 1_000 * USDC);
    deposit(&mut env, &t, 100 * USDC).unwrap();
    assert!(trade(&mut env, &t, 10 * T).unwrap_err().contains("MarketPaused"));
    push(&mut env, oracle(P, T0)).unwrap();
    let m: Market = read(&env.svm, &env.market);
    assert!(!m.paused);
    assert_eq!(m.index_price, P);
}

#[test]
fn full_long_lifecycle_with_profit() {
    let mut env = ready_env();
    let t = new_trader(&mut env, 1_000 * USDC);
    deposit(&mut env, &t, 500 * USDC).unwrap();
    // 5x: $2,500 notional on $500
    trade(&mut env, &t, 2_500 * T).unwrap();
    let p: Position = read(&env.svm, &t.position);
    assert_eq!(p.size, 2_500 * T);
    let m: Market = read(&env.svm, &env.market);
    assert_eq!(m.oi_long, 2_500 * T as u64);
    assert!(m.funding_rate_per_day > 0, "long skew → longs pay funding");
    assert_solvent(&env);

    set_time(&mut env.svm, T0 + 60);
    push(&mut env, oracle(P * 11 / 10, T0 + 60)).unwrap();
    trade(&mut env, &t, -2_500 * T).unwrap();
    let p: Position = read(&env.svm, &t.position);
    assert_eq!(p.size, 0);
    assert!(p.collateral > 740 * USDC, "+10% on $2,500 ≈ +$250, got {}", p.collateral);
    let before = token_balance(&env.svm, &t.token);
    withdraw(&mut env, &t, p.collateral).unwrap();
    assert_eq!(token_balance(&env.svm, &t.token), before + p.collateral);
    let ex: Exchange = read(&env.svm, &env.exchange);
    assert_eq!(ex.total_trader_collateral, 0);
    assert_solvent(&env);
}

#[test]
fn initial_margin_and_leverage_enforced() {
    let mut env = ready_env();
    let t = new_trader(&mut env, 1_000 * USDC);
    deposit(&mut env, &t, 100 * USDC).unwrap();
    // IM 10% → max ~$1,000 notional on $100; $1,100 must fail
    assert!(trade(&mut env, &t, 1_100 * T).unwrap_err().contains("InsufficientInitialMargin"));
    trade(&mut env, &t, 900 * T).unwrap();
    // can't withdraw below IM
    assert!(withdraw(&mut env, &t, 50 * USDC).unwrap_err().contains("InsufficientInitialMargin"));
}

#[test]
fn slippage_bound() {
    let mut env = ready_env();
    let t = new_trader(&mut env, 1_000 * USDC);
    deposit(&mut env, &t, 500 * USDC).unwrap();
    // fill includes a positive skew premium, so acceptable == index must fail for a buy
    assert!(trade_px(&mut env, &t, 1_000 * T, P).unwrap_err().contains("SlippageExceeded"));
    trade_px(&mut env, &t, 1_000 * T, P * 101 / 100).unwrap();
}

#[test]
fn stale_oracle_blocks_trading_and_withdrawals_with_size() {
    let mut env = ready_env();
    let t = new_trader(&mut env, 1_000 * USDC);
    deposit(&mut env, &t, 500 * USDC).unwrap();
    trade(&mut env, &t, 1_000 * T).unwrap();
    set_time(&mut env.svm, T0 + 121);
    assert!(trade(&mut env, &t, 10 * T).unwrap_err().contains("StaleOracle"));
    assert!(withdraw(&mut env, &t, 1 * USDC).unwrap_err().contains("StaleOracle"));
}

#[test]
fn keeper_is_bounded_by_hard_limits() {
    let mut env = ready_env();
    set_time(&mut env.svm, T0 + 10);

    // a stranger can't push
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let ix = push_ix(&env, &stranger.pubkey(), oracle(P, T0 + 10));
    assert!(send(&mut env.svm, &[ix], &stranger, &[]).unwrap_err().contains("NotKeeper"));

    // MM below the floor, leverage above the cap, IM < MM
    let mut u = oracle(P, T0 + 10);
    u.mm_bps = 100;
    assert!(push(&mut env, u).unwrap_err().contains("RiskParamsOutOfBounds"));
    let mut u = oracle(P, T0 + 10);
    u.im_bps = 500; // 20x > 10x cap
    assert!(push(&mut env, u).unwrap_err().contains("RiskParamsOutOfBounds"));
    let mut u = oracle(P, T0 + 10);
    u.mm_bps = 1_200;
    assert!(push(&mut env, u).unwrap_err().contains("RiskParamsOutOfBounds"));

    // replayed / old publish time
    assert!(push(&mut env, oracle(P, T0)).unwrap_err().contains("OracleNotNewer"));
    // from the future
    assert!(push(&mut env, oracle(P, T0 + 100)).unwrap_err().contains("OracleFromFuture"));
}

#[test]
fn circuit_breaker_limits_each_update() {
    let mut env = ready_env();
    set_time(&mut env.svm, T0 + 5);
    push(&mut env, oracle(P * 10, T0 + 5)).unwrap(); // 10x pump in one print
    let m: Market = read(&env.svm, &env.market);
    assert_eq!(m.index_price, P * 115 / 100, "only +15% applied");
    assert_eq!(m.circuit_breaker_hits, 1);
    set_time(&mut env.svm, T0 + 6);
    push(&mut env, oracle(P * 10, T0 + 6)).unwrap();
    let m: Market = read(&env.svm, &env.market);
    assert_eq!(m.index_price, P * 115 / 100 * 115 / 100);
}

#[test]
fn open_interest_cap_from_risk_engine() {
    let mut env = ready_env();
    let a = new_trader(&mut env, 20_000 * USDC);
    deposit(&mut env, &a, 10_000 * USDC).unwrap();
    // cap is $50k per side
    trade(&mut env, &a, 45_000 * T).unwrap();
    let b = new_trader(&mut env, 20_000 * USDC);
    deposit(&mut env, &b, 10_000 * USDC).unwrap();
    assert!(trade(&mut env, &b, 10_000 * T).unwrap_err().contains("OpenInterestCapExceeded"));
    // the other side is still open, and shorts reduce skew
    trade(&mut env, &b, -10_000 * T).unwrap();
}

#[test]
fn house_exposure_limited_by_vault() {
    let mut env = setup();
    fund_house(&mut env, 10_000 * USDC); // 50% → $5k max total OI
    push(&mut env, oracle(P, T0)).unwrap();
    let t = new_trader(&mut env, 5_000 * USDC);
    deposit(&mut env, &t, 2_000 * USDC).unwrap();
    assert!(trade(&mut env, &t, 6_000 * T).unwrap_err().contains("VaultExposureExceeded"));
    trade(&mut env, &t, 4_000 * T).unwrap();
}

#[test]
fn wide_confidence_allows_only_reducing() {
    let mut env = ready_env();
    let t = new_trader(&mut env, 1_000 * USDC);
    deposit(&mut env, &t, 500 * USDC).unwrap();
    trade(&mut env, &t, 1_000 * T).unwrap();
    set_time(&mut env.svm, T0 + 5);
    let mut u = oracle(P, T0 + 5);
    u.conf_bps = 900; // pools disagree by 9%
    push(&mut env, u).unwrap();
    assert!(trade(&mut env, &t, 100 * T).unwrap_err().contains("ConfidenceTooWide"));
    trade(&mut env, &t, -500 * T).unwrap();
}

#[test]
fn liquidation_pays_liquidator_and_keeps_vault_solvent() {
    let mut env = ready_env();
    let t = new_trader(&mut env, 1_000 * USDC);
    deposit(&mut env, &t, 100 * USDC).unwrap();
    trade(&mut env, &t, 950 * T).unwrap(); // ~9.5x

    let liq = new_trader(&mut env, 0);
    let liq_ix = |env: &Env| {
        Instruction::new_with_bytes(
            pid(),
            &tailguard::instruction::Liquidate {}.data(),
            tailguard::accounts::Liquidate {
                liquidator: liq.kp.pubkey(),
                exchange: env.exchange,
                market: env.market,
                position: t.position,
                collateral_mint: env.mint,
                vault: env.vault,
                liquidator_token: liq.token,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        )
    };
    let ix = liq_ix(&env);
    assert!(send(&mut env.svm, &[ix], &liq.kp, &[]).unwrap_err().contains("NotLiquidatable"));

    set_time(&mut env.svm, T0 + 30);
    push(&mut env, oracle(P * 94 / 100, T0 + 30)).unwrap();
    let ix = liq_ix(&env);
    send(&mut env.svm, &[ix], &liq.kp, &[]).unwrap();

    let p: Position = read(&env.svm, &t.position);
    assert_eq!(p.size, 0);
    assert_eq!(p.collateral, 0);
    assert!(token_balance(&env.svm, &liq.token) > 0, "liquidator got paid");
    let m: Market = read(&env.svm, &env.market);
    assert_eq!(m.oi_long, 0);
    let ex: Exchange = read(&env.svm, &env.exchange);
    assert_eq!(ex.total_trader_collateral, 0);
    assert_solvent(&env);
}

#[test]
fn funding_accrues_over_time() {
    let mut env = ready_env();
    let long = new_trader(&mut env, 10_000 * USDC);
    deposit(&mut env, &long, 5_000 * USDC).unwrap();
    trade(&mut env, &long, 20_000 * T).unwrap();
    let c0: Position = read(&env.svm, &long.position);
    // a day of keeper pushes
    for i in 1..=24 {
        let ts = T0 + i * 3_600;
        set_time(&mut env.svm, ts);
        push(&mut env, oracle(P, ts)).unwrap();
    }
    // touching the position settles funding
    deposit(&mut env, &long, 1).unwrap();
    trade(&mut env, &long, -1 * T).unwrap();
    let c1: Position = read(&env.svm, &long.position);
    assert!(c1.collateral + 1 < c0.collateral + 1, "longs paid funding");
    let _ = (&env.admin, env.base_mint);
}
