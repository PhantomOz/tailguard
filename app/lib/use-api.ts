"use client";

import { useEffect, useState } from "react";
import type { MarketsResponse, OhlcvResponse, RiskResponse } from "./types";

interface State<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
}

export function usePoll<T>(url: string | null, intervalMs: number): State<T> {
  const [state, setState] = useState<State<T>>({ data: null, error: null, loading: true });
  useEffect(() => {
    if (!url) return;
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(url, { cache: "no-store" });
        const body = (await res.json()) as T & { error?: string };
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        if (alive) setState({ data: body, error: null, loading: false });
      } catch (e) {
        if (alive) setState((s) => ({ ...s, error: e instanceof Error ? e.message : String(e), loading: false }));
      }
    };
    load();
    const id = setInterval(load, intervalMs);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [url, intervalMs]);
  return state;
}

export const useMarkets = () => usePoll<MarketsResponse>("/api/markets", 30_000);
export const useRisk = (mint: string) => usePoll<RiskResponse>(`/api/risk/${mint}`, 30_000);
export const useOhlcv = (mint: string) => usePoll<OhlcvResponse>(`/api/ohlcv/${mint}`, 120_000);
