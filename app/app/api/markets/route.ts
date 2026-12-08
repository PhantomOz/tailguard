import { CACHE_HEADER, DEFAULTS, MARKETS, change24h, getEntry, serializeReport } from "@/lib/server/data";
import type { DataMode, MarketsResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET() {
  const entries = await Promise.all(MARKETS.map((m) => getEntry(m)));
  const modes = new Set<DataMode>(entries.map((e) => e.mode));
  const mode: DataMode = modes.has("fallback") ? "fallback" : modes.has("live") ? "live" : "demo";
  const errors = entries.filter((e) => e.error).map((e) => `${e.report.symbol}: ${e.error}`);
  const body: MarketsResponse = {
    mode,
    error: errors.length ? errors.join("; ") : undefined,
    defaults: DEFAULTS,
    markets: MARKETS.map((config, i) => {
      const e = entries[i]!;
      return {
        config,
        report: serializeReport(e.report),
        change24h: change24h(e.inputs),
        spark: e.inputs.hourly.slice(-24).map((c) => c.c),
      };
    }),
  };
  return Response.json(body, { headers: CACHE_HEADER });
}
