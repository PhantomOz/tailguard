const SUB = "₀₁₂₃₄₅₆₇₈₉";

/** Price with 4 significant digits; leading zeros past 3 collapse to 0.0₄2143 (memecoin style). */
export function fmtPrice(p: number | null | undefined, sig = 4): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return "—";
  if (p === 0) return "0";
  const a = Math.abs(p);
  const s = p < 0 ? "-" : "";
  if (a >= 1000) return s + a.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (a >= 1) return s + a.toFixed(Math.max(2, sig - 1));
  const zeros = Math.floor(-Math.log10(a));
  if (zeros >= 4) {
    const digits = Math.round(a * 10 ** (zeros + sig)).toString().slice(0, sig);
    const sub = String(zeros)
      .split("")
      .map((d) => SUB[Number(d)])
      .join("");
    return `${s}0.0${sub}${digits}`;
  }
  return s + a.toFixed(zeros + sig);
}

export function fmtUsd(x: number | null | undefined, opts: { compact?: boolean; sign?: boolean } = {}): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const sign = opts.sign && x > 0 ? "+" : x < 0 ? "-" : "";
  const a = Math.abs(x);
  if (opts.compact && a >= 1000) {
    const units: [number, string][] = [
      [1e9, "B"],
      [1e6, "M"],
      [1e3, "k"],
    ];
    for (const [v, u] of units) if (a >= v) return `${sign}$${(a / v).toFixed(a / v >= 100 ? 0 : 1)}${u}`;
  }
  return `${sign}$${a.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtPct(f: number | null | undefined, digits = 2, sign = false): string {
  if (f === null || f === undefined || !Number.isFinite(f)) return "—";
  const s = sign && f > 0 ? "+" : "";
  return `${s}${(f * 100).toFixed(digits)}%`;
}

export function fmtBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined) return "—";
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

export function fmtNum(x: number, digits = 2): string {
  if (!Number.isFinite(x)) return "—";
  const a = Math.abs(x);
  if (a >= 1e9) return `${(x / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(x / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${(x / 1e3).toFixed(1)}k`;
  return x.toLocaleString("en-US", { maximumFractionDigits: digits });
}

export function shortAddr(a: string, n = 4): string {
  return a.length <= 2 * n + 1 ? a : `${a.slice(0, n)}…${a.slice(-n)}`;
}

export function ago(sec: number): string {
  const d = Math.max(0, Math.floor(Date.now() / 1000 - sec));
  if (d < 60) return `${d}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  return `${Math.floor(d / 3600)}h ago`;
}
