/**
 * Keeper: every KEEPER_INTERVAL_SECS, for each market
 *   1. pull CoinGecko onchain data (pools, OHLCV, token info) with per-endpoint caching,
 *   2. run the risk engine,
 *   3. push price + risk params on-chain (the program bounds them by hard limits),
 * then scan positions and liquidate any below maintenance margin.
 *
 *   pnpm keeper            # loop
 *   pnpm keeper --once     # single pass
 *   KEEPER_DATA=fixtures   # serve bundled fixtures instead of the live API (local testing)
 *
 * After liquidations it executes take-profit / stop-loss orders whose trigger the
 * index has crossed, and closes orders voided by a closed or flipped position.
 */
import BN from 'bn.js';
import { createAssociatedTokenAccountIdempotent } from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CoinGeckoClient, clientFromEnv, computeRisk, type RiskReport } from '@tailguard/risk';
import { ROOT, accounts, connection, keeperKeypair, loadDeployConfig, loadMarkets, log, pdas, program } from './chain.js';

const INTERVAL = Number(process.env.KEEPER_INTERVAL_SECS ?? 30);
const ONCE = process.argv.includes('--once');
const PRICE_SCALE = 10n ** 12n;
const FUNDING_INDEX_SCALE = 10n ** 21n;
const BONK_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

/** Per-endpoint TTLs keep a 5-market keeper well under Demo-plan rate limits (~16 calls/min). */
function ttlFor(url: string): number {
  if (url.endsWith('/info')) return 3_600;
  if (url.includes('/ohlcv/hour')) return 600;
  if (url.includes('/ohlcv/minute')) return 60;
  return 25; // pools / prices
}

function cachedFetch(inner: typeof fetch): typeof fetch {
  const cache = new Map<string, { at: number; status: number; body: string }>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const hit = cache.get(url);
    const now = Date.now() / 1000;
    if (hit && now - hit.at < ttlFor(url)) return new Response(hit.body, { status: hit.status });
    const res = await inner(input, init);
    const body = await res.text();
    if (res.ok) cache.set(url, { at: now, status: res.status, body });
    return new Response(body, { status: res.status, headers: res.headers });
  }) as typeof fetch;
}

/** Local-testing data source: the risk package's BONK fixtures, re-keyed to each market's mint. */
function fixtureFetch(): typeof fetch {
  const dir = join(ROOT, 'risk', 'test', 'fixtures');
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const file = url.includes('/ohlcv/hour')
      ? 'bonk-ohlcv-hour.json'
      : url.includes('/ohlcv/minute')
        ? 'bonk-ohlcv-5m.json'
        : url.endsWith('/info')
          ? 'bonk-info.json'
          : 'bonk-pools.json';
    const mint = url.match(/tokens\/([^/?]+)/)?.[1] ?? url.match(/token=([^&]+)/)?.[1];
    let body = readFileSync(join(dir, file), 'utf8');
    if (mint) body = body.split(BONK_MINT).join(mint);
    return new Response(body, { status: 200 });
  }) as typeof fetch;
}

function makeClient(): CoinGeckoClient {
  if (process.env.KEEPER_DATA === 'fixtures') {
    return new CoinGeckoClient({ apiKey: 'fixtures', tier: 'demo', fetchImpl: fixtureFetch() });
  }
  clientFromEnv(); // validates CG_API_KEY / CG_API_TIER
  const tier = (process.env.CG_API_TIER || 'pro').toLowerCase() as 'pro' | 'demo';
  return new CoinGeckoClient({ apiKey: process.env.CG_API_KEY!, tier, fetchImpl: cachedFetch(fetch) });
}

/** Map a risk report to the on-chain OracleUpdate. Ineligible markets go reduce-only (max OI 0). */
export function toUpdate(r: RiskReport, publishTs: number) {
  const o = r.onchain;
  return {
    price: new BN(o.indexPriceE12.toString()),
    confBps: o.confBps,
    publishTs: new BN(publishTs),
    mmBps: o.mmBps,
    imBps: o.imBps,
    maxOiUsd: new BN(r.eligible ? o.maxOiUsdE6.toString() : '0'),
    skewScaleUsd: new BN((o.skewScaleUsdE6 > 0n ? o.skewScaleUsdE6 : 1n).toString()),
    maxFundingPerDay: new BN(o.maxFundingPerDayE9.toString()),
    riskScore: o.riskScore,
  };
}

interface PositionAcct {
  owner: PublicKey;
  market: PublicKey;
  size: BN;
  entryPrice: BN;
  collateral: BN;
  cumFundingSnapshot: BN;
  openSeq: BN;
}
interface MarketAcct {
  indexPrice: BN;
  mmBps: number;
  cumFunding: BN;
  lastFundingTs: BN;
  fundingRatePerDay: BN;
}

interface TriggerAcct {
  owner: PublicKey;
  market: PublicKey;
  position: PublicKey;
  kind: number;
  side: number;
  triggerPrice: BN;
  positionSeq: BN;
}

/** Mirrors engine::trigger_fires. kind 0 = take profit, 1 = stop loss; side 1 long, -1 short. */
export function triggerFires(kind: number, side: number, trigger: bigint, index: bigint): boolean {
  const long = side > 0;
  if ((kind === 0 && long) || (kind === 1 && !long)) return index >= trigger;
  if ((kind === 0 && !long) || (kind === 1 && long)) return index <= trigger;
  return false;
}

/** Same math as the program: equity = collateral - funding owed + PnL at index, vs MM. */
export function isLiquidatable(p: PositionAcct, m: MarketAcct, now: number): boolean {
  const size = BigInt(p.size.toString());
  if (size === 0n) return false;
  const index = BigInt(m.indexPrice.toString());
  const dt = BigInt(Math.max(0, now - Number(m.lastFundingTs.toString())));
  const cum = BigInt(m.cumFunding.toString()) + (BigInt(m.fundingRatePerDay.toString()) * dt * index) / 86_400n;
  const owedNum = size * (cum - BigInt(p.cumFundingSnapshot.toString()));
  const owed = owedNum > 0n ? (owedNum + FUNDING_INDEX_SCALE - 1n) / FUNDING_INDEX_SCALE : owedNum / FUNDING_INDEX_SCALE;
  const pnlNum = size * (index - BigInt(p.entryPrice.toString()));
  const pnl = pnlNum >= 0n ? pnlNum / PRICE_SCALE : -((-pnlNum + PRICE_SCALE - 1n) / PRICE_SCALE);
  const equity = BigInt(p.collateral.toString()) - owed + pnl;
  const abs = size < 0n ? -size : size;
  const mm = (abs * index * BigInt(m.mmBps) + PRICE_SCALE * 10_000n - 1n) / (PRICE_SCALE * 10_000n);
  return equity < mm;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0] : String(e));

async function main() {
  const conn = connection();
  const keeper = keeperKeypair();
  const prog = program(keeper, conn);
  const P = pdas(prog.programId);
  const deploy = loadDeployConfig();
  const cfg = loadMarkets();
  const client = makeClient();
  const mint = new PublicKey(deploy.collateralMint);
  const liqToken = await createAssociatedTokenAccountIdempotent(conn, keeper, mint, keeper.publicKey);
  log(`keeper ${keeper.publicKey.toBase58()} program ${prog.programId.toBase58()} markets ${cfg.markets.length} data=${process.env.KEEPER_DATA ?? 'coingecko'}`);

  for (;;) {
    // a flaky RPC must not kill the loop: fall back to wall-clock time for this pass
    let chainNow = Math.floor(Date.now() / 1000);
    try {
      chainNow = (await conn.getBlockTime(await conn.getSlot())) ?? chainNow;
    } catch (e) {
      log(`cluster clock unavailable, using local time: ${errMsg(e)}`);
    }
    // publish time must be newer than the last push and not ahead of the cluster clock by >30s
    const publishTs = Math.min(Math.floor(Date.now() / 1000), chainNow + 20);

    for (const m of cfg.markets) {
      const market = P.market(new PublicKey(m.mint));
      try {
        const inputs = await client.fetchRiskInputs(m.mint, m.symbol, {
          liqFeeBps: cfg.defaults.liqFeeBps,
          minMmBps: m.minMmBps,
          maxLeverage: m.maxLeverage,
        });
        const report = computeRisk(inputs, publishTs);
        const sig = await prog.methods
          .pushOracle(toUpdate(report, publishTs))
          .accountsPartial({ keeper: keeper.publicKey, exchange: P.exchange, market })
          .rpc();
        log(
          `${m.symbol.padEnd(9)} $${report.index.toPrecision(6)} conf ${report.confBps}bps σ1h ${(report.sigma1h * 100).toFixed(2)}% ` +
            `MM ${report.mmBps}bps lev ${report.maxLeverage}x OI cap $${Math.round(report.maxOiUsd).toLocaleString()} ` +
            `${report.eligible ? '' : `INELIGIBLE(${report.reasons.join('; ')}) `}${sig.slice(0, 8)}`,
        );
      } catch (e) {
        log(`${m.symbol} push failed: ${errMsg(e)}`);
      }
    }

    try {
      const now = Math.floor(Date.now() / 1000);
      const markets = new Map<string, MarketAcct>();
      for (const mk of await accounts(prog).market.all()) markets.set(mk.publicKey.toBase58(), mk.account as unknown as MarketAcct);
      for (const { publicKey, account } of await accounts(prog).position.all()) {
        const p = account as unknown as PositionAcct;
        const mk = markets.get(p.market.toBase58());
        if (!mk || !isLiquidatable(p, mk, now)) continue;
        try {
          const sig = await prog.methods
            .liquidate()
            .accountsPartial({
              liquidator: keeper.publicKey,
              exchange: P.exchange,
              market: p.market,
              position: publicKey,
              collateralMint: mint,
              vault: P.vault,
              liquidatorToken: liqToken,
            })
            .rpc();
          log(`LIQUIDATED ${publicKey.toBase58().slice(0, 8)} owner ${p.owner.toBase58().slice(0, 8)} ${sig.slice(0, 8)}`);
        } catch (e) {
          log(`liquidation failed: ${errMsg(e)}`);
        }
      }
    } catch (e) {
      log(`liquidation scan failed: ${errMsg(e)}`);
    }

    try {
      const markets = new Map<string, MarketAcct>();
      for (const mk of await accounts(prog).market.all()) markets.set(mk.publicKey.toBase58(), mk.account as unknown as MarketAcct);
      const positions = new Map<string, PositionAcct>();
      for (const ps of await accounts(prog).position.all()) positions.set(ps.publicKey.toBase58(), ps.account as unknown as PositionAcct);
      for (const { publicKey, account } of await accounts(prog).triggerOrder.all()) {
        const o = account as unknown as TriggerAcct;
        const mk = markets.get(o.market.toBase58());
        const pos = positions.get(o.position.toBase58());
        if (!mk || !pos) continue;
        const size = BigInt(pos.size.toString());
        const sideNow = size > 0n ? 1 : size < 0n ? -1 : 0;
        // void: the order was placed on an earlier position (closed, flipped or reopened)
        const live = sideNow === o.side && pos.openSeq.toString() === o.positionSeq.toString();
        const fires = triggerFires(o.kind, o.side, BigInt(o.triggerPrice.toString()), BigInt(mk.indexPrice.toString()));
        if (live && !fires) continue;
        try {
          const sig = await prog.methods
            .executeTriggerOrder()
            .accountsPartial({
              executor: keeper.publicKey,
              exchange: P.exchange,
              market: o.market,
              position: o.position,
              order: publicKey,
              owner: o.owner,
              vault: P.vault,
            })
            .rpc();
          log(`${live ? 'EXECUTED' : 'closed void'} ${o.kind === 0 ? 'TP' : 'SL'} owner ${o.owner.toBase58().slice(0, 8)} ${sig.slice(0, 8)}`);
        } catch (e) {
          log(`trigger execution failed: ${errMsg(e)}`);
        }
      }
    } catch (e) {
      log(`trigger scan failed: ${errMsg(e)}`);
    }

    if (ONCE) break;
    await new Promise((r) => setTimeout(r, INTERVAL * 1000));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
