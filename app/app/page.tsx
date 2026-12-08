"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useChain } from "@/components/chain-provider";
import { CgAttribution } from "@/components/cg-attribution";
import { DataModeNote } from "@/components/data-mode-note";
import { FundingCell, OiBars, RiskBadge, Sparkline, indexPrice } from "@/components/market-bits";
import { effectiveMaxLeverage, marketView } from "@/lib/market-state";
import { fmtPct, fmtPrice, fmtUsd } from "@/lib/format";
import { useMarkets } from "@/lib/use-api";

export default function MarketsPage() {
  const { data, error, loading } = useMarkets();
  const { markets: chainMarkets } = useChain();
  const router = useRouter();

  return (
    <div className="pt-10">
      <section className="max-w-[62ch] mb-9">
        <h1 className="display text-[2.4rem] sm:text-[3.1rem] leading-[1.02]">
          Leverage on long-tail Solana tokens, sized by what it costs to move their price.
        </h1>
        <p className="mt-4 text-mist text-[1.05rem] leading-relaxed">
          Each market reads its token&apos;s DEX pools every 30 seconds. Margin covers a 99.5% one-hour move,
          open interest stays below the cost of pushing the index, and the program refuses any update outside
          its hard limits. Open a market to see the math behind every number.
        </p>
      </section>

      <div className="panel overflow-hidden">
        <div className="panel-head">
          <h2 className="panel-title">Markets</h2>
          <DataModeNote mode={data?.mode} error={data?.error ?? error ?? undefined} />
        </div>
        <div className="overflow-x-auto">
          <table className="grid-table w-full min-w-[1000px]">
            <thead>
              <tr>
                <th>Market</th>
                <th>Index price</th>
                <th>24h</th>
                <th>Max leverage</th>
                <th>Open interest vs cap</th>
                <th>Funding</th>
                <th className="!text-center">Risk score</th>
                <th>Liquidity</th>
              </tr>
            </thead>
            <tbody>
              {loading && !data &&
                Array.from({ length: 5 }, (_, i) => (
                  <tr key={i}>
                    <td colSpan={8}>
                      <div className="h-7 rounded bg-deck-2 animate-pulse" />
                    </td>
                  </tr>
                ))}
              {data?.markets.map((s) => {
                const m = marketView(s.config, data.defaults, s.report, chainMarkets.get(s.config.mint));
                const href = `/market/${s.config.symbol}`;
                const ch = s.change24h;
                const eligiblePools = s.report.pools.filter((p) => p.eligible).length;
                return (
                  <tr
                    key={s.config.mint}
                    className="hover:bg-deck-2 cursor-pointer"
                    onClick={() => router.push(href)}
                  >
                    <td>
                      <div className="flex items-center gap-4">
                        <Link href={href} className="min-w-[108px]" onClick={(e) => e.stopPropagation()}>
                          <span className="display text-[1.15rem]">{s.config.symbol}</span>
                          <span className="text-mist text-sm">-PERP</span>
                          {m.paused && <span className="chip ml-2 !text-guard">Paused</span>}
                        </Link>
                        <Sparkline values={s.spark} />
                      </div>
                    </td>
                    <td className="num text-[0.95rem]">${fmtPrice(indexPrice(m))}</td>
                    <td className={`num ${ch === null ? "text-mist" : ch >= 0 ? "text-long" : "text-short"}`}>
                      {fmtPct(ch, 2, true)}
                    </td>
                    <td>
                      <span className="num text-[0.95rem]">{effectiveMaxLeverage(m)}x</span>
                      <span className="num text-[0.72rem] text-dim ml-1.5" title="Admin hard cap">
                        / {m.maxLeverage}x
                      </span>
                    </td>
                    <td>
                      <OiBars m={m} />
                    </td>
                    <td>
                      <FundingCell m={m} />
                    </td>
                    <td className="!text-center">
                      <RiskBadge score={m.riskScore} />
                    </td>
                    <td>
                      <div className="flex flex-col items-end leading-tight">
                        <span className="num">{fmtUsd(s.report.totalLiquidityUsd, { compact: true })}</span>
                        <span className="text-[0.72rem] text-mist">
                          {eligiblePools} pool{eligiblePools === 1 ? "" : "s"}, {fmtUsd(s.report.volume24hUsd, { compact: true })} 24h vol
                        </span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="px-4 py-3 border-t border-rule flex flex-wrap items-center justify-between gap-2">
          <p className="hint">
            Max leverage shows the engine-set limit, then the admin hard cap. Open interest bars are per side; the amber
            tick is the cap.
          </p>
          <CgAttribution />
        </div>
      </div>
    </div>
  );
}
