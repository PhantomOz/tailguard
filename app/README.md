# Tailguard app

Next.js (App Router, TypeScript strict, Tailwind 4) trading UI for Tailguard: risk-priced perps on
long-tail Solana tokens. Trading runs on devnet with test USDC; prices and risk inputs are live
mainnet data from CoinGecko onchain endpoints.

## Running

```bash
cp .env.example .env.local      # add CG_API_KEY (and CG_API_TIER=demo for a demo-tier key)
pnpm install
pnpm dev                        # http://localhost:3000
pnpm test                       # vitest: lib/perp-math.ts vs the program's Rust test vectors
pnpm build && pnpm start
```

`predev` / `prebuild` compile `../risk` (the `@tailguard/risk` engine, linked with `link:../risk`)
so its `dist/` is current. Without `CG_API_KEY` (or with `NEXT_PUBLIC_DEMO_DATA=1`) the server feeds
deterministic synthetic pools and candles through the **real** risk engine, so the UI works offline.
If CoinGecko fails at runtime the last good live result is served; failing that, demo data with a
visible "CoinGecko unavailable" note.

## Pages

- `/` markets: index price, 24h change, max leverage (engine / admin cap), open interest per side vs
  cap, funding (per hour and APR), risk score, liquidity.
- `/market/[symbol]`: hourly chart (lightweight-charts, deepest pool's OHLCV) with index and your
  liquidation price, order panel (leverage slider bounded by on-chain IM and admin cap; preview of fill
  incl. skew premium, fee, IM, equity, liquidation price, all computed with the program's own
  rounding), position card (PnL, pending funding, equity, margin used, close / reduce / add / withdraw),
  and the risk card: every parameter's on-chain value, engine value, formula with numbers plugged in,
  and a rail showing where the program's hard limits are; plus the pool table with index weights.
- `/how-it-works`: the method in four steps.

CoinGecko attribution is shown next to every block of CoinGecko data and in the footer.

## Data layer

- `app/api/markets`, `app/api/risk/[mint]`, `app/api/ohlcv/[mint]` (mint or symbol) call
  `lib/server/data.ts`, which runs `CoinGeckoClient.fetchRiskInputs` + `computeRisk` and caches per
  market for 30 s (60 s for a demo-tier key). The key is read only on the server.
- `lib/program.ts`: Anchor client (`@anchor-lang/core` 1.2) — PDAs, account decoding, and instruction
  builders for `faucet`, `open_position_account`, `deposit_collateral`, `withdraw_collateral`, `trade`,
  `liquidate`. The collateral mint is read from the `Exchange` account.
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
