# Tailguard app

Next.js (App Router, TypeScript strict, Tailwind 4) trading UI for Tailguard: risk-priced perps on
long-tail Solana tokens. Trading runs on devnet with test USDC; prices and risk inputs are live
mainnet data from CoinGecko onchain endpoints.

## Running

```bash
cp .env.example .env.local      # add CG_API_KEY (and CG_API_TIER=demo for a demo-tier key)
pnpm install
pnpm dev                        # http://localhost:3000
pnpm test                       # vitest: lib/perp-math.ts + lib/lp-math.ts vs the program's Rust test vectors
RPC_URL=http://127.0.0.1:8899 SMOKE_LP=1 pnpm smoke   # end-to-end against a validator (SMOKE_LP adds the LP + TP/SL flow)
pnpm build && pnpm start
```

`predev` / `prebuild` compile `../risk` (the `@tailguard/risk` engine, linked with `link:../risk`)
so its `dist/` is current. Without `CG_API_KEY` (or with `NEXT_PUBLIC_DEMO_DATA=1`) the server feeds
deterministic synthetic pools and candles through the **real** risk engine, so the UI works offline.
If CoinGecko fails at runtime the last good live result is served; failing that, demo data with a
visible "CoinGecko unavailable" note.

## Pages

- `/` markets: a strip of exchange totals read from chain (volume and fees from every `Market`'s
  `cum_volume_usd` / `cum_fees_usd`, open interest at index, house pool value), then the table: index
  price, 24h change, max leverage (engine / admin cap), open interest per side vs cap, funding (per hour
  and APR), risk score, liquidity.
- `/market/[symbol]`: hourly chart (lightweight-charts, deepest pool's OHLCV) with index and your
  liquidation price, order panel (leverage slider bounded by on-chain IM and admin cap; preview of fill
  incl. skew premium, fee, IM, equity, liquidation price, all computed with the program's own
  rounding), position card (PnL, pending funding, equity, margin used, close / reduce / add / withdraw,
  and take-profit / stop-loss: one of each per position, whole-position, 1% max slippage, direction
  checked against the index before sending; replacing is cancel + place in one transaction, and a full
  close cancels both),
  and the risk card: every parameter's on-chain value, engine value, formula with numbers plugged in,
  and a rail showing where the program's hard limits are; plus the pool table with index weights.
- `/earn`: the house LP pool. Pool value (vault − trader collateral − traders' unrealized PnL at
  index, the program's NAV), LP supply, value per LP token, open interest vs what the house liquidity
  can carry, all-time fees, your LP balance and value, where returns come from and the risks. Deposit
  USDC / withdraw LP tokens (or max); the LP token account is created in the same transaction, every
  market is passed as a remaining account, and previews use the program's share math. Withdrawals the
  exposure check would refuse are flagged before sending.
- `/portfolio`: your positions on every market (Position accounts filtered by owner at offset 8) with
  size, entry, mark, PnL, margin used, liquidation price and active TP/SL; void orders (position closed
  or flipped) with a cancel button; your LP position; and recent activity parsed from the Anchor events
  in the last 25 transactions of your wallet and each of your position accounts (trades, liquidations,
  collateral, LP deposits / withdrawals, TP/SL set / executed / cancelled), fetched three at a time with
  backoff on rate limits, shown as they load.
- `/how-it-works`: the method in four steps.

CoinGecko attribution is shown next to every block of CoinGecko data and in the footer.

## Data layer

- `app/api/markets`, `app/api/risk/[mint]`, `app/api/ohlcv/[mint]` (mint or symbol) call
  `lib/server/data.ts`, which runs `CoinGeckoClient.fetchRiskInputs` + `computeRisk` and caches per
  market for 30 s (60 s for a demo-tier key). The key is read only on the server.
- `lib/program.ts`: Anchor client (`@anchor-lang/core` 1.2) — PDAs, account decoding, and instruction
  builders for `faucet`, `open_position_account`, `deposit_collateral`, `withdraw_collateral`, `trade`,
  `liquidate`, `lp_deposit`, `lp_withdraw`, `place_trigger_order`, `cancel_trigger_order`,
  `execute_trigger_order`. The collateral mint is read from the `Exchange` account.
- `lib/lp-math.ts`: mirror of `engine::traders_unrealized_pnl`, `lp_shares_for_deposit`,
  `lp_assets_for_shares`, `trigger_fires` and the NAV / withdrawal-exposure checks in `lp.rs`.
- `lib/history.ts`: signatures → transactions → `EventParser` events for the portfolio activity list.
- `app/api/crank`: besides the oracle push and liquidations, executes this market's trigger orders whose
  price the index has crossed (and closes void ones); signatures come back as `executed`.
- `lib/perp-math.ts`: bigint mirror of `programs/tailguard/src/math.rs` + `engine::execute_trade`
  (premium in 1e9, funding index 1e21, ceil fees/margins, floor PnL).
- When the program or a market account isn't on the cluster, the UI shows a "preview" built from the
  engine report (open interest illustrative) and disables trading.

## Keeping in sync

```bash
pnpm sync-idl      # copy ../target/idl/tailguard.json after a program change
pnpm sync-config   # copy ../config/markets.json
```

Environment: see `.env.example` (`CG_API_KEY`, `CG_API_TIER`, `NEXT_PUBLIC_RPC_URL`,
`NEXT_PUBLIC_PROGRAM_ID`, `NEXT_PUBLIC_DEMO_DATA`).
