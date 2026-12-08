# Tailguard — design

Perpetual futures for **long-tail Solana tokens**, where every market's leverage,
open-interest cap, skew premium and funding are set by a **risk engine fed by
CoinGecko onchain data**, and hard-bounded on-chain.

## The problem

Long-tail tokens (memecoins, new launches) are what Solana traders want to trade
with leverage, and the venues that list them either refuse or blow up:

- **Thin liquidity → cheap oracle manipulation.** Mango Markets (Oct 2022, ~$114M)
  is the template: pump the spot market that feeds the oracle, borrow against the
  inflated mark. Any perp whose open interest exceeds the cost of moving its
  oracle is a free option for an attacker.
- **Static parameters.** A venue that gives BONK and a 3-day-old token the same
  20x leverage is wrong for one of them. Volatility and depth change daily.
- **Opaque risk.** Traders can't see why a market has the limits it has.

## The idea

1. **Price the oracle from where the token actually trades.** The index is a
   liquidity-weighted median across the token's Solana DEX pools (CoinGecko
   `/onchain/.../tokens/{addr}/pools`), checked against a 30-minute TWAP from
   pool OHLCV. Dispersion between pools becomes an on-chain confidence value.
2. **Size open interest by the cost of manipulation.** We compute the USD needed
   to push the pools that make up ≥50% of index weight by the maintenance-margin
   distance. Open interest is capped at a fraction of that cost, so profiting
   from moving the index costs more than it pays.
3. **Size margin by measured volatility.** Maintenance margin covers a 99.5%
   one-hour move (EWMA vol from hourly OHLCV) plus the liquidation fee.
4. **Bound the keeper on-chain.** The keeper pushes prices and parameters, but the
   program enforces admin-set hard limits (minimum margin, maximum leverage,
   maximum price move per update, staleness, confidence). A compromised keeper
   cannot set 0% margin or teleport the price.
5. **Show the work.** Each market's risk card shows the inputs and the formula
   behind each limit.

## Units and fixed point

| Quantity | Type | Scale |
|---|---|---|
| price (USD per whole token) | `u64` | `PRICE_SCALE = 1e12` |
| position size (whole tokens) | `i64` | `BASE_SCALE = 1e6` (synthetic; independent of the token's decimals) |
| collateral / USD amounts | `u64` | USDC native, 1e6 |
| bps | `u16`/`u32` | 1e4 = 100% |
| funding rate per day | `i64` | `FUNDING_SCALE = 1e9` (1e9 = 100%/day) |
| cumulative funding | `i128` | USD × 1e21 per whole token (`PRICE_SCALE × RATE_SCALE`, so per-second accrual on sub-cent prices does not round to zero) |

`notional_usd(size, price) = |size| * price / 1e12` (gives USDC units).
`pnl = size * (price_exit - price_entry) / 1e12`.
All intermediate math in `u128`/`i128` with checked ops.

## Accounts (PDAs)

**Exchange** `["exchange"]`
`admin, keeper, collateral_mint, vault (token acct PDA ["vault"]), vault_bump, faucet_bump, bump,
taker_fee_bps (u16), liq_fee_bps (u16), max_oi_to_vault_bps (u32), faucet_enabled (bool),
total_trader_collateral (u64), total_bad_debt (u64), market_count (u32)`

The vault holds both trader collateral and house liquidity.
`house_liquidity = vault.amount - total_trader_collateral`. The house is the
counterparty to every position.

**Market** `["market", base_mint]`
- identity: `exchange, base_mint (the real mainnet mint; used as the ID and CoinGecko key), symbol [u8;16], bump`
- hard limits (admin): `min_mm_bps u16, max_leverage u16 (x), max_move_bps u16 (per oracle update), max_staleness_secs u32, max_conf_bps u16`
- keeper params: `index_price u64, conf_bps u16, last_oracle_ts i64, mm_bps u16, im_bps u16, max_oi_usd u64, skew_scale_usd u64, max_funding_per_day_e9 i64, risk_score u8`
- state: `oi_long u64, oi_short u64 (BASE_SCALE), cum_funding i128, last_funding_ts i64, funding_rate_per_day_e9 i64, circuit_breaker_hits u32, paused bool`

**Position** `["position", market, owner]` (isolated margin; one per user per market)
`owner, market, size i64, entry_price u64, collateral u64, cum_funding_snapshot i128, realized_pnl i64, last_update_ts i64, bump`

Isolated margin is deliberate: a long-tail blowup cannot drain the trader's
other positions.

**Faucet authority** `["faucet"]` — mint authority of the devnet test USDC.

## Instructions

| ix | signer | effect |
|---|---|---|
| `initialize_exchange(params)` | admin | creates Exchange and vault; stores fees and limits |
| `update_exchange(params)` | admin | keeper, fees, `max_oi_to_vault_bps`, `faucet_enabled` |
| `create_market(base_mint, symbol, limits)` | admin | creates Market, paused until first oracle push |
| `update_market_limits(limits, paused)` | admin | |
| `push_oracle(args)` | keeper | accrue funding → apply price and params (see guards) |
| `faucet(amount)` | anyone | mints test USDC to the caller's ATA when `faucet_enabled`; ≤ 10,000 USDC per call |
| `fund_vault(amount)` | anyone | adds house liquidity |
| `open_position_account()` | owner | creates Position |
| `deposit_collateral(amount)` | owner | |
| `withdraw_collateral(amount)` | owner | requires equity_after ≥ IM if size ≠ 0 |
| `trade(size_delta i64, acceptable_price u64)` | owner | open, increase, reduce, flip |
| `liquidate()` | anyone | when equity < MM; closes at index; fee to liquidator |
| `init_lp_mint()` | admin | creates the LP token mint PDA `["lp_mint"]` (authority: exchange) |
| `lp_deposit(amount)` / `lp_withdraw(shares)` | anyone | LP pool at NAV; every market passed as remaining accounts |
| `place_trigger_order(kind, trigger_price, size, max_slippage_bps)` | owner | TP (0) / SL (1) in PDA `["trigger", position, kind]` |
| `cancel_trigger_order()` | owner | closes the order, rent back |
| `execute_trigger_order()` | anyone | when the index crosses the trigger; reduce-only through the trade path |

### push_oracle guards

- signer == `exchange.keeper`
- `publish_ts > last_oracle_ts` and `publish_ts <= now + 30s`
- funding accrues at the old rate up to `now` first
- **circuit breaker:** if `|new - old| / old > max_move_bps`, the stored price moves
  only `max_move_bps` toward `new` and `circuit_breaker_hits++` (repeated pushes
  converge on a real move; a single bad print can't teleport the price)
- `mm_bps >= min_mm_bps`; `im_bps >= mm_bps`; `im_bps >= 10_000 / max_leverage`;
  `im_bps <= 10_000`
- then the funding rate is recomputed from the skew at the new price
- the first push unpauses a market (`last_oracle_ts == 0`)

### Pricing

- `skew = oi_long - oi_short` (base). `premium(s) = clamp(s * price / skew_scale_usd, ±5%)`
- fill price for `size_delta` = `index * (1 + (premium(skew_before) + premium(skew_after)) / 2)`
  (Synthetix-v2 style: you pay for the skew you add, and get paid for skew you remove)
- taker fee = `notional(size_delta, fill) * taker_fee_bps`, paid to the house

### Funding

`rate_per_day = clamp(skew_usd / skew_scale_usd, -1, 1) * max_funding_per_day`.
`cum_funding += rate_per_day * dt * index_price / 86400` (1e21 scale).
Position funding owed = `ceil(size * (cum_now - snapshot) / 1e21)` (longs pay when positive);
settled into collateral on every touch.

### Equity and margin

`equity = collateral + size * (index - entry) / 1e12 - funding_owed`
`MM = notional(size, index) * mm_bps`, `IM = notional * im_bps`.

`trade` checks:
- oracle fresh (`now - last_oracle_ts <= max_staleness_secs`), market not paused
- `fill <= acceptable_price` when buying, `fill >= acceptable_price` when selling
- **risk-increasing** (|size| grows or flips): `conf_bps <= max_conf_bps`;
  `equity_after >= IM`; `oi_side_notional <= max_oi_usd`;
  `(oi_long + oi_short) notional <= house_liquidity * max_oi_to_vault_bps`
- **reduce-only:** allowed when confidence is poor; must end with `size == 0` or `equity_after >= MM`
- reductions realize PnL at fill price into collateral; a loss beyond collateral
  zeroes it and adds to `total_bad_debt`

`liquidate`: fresh oracle, `equity < MM`. Close at index. Liquidator receives
`min(max(equity, 0), notional * liq_fee_bps)` from the vault; the rest of the
remaining equity goes to the house; negative equity is recorded as bad debt.

### LP pool

`NAV = vault − total_trader_collateral − Σ_markets traders_upnl`, where
`traders_upnl = (oi_long·index − long_entry_sum) + (short_entry_sum − oi_short·index)` (ceil, 1e12),
using per-market `long_entry_sum` / `short_entry_sum` = Σ |size|·entry maintained on every trade and
liquidation. Unsettled funding is excluded (bounded by the funding cap; settles on the next touch).
`shares = amount·(supply + 1e6)/(NAV + 1e6)` and `assets = shares·(NAV + 1e6)/(supply + 1e6)`, both floored.
Withdrawals require `total_oi_notional ≤ (house − amount)·max_oi_to_vault_bps`.

### Trigger orders

Long TP fires at `index ≥ trigger`, long SL at `index ≤ trigger`, short TP at `index ≤ trigger`,
short SL at `index ≥ trigger`. Execution closes `min(size or all, |position|)` with
`acceptable = index·(1 ∓ max_slippage)`. If the position's side changed, the order is just closed.

## Events

`OracleUpdated, TradeExecuted, Liquidated, CollateralChanged, LpDeposited, LpWithdrawn, TriggerPlaced, TriggerExecuted, TriggerClosed`.

## Risk engine (off-chain, `risk/`)

Inputs per token (CoinGecko, network `solana`):
- `GET /onchain/networks/solana/tokens/{addr}/pools` → pools: `reserve_in_usd`,
  `base_token_price_usd`, `volume_usd.h24`, dex, pool address
- `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?limit=168` (vol)
- `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5&limit=12` (TWAP)
- `GET /onchain/networks/solana/tokens/{addr}/info` (holders, mint/freeze authority, gt_score)

Outputs (`RiskReport`) with every intermediate value kept for display:

- **Eligible pools:** `reserve_in_usd >= MIN_POOL_LIQ ($25k)`, `volume_usd.h24 >= $1k`, token is the pool's base or quote. The volume floor drops abandoned pools whose reported price is stale (live MEW data had $7M of zero-volume pools quoting 10–28× the real price).
- **Spot:** liquidity-weighted median of pool prices.
- **Confidence (bps):** liquidity-weighted mean absolute deviation from spot.
- **TWAP:** volume-weighted mean of 5m closes over 60 min on the deepest pool.
- **Index:** `median(spot, twap, last 5m close)`.
- **Vol:** EWMA (λ = 0.94) of hourly log returns → `σ_1h`.
- **MM:** `clamp(2.576 * σ_1h * sqrt(H) + liq_fee, min_mm, 50%)`, H = 1h;
  scaled up by 1.5x when mint or freeze authority is not renounced.
- **IM:** `max(2 * MM, 1/max_leverage)`, ≤ 100%.
- **Depth(m):** for each pool treated as constant-product with quote reserve
  `Q = reserve/2`, the USD to push price up by `m` is `Q * (sqrt(1+m) - 1)`.
  Summed over pools in descending liquidity until ≥50% of index weight (that is
  what moves a weighted median). Conservative for concentrated-liquidity pools.
- **max_oi_usd:** `min(0.5 * Depth(MM), 10% of 24h volume)`.
- **skew_scale_usd:** `2 * max_oi_usd / MM` (a one-sided book at the OI cap pays
  half the maintenance margin as premium).
- **max funding/day:** `clamp(0.5 * σ_1h * sqrt(24), 0.1%, 5%)`.
- **Risk score 0–100:** liquidity, holder concentration (top-10 %),
  authorities, gt_score.
- **Listing gate:** total eligible liquidity < $50k → market stays paused.

## Components

- `programs/tailguard` — Anchor program (Rust), LiteSVM tests
- `risk/` — TypeScript risk engine + CoinGecko client (pure functions, unit tested)
- `keeper/` — pushes oracle+params every 30s, liquidates underwater positions
- `scripts/` — devnet bootstrap (test USDC with faucet PDA, exchange, markets, vault funding)
- `app/` — Next.js trading UI: market list, risk card, trade panel, positions

Trading runs on **devnet** with test USDC; prices and risk inputs are **live
mainnet data** from CoinGecko for real mainnet tokens.
