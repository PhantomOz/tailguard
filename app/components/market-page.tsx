"use client";

import Link from "next/link";
import { PublicKey } from "@solana/web3.js";
import { useWallet } from "@solana/wallet-adapter-react";
import { useEffect, useMemo, useState } from "react";
import { useChain } from "./chain-provider";
import { CgAttribution } from "./cg-attribution";
import { DataModeNote } from "./data-mode-note";
import { FundingCell, OiBars, RiskBadge } from "./market-bits";
import { PositionCard } from "./position-card";
import { PriceChart } from "./price-chart";
import { RiskCard } from "./risk-card";
import { TradePanel } from "./trade-panel";
import { effectiveMaxLeverage, marketView } from "@/lib/market-state";
import { fetchPosition, pdas, type PositionAccount } from "@/lib/program";
import { positionMetrics, tradingState } from "@/lib/position-metrics";
import { e12ToNumber } from "@/lib/perp-math";
import { fmtBps, fmtPct, fmtPrice } from "@/lib/format";
import { useOhlcv, useRisk } from "@/lib/use-api";
import marketsJson from "@/lib/markets.json";

export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

export function MarketPage({ symbol }: { symbol: string }) {
  const cfg = marketsJson.markets.find((m) => m.symbol === symbol.toUpperCase());
  if (!cfg) {
    return (
      <div className="pt-16 max-w-[60ch]">
        <h1 className="display text-3xl">No market called {symbol}</h1>
        <p className="text-mist mt-3">
          Tailguard lists {marketsJson.markets.map((m) => m.symbol).join(", ")}.{" "}
          <Link href="/" className="underline text-fog">
            Back to markets
          </Link>
        </p>
      </div>
    );
  }
  return <MarketPageInner mint={cfg.mint} />;
}

/**
 * Pull crank: while a market page is open, ask the server to refresh the on-chain
 * oracle (and liquidate underwater positions) every 20s. See app/api/crank.
 */
function useCrank(symbol: string, onPushed: () => void) {
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const r = await fetch(`/api/crank?symbol=${symbol}`, { method: "POST" });
        const j = (await r.json()) as { pushed?: boolean; liquidated?: string[] };
        if (alive && (j.pushed || (j.liquidated?.length ?? 0) > 0)) onPushed();
      } catch {
        /* crank is best-effort */
      }
    };
    void tick();
    const id = setInterval(tick, 20_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [symbol, onPushed]);
}

function MarketPageInner({ mint }: { mint: string }) {
  const risk = useRisk(mint);
  const ohlcv = useOhlcv(mint);
  const chain = useChain();
  const symbolForCrank = marketsJson.markets.find((m) => m.mint === mint)?.symbol ?? "";
  useCrank(symbolForCrank, chain.refresh);
  const { publicKey } = useWallet();
  const now = useNow();
  const [fetched, setPosition] = useState<{ key: string; p: PositionAccount | null } | null>(null);

  const chainMarket = chain.markets.get(mint);
  const view = useMemo(
    () => (risk.data ? marketView(risk.data.config, risk.data.defaults, risk.data.report, chainMarket) : null),
    [risk.data, chainMarket],
  );

  useEffect(() => {
    let alive = true;
    if (!publicKey || !chainMarket) return;
    const key = `${publicKey.toBase58()}:${chainMarket.address.toBase58()}`;
    fetchPosition(chain.program, chainMarket.address, publicKey)
      .then((p) => alive && setPosition({ key, p }))
      .catch(() => alive && setPosition({ key, p: null }));
    return () => {
      alive = false;
    };
  }, [publicKey, chainMarket, chain.program, chain.tick]);

  const posKey = publicKey && chainMarket ? `${publicKey.toBase58()}:${chainMarket.address.toBase58()}` : null;
  const position = fetched && fetched.key === posKey ? fetched.p : null;

  if (!risk.data || !view) {
    return (
      <div className="pt-8 grid gap-4">
        <div className="h-20 panel animate-pulse" />
        <div className="h-[420px] panel animate-pulse" />
        {risk.error && <p className="text-short">Couldn&apos;t load market data: {risk.error}</p>}
      </div>
    );
  }

  const { report, config, defaults } = risk.data;
  const ts = tradingState(view, now);
  const metrics = position && position.size !== 0n ? positionMetrics(position, view, now) : null;
  const takerFeeBps = chain.exchange?.takerFeeBps ?? defaults.takerFeeBps;
  const marketPda = chainMarket?.address ?? pdas.market(new PublicKey(mint));

  return (
    <div className="pt-6 grid grid-cols-1 gap-4 [&>*]:min-w-0">
      <MarketStrip view={view} change24h={risk.data.change24h} now={now} oracleAge={ts.oracleAgeSec} stale={ts.stale} />

      {!report.eligible && (
        <div className="panel px-4 py-3 border-guard/50 text-sm">
          <strong className="text-guard">The risk engine marks {config.symbol} ineligible.</strong>{" "}
          <span className="text-mist">{report.reasons.join("; ")}. Its open-interest cap is 0, so only reducing trades go through.</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_360px] [&>*]:min-w-0">
        <div className="grid grid-cols-1 gap-4 content-start [&>*]:min-w-0">
          <section className="panel">
            <div className="panel-head">
              <h2 className="panel-title">
                {config.symbol}/USD, 1h
              </h2>
              <span className="hint">
                {ohlcv.data?.pool ? `Deepest pool: ${ohlcv.data.pool.name} on ${ohlcv.data.pool.dex}` : "Loading candles"}
              </span>
            </div>
            <div className="px-2 pt-2">
              <PriceChart
                candles={ohlcv.data?.candles ?? []}
                indexPrice={e12ToNumber(view.indexPrice) || null}
                liqPrice={metrics?.liqPrice ? e12ToNumber(metrics.liqPrice) : null}
              />
            </div>
            <div className="px-4 py-2.5 border-t border-rule flex justify-between gap-3">
              <DataModeNote mode={ohlcv.data?.mode} error={ohlcv.data?.error} />
              <CgAttribution />
            </div>
          </section>
          <PositionCard
            view={view}
            position={position}
            metrics={metrics}
            trading={ts}
            marketPda={marketPda}
            takerFeeBps={takerFeeBps}
          />
        </div>
        <TradePanel
          view={view}
          position={position}
          metrics={metrics}
          trading={ts}
          marketPda={marketPda}
          takerFeeBps={takerFeeBps}
          now={now}
        />
      </div>

      <RiskCard view={view} report={report} config={config} defaults={defaults} mode={risk.data.mode} error={risk.data.error} />
    </div>
  );
}

function Stat({ label, children, title }: { label: string; children: React.ReactNode; title?: string }) {
  return (
    <div className="flex flex-col gap-0.5 min-w-0" title={title}>
      <span className="text-[0.75rem] text-mist">{label}</span>
      <div className="num text-[0.95rem]">{children}</div>
    </div>
  );
}

function MarketStrip({
  view,
  change24h,
  oracleAge,
  stale,
}: {
  view: ReturnType<typeof marketView>;
  change24h: number | null;
  now: number;
  oracleAge: number;
  stale: boolean;
}) {
  const price = e12ToNumber(view.indexPrice);
  return (
    <section className="panel px-4 py-3.5 flex flex-wrap items-center gap-x-8 gap-y-3">
      <div className="flex items-baseline gap-3 mr-2">
        <h1 className="display text-[2.3rem] leading-none">{view.symbol}</h1>
        <span className="text-mist">-PERP</span>
      </div>
      <div className="flex flex-col">
        <span className="num text-[1.6rem] leading-none">${fmtPrice(price)}</span>
        <span className={`num text-sm ${change24h === null ? "text-mist" : change24h >= 0 ? "text-long" : "text-short"}`}>
          {fmtPct(change24h, 2, true)} 24h
        </span>
      </div>
      <Stat label="Oracle" title="Age of the last keeper push. Trades need it to be fresher than the market's staleness limit.">
        <span className={stale ? "text-short" : "text-fog"}>
          {Number.isFinite(oracleAge) ? `${oracleAge}s ago` : "none yet"}
        </span>
        {stale && <span className="chip ml-2 !text-short !border-short/50">Stale</span>}
      </Stat>
      <Stat label="Confidence" title="How far DEX pool prices disagree, liquidity-weighted.">
        <span className={view.confBps > view.maxConfBps ? "text-guard" : ""}>±{fmtBps(view.confBps)}</span>
      </Stat>
      <Stat label="Max leverage">{effectiveMaxLeverage(view)}x</Stat>
      <Stat label="Funding">
        <FundingCell m={view} />
      </Stat>
      <Stat label="Open interest (long / short)">
        <OiBars m={view} />
      </Stat>
      <div className="ml-auto flex items-center gap-3">
        <span
          className="chip"
          title={
            view.source === "chain"
              ? "Values read from the Market account on devnet."
              : "The program has no Market account for this token yet. Values are the engine's proposal; open interest is illustrative."
          }
        >
          <span className="w-1.5 h-1.5 rounded-full" style={{ background: view.source === "chain" ? "var(--color-long)" : "var(--color-guard)" }} aria-hidden />
          {view.source === "chain" ? "On-chain market" : "Preview, not on-chain"}
        </span>
        <RiskBadge score={view.riskScore} size="lg" />
      </div>
    </section>
  );
}
