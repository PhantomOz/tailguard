import { CACHE_HEADER, findMarket, getEntry, ohlcvPool } from "@/lib/server/data";
import type { OhlcvResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

/** Hourly candles (168h) of the deepest eligible pool — the same series the vol estimate uses. */
export async function GET(_req: Request, ctx: { params: Promise<{ mint: string }> }) {
  const { mint } = await ctx.params;
  const config = findMarket(mint);
  if (!config) return Response.json({ error: `Unknown market ${mint}` }, { status: 404 });
  const e = await getEntry(config);
  const body: OhlcvResponse = {
    mode: e.mode,
    error: e.error,
    pool: ohlcvPool(e.inputs),
    candles: e.inputs.hourly,
  };
  return Response.json(body, { headers: CACHE_HEADER });
}
