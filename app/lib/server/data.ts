/**
 * Server-only data service: CoinGecko → risk engine, with a small in-memory cache.
 * The CoinGecko key (CG_API_KEY / CG_API_TIER) is read here and never reaches the client.
 */
import {
  clientFromEnv,
  computeRisk,
  pickOhlcvPool,
  type CoinGeckoClient,
  type RiskInputs,
  type RiskReport,
} from "@tailguard/risk";
import marketsJson from "@/lib/markets.json";
import type { DataMode, MarketConfig, MarketDefaults, RiskReportJson } from "@/lib/types";
import { fixtureInputs } from "./fixtures";

export const MARKETS: MarketConfig[] = marketsJson.markets;
export const DEFAULTS: MarketDefaults = marketsJson.defaults;

export function findMarket(mintOrSymbol: string): MarketConfig | undefined {
  const key = mintOrSymbol.toUpperCase();
  return MARKETS.find((m) => m.mint === mintOrSymbol || m.symbol === key);
}

function configuredMode(): "live" | "demo" {
  if (process.env.NEXT_PUBLIC_DEMO_DATA === "1") return "demo";
  return process.env.CG_API_KEY ? "live" : "demo";
}

/** Demo-tier keys allow ~30 calls/min; each market costs 4 calls per refresh. */
const TTL_MS = (process.env.CG_API_TIER ?? "pro").toLowerCase() === "demo" ? 60_000 : 30_000;

interface Entry {
  at: number;
  mode: DataMode;
  inputs: RiskInputs;
  report: RiskReport;
  error?: string;
}

const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<Entry>>();
let cgClient: CoinGeckoClient | null = null;

function cfgFor(m: MarketConfig) {
  return { liqFeeBps: DEFAULTS.liqFeeBps, minMmBps: m.minMmBps, maxLeverage: m.maxLeverage };
}

function demoEntry(m: MarketConfig, mode: DataMode, error?: string): Entry {
  const now = Math.floor(Date.now() / 1000);
  const inputs = fixtureInputs(m.mint, m.symbol, cfgFor(m), now);
  return { at: Date.now(), mode, inputs, report: computeRisk(inputs, now), error };
}

async function load(m: MarketConfig): Promise<Entry> {
  if (configuredMode() === "demo") return demoEntry(m, "demo");
  try {
    cgClient ??= clientFromEnv();
    const inputs = await cgClient.fetchRiskInputs(m.mint, m.symbol, cfgFor(m));
    const now = Math.floor(Date.now() / 1000);
    return { at: Date.now(), mode: "live", inputs, report: computeRisk(inputs, now) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[tailguard] CoinGecko fetch failed for ${m.symbol}: ${msg}`);
    const prev = cache.get(m.mint);
    if (prev && prev.mode === "live") return { ...prev, at: Date.now() - TTL_MS / 2, error: `stale: ${msg}` };
    return demoEntry(m, "fallback", msg);
  }
}

export async function getEntry(m: MarketConfig): Promise<Entry> {
  const hit = cache.get(m.mint);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  let p = inflight.get(m.mint);
  if (!p) {
    p = load(m)
      .then((e) => {
        cache.set(m.mint, e);
        return e;
      })
      .finally(() => inflight.delete(m.mint));
    inflight.set(m.mint, p);
  }
  return p;
}

export function serializeReport(r: RiskReport): RiskReportJson {
  return JSON.parse(
    JSON.stringify(r, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
  ) as RiskReportJson;
}

export function change24h(inputs: RiskInputs): number | null {
  const h = inputs.hourly;
  if (h.length < 25) return null;
  const last = h[h.length - 1]!.c;
  const prev = h[h.length - 25]!.c;
  return prev > 0 ? last / prev - 1 : null;
}

export function ohlcvPool(inputs: RiskInputs) {
  const p = pickOhlcvPool(inputs.pools);
  return p ? { address: p.address, dex: p.dex, name: p.name } : null;
}

export const CACHE_HEADER = { "Cache-Control": `public, s-maxage=${TTL_MS / 1000}, stale-while-revalidate=60` };
