/**
 * Deterministic synthetic CoinGecko inputs for developing the UI without an API key.
 * They are fed through the REAL risk engine (`computeRisk`), so every number and
 * explanation row on screen is produced by the same code path as live data.
 */
import type { Candle, PoolSnapshot, RiskInputs } from "@tailguard/risk";

interface Profile {
  price: number;
  liquidity: number;
  sigma1h: number;
  volume: number;
  top10: number;
  gt: number;
  dexes: [string, number][]; // dex name, share of liquidity
}

const PROFILES: Record<string, Profile> = {
  BONK: { price: 0.00002143, liquidity: 14_200_000, sigma1h: 0.0115, volume: 21_000_000, top10: 31, gt: 88, dexes: [["raydium", 0.46], ["orca", 0.31], ["meteora", 0.15], ["raydium-clmm", 0.08]] },
  WIF: { price: 1.384, liquidity: 8_600_000, sigma1h: 0.0142, volume: 17_500_000, top10: 27, gt: 84, dexes: [["raydium", 0.52], ["orca", 0.28], ["meteora", 0.2]] },
  POPCAT: { price: 0.3127, liquidity: 2_900_000, sigma1h: 0.0198, volume: 4_100_000, top10: 38, gt: 76, dexes: [["raydium", 0.63], ["meteora", 0.25], ["orca", 0.12]] },
  MEW: { price: 0.003412, liquidity: 2_300_000, sigma1h: 0.0187, volume: 3_200_000, top10: 42, gt: 71, dexes: [["raydium", 0.71], ["orca", 0.29]] },
  FARTCOIN: { price: 0.8873, liquidity: 11_400_000, sigma1h: 0.0236, volume: 38_000_000, top10: 47, gt: 68, dexes: [["pump-swap", 0.41], ["raydium", 0.33], ["meteora", 0.26]] },
};

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function rng(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(r: () => number): number {
  const u = Math.max(r(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

/** Random-walk candles ending at `endPrice`, one per `step` seconds, last one opening at `lastOpen`. */
function walk(r: () => number, n: number, step: number, lastOpen: number, endPrice: number, sigma: number, vol: number): Candle[] {
  const rets = Array.from({ length: n }, () => gauss(r) * sigma);
  // walk backwards from the end price so the series lands exactly on it
  const closes: number[] = new Array(n);
  closes[n - 1] = endPrice;
  for (let i = n - 2; i >= 0; i--) closes[i] = closes[i + 1]! / Math.exp(rets[i + 1]!);
  return closes.map((c, i) => {
    const o = i === 0 ? c / Math.exp(rets[0]!) : closes[i - 1]!;
    const wick = Math.abs(gauss(r)) * sigma * 0.5;
    return {
      t: lastOpen - (n - 1 - i) * step,
      o,
      h: Math.max(o, c) * (1 + wick),
      l: Math.min(o, c) * (1 - wick),
      c,
      v: vol * (0.5 + r()),
    };
  });
}

export function fixtureInputs(
  mint: string,
  symbol: string,
  cfg: { liqFeeBps: number; minMmBps: number; maxLeverage: number },
  nowSec: number,
): RiskInputs {
  const p = PROFILES[symbol] ?? PROFILES.WIF!;
  const r = rng(hash(symbol));
  // slow drift so the demo price moves between refreshes
  const drift = Math.sin(nowSec / 900 + hash(symbol)) * p.sigma1h * 0.6;
  const price = p.price * Math.exp(drift);

  const pools: PoolSnapshot[] = p.dexes.map(([dex, share], i) => ({
    address: `${symbol.toLowerCase()}${dex.replace(/[^a-z]/g, "")}${String(i).padStart(2, "0")}`.padEnd(44, "x").slice(0, 44),
    dex,
    name: `${symbol} / ${i % 2 === 0 ? "SOL" : "USDC"}`,
    reserveUsd: p.liquidity * share,
    priceUsd: price * (1 + gauss(r) * 0.0012),
    volume24hUsd: p.volume * share * (0.7 + 0.6 * r()),
  }));
  // a dust pool that the engine should exclude
  pools.push({
    address: `${symbol.toLowerCase()}dust`.padEnd(44, "z"),
    dex: "lifinity",
    name: `${symbol} / USDT`,
    reserveUsd: 8_400,
    priceUsd: price * 1.031,
    volume24hUsd: 1_900,
  });

  const hourOpen = Math.floor(nowSec / 3600) * 3600;
  const fiveOpen = Math.floor(nowSec / 300) * 300;
  const hourly = walk(r, 168, 3600, hourOpen, price, p.sigma1h, p.volume / 24);
  const fiveMin = walk(r, 12, 300, fiveOpen, price * (1 + gauss(r) * 0.001), p.sigma1h / Math.sqrt(12), p.volume / 288);

  return {
    mint,
    symbol,
    pools,
    hourly,
    fiveMin,
    info: { mintAuthority: null, freezeAuthority: null, top10HolderPct: p.top10, holders: null, gtScore: p.gt },
    ...cfg,
  };
}
