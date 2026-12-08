"use client";

import Link from "next/link";
import { useChain } from "./chain-provider";
import { useNow } from "@/lib/use-now";
import { usePool } from "@/lib/use-pool";
import { usdcToNumber } from "@/lib/perp-math";
import { fmtUsd } from "@/lib/format";

/** Exchange-wide totals, read from the Market accounts, vault and LP mint. On-chain values only. */
export function StatsStrip() {
  const chain = useChain();
  const now = useNow(10_000);
  const { pool } = usePool(now);
  const live = chain.status === "live" && pool !== null;
  const v = (x: bigint | undefined) => (live && x !== undefined ? fmtUsd(usdcToNumber(x), { compact: true }) : "—");
  const stats: [string, string, string][] = [
    ["Total volume", v(pool?.volumeAllTime), "Traded notional across every market since launch, including liquidations."],
    ["Fees paid to LPs", v(pool?.feesAllTime), "Taker fees collected into the vault, which the house pool owns."],
    ["Open interest", v(pool?.oiNotional), "Long plus short open interest at the on-chain index price."],
    ["House pool value", v(pool?.navForMath), "Vault minus traders' collateral and their unrealized PnL."],
  ];
  return (
    <section className="panel mb-4 grid grid-cols-2 lg:grid-cols-[repeat(4,minmax(0,1fr))_auto] divide-rule">
      {stats.map(([label, value, title]) => (
        <div key={label} className="px-5 py-4 flex flex-col gap-1 border-rule lg:border-r" title={title}>
          <span className="text-[0.8rem] text-mist">{label}</span>
          <span className="num text-[1.5rem] leading-tight">{value}</span>
        </div>
      ))}
      <div className="px-5 py-4 col-span-2 lg:col-span-1 flex items-center">
        <Link href="/earn" className="btn whitespace-nowrap">
          Provide liquidity
        </Link>
      </div>
    </section>
  );
}
