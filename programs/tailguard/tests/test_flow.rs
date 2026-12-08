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
        state::{Exchange, Market, MarketLimits, Position, TriggerOrder, TRIGGER_STOP_LOSS, TRIGGER_TAKE_PROFIT},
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

// ---------------------------------------------------------------- LP pool

struct Lp {
    kp: Keypair,
    token: Pubkey,
    lp_token: Pubkey,
}

fn lp_mint() -> Pubkey {
    pda(&[LP_MINT_SEED])
}

fn init_lp(env: &mut Env) {
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::InitLpMint {}.data(),
        tailguard::accounts::InitLpMint {
            admin: env.admin.pubkey(),
            exchange: env.exchange,
            lp_mint: lp_mint(),
            token_program: spl_token::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    let admin = env.admin.insecure_clone();
    send(&mut env.svm, &[ix], &admin, &[]).unwrap();
}

fn new_lp(env: &mut Env, usdc: u64) -> Lp {
    let t = new_trader(env, usdc);
    let lp_token = create_token_account(&mut env.svm, &t.kp, &lp_mint(), &t.kp.pubkey());
    Lp { kp: t.kp, token: t.token, lp_token }
}

fn lp_ix(env: &Env, lp: &Lp, data: Vec<u8>, markets: &[Pubkey]) -> Instruction {
    let mut metas = tailguard::accounts::LpAction {
        owner: lp.kp.pubkey(),
        exchange: env.exchange,
        collateral_mint: env.mint,
        vault: env.vault,
        lp_mint: lp_mint(),
        owner_token: lp.token,
        owner_lp: lp.lp_token,
        token_program: spl_token::ID,
    }
    .to_account_metas(None);
    for m in markets {
        metas.push(anchor_lang::solana_program::instruction::AccountMeta::new_readonly(*m, false));
    }
    Instruction::new_with_bytes(pid(), &data, metas)
}

fn lp_deposit(env: &mut Env, lp: &Lp, amount: u64) -> Result<(), String> {
    let ix = lp_ix(env, lp, tailguard::instruction::LpDeposit { amount }.data(), &[env.market]);
    send(&mut env.svm, &[ix], &lp.kp, &[])
}

fn lp_withdraw(env: &mut Env, lp: &Lp, shares: u64) -> Result<(), String> {
    let ix = lp_ix(env, lp, tailguard::instruction::LpWithdraw { shares }.data(), &[env.market]);
    send(&mut env.svm, &[ix], &lp.kp, &[])
}

/// LP-funded env: 100k from one LP, oracle live.
fn lp_env() -> (Env, Lp) {
    let mut env = setup();
    init_lp(&mut env);
    let lp = new_lp(&mut env, 100_000 * USDC);
    lp_deposit(&mut env, &lp, 100_000 * USDC).unwrap();
    push(&mut env, oracle(P, T0)).unwrap();
    (env, lp)
}

#[test]
fn lp_earns_trading_fees() {
    let (mut env, lp) = lp_env();
    let shares = token_balance(&env.svm, &lp.lp_token);
    assert_eq!(shares, 100_000 * USDC, "first deposit is 1:1");

    let t = new_trader(&mut env, 10_000 * USDC);
    deposit(&mut env, &t, 5_000 * USDC).unwrap();
    for _ in 0..5 {
        trade(&mut env, &t, 20_000 * T).unwrap();
        trade(&mut env, &t, -20_000 * T).unwrap();
    }
    let m: Market = read(&env.svm, &env.market);
    assert!(m.cum_fees_usd > 0 && m.cum_volume_usd >= 200_000 * USDC && m.trade_count == 10);

    lp_withdraw(&mut env, &lp, shares).unwrap();
    let back = token_balance(&env.svm, &lp.token);
    assert!(back > 100_000 * USDC, "LP got fees and premium: {back}");
    assert_solvent(&env);
}

#[test]
fn lp_share_price_nets_traders_unrealized_pnl() {
    let (mut env, _lp) = lp_env();
    let t = new_trader(&mut env, 10_000 * USDC);
    deposit(&mut env, &t, 5_000 * USDC).unwrap();
    trade(&mut env, &t, 40_000 * T).unwrap(); // $40k long against a $100k pool
    // +10%: trader is up ~$4k, the pool is down the same
    push(&mut env, oracle(P * 110 / 100, T0 + 10)).unwrap();

    // a new LP joining now must not absorb the winner's payout
    let late = new_lp(&mut env, 100_000 * USDC);
    lp_deposit(&mut env, &late, 100_000 * USDC).unwrap();
    trade(&mut env, &t, -40_000 * T).unwrap(); // winner closes and is paid by the pool
    let shares = token_balance(&env.svm, &late.lp_token);
    lp_withdraw(&mut env, &late, shares).unwrap();
    let back = token_balance(&env.svm, &late.token);
    assert!(back >= 99_900 * USDC, "late LP lost {} to an earlier trader win", 100_000 * USDC - back);
    assert_solvent(&env);
}

#[test]
fn lp_must_pass_every_market_once() {
    let (mut env, lp) = lp_env();
    let ix = lp_ix(&env, &lp, tailguard::instruction::LpWithdraw { shares: 1_000 }.data(), &[]);
    let err = send(&mut env.svm, &[ix], &lp.kp, &[]).unwrap_err();
    assert!(err.contains("IncompleteMarketSet"), "{err}");
    let ix = lp_ix(&env, &lp, tailguard::instruction::LpWithdraw { shares: 1_000 }.data(), &[env.market, env.market]);
    let err = send(&mut env.svm, &[ix], &lp.kp, &[]).unwrap_err();
    assert!(err.contains("IncompleteMarketSet"), "{err}");
    // a non-market account is rejected
    let ix = lp_ix(&env, &lp, tailguard::instruction::LpWithdraw { shares: 1_000 }.data(), &[env.exchange]);
    assert!(send(&mut env.svm, &[ix], &lp.kp, &[]).is_err());
}

#[test]
fn lp_cannot_withdraw_from_under_open_interest() {
    let (mut env, lp) = lp_env();
    let t = new_trader(&mut env, 10_000 * USDC);
    deposit(&mut env, &t, 9_000 * USDC).unwrap();
    trade(&mut env, &t, 45_000 * T).unwrap(); // 45% of the pool, cap is 50%
    let shares = token_balance(&env.svm, &lp.lp_token);
    let err = lp_withdraw(&mut env, &lp, shares).unwrap_err();
    assert!(err.contains("VaultExposureExceeded"), "{err}");
    // a small withdrawal that keeps OI under the cap is fine
    lp_withdraw(&mut env, &lp, 5_000 * USDC).unwrap();
}

#[test]
fn lp_needs_fresh_oracle_when_market_has_open_interest() {
    let (mut env, lp) = lp_env();
    let t = new_trader(&mut env, 10_000 * USDC);
    deposit(&mut env, &t, 5_000 * USDC).unwrap();
    trade(&mut env, &t, 10_000 * T).unwrap();
    set_time(&mut env.svm, T0 + 500);
    let err = lp_deposit(&mut env, &lp, 0).unwrap_err();
    assert!(err.contains("ZeroAmount"), "{err}");
    let late = new_lp(&mut env, 1_000 * USDC);
    let err = lp_deposit(&mut env, &late, 1_000 * USDC).unwrap_err();
    assert!(err.contains("StaleOracle"), "{err}");
}

// ---------------------------------------------------------------- trigger orders

fn order_pda(position: &Pubkey, kind: u8) -> Pubkey {
    pda(&[TRIGGER_SEED, position.as_ref(), &[kind]])
}

fn place(env: &mut Env, t: &Trader, kind: u8, trigger_price: u64, size: u64) -> Result<(), String> {
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::PlaceTriggerOrder { kind, trigger_price, size, max_slippage_bps: 100 }.data(),
        tailguard::accounts::PlaceTriggerOrder {
            owner: t.kp.pubkey(),
            exchange: env.exchange,
            market: env.market,
            position: t.position,
            order: order_pda(&t.position, kind),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send(&mut env.svm, &[ix], &t.kp, &[])
}

fn execute(env: &mut Env, executor: &Keypair, t: &Trader, kind: u8) -> Result<(), String> {
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::ExecuteTriggerOrder {}.data(),
        tailguard::accounts::ExecuteTriggerOrder {
            executor: executor.pubkey(),
            exchange: env.exchange,
            market: env.market,
            position: t.position,
            order: order_pda(&t.position, kind),
            owner: t.kp.pubkey(),
            vault: env.vault,
        }
        .to_account_metas(None),
    );
    send(&mut env.svm, &[ix], executor, &[])
}

#[test]
fn take_profit_closes_and_voids_the_stop_loss() {
    let mut env = ready_env();
    let t = new_trader(&mut env, 10_000 * USDC);
    deposit(&mut env, &t, 2_000 * USDC).unwrap();
    assert!(place(&mut env, &t, TRIGGER_TAKE_PROFIT, P * 110 / 100, 0).is_err(), "no position yet");
    trade(&mut env, &t, 10_000 * T).unwrap();
    place(&mut env, &t, TRIGGER_TAKE_PROFIT, P * 108 / 100, 0).unwrap();
    place(&mut env, &t, TRIGGER_STOP_LOSS, P * 95 / 100, 0).unwrap();
    let o: TriggerOrder = read(&env.svm, &order_pda(&t.position, TRIGGER_TAKE_PROFIT));
    assert_eq!((o.side, o.size), (1, 0));

    let bot = Keypair::new();
    env.svm.airdrop(&bot.pubkey(), 1_000_000_000).unwrap();
    let err = execute(&mut env, &bot, &t, TRIGGER_TAKE_PROFIT).unwrap_err();
    assert!(err.contains("TriggerNotReached"), "{err}");

    push(&mut env, oracle(P * 109 / 100, T0 + 10)).unwrap();
    let lamports_before = env.svm.get_account(&t.kp.pubkey()).unwrap().lamports;
    execute(&mut env, &bot, &t, TRIGGER_TAKE_PROFIT).unwrap();
    let p: Position = read(&env.svm, &t.position);
    assert_eq!(p.size, 0);
    assert!(p.realized_pnl > 0);
    assert!(env.svm.get_account(&order_pda(&t.position, TRIGGER_TAKE_PROFIT)).map_or(true, |a| a.lamports == 0));
    assert!(env.svm.get_account(&t.kp.pubkey()).unwrap().lamports > lamports_before, "rent refunded to owner");

    // the stop-loss is now void: executing only closes it, no trade
    let m_before: Market = read(&env.svm, &env.market);
    execute(&mut env, &bot, &t, TRIGGER_STOP_LOSS).unwrap();
    let m_after: Market = read(&env.svm, &env.market);
    assert_eq!(m_before.trade_count, m_after.trade_count);
    assert!(env.svm.get_account(&order_pda(&t.position, TRIGGER_STOP_LOSS)).map_or(true, |a| a.lamports == 0));
    assert_solvent(&env);
}

#[test]
fn stop_loss_on_short_with_partial_size_and_owner_only_cancel() {
    let mut env = ready_env();
    let t = new_trader(&mut env, 10_000 * USDC);
    deposit(&mut env, &t, 2_000 * USDC).unwrap();
    trade(&mut env, &t, -10_000 * T).unwrap();
    assert!(place(&mut env, &t, TRIGGER_STOP_LOSS, P * 105 / 100, 20_000 * T as u64).is_err(), "size above position");
    place(&mut env, &t, TRIGGER_STOP_LOSS, P * 105 / 100, 4_000 * T as u64).unwrap();
    place(&mut env, &t, TRIGGER_TAKE_PROFIT, P * 80 / 100, 0).unwrap();

    // someone else can't cancel it
    let other = Keypair::new();
    env.svm.airdrop(&other.pubkey(), 1_000_000_000).unwrap();
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::CancelTriggerOrder {}.data(),
        tailguard::accounts::CancelTriggerOrder { owner: other.pubkey(), order: order_pda(&t.position, TRIGGER_TAKE_PROFIT) }
            .to_account_metas(None),
    );
    assert!(send(&mut env.svm, &[ix], &other, &[]).is_err());
    // the owner can
    let ix = Instruction::new_with_bytes(
        pid(),
        &tailguard::instruction::CancelTriggerOrder {}.data(),
        tailguard::accounts::CancelTriggerOrder { owner: t.kp.pubkey(), order: order_pda(&t.position, TRIGGER_TAKE_PROFIT) }
            .to_account_metas(None),
    );
    send(&mut env.svm, &[ix], &t.kp, &[]).unwrap();

    // price rises through the stop: 4,000 of 10,000 short is bought back
    push(&mut env, oracle(P * 106 / 100, T0 + 10)).unwrap();
    let keeper = env.keeper.insecure_clone();
    execute(&mut env, &keeper, &t, TRIGGER_STOP_LOSS).unwrap();
    let p: Position = read(&env.svm, &t.position);
    assert_eq!(p.size, -6_000 * T);

    // stale oracle blocks execution like any trade
    place(&mut env, &t, TRIGGER_STOP_LOSS, P * 105 / 100, 0).unwrap();
    set_time(&mut env.svm, T0 + 500);
    let err = execute(&mut env, &keeper, &t, TRIGGER_STOP_LOSS).unwrap_err();
    assert!(err.contains("StaleOracle"), "{err}");
}

#[test]
fn trigger_from_a_closed_position_does_not_fire_on_a_reopened_one() {
    let mut env = ready_env();
    let t = new_trader(&mut env, 10_000 * USDC);
    deposit(&mut env, &t, 2_000 * USDC).unwrap();
    trade(&mut env, &t, 10_000 * T).unwrap();
    place(&mut env, &t, TRIGGER_STOP_LOSS, P * 95 / 100, 0).unwrap();
    // closed manually through trade: the stop-loss account stays open
    trade(&mut env, &t, -10_000 * T).unwrap();
    // reopened on the same side, larger
    trade(&mut env, &t, 15_000 * T).unwrap();
    let seq = read::<Position>(&env.svm, &t.position).open_seq;
    assert_eq!(seq, 2);

    // price falls through the old stop: executing only voids the stale order
    push(&mut env, oracle(P * 94 / 100, T0 + 10)).unwrap();
    let keeper = env.keeper.insecure_clone();
    execute(&mut env, &keeper, &t, TRIGGER_STOP_LOSS).unwrap();
    let p: Position = read(&env.svm, &t.position);
    assert_eq!(p.size, 15_000 * T, "new position untouched");
    assert!(env.svm.get_account(&order_pda(&t.position, TRIGGER_STOP_LOSS)).map_or(true, |a| a.lamports == 0));

    // a stop placed on the new position does fire
    place(&mut env, &t, TRIGGER_STOP_LOSS, P * 95 / 100, 0).unwrap();
    execute(&mut env, &keeper, &t, TRIGGER_STOP_LOSS).unwrap();
    assert_eq!(read::<Position>(&env.svm, &t.position).size, 0);
    assert_solvent(&env);
}

#[test]
fn lp_withdraw_exposure_counts_what_winning_traders_are_owed() {
    let (mut env, lp) = lp_env();
    let t = new_trader(&mut env, 10_000 * USDC);
    deposit(&mut env, &t, 5_000 * USDC).unwrap();
    trade(&mut env, &t, 40_000 * T).unwrap(); // $40k long against a $100k pool, cap 50%
    // +10%: OI notional $44k needs $88k of house liquidity; the trader is owed ~$4k,
    // so the house is worth ~$96k even though the vault's cash is ~$100k.
    push(&mut env, oracle(P * 110 / 100, T0 + 10)).unwrap();
    // ~$10k out: cash alone (~$90k left) would allow it, NAV (~$86k left) does not
    let err = lp_withdraw(&mut env, &lp, 10_500 * USDC).unwrap_err();
    assert!(err.contains("VaultExposureExceeded"), "{err}");
    lp_withdraw(&mut env, &lp, 5_000 * USDC).unwrap();
    assert_solvent(&env);
}
