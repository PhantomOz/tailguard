"use client";

import { Fragment } from "react";
import { CgAttribution } from "./cg-attribution";
import { DataModeNote } from "./data-mode-note";
import { riskBand } from "./market-bits";
import { effectiveMaxLeverage, type MarketView } from "@/lib/market-state";
import { e12ToNumber, notional, usdcToNumber } from "@/lib/perp-math";
import { ago, fmtBps, fmtPct, fmtPrice, fmtUsd, shortAddr } from "@/lib/format";
import type { DataMode, ExplanationRow, MarketConfig, MarketDefaults, RiskReportJson } from "@/lib/types";

interface Zone {
  from: number;
  to: number;
  label: string;
}

interface Rail {
  min: number;
  max: number;
  zones: Zone[];
  chain?: number | null;
  engine?: number | null;
  /** A live quantity drawn as a bar from `min` (e.g. current open interest). */
  fill?: number | null;
  fillLabel?: string;
}

interface Param {
  key: string;
  label: string;
  what: string;
  chain: string | null;
  engine: string;
  rail?: Rail;
  explain: string[];
  guard?: string;
}

const pos = (r: Rail, v: number) => Math.max(0, Math.min(100, ((v - r.min) / (r.max - r.min || 1)) * 100));

function GuardRail({ rail, label }: { rail: Rail; label: string }) {
  return (
    <div className="rail" role="img" aria-label={label}>
      <div className="rail-track" />
      {rail.zones.map((z, i) => {
        const left = pos(rail, z.from);
        const right = pos(rail, z.to);
        return (
          <div
            key={i}
            className={`rail-forbidden ${left <= 0 ? "from-left" : ""} ${right >= 100 ? "to-right" : ""}`}
            style={{ left: `${left}%`, width: `${Math.max(0, right - left)}%` }}
            title={z.label}
          />
        );
      })}
      {rail.fill != null && (
        <div className="rail-fill" style={{ left: 0, width: `${pos(rail, rail.fill)}%` }} title={rail.fillLabel} />
      )}
      {rail.engine != null && <div className="rail-mark engine" style={{ left: `${pos(rail, rail.engine)}%` }} title="Engine value" />}
      {rail.chain != null && <div className="rail-mark chain" style={{ left: `${pos(rail, rail.chain)}%` }} title="On-chain value" />}
    </div>
  );
}

function Explain({ rows }: { rows: ExplanationRow[] }) {
  if (!rows.length) return null;
  return (
    <dl className="mt-2 grid gap-1.5">
      {rows.map((r) => (
        <div key={r.key} className="text-[0.75rem] leading-snug">
          {rows.length > 1 && <dt className="text-mist">{r.label}</dt>}
          <dd className="num text-dim">{r.formula}</dd>
          <dd className="num text-fog/85 break-words">{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function RiskCard({
  view,
  report,
  config,
  defaults,
  mode,
  error,
}: {
  view: MarketView;
  report: RiskReportJson;
  config: MarketConfig;
  defaults: MarketDefaults;
  mode: DataMode;
  error?: string;
}) {
  const ex = new Map(report.explanation.map((r) => [r.key, r]));
  const pick = (...keys: string[]) => keys.map((k) => ex.get(k)).filter((r): r is ExplanationRow => !!r);
  const onChain = view.source === "chain";
  const c = <T,>(v: T) => (onChain ? v : null);

  const idx = e12ToNumber(view.indexPrice);
  const move = view.maxMoveBps / 10_000;
  const maxConf = view.maxConfBps;
  const capLev = view.maxLeverage;
  const minImForLev = Math.ceil(10_000 / Math.max(1, capLev));
  const oiLong = usdcToNumber(notional(view.oiLong, view.indexPrice));
  const oiShort = usdcToNumber(notional(view.oiShort, view.indexPrice));
  const chainOi = usdcToNumber(view.maxOiUsd);
  const oiMax = Math.max(chainOi, report.maxOiUsd, oiLong, oiShort, 1) * 1.25;
  const fundCapChain = Number(view.maxFundingPerDayE9) / 1e9;
  const fundNow = Math.abs(Number(view.fundingRatePerDayE9) / 1e9);
  const fundMax = Math.max(fundCapChain, report.maxFundingPerDay, 0.0005) * 1.35;
  const mmMax = Math.max(view.mmBps, report.mmBps, view.minMmBps) * 2.2;
  const imMax = Math.max(view.imBps, report.imBps, minImForLev) * 1.6;

  const params: Param[] = [
    {
      key: "index",
      label: "Index price",
      what: "Median of three estimates, so one manipulated input can't move it.",
      chain: c(`$${fmtPrice(idx, 5)}`),
      engine: `$${fmtPrice(report.index, 5)}`,
      rail: idx > 0 ? {
        min: idx * (1 - 2 * move),
        max: idx * (1 + 2 * move),
        zones: [
          { from: idx * (1 - 2 * move), to: idx * (1 - move), label: `Circuit breaker: one push moves at most ${fmtBps(view.maxMoveBps)}` },
          { from: idx * (1 + move), to: idx * (1 + 2 * move), label: `Circuit breaker: one push moves at most ${fmtBps(view.maxMoveBps)}` },
        ],
        chain: c(idx),
        engine: report.index,
      } : undefined,
      guard: `A single update moves the stored price at most ${fmtBps(view.maxMoveBps)}${view.circuitBreakerHits ? `; breaker tripped ${view.circuitBreakerHits}×` : ""}.`,
      explain: ["spot", "twap", "lastClose", "index"],
    },
    {
      key: "conf",
      label: "Confidence",
      what: "How much the DEX pools disagree on price.",
      chain: c(`±${fmtBps(view.confBps)}`),
      engine: `±${fmtBps(report.confBps)}`,
      rail: {
        min: 0,
        max: Math.max(maxConf * 2, view.confBps * 1.2, report.confBps * 1.2),
        zones: [{ from: maxConf, to: Number.MAX_SAFE_INTEGER, label: "Risk-increasing trades refused" }],
        chain: c(view.confBps),
        engine: report.confBps,
      },
      guard: `Above ${fmtBps(maxConf)} the market goes reduce-only.`,
      explain: ["conf"],
    },
    {
      key: "sigma",
      label: "Hourly volatility",
      what: "EWMA of hourly log returns over the last week.",
      chain: null,
      engine: `${fmtPct(report.sigma1h, 2)} /h`,
      explain: ["sigma1h"],
      guard: `${fmtPct(report.sigmaAnnual, 0)} annualised. Feeds margin and the funding cap.`,
    },
    {
      key: "mm",
      label: "Maintenance margin",
      what: "Covers a 99.5% one-hour move plus the liquidation fee.",
      chain: c(fmtBps(view.mmBps)),
      engine: fmtBps(report.mmBps),
      rail: {
        min: 0,
        max: mmMax,
        zones: [{ from: 0, to: view.minMmBps, label: `Admin floor ${fmtBps(view.minMmBps)}: program rejects lower` }],
        chain: c(view.mmBps),
        engine: report.mmBps,
      },
      guard: `Program rejects anything under ${fmtBps(view.minMmBps)}.`,
      explain: ["mm"],
    },
    {
      key: "im",
      label: "Initial margin",
      what: "Twice maintenance, and never less than 1 / max leverage.",
      chain: c(fmtBps(view.imBps)),
      engine: fmtBps(report.imBps),
      rail: {
        min: 0,
        max: imMax,
        zones: [{ from: 0, to: Math.max(view.mmBps, minImForLev), label: `Must be ≥ MM and ≥ 1/${capLev}x` }],
        chain: c(view.imBps),
        engine: report.imBps,
      },
      guard: `Program requires IM ≥ MM and ≥ ${fmtBps(minImForLev)} (1/${capLev}x).`,
      explain: ["im"],
    },
    {
      key: "lev",
      label: "Max leverage",
      what: "What the initial margin allows, capped by the admin limit.",
      chain: c(`${effectiveMaxLeverage(view)}x`),
      engine: `${report.maxLeverage}x`,
      rail: {
        min: 0,
        max: capLev * 1.5,
        zones: [{ from: capLev, to: capLev * 1.5, label: `Admin hard cap ${capLev}x` }],
        chain: c(effectiveMaxLeverage(view)),
        engine: report.maxLeverage,
      },
      guard: `Hard cap ${capLev}x for ${config.symbol}.`,
      explain: ["maxLeverage"],
    },
    {
      key: "depth",
      label: "Cost to move the index",
      what: "USD needed to push the pools holding half the index weight by one maintenance margin.",
      chain: null,
      engine: fmtUsd(report.depthAtMmUsd, { compact: true }),
      explain: ["depth"],
      guard: "The OI cap is half of this, so manipulating the index costs more than it pays.",
    },
    {
      key: "oi",
      label: "Open-interest cap",
      what: "Per side. The smaller of half the manipulation cost and 10% of daily volume.",
      chain: c(fmtUsd(chainOi, { compact: true })),
      engine: fmtUsd(report.maxOiUsd, { compact: true }),
      rail: {
        min: 0,
        max: oiMax,
        zones: [{ from: onChain ? chainOi : report.maxOiUsd, to: oiMax, label: "Above the per-side cap: new risk refused" }],
        chain: c(chainOi),
        engine: report.maxOiUsd,
        fill: Math.max(oiLong, oiShort),
        fillLabel: `Largest side now: ${fmtUsd(Math.max(oiLong, oiShort), { compact: true })}`,
      },
      guard: `Now: ${fmtUsd(oiLong, { compact: true })} long, ${fmtUsd(oiShort, { compact: true })} short${onChain ? "" : " (illustrative)"}.`,
      explain: ["maxOi"],
    },
    {
      key: "skew",
      label: "Skew scale",
      what: "A one-sided book at the OI cap pays half the maintenance margin as premium.",
      chain: c(fmtUsd(usdcToNumber(view.skewScaleUsd), { compact: true })),
      engine: fmtUsd(report.skewScaleUsd, { compact: true }),
      explain: ["skewScale"],
      guard: "Fill = index × (1 + average premium before and after your trade), capped at ±5%.",
    },
    {
      key: "funding",
      label: "Funding cap",
      what: "Per day. The heavier side pays the lighter side, scaled by skew.",
      chain: c(`${fmtPct(fundCapChain, 3)}/day`),
      engine: `${fmtPct(report.maxFundingPerDay, 3)}/day`,
      rail: {
        min: 0,
        max: fundMax,
        zones: [{ from: onChain ? fundCapChain : report.maxFundingPerDay, to: fundMax, label: "Above the funding cap" }],
        chain: c(fundCapChain),
        engine: report.maxFundingPerDay,
        fill: fundNow,
        fillLabel: `Current rate ${fmtPct(fundNow, 4)}/day`,
      },
      guard: `Current rate ${fmtPct(Number(view.fundingRatePerDayE9) / 1e9, 4, true)}/day.`,
      explain: ["funding"],
    },
    {
      key: "score",
      label: "Risk score",
      what: "0 is safest. Liquidity, top-10 holders, mint/freeze authority, GeckoTerminal score.",
      chain: c(String(view.riskScore)),
      engine: String(report.riskScore),
      rail: { min: 0, max: 100, zones: [], chain: c(view.riskScore), engine: report.riskScore },
      guard: riskBand(report.riskScore).label + ".",
      explain: ["riskScore"],
    },
  ];

  const spot = report.spot;
  const pools = [...report.pools].sort((a, b) => b.reserveUsd - a.reserveUsd);

  return (
    <section className="panel" aria-labelledby="risk-card-title">
      <div className="px-5 pt-5 pb-4 border-b border-rule flex flex-wrap gap-x-10 gap-y-4 items-end justify-between">
        <div className="max-w-[64ch]">
          <h2 id="risk-card-title" className="display text-[1.7rem] leading-tight">
            How {config.symbol}&apos;s limits are set
          </h2>
          <p className="text-mist mt-1.5 text-[0.92rem] leading-relaxed">
            The risk engine recomputes every parameter from CoinGecko onchain pool data, a keeper pushes it, and the
            program refuses any value outside the amber zones. Engine computed {ago(report.computedAt)}.
          </p>
        </div>
        <ul className="flex flex-wrap gap-x-5 gap-y-2 text-[0.8rem] text-mist" aria-label="Legend">
          <li className="flex items-center gap-2">
            <span className="w-3 h-3 rounded-full bg-fog" aria-hidden />
            On-chain now
          </li>
          <li className="flex items-center gap-2">
            <span className="w-3.5 h-3.5 rounded-full border-2 border-engine" aria-hidden />
            Engine now
          </li>
          <li className="flex items-center gap-2">
            <span className="w-5 h-3 rail-forbidden !static !border" aria-hidden />
            Program rejects
          </li>
        </ul>
      </div>

      {!onChain && (
        <p className="px-5 py-2.5 text-[0.85rem] text-guard border-b border-rule">
          This market has no on-chain account yet, so only engine values are shown.
        </p>
      )}

      <div className="hidden md:grid grid-cols-[minmax(220px,1.1fr)_minmax(200px,1.4fr)_110px_110px] gap-x-6 px-5 pt-3 pb-1 text-[0.75rem] text-mist">
        <span>Parameter and formula</span>
        <span>Value against hard limits</span>
        <span className="text-right">On-chain</span>
        <span className="text-right">Engine</span>
      </div>
      <div>
        {params.map((p) => {
          const rows = pick(...p.explain);
          return (
            <div
              key={p.key}
              className="grid md:grid-cols-[minmax(220px,1.1fr)_minmax(200px,1.4fr)_110px_110px] gap-x-6 gap-y-2 px-5 py-4 border-t border-rule first:border-t-0 md:first:border-t"
            >
              <div>
                <h3 className="font-semibold">{p.label}</h3>
                <p className="text-[0.8rem] text-mist leading-snug">{p.what}</p>
                <Explain rows={rows} />
              </div>
              <div className="self-center">
                {p.rail ? <GuardRail rail={p.rail} label={`${p.label}: on-chain ${p.chain ?? "n/a"}, engine ${p.engine}`} /> : null}
                {p.guard && <p className={`text-[0.78rem] ${p.rail ? "mt-1.5" : ""} text-mist`}>{p.guard}</p>}
              </div>
              <div className="num text-right self-center text-[1.05rem]">
                <span className="md:hidden text-[0.72rem] text-mist mr-2">On-chain</span>
                {p.chain ?? <span className="text-dim">n/a</span>}
              </div>
              <div className="num text-right self-center text-[1.05rem] text-engine">
                <span className="md:hidden text-[0.72rem] text-mist mr-2">Engine</span>
                {p.engine}
              </div>
            </div>
          );
        })}
      </div>

      <div className="border-t border-rule">
        <div className="px-5 pt-5 pb-2 flex flex-wrap justify-between gap-3 items-baseline">
          <div>
            <h3 className="font-semibold">Pools behind the index</h3>
            <p className="text-[0.8rem] text-mist">
              Pools under $25k liquidity are ignored. Weight is the pool&apos;s share of eligible liquidity.
              {ex.get("liquidity") && ` ${ex.get("liquidity")!.value}.`}
            </p>
          </div>
          <span className="num text-sm text-mist">24h volume {fmtUsd(report.volume24hUsd, { compact: true })}</span>
        </div>
        <div className="overflow-x-auto">
          <table className="grid-table w-full min-w-[760px] text-sm">
            <thead>
              <tr>
                <th>Pool</th>
                <th>Liquidity</th>
                <th>Price</th>
                <th>vs spot</th>
                <th>24h volume</th>
                <th className="w-[200px]">Index weight</th>
              </tr>
            </thead>
            <tbody>
              {pools.map((p) => {
                const dev = spot > 0 ? ((p.priceUsd - spot) / spot) * 10_000 : 0;
                return (
                  <Fragment key={p.address}>
                    <tr className={p.eligible ? "" : "opacity-45"}>
                      <td>
                        <div className="flex flex-col">
                          <span>
                            {p.name} <span className="text-mist">on {p.dex}</span>
                          </span>
                          <a
                            className="num text-[0.72rem] text-dim hover:text-fog"
                            href={`https://www.geckoterminal.com/solana/pools/${p.address}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {shortAddr(p.address, 6)}
                          </a>
                        </div>
                      </td>
                      <td className="num">{fmtUsd(p.reserveUsd, { compact: true })}</td>
                      <td className="num">${fmtPrice(p.priceUsd, 5)}</td>
                      <td className={`num ${Math.abs(dev) > maxConf ? "text-guard" : "text-mist"}`}>
                        {dev >= 0 ? "+" : ""}
                        {dev.toFixed(1)} bps
                      </td>
                      <td className="num">{fmtUsd(p.volume24hUsd, { compact: true })}</td>
                      <td>
                        {p.eligible ? (
                          <div className="flex items-center gap-2 justify-end">
                            <div className="h-[6px] w-[120px] rounded-full bg-rule overflow-hidden">
                              <div className="h-full bg-engine/80" style={{ width: `${p.weight * 100}%` }} />
                            </div>
                            <span className="num w-[52px]">{fmtPct(p.weight, 1)}</span>
                          </div>
                        ) : (
                          <span className="text-[0.75rem] text-mist">Excluded, under $25k</span>
                        )}
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="px-5 py-3 border-t border-rule flex flex-wrap justify-between gap-3">
        <DataModeNote mode={mode} error={error} />
        <span className="hint">
          Defaults: staleness {defaults.maxStalenessSecs}s, liquidation fee {fmtBps(defaults.liqFeeBps)}.
        </span>
        <CgAttribution />
      </div>
    </section>
  );
}
