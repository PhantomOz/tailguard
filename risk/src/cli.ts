#!/usr/bin/env node
/**
 * pnpm risk <mint> <symbol> [--json]
 *
 * Fetches live CoinGecko data (CG_API_KEY / CG_API_TIER) and prints the risk
 * report. Market limits come from config/markets.json when the mint is listed.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientFromEnv } from './coingecko.js';
import { computeRisk } from './engine.js';

interface MarketsConfig {
  markets: { symbol: string; mint: string; maxLeverage: number; minMmBps: number }[];
  defaults: { liqFeeBps: number };
}

function loadConfig(): MarketsConfig | null {
  const path = resolve(dirname(fileURLToPath(import.meta.url)), '../../config/markets.json');
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as MarketsConfig;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  const json = args.includes('--json');
  const [mint, symbolArg] = args.filter((a) => !a.startsWith('--'));
  if (!mint) {
    console.error('usage: pnpm risk <mint> <symbol> [--json]');
    process.exit(2);
  }
  const cfg = loadConfig();
  const market = cfg?.markets.find((m) => m.mint === mint);
  const symbol = symbolArg ?? market?.symbol ?? mint.slice(0, 6);
  const params = {
    liqFeeBps: cfg?.defaults.liqFeeBps ?? 50,
    minMmBps: market?.minMmBps ?? 500,
    maxLeverage: market?.maxLeverage ?? 5,
  };

  const inputs = await clientFromEnv().fetchRiskInputs(mint, symbol, params);
  const report = computeRisk(inputs, Math.floor(Date.now() / 1000));

  if (json) {
    console.log(JSON.stringify(report, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2));
    return;
  }
  console.log(`\n${report.symbol} (${report.mint}) — ${report.eligible ? 'ELIGIBLE' : 'PAUSED'}`);
  for (const r of report.reasons) console.log(`  ! ${r}`);
  console.table(
    report.explanation.map((e) => ({ item: e.label, formula: e.formula, value: e.value })),
  );
  console.table(
    report.pools.map((p) => ({
      dex: p.dex,
      pool: p.name,
      reserveUsd: Math.round(p.reserveUsd),
      priceUsd: p.priceUsd,
      weight: p.weight.toFixed(3),
      eligible: p.eligible,
    })),
  );
  console.table(Object.fromEntries(Object.entries(report.onchain).map(([k, v]) => [k, String(v)])));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
