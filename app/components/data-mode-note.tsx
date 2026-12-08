import type { DataMode } from "@/lib/types";

/** Tells the user where the numbers on screen come from. */
export function DataModeNote({ mode, error }: { mode?: DataMode; error?: string }) {
  if (!mode) return <span className="hint">Loading CoinGecko data</span>;
  const text =
    mode === "live"
      ? "Live CoinGecko onchain data, refreshed every 30s"
      : mode === "demo"
        ? "Demo data: no CoinGecko key configured"
        : "CoinGecko unavailable, showing demo data";
  const color = mode === "live" ? "var(--color-long)" : "var(--color-guard)";
  return (
    <span className="hint inline-flex items-center gap-1.5" title={error}>
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: color }} aria-hidden />
      {text}
    </span>
  );
}
