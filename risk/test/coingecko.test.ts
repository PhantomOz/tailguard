import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CoinGeckoClient,
  CoinGeckoError,
  clientFromEnv,
  normalizeAuthority,
  parseOhlcv,
  parsePools,
  parseTokenInfo,
  pickOhlcvPool,
} from '../src/index.js';
import { MINTS, fixture, fixtureFetch, type MockCall } from './helpers.js';

describe('parsePools', () => {
  const pools = parsePools(fixture('bonk-pools.json'), MINTS.bonk);
  it('parses string numerics and relationships', () => {
    expect(pools[0]).toEqual({
      address: 'BonkRaySoL1111111111111111111111111111111111',
      dex: 'raydium',
      name: 'Bonk / SOL',
      reserveUsd: 8_215_402.17,
      priceUsd: 0.00001834,
      volume24hUsd: 24_100_330.5,
    });
  });
  it('uses the quote price when our token is the quote', () => {
    const met = pools.find((p) => p.dex === 'meteora');
    expect(met?.priceUsd).toBe(0.00001831); // not SOL's 142.2
  });
  it('drops pools that do not contain the token and tolerates junk', () => {
    expect(parsePools(fixture('bonk-pools.json'), 'OtherMint')).toEqual([]);
    expect(parsePools({}, MINTS.bonk)).toEqual([]);
    expect(parsePools({ data: [null, 1, { attributes: {} }] }, MINTS.bonk)).toEqual([]);
  });
});

describe('parseOhlcv', () => {
  it('sorts newest-first rows ascending', () => {
    const c = parseOhlcv(fixture('bonk-ohlcv-hour.json'));
    expect(c).toHaveLength(168);
    for (let i = 1; i < c.length; i++) expect(c[i]!.t).toBeGreaterThan(c[i - 1]!.t);
  });
  it('skips malformed rows', () => {
    const c = parseOhlcv({ data: { attributes: { ohlcv_list: [[2, 1, 1, 1, 1, 1], [1, 'x'], [1, '1', '1', '1', '1', '0']] } } });
    expect(c.map((k) => k.t)).toEqual([1, 2]);
    expect(parseOhlcv({})).toEqual([]);
  });
});

describe('parseTokenInfo', () => {
  it('parses a full info response', () => {
    expect(parseTokenInfo(fixture('bonk-info.json'))).toEqual({
      mintAuthority: null,
      freezeAuthority: null,
      top10HolderPct: 24.31,
      holders: 948_221,
      gtScore: 91.7,
    });
  });
  it('flags live authority', () => {
    expect(parseTokenInfo(fixture('newmeme-info.json')).mintAuthority).toBe('yes');
  });
  it('handles missing fields', () => {
    expect(parseTokenInfo(fixture('tiny-info.json'))).toEqual({
      mintAuthority: null,
      freezeAuthority: 'yes',
      top10HolderPct: null,
      holders: null,
      gtScore: null,
    });
    expect(parseTokenInfo({})).toEqual({ mintAuthority: null, freezeAuthority: null, top10HolderPct: null, holders: null, gtScore: null });
  });
  it('normalizeAuthority', () => {
    expect(normalizeAuthority('no')).toBeNull();
    expect(normalizeAuthority('NO')).toBeNull();
    expect(normalizeAuthority('')).toBeNull();
    expect(normalizeAuthority(undefined)).toBeNull();
    expect(normalizeAuthority('yes')).toBe('yes');
    expect(normalizeAuthority('9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin')).toBe('9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin');
  });
});

describe('CoinGeckoClient', () => {
  it('fetchRiskInputs: pro base URL + header, OHLCV from deepest eligible pool only', async () => {
    const calls: MockCall[] = [];
    const client = new CoinGeckoClient({ apiKey: 'k1', tier: 'pro', fetchImpl: fixtureFetch('bonk', calls) });
    const inputs = await client.fetchRiskInputs(MINTS.bonk, 'BONK', { liqFeeBps: 50, minMmBps: 300, maxLeverage: 10 });
    expect(calls).toHaveLength(4);
    for (const c of calls) {
      expect(c.url.startsWith('https://pro-api.coingecko.com/api/v3/onchain/networks/solana/')).toBe(true);
      expect(c.headers['x-cg-pro-api-key']).toBe('k1');
    }
    const ohlcv = calls.filter((c) => c.url.includes('/ohlcv/'));
    expect(ohlcv).toHaveLength(2);
    for (const c of ohlcv) {
      expect(c.url).toContain('/pools/BonkRaySoL1111111111111111111111111111111111/');
      expect(c.url).toContain(`token=${MINTS.bonk}`);
      expect(c.url).toContain('currency=usd');
    }
    expect(ohlcv.some((c) => c.url.includes('/ohlcv/hour?aggregate=1&limit=168'))).toBe(true);
    expect(ohlcv.some((c) => c.url.includes('/ohlcv/minute?aggregate=5&limit=12'))).toBe(true);
    expect(inputs).toMatchObject({ mint: MINTS.bonk, symbol: 'BONK', liqFeeBps: 50, minMmBps: 300, maxLeverage: 10 });
    expect(inputs.hourly).toHaveLength(168);
    expect(inputs.fiveMin).toHaveLength(12);
  });

  it('demo tier uses the public base URL and demo header', async () => {
    const calls: MockCall[] = [];
    const client = new CoinGeckoClient({ apiKey: 'd1', tier: 'demo', fetchImpl: fixtureFetch('tiny', calls) });
    await client.fetchPools(MINTS.tiny);
    expect(calls[0]!.url).toBe(`https://api.coingecko.com/api/v3/onchain/networks/solana/tokens/${MINTS.tiny}/pools`);
    expect(calls[0]!.headers['x-cg-demo-api-key']).toBe('d1');
  });

  it('skips OHLCV when the token has no pools', async () => {
    let n = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      n++;
      const body = String(input).endsWith('/pools') ? { data: [] } : { data: { attributes: {} } };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const client = new CoinGeckoClient({ apiKey: 'k', tier: 'pro', fetchImpl });
    const inputs = await client.fetchRiskInputs('M', 'M', { liqFeeBps: 50, minMmBps: 300, maxLeverage: 10 });
    expect(n).toBe(2);
    expect(inputs.hourly).toEqual([]);
  });

  it('retries 429 honouring Retry-After, then succeeds', async () => {
    const sleeps: number[] = [];
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      if (n <= 2) return new Response('slow down', { status: 429, headers: { 'retry-after': '2' } });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const client = new CoinGeckoClient({ apiKey: 'k', tier: 'pro', fetchImpl, backoffMs: 100, sleep: async (ms) => void sleeps.push(ms) });
    await expect(client.getJson('/x')).resolves.toEqual({ ok: true });
    expect(n).toBe(3);
    expect(sleeps).toEqual([2000, 2000]);
  });

  it('exponential backoff on 5xx and gives up after maxRetries', async () => {
    const sleeps: number[] = [];
    const fetchImpl = (async () => new Response('boom', { status: 503 })) as typeof fetch;
    const client = new CoinGeckoClient({ apiKey: 'k', tier: 'pro', fetchImpl, maxRetries: 3, backoffMs: 100, sleep: async (ms) => void sleeps.push(ms) });
    const err = await client.getJson('/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CoinGeckoError);
    expect((err as CoinGeckoError).status).toBe(503);
    expect(sleeps).toEqual([100, 200, 400]);
  });

  it('does not retry 4xx other than 429', async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      return new Response('bad', { status: 401 });
    }) as typeof fetch;
    const client = new CoinGeckoClient({ apiKey: 'k', tier: 'pro', fetchImpl, sleep: async () => {} });
    await expect(client.getJson('/x')).rejects.toMatchObject({ status: 401 });
    expect(n).toBe(1);
  });

  it('aborts a hung request after the timeout and retries', async () => {
    let n = 0;
    const fetchImpl = ((_: unknown, init?: RequestInit) => {
      n++;
      if (n === 1)
        return new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
      return Promise.resolve(new Response('{"ok":1}', { status: 200 }));
    }) as typeof fetch;
    const client = new CoinGeckoClient({ apiKey: 'k', tier: 'pro', fetchImpl, timeoutMs: 10, sleep: async () => {} });
    await expect(client.getJson('/x')).resolves.toEqual({ ok: 1 });
    expect(n).toBe(2);
  });

  it('pickOhlcvPool prefers deepest eligible pool', () => {
    const p = (reserveUsd: number, address: string) => ({ address, dex: 'd', name: address, reserveUsd, priceUsd: 1, volume24hUsd: 0 });
    expect(pickOhlcvPool([p(30_000, 'a'), p(90_000, 'b')])?.address).toBe('b');
    expect(pickOhlcvPool([p(3_000, 'a'), p(9_000, 'b')])?.address).toBe('b');
    expect(pickOhlcvPool([])).toBeUndefined();
  });
});

describe('clientFromEnv', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('requires CG_API_KEY', () => {
    vi.stubEnv('CG_API_KEY', '');
    expect(() => clientFromEnv()).toThrow(/CG_API_KEY/);
  });
  it('defaults to pro and validates tier', () => {
    vi.stubEnv('CG_API_KEY', 'k');
    vi.stubEnv('CG_API_TIER', '');
    expect(clientFromEnv()).toBeInstanceOf(CoinGeckoClient);
    vi.stubEnv('CG_API_TIER', 'gold');
    expect(() => clientFromEnv()).toThrow(/CG_API_TIER/);
  });
});
