import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoinGeckoClient, type RiskInputs } from '../src/index.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const NOW = 1765195200;

export const MINTS = {
  bonk: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  newmeme: 'NewMeme1111111111111111111111111111111111pump',
  tiny: 'Tiny111111111111111111111111111111111111pump',
} as const;
export type FixtureName = keyof typeof MINTS;

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
}

export interface MockCall {
  url: string;
  headers: Record<string, string>;
}

/** A fetch that serves fixtures by URL shape and records calls. */
export function fixtureFetch(name: FixtureName, calls: MockCall[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    let file: string;
    if (url.includes('/ohlcv/hour')) file = `${name}-ohlcv-hour.json`;
    else if (url.includes('/ohlcv/minute')) file = `${name}-ohlcv-5m.json`;
    else if (url.endsWith('/info')) file = `${name}-info.json`;
    else if (url.endsWith('/pools')) file = `${name}-pools.json`;
    else return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(fixture(file)), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

export const CFG = { liqFeeBps: 50, minMmBps: 300, maxLeverage: 10 };

export async function loadInputs(name: FixtureName, cfg = CFG): Promise<RiskInputs> {
  const client = new CoinGeckoClient({ apiKey: 'test', tier: 'pro', fetchImpl: fixtureFetch(name) });
  return client.fetchRiskInputs(MINTS[name], name.toUpperCase(), cfg);
}
