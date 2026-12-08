# Tailguard

**Perpetual futures for long-tail Solana tokens, with limits set by what it costs to move their price.**

Live app: https://tailguard-blond.vercel.app · Demo video (3 min): `<VIDEO_URL>` · Program (devnet): `2Q7nm4YKuMp856QMy1KZAXi33Wbd6pgpBSEZss8562eP`

![Markets](docs/img/markets.png)

## Why

Long-tail tokens are what Solana traders want to trade with leverage. The venues that list them either refuse or get drained:

- **Thin books make the oracle cheap to move.** Mango Markets (Oct 2022, ~$114M) is the template: pump the spot market that feeds the oracle, then borrow against the inflated mark. Any perp whose open interest is larger than the cost of moving its oracle is a free option for an attacker.
- **Static parameters.** Giving BONK and a three-day-old token the same 20x is wrong for one of them, and volatility and depth change daily.
- **Opaque risk.** Traders can't see why a market has the limits it has.

Tailguard reads every market's DEX pools from **CoinGecko onchain data** and recomputes its leverage, maintenance margin, open-interest cap, skew premium and funding cap from that data. The open-interest cap is sized from the USD it takes to push the pools behind the index by the maintenance-margin distance, so manipulating the index costs more than it pays. A keeper pushes the numbers on-chain, and the program rejects any value outside admin-set hard limits.

## What you can do in the app

1. **Markets** — BONK, WIF, POPCAT, MEW and FARTCOIN perps. Each row shows index price, 24h change, engine leverage vs the hard cap, open interest vs cap, funding, risk score and pool liquidity.
2. **Trade** — get 1,000 test USDC from the faucet, pick long or short, collateral and leverage. The panel previews fill price (with skew premium), fee, initial margin, equity after and liquidation price using the same integer math as the program; the smoke test checks the preview against the chain to the last unit. Deposit and trade go in one transaction.
3. **Set take-profit and stop-loss** — orders live on-chain; the keeper (or anyone) executes them once the index crosses the trigger, through the same checks as a manual close.
4. **Earn as the house** — deposit test USDC into the LP pool and receive LP tokens. LPs earn taker fees, trader losses and liquidation remainders, and pay trader profits.
5. **Portfolio** — every position across markets, your LP stake, and an activity feed decoded from the program's events.
6. **Read the risk card** — every limit with its formula, the live inputs substituted in, the on-chain value next to the engine's current value, and the hard-limit zone the program refuses.

![Market page](docs/img/market-bonk.png)

![Earn: the LP pool](docs/img/earn.png)

## How CoinGecko API is used

CoinGecko onchain (GeckoTerminal) data is the whole input to the risk engine; no market parameter is hand-set.

| Endpoint | Used for |
|---|---|
| `GET /onchain/networks/solana/tokens/{mint}/pools` | Every pool's price, `reserve_in_usd`, 24h volume and DEX. Feeds the spot price (liquidity-weighted median), pool dispersion → on-chain **confidence**, manipulation **depth**, 24h volume cap, and listing eligibility. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?limit=168` | A week of hourly candles on the deepest pool → EWMA (λ=0.94) **hourly volatility** → maintenance margin and the funding cap. Also the price chart. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5&limit=12` | Last hour of 5-minute candles → volume-weighted **TWAP** and last close for the index median. |
| `GET /onchain/networks/solana/tokens/{mint}/info` | Mint and freeze authority (a live authority multiplies margin by 1.5×), holder concentration and GT score → **risk score**. |

From those inputs (all in `risk/src/engine.ts`, 67 unit tests):

- **Index** = median(spot, 60-min TWAP, last 5m close). One manipulated input can't move it.
- **Confidence** = liquidity-weighted mean absolute deviation of pool prices from spot. Above the market's hard limit, trading goes reduce-only.
- **Maintenance margin** = clamp(2.576 · σ1h + liquidation fee, admin floor, 50%) — covers a 99.5% one-hour move.
- **Initial margin** = max(2 · MM, 1 / max leverage).
- **Depth(m)** = Σ (reserve/2) · (√(1+m) − 1) over pools, deepest first, until they hold ≥50% of index weight: the USD needed to push the weighted median up by `m`.
- **Max open interest** = min(0.5 · Depth(MM), 10% of 24h volume), per side.
- **Skew scale** = 2 · maxOI / MM, so a one-sided book at the cap pays half the maintenance margin as premium.
- **Max funding/day** = clamp(0.5 · σ1h · √24, 0.1%, 5%).
- **Pool filter**: a pool counts only with ≥ $25k reserves **and** ≥ $1k of 24h volume. CoinGecko keeps reporting abandoned pools' last reserves and price; on MEW, $7M of zero-volume pools quoted 10–28× the real price. Without the volume floor they would have set spot and inflated depth.
- **Eligibility**: under $50k liquidity or under 6 hourly candles → pushed with max OI 0 (reduce-only).

Caching keeps a 5-market keeper inside rate limits: token info 1h, hourly OHLCV 10 min, 5m OHLCV 60 s, pools 25 s. The app's API routes cache for 30 s (Pro) or 60 s (Demo). Every view that shows CoinGecko data says "Data provided by CoinGecko" with a link.

## How Solana is used

An Anchor program (`programs/tailguard`, Anchor 1.2) holds collateral and runs every trade, funding accrual and liquidation. It never trusts the keeper's numbers blindly.

- **Accounts.** `Exchange` (fees, keeper, vault), one `Market` PDA per token (keyed by the real mainnet mint), one isolated-margin `Position` PDA per user per market. A token-account PDA vault holds trader collateral and house liquidity; the house is the counterparty.
- **Keeper bounded on-chain.** `push_oracle` requires the keeper signer, a publish time newer than the last push and no more than 30 s in the future, and risk params inside hard limits (MM ≥ floor, IM ≥ MM, IM ≥ 1/max leverage). A **circuit breaker** moves the stored price at most `max_move_bps` per update, so one bad print can't teleport the mark. A compromised keeper can't set 0% margin.
- **Trade checks.** Fresh oracle, slippage bound, and for risk-increasing trades: confidence within limit, equity ≥ IM, per-side OI ≤ cap, and total OI ≤ a fraction of house liquidity. Reduce-only trades always go through.
- **Pricing and funding.** Synthetix-v2-style skew premium on fills (you pay for skew you add, earn on skew you remove); funding accrues continuously from skew at 1e21 precision and settles into collateral on every touch. All rounding goes against the trader; tests check that a round trip never profits and that splitting an order never beats a single order.
- **Permissionless liquidation** at index when equity < MM, with a fee to the liquidator and bad debt tracked explicitly.
- **LP pool.** `lp_deposit` / `lp_withdraw` mint and burn LP tokens against the pool's NAV = vault − trader collateral − traders' unrealized PnL across **every** market (all markets must be passed, each once, so none can be hidden). Netting unrealized PnL stops a late LP from absorbing an earlier trader's win (a test shows that without it the late LP loses ~$2k on a $100k deposit). Virtual shares defeat the first-depositor inflation attack, markets with open interest need a fresh oracle, and withdrawals can't pull liquidity out from under open positions: the check counts what winning traders are owed, not just the vault's cash.
- **Take-profit / stop-loss.** `place_trigger_order` stores the order in a PDA; `execute_trigger_order` is permissionless and runs the shared trade path reduce-only with a slippage bound. An order is bound to the position it was placed on through `Position.open_seq` (bumped on every open from flat or side flip), so a TP/SL left behind by a manual close or liquidation never fires on a later position; executing it just closes it.
- **Stats on-chain.** Each market tracks cumulative volume, fees and trade count.
- **Devnet faucet.** Test USDC is minted by a faucet PDA (≤10k per call), so anyone can try it with a devnet wallet.
- **Pull crank.** `app/api/crank` pushes a fresh oracle and runs liquidations whenever someone has a market page open, so the hosted app works without an always-on server. `keeper/` runs the same loop for every market.

## Architecture

```
CoinGecko onchain API ──► risk/ (engine, pure TS) ──► keeper/ or app/api/crank ──push_oracle──► Anchor program (devnet)
                                │                                                                    ▲
                                └──► app/ API routes ──► Next.js UI (risk card, trade panel) ──trade──┘
```

| Dir | What | Tests |
|---|---|---|
| `programs/tailguard` | Anchor program: 18 instructions (trading, LP pool, trigger orders), fixed-point math, engine | 21 unit + 21 LiteSVM end-to-end |
| `risk/` | Risk engine + CoinGecko client + CLI | 67 vitest |
| `keeper/` | Bootstrap (mint, exchange, markets, LP mint, house liquidity as first LP) and keeper loop (oracles, liquidations, trigger orders) | typecheck |
| `app/` | Next.js 16 UI, API routes, on-demand crank, smoke test | 23 vitest + on-chain smoke |
| `docs/DESIGN.md` | Full design: units, accounts, guards, formulas | |

## Setup

Requirements: Node ≥ 20, pnpm, Rust (pinned by `rust-toolchain.toml`), Anchor 1.2, Agave CLI. A CoinGecko API key (Demo or Pro) for live data; without one, the app serves deterministic demo data.

```bash
cp .env.example .env              # CG_API_KEY, CG_API_TIER (pro|demo)
cp app/.env.example app/.env.local
(cd risk && pnpm i && pnpm build)
(cd keeper && pnpm i)
(cd app && pnpm i)
```

### Run against the hosted devnet program

```bash
cd app && pnpm dev                 # http://localhost:3000, NEXT_PUBLIC_RPC_URL=https://api.devnet.solana.com
```

Connect Phantom or Solflare on devnet, click **Get 1,000 test USDC**, and trade.

### Run everything locally

```bash
make build                                    # SBPF v0 build for local tools
make localnet                                 # in its own terminal: solana-test-validator with the program loaded
cd keeper && RPC_URL=http://127.0.0.1:8899 pnpm bootstrap   # mint, exchange, 5 markets, house liquidity
RPC_URL=http://127.0.0.1:8899 pnpm keeper     # live CoinGecko data; KEEPER_DATA=fixtures to run offline
cd ../app && NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8899 pnpm dev
```

### Tests

```bash
make test        # program unit + LiteSVM end-to-end
make test-risk   # risk engine
make test-app    # app math
cd app && RPC_URL=http://127.0.0.1:8899 pnpm smoke   # faucet → open → verify preview == chain → close → withdraw
pnpm --dir risk risk DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 BONK   # print a live risk report
```

### Deploy to devnet

Devnet only accepts SBPF v3 programs, which needs Agave CLI ≥ 4 (`agave-install init 4.4.2`). Anchor resets the active release to the one it pins, so the Makefile calls the 4.4.2 binary directly:

```bash
make deploy-devnet   # v3 build, deploy, bootstrap → config/devnet.json
```

## Limits and next steps

- Trading is on devnet with valueless test USDC; prices and risk inputs are live mainnet data.
- One keeper key; production would add a multi-publisher median and a timelock on hard-limit changes.
- The depth model treats every pool as constant-product. For concentrated-liquidity pools that is conservative near the price, but it overstates depth when a pool's active range ends inside the margin distance; the 0.5× factor and the 24h-volume cap bound that error.
- Next: a cross-margin account, limit orders to open positions, and auto-listing any token that passes the eligibility gate.

## Attribution

Market data: [Data provided by CoinGecko](https://www.coingecko.com/en/api). Not financial advice; nothing here is real money.
