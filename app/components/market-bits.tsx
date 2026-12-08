import { notional, e12ToNumber, usdcToNumber } from "@/lib/perp-math";
import { fmtPct, fmtUsd } from "@/lib/format";
import type { MarketView } from "@/lib/market-state";

export function riskBand(score: number): { label: string; color: string } {
  if (score < 35) return { label: "Lower risk", color: "var(--color-long)" };
  if (score < 60) return { label: "Elevated", color: "var(--color-guard)" };
  return { label: "High risk", color: "var(--color-short)" };
}

export function RiskBadge({ score, size = "sm" }: { score: number; size?: "sm" | "lg" }) {
  const b = riskBand(score);
  const big = size === "lg";
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-md border ${big ? "px-2.5 py-1" : "px-2 py-0.5"}`}
      style={{ borderColor: `color-mix(in srgb, ${b.color} 45%, transparent)` }}
      title="Risk score 0–100 from liquidity, holder concentration, mint/freeze authorities and GeckoTerminal trust score. Higher is riskier."
    >
      <span className={`num font-semibold ${big ? "text-lg" : "text-sm"}`} style={{ color: b.color }}>
        {score}
      </span>
      <span className={`${big ? "text-sm" : "text-xs"} text-mist`}>{b.label}</span>
    </span>
  );
}

export function oiUsd(m: MarketView) {
  return {
    long: usdcToNumber(notional(m.oiLong, m.indexPrice)),
    short: usdcToNumber(notional(m.oiShort, m.indexPrice)),
    cap: usdcToNumber(m.maxOiUsd),
  };
}

export function OiBars({ m, wide = false }: { m: MarketView; wide?: boolean }) {
  const { long, short, cap } = oiUsd(m);
  const pct = (x: number) => (cap > 0 ? Math.min(100, (x / cap) * 100) : 0);
  return (
    <div className={`inline-flex flex-col gap-1 ${wide ? "w-full" : "w-[170px]"}`} aria-label={`Open interest long ${fmtUsd(long, { compact: true })}, short ${fmtUsd(short, { compact: true })}, cap ${fmtUsd(cap, { compact: true })} per side`}>
      {(
        [
          ["long", long, "var(--color-long)"],
          ["short", short, "var(--color-short)"],
        ] as const
      ).map(([k, v, c]) => (
        <div key={k} className="relative h-[5px] rounded-full bg-rule">
          <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${pct(v)}%`, background: c }} />
          <div className="absolute -top-[2px] -bottom-[2px] right-0 w-[2px] bg-guard" aria-hidden />
        </div>
      ))}
      <div className="num text-[0.72rem] text-mist flex justify-between gap-2 whitespace-nowrap">
        <span>
          <span className="text-long">{fmtUsd(long, { compact: true })}</span> /{" "}
          <span className="text-short">{fmtUsd(short, { compact: true })}</span>
        </span>
        <span className="text-guard">cap {fmtUsd(cap, { compact: true })}</span>
      </div>
    </div>
  );
}

export function fundingNumbers(m: MarketView) {
  const perDay = Number(m.fundingRatePerDayE9) / 1e9;
  return { perHour: perDay / 24, annual: perDay * 365, capPerDay: Number(m.maxFundingPerDayE9) / 1e9 };
}

export function FundingCell({ m }: { m: MarketView }) {
  const f = fundingNumbers(m);
  const who = f.perHour > 0 ? "longs pay" : f.perHour < 0 ? "shorts pay" : "balanced";
  return (
    <div className="flex flex-col items-end leading-tight" title="Positive: longs pay shorts. Negative: shorts pay longs.">
      <span className="num">{fmtPct(f.perHour, 4, true)}/h</span>
      <span className="num text-[0.72rem] text-mist whitespace-nowrap">
        {fmtPct(f.annual, 1, true)} APR, {who}
      </span>
    </div>
  );
}

export function Sparkline({ values, width = 84, height = 26 }: { values: number[]; width?: number; height?: number }) {
  if (values.length < 2) return <svg width={width} height={height} aria-hidden />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values
    .map((v, i) => `${((i / (values.length - 1)) * width).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`)
    .join(" ");
  const up = values[values.length - 1]! >= values[0]!;
  return (
    <svg width={width} height={height} aria-hidden>
      <polyline points={pts} fill="none" stroke={up ? "var(--color-long)" : "var(--color-short)"} strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

export function indexPrice(m: MarketView): number {
  return e12ToNumber(m.indexPrice);
}
