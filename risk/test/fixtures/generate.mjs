// Regenerates the JSON fixtures in this directory (deterministic, seeded).
// Shapes mirror CoinGecko onchain (GeckoTerminal) JSON:API responses.
// Run: node test/fixtures/generate.mjs
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const write = (name, obj) => writeFileSync(join(dir, name), JSON.stringify(obj, null, 2) + '\n');

// mulberry32 + Box-Muller
function rng(seed) {
  let a = seed >>> 0;
  const u = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u());
}

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qMxzhSY1WsR6JDvM3ZuoqSESqU';
const NOW = 1765195200; // 2025-12-08T12:00:00Z, aligned to the hour

function pool({ address, name, dex, base, quote, basePx, quotePx, reserve, vol }) {
  return {
    id: `solana_${address}`,
    type: 'pool',
    attributes: {
      address,
      name,
      base_token_price_usd: String(basePx),
      quote_token_price_usd: String(quotePx),
      reserve_in_usd: String(reserve),
      volume_usd: { m5: '0', h1: '0', h6: '0', h24: String(vol) },
    },
    relationships: {
      base_token: { data: { id: `solana_${base}`, type: 'token' } },
      quote_token: { data: { id: `solana_${quote}`, type: 'token' } },
      dex: { data: { id: dex, type: 'dex' } },
    },
  };
}

// Newest-first OHLCV list, as CoinGecko returns it.
function ohlcv(seed, endTs, step, n, startPx, sigma, volBase) {
  const g = rng(seed);
  const rows = [];
  let p = startPx;
  for (let i = n - 1; i >= 0; i--) {
    const o = p;
    const c = o * Math.exp(sigma * g());
    const h = Math.max(o, c) * (1 + Math.abs(sigma * g()) / 4);
    const l = Math.min(o, c) * (1 - Math.abs(sigma * g()) / 4);
    const v = volBase * (0.5 + Math.abs(g()));
    rows.push([endTs - i * step, +o.toPrecision(8), +h.toPrecision(8), +l.toPrecision(8), +c.toPrecision(8), +v.toFixed(2)]);
    p = c;
  }
  return { data: { id: 'x', type: 'ohlcv_request_response', attributes: { ohlcv_list: rows.reverse() } }, meta: {} };
}

function info(address, { mint, freeze, top10, holders, gt }) {
  const attributes = {
    address,
    mint_authority: mint,
    freeze_authority: freeze,
    gt_score: gt,
    holders: { count: holders, distribution_percentage: { top_10: top10, '11_20': '5.1', '21_40': '6.0', rest: '50.0' } },
  };
  return { data: { id: `solana_${address}`, type: 'token', attributes } };
}

// ---- BONK-like: deep, renounced, low concentration --------------------------------
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
write('bonk-pools.json', {
  data: [
    pool({ address: 'BonkRaySoL1111111111111111111111111111111111', name: 'Bonk / SOL', dex: 'raydium', base: BONK, quote: SOL, basePx: 0.00001834, quotePx: 142.31, reserve: 8_215_402.17, vol: 24_100_330.5 }),
    pool({ address: 'BonkOrcaUsdc11111111111111111111111111111111', name: 'Bonk / USDC', dex: 'orca', base: BONK, quote: USDC, basePx: 0.00001836, quotePx: 1.0, reserve: 3_104_220.9, vol: 6_022_118.0 }),
    // BONK is the QUOTE token here — its price is quote_token_price_usd.
    pool({ address: 'BonkMeteoraSolQ1111111111111111111111111111', name: 'SOL / Bonk', dex: 'meteora', base: SOL, quote: BONK, basePx: 142.2, quotePx: 0.00001831, reserve: 1_250_000, vol: 2_010_000 }),
    // Dust pool with a stale price: below $25k, must be ignored.
    pool({ address: 'BonkDust11111111111111111111111111111111111', name: 'Bonk / JUP', dex: 'raydium-clmm', base: BONK, quote: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', basePx: 0.000021, quotePx: 0.8, reserve: 12_000, vol: 150 }),
  ],
});
write('bonk-ohlcv-hour.json', ohlcv(1, NOW - 3600, 3600, 168, 0.0000172, 0.015, 900_000));
write('bonk-ohlcv-5m.json', ohlcv(2, NOW - 300, 300, 12, 0.00001829, 0.003, 80_000));
write('bonk-info.json', info(BONK, { mint: 'no', freeze: 'no', top10: '24.31', holders: 948_221, gt: 91.7 }));

// ---- Thin new memecoin: ~$60k liquidity, mint authority NOT renounced ------------------
const NEWMEME = 'NewMeme1111111111111111111111111111111111pump';
write('newmeme-pools.json', {
  data: [
    pool({ address: 'NewMemePumpSwap111111111111111111111111111', name: 'NEWMEME / SOL', dex: 'pumpswap', base: NEWMEME, quote: SOL, basePx: 0.000412, quotePx: 142.31, reserve: 61_250.4, vol: 410_220.0 }),
    pool({ address: 'NewMemeDust1111111111111111111111111111111', name: 'NEWMEME / USDC', dex: 'raydium', base: NEWMEME, quote: USDC, basePx: 0.000430, quotePx: 1.0, reserve: 4_100.0, vol: 2_300.0 }),
  ],
});
write('newmeme-ohlcv-hour.json', ohlcv(3, NOW - 3600, 3600, 30, 0.0003, 0.05, 15_000));
write('newmeme-ohlcv-5m.json', ohlcv(4, NOW - 300, 300, 12, 0.000415, 0.01, 2_000));
write('newmeme-info.json', info(NEWMEME, { mint: 'yes', freeze: 'no', top10: '61.8', holders: 1_204, gt: 38.5 }));

// ---- Ineligible: only ~$31k of liquidity ----------------------------------------------
const TINY = 'Tiny111111111111111111111111111111111111pump';
write('tiny-pools.json', {
  data: [
    pool({ address: 'TinyPumpSwap1111111111111111111111111111111', name: 'TINY / SOL', dex: 'pumpswap', base: TINY, quote: SOL, basePx: 0.0000071, quotePx: 142.31, reserve: 31_400.0, vol: 52_000.0 }),
  ],
});
write('tiny-ohlcv-hour.json', ohlcv(5, NOW - 3600, 3600, 4, 0.000007, 0.08, 2_000));
write('tiny-ohlcv-5m.json', ohlcv(6, NOW - 300, 300, 12, 0.0000071, 0.02, 200));
// Sparse info: CoinGecko omits fields for brand-new tokens.
write('tiny-info.json', { data: { id: `solana_${TINY}`, type: 'token', attributes: { address: TINY, mint_authority: null, freeze_authority: 'yes' } } });

console.log('fixtures written; NOW =', NOW);
