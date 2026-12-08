# @tailguard/risk

Off-chain risk engine for Tailguard. It turns CoinGecko onchain data for a Solana
token (pools, hourly and 5-minute OHLCV, token info) into the per-market
parameters the keeper pushes with `push_oracle`: index price, confidence,
maintenance/initial margin, open-interest cap, skew scale, funding cap and a
risk score. Spec: [`../docs/DESIGN.md`](../docs/DESIGN.md) → "Risk engine".

`computeRisk(inputs, nowSec)` is pure and deterministic. Every intermediate
value is in the returned `RiskReport`, and `explanation[]` has one row per
derived value with its formula and the numbers plugged in (the app's risk card).

## Formulas

| Output | Formula |
|---|---|
| Eligible pools | `reserve_in_usd >= $25k` and a positive price for our token (base or quote side) |
| Spot | liquidity-weighted median of eligible pool prices |
| Confidence (bps) | `ceil(Σ w·|p_i − spot| / Σ w / spot · 1e4)` |
| TWAP | volume-weighted mean of the last 12 × 5m closes on the deepest pool (simple mean if volume is 0) |
| Index | `median(spot, twap, last 5m close)` |
| σ₁ₕ | EWMA (λ = 0.94) of hourly log returns, seeded with the window's mean square |
| MM | `clamp(2.576·σ₁ₕ·√1h + liq_fee, min_mm, 50%)`, × 1.5 (≤ 50%) if mint or freeze authority is live; bps rounded up |
| IM | `min(max(2·MM, ceil(1e4 / max_leverage)), 100%)`; effective leverage `floor(1e4 / IM)` |
| Depth(m) | `Σ (reserve/2)·(√(1+m) − 1)` over the deepest pools until ≥ 50% of index weight |
| max OI | `floor(min(0.5·Depth(MM), 10% · 24h volume))`; 0 when the market is ineligible |
| skew scale | `floor(2·max OI / MM)` |
| max funding/day | `clamp(0.5·σ₁ₕ·√24, 0.1%, 5%)` |
| risk score | `35·liquidity + 25·top10% + 20·authorities + 20·(1 − gt_score/100)`, each term in [0,1]; unknown = 0.5 |
| eligible | eligible liquidity ≥ $50k, ≥ 1 eligible pool, ≥ 6 hourly candles |

On-chain units (`report.onchain`): price × 1e12, USD × 1e6, funding × 1e9 (all
`bigint`). Prices are converted through their decimal string, so tiny prices
like `0.00001834` become exactly `18340000n` (`2.4e-7 * 1e12` in float is
`239999.99…`).

## Usage

```ts
import { clientFromEnv, computeRisk } from '@tailguard/risk';

const inputs = await clientFromEnv().fetchRiskInputs(mint, 'BONK', { liqFeeBps: 50, minMmBps: 300, maxLeverage: 10 });
const report = computeRisk(inputs, Math.floor(Date.now() / 1000));
```

The client uses the Pro API (`x-cg-pro-api-key`) or the Demo API
(`x-cg-demo-api-key`), retries 429/5xx with exponential backoff (honouring
`Retry-After`), and times out each request after 10s. OHLCV is fetched for the
deepest eligible pool only, so one report costs 4 API calls.

CLI (live data):

```sh
CG_API_KEY=... CG_API_TIER=pro pnpm risk DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 BONK
pnpm risk <mint> <symbol> --json
```

Limits (`maxLeverage`, `minMmBps`, `liqFeeBps`) come from `../config/markets.json` when the mint is listed.

## Development

```sh
pnpm install
pnpm test        # vitest (unit, property-based via fast-check, fixture end-to-end)
pnpm typecheck   # tsc over src + test
pnpm build       # tsc → dist/ with .d.ts
```

Fixtures in `test/fixtures/` mirror CoinGecko's JSON:API response shapes: a
deep BONK-like token, a thin ~$60k memecoin with a live mint authority, and an
ineligible ~$31k token. Regenerate with `node test/fixtures/generate.mjs`.
