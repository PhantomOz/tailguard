import { CACHE_HEADER, DEFAULTS, change24h, findMarket, getEntry, serializeReport } from "@/lib/server/data";
import type { RiskResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ mint: string }> }) {
  const { mint } = await ctx.params;
  const config = findMarket(mint);
  if (!config) return Response.json({ error: `Unknown market ${mint}` }, { status: 404 });
  const e = await getEntry(config);
  const body: RiskResponse = {
    mode: e.mode,
    error: e.error,
    config,
    defaults: DEFAULTS,
    report: serializeReport(e.report),
    change24h: change24h(e.inputs),
  };
  return Response.json(body, { headers: CACHE_HEADER });
}
