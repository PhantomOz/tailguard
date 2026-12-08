# Submission kit

## Demo video script (≤ 3:00)

| Time | Screen | Voice-over |
|---|---|---|
| 0:00–0:20 | Markets page | "Long-tail tokens are what Solana traders want leverage on, and they're where perps get drained. Mango lost $114M because open interest was bigger than the cost of moving its oracle. Tailguard sizes every market from that cost." |
| 0:20–0:45 | Scroll the markets table | "Five memecoin perps. Each one's leverage, margin, open-interest cap and funding come from CoinGecko onchain data for that token's DEX pools: pool prices, reserves, volume, hourly and 5-minute candles, mint authority. Nothing is hand-set." |
| 0:45–1:30 | BONK risk card | "Here's the work. Index is the median of the liquidity-weighted spot, a 60-minute TWAP and the last close. Pool disagreement becomes on-chain confidence. Hourly volatility sets maintenance margin to cover a 99.5% one-hour move. Depth: the USD it takes to push the pools behind the index by that margin. Open interest is capped at half of it, so moving the price costs more than it pays. The hatched zones are what the program refuses, whatever the keeper sends." |
| 1:30–2:15 | Faucet → long 3x → wallet approve → position card | "On devnet: grab test USDC, go long BONK at 3x. The panel's fill, fee and liquidation price use the program's own integer math; our smoke test checks they match the chain exactly. Deposit and trade land in one transaction, in an isolated position." |
| 2:15–2:30 | Position card: set a stop-loss | "Take-profit and stop-loss live on-chain. Anyone can execute them once the index crosses, through the same margin and slippage checks as a manual close, and an order can never fire on a later position." |
| 2:30–2:45 | Earn page → Portfolio | "LPs are the house. The pool's value nets traders' open profit and loss on every market, so nobody can deposit just before a known trader loss or leave just before a win. Portfolio shows positions, orders, LP value and on-chain history." |
| 2:45–2:52 | Crank response / `cargo test` | "The keeper is bounded on-chain: a 15% circuit breaker per update, margin floors, staleness checks. Liquidations and triggers are permissionless." |
| 2:52–3:00 | Back to markets | "Tailguard: leverage on the long tail, sized by what it costs to move the price. Built on Solana with CoinGecko onchain data. Code, tests and formulas are in the repo." |

## Short description (one line)

Perps for long-tail Solana tokens where every market's leverage, margin and open-interest cap come from CoinGecko onchain pool data, sized so manipulating the oracle costs more than it pays, and bounded on-chain.

## Long description

Long-tail Solana tokens are what traders want leverage on, and they're where perp venues get drained: when open interest exceeds the cost of moving a thin oracle, an attacker pumps spot and cashes out (Mango, $114M).

Tailguard is a perp DEX whose risk parameters come from CoinGecko onchain data for each token's DEX pools:
- **Index**: median of liquidity-weighted pool spot, 60-min TWAP and last 5m close; pool dispersion becomes an on-chain confidence band.
- **Margin**: covers a 99.5% one-hour move from EWMA hourly volatility, ×1.5 when mint/freeze authority is live.
- **Open-interest cap**: half the USD it takes to push the pools behind the index by the maintenance-margin distance, capped at 10% of 24h volume.
- **Skew premium and funding cap**: derived from the same cap and volatility.

An Anchor program on Solana holds collateral and runs trades, funding and liquidations. A keeper pushes the engine's output, and the program enforces hard limits: margin floors, max leverage, a 15% circuit breaker per update, staleness and confidence gates, and OI caps against house liquidity. A compromised keeper can't set 0% margin or teleport the price.

Like Jupiter Perps (JLP) and Hyperliquid (HLP), the house is an **LP pool**: anyone deposits USDC for LP tokens priced at NAV = vault − trader collateral − traders' unrealized PnL across every market, with virtual shares against inflation and withdrawals blocked when they'd strip open interest of backing. **Take-profit / stop-loss** orders are on-chain and permissionlessly executable, tied to the exact position they were placed on. **Portfolio** shows positions, orders, LP value and decoded on-chain history; the home page shows cumulative volume, fees and OI. Every market has a risk card showing each formula with live inputs, the on-chain value and the range the program refuses.

Testing: 21 Rust unit tests, 21 LiteSVM end-to-end tests (lifecycle, keeper bounds, circuit breaker, OI and vault caps, liquidation, funding, LP NAV netting, LP exposure, TP/SL incl. stale orders on reopened positions), 69 risk-engine tests, 40 app tests, a keeper trigger-execution e2e, and an on-chain smoke test that checks the UI's trade preview matches the program exactly.

## Checklist — CoinGecko track (Superteam Earn)

- [ ] Live app URL
- [x] Public repo (push to GitHub)
- [ ] Video ≤ 3 min
- [x] README: setup, `.env.example`, "How CoinGecko API is used", "How Solana is used", screenshots
- [x] CoinGecko attribution on every data view
- [ ] Retake screenshots with live data from a production build
- [ ] Analyst-key form (tally.so/r/4arjxO) before Dec 12 if wanted

## Checklist — Solana perps & prediction markets hackathon

- [ ] Submit before Tue Dec 8 2026, 4:00pm ET
- [ ] GitHub link + live demo + video
