/**
 * Minimal CoinGecko onchain (GeckoTerminal) client for the risk engine.
 *
 * Endpoints (network "solana"):
 *   GET /onchain/networks/solana/tokens/{mint}/pools
 *   GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=168
 *   GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5&limit=12
 *   GET /onchain/networks/solana/tokens/{mint}/info
 *
 * Responses are JSON:API and numeric fields are usually strings, so every
 * field goes through a defensive parser. Retries 429/5xx with backoff.
 */

import { MIN_POOL_LIQ_USD } from './constants.js';
import type { Candle, PoolSnapshot, RiskInputs, TokenInfo } from './types.js';

export const NETWORK = 'solana';
export const PRO_BASE_URL = 'https://pro-api.coingecko.com/api/v3';
export const DEMO_BASE_URL = 'https://api.coingecko.com/api/v3';

export interface CoinGeckoClientOptions {
  apiKey: string;
  tier: 'pro' | 'demo';
  fetchImpl?: typeof fetch;
  /** Per-request timeout. Default 10s. */
  timeoutMs?: number;
  /** Retries after the first attempt on 429 / 5xx / network error. Default 4. */
  maxRetries?: number;
  /** Base backoff; attempt n waits base·2^n (or Retry-After if larger). Default 500ms. */
  backoffMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class CoinGeckoError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly path: string,
  ) {
    super(message);
    this.name = 'CoinGeckoError';
  }
}

// ---- Defensive field parsers ---------------------------------------------------

type Json = unknown;

function get(obj: Json, ...path: string[]): Json {
  let cur: Json = obj;
  for (const k of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, Json>)[k];
  }
  return cur;
}

/** Number from a number or numeric string; null otherwise. */
export function num(x: Json): number | null {
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  if (typeof x === 'string' && x.trim() !== '') {
    const n = Number(x);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function str(x: Json): string | null {
  return typeof x === 'string' ? x : null;
}

/**
 * CoinGecko reports authorities as strings; a renounced one is "no" (or
 * null/absent). Anything else ("yes", an address) means the authority is live.
 */
export function normalizeAuthority(x: Json): string | null {
  if (typeof x !== 'string') return null;
  const s = x.trim();
  if (s === '' || ['no', 'none', 'null', 'false', 'renounced'].includes(s.toLowerCase())) return null;
  if (s === '11111111111111111111111111111111') return null; // system program = no authority
  return s;
}

/** JSON:API relationship id like "solana_<mint>" -> "<mint>". */
function relId(x: Json): string | null {
  const id = str(get(x, 'data', 'id'));
  if (id === null) return null;
  return id.startsWith(`${NETWORK}_`) ? id.slice(NETWORK.length + 1) : id;
}

// ---- Response parsers (exported for tests) ------------------------------------------

/** Parse `/tokens/{mint}/pools`. Pools that don't contain `mint` are dropped. */
export function parsePools(body: Json, mint: string): PoolSnapshot[] {
  const data = get(body, 'data');
  if (!Array.isArray(data)) return [];
  const out: PoolSnapshot[] = [];
  for (const item of data) {
    const a = get(item, 'attributes');
    const rel = get(item, 'relationships');
    const baseId = relId(get(rel, 'base_token'));
    const quoteId = relId(get(rel, 'quote_token'));
    let price: number | null;
    if (baseId === mint) price = num(get(a, 'base_token_price_usd'));
    else if (quoteId === mint) price = num(get(a, 'quote_token_price_usd'));
    else continue;
    const address = str(get(a, 'address'));
    if (address === null || price === null) continue;
    out.push({
      address,
      dex: relId(get(rel, 'dex')) ?? 'unknown',
      name: str(get(a, 'name')) ?? address,
      reserveUsd: num(get(a, 'reserve_in_usd')) ?? 0,
      priceUsd: price,
      volume24hUsd: num(get(a, 'volume_usd', 'h24')) ?? 0,
    });
  }
  return out;
}

/** Parse `/ohlcv/{timeframe}`: rows are [ts, o, h, l, c, v], newest first. Returns ascending. */
export function parseOhlcv(body: Json): Candle[] {
  const list = get(body, 'data', 'attributes', 'ohlcv_list');
  if (!Array.isArray(list)) return [];
  const out: Candle[] = [];
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const [t, o, h, l, c, v] = row.map(num);
    if (t == null || o == null || h == null || l == null || c == null || v == null) continue;
    out.push({ t, o, h, l, c, v });
  }
  return out.sort((x, y) => x.t - y.t);
}

/** Parse `/tokens/{mint}/info`. Missing fields become null. */
export function parseTokenInfo(body: Json): TokenInfo {
  const a = get(body, 'data', 'attributes');
  return {
    mintAuthority: normalizeAuthority(get(a, 'mint_authority')),
    freezeAuthority: normalizeAuthority(get(a, 'freeze_authority')),
    top10HolderPct: num(get(a, 'holders', 'distribution_percentage', 'top_10')),
    holders: num(get(a, 'holders', 'count')),
    gtScore: num(get(a, 'gt_score')),
  };
}

/** Deepest pool that passes the liquidity floor (falls back to deepest overall). */
export function pickOhlcvPool(pools: readonly PoolSnapshot[]): PoolSnapshot | undefined {
  const sorted = [...pools].sort((a, b) => b.reserveUsd - a.reserveUsd);
  return sorted.find((p) => p.reserveUsd >= MIN_POOL_LIQ_USD) ?? sorted[0];
}

// ---- Client ------------------------------------------------------------------------------

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class CoinGeckoClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly backoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: CoinGeckoClientOptions) {
    this.baseUrl = opts.tier === 'pro' ? PRO_BASE_URL : DEMO_BASE_URL;
    const header = opts.tier === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key';
    this.headers = { accept: 'application/json', [header]: opts.apiKey };
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxRetries = opts.maxRetries ?? 4;
    this.backoffMs = opts.backoffMs ?? 500;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** GET `path` (relative to the API base) with timeout and retry on 429 / 5xx / network errors. */
  async getJson(path: string): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      let res: Response;
      try {
        res = await this.fetchImpl(url, { headers: this.headers, signal: ctrl.signal });
      } catch (err) {
        lastErr = err;
        clearTimeout(timer);
        if (attempt < this.maxRetries) await this.sleep(this.backoffMs * 2 ** attempt);
        continue;
      }
      clearTimeout(timer);
      if (res.ok) return res.json();
      const retryable = res.status === 429 || res.status >= 500;
      lastErr = new CoinGeckoError(`CoinGecko ${res.status} for ${path}`, res.status, path);
      if (!retryable || attempt === this.maxRetries) throw lastErr;
      const retryAfterSec = num(res.headers.get('retry-after'));
      const wait = Math.max(this.backoffMs * 2 ** attempt, retryAfterSec !== null ? retryAfterSec * 1000 : 0);
      await this.sleep(wait);
    }
    if (lastErr instanceof CoinGeckoError) throw lastErr;
    throw new CoinGeckoError(`CoinGecko request failed for ${path}: ${String(lastErr)}`, null, path);
  }

  async fetchPools(mint: string): Promise<PoolSnapshot[]> {
    return parsePools(await this.getJson(`/onchain/networks/${NETWORK}/tokens/${mint}/pools`), mint);
  }

  async fetchOhlcv(pool: string, mint: string, timeframe: 'hour' | 'minute', aggregate: number, limit: number): Promise<Candle[]> {
    const q = `aggregate=${aggregate}&limit=${limit}&currency=usd&token=${mint}`;
    return parseOhlcv(await this.getJson(`/onchain/networks/${NETWORK}/pools/${pool}/ohlcv/${timeframe}?${q}`));
  }

  async fetchTokenInfo(mint: string): Promise<TokenInfo> {
    return parseTokenInfo(await this.getJson(`/onchain/networks/${NETWORK}/tokens/${mint}/info`));
  }

  /** Fetch everything `computeRisk` needs. OHLCV comes from the deepest eligible pool only. */
  async fetchRiskInputs(
    mint: string,
    symbol: string,
    cfg: { liqFeeBps: number; minMmBps: number; maxLeverage: number },
  ): Promise<RiskInputs> {
    const [pools, info] = await Promise.all([this.fetchPools(mint), this.fetchTokenInfo(mint)]);
    const deepest = pickOhlcvPool(pools);
    const [hourly, fiveMin] = deepest
      ? await Promise.all([
          this.fetchOhlcv(deepest.address, mint, 'hour', 1, 168),
          this.fetchOhlcv(deepest.address, mint, 'minute', 5, 12),
        ])
      : [[], []];
    return { mint, symbol, pools, hourly, fiveMin, info, ...cfg };
  }
}

/** Client from env: CG_API_KEY (required), CG_API_TIER = 'pro' | 'demo' (default 'pro'). */
export function clientFromEnv(): CoinGeckoClient {
  const apiKey = process.env.CG_API_KEY;
  if (!apiKey) throw new Error('CG_API_KEY is not set');
  const tierRaw = (process.env.CG_API_TIER || 'pro').toLowerCase();
  if (tierRaw !== 'pro' && tierRaw !== 'demo') throw new Error(`CG_API_TIER must be 'pro' or 'demo', got '${tierRaw}'`);
  return new CoinGeckoClient({ apiKey, tier: tierRaw });
}
