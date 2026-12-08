"use client";

import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import { useEffect, useRef } from "react";
import { fmtPrice } from "@/lib/format";
import type { Candle } from "@/lib/types";

const css = (v: string) =>
  typeof window === "undefined" ? "#888" : getComputedStyle(document.documentElement).getPropertyValue(v).trim() || "#888";

export function PriceChart({
  candles,
  indexPrice,
  liqPrice,
}: {
  candles: Candle[];
  indexPrice: number | null;
  liqPrice: number | null;
}) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candleSeries = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volSeries = useRef<ISeriesApi<"Histogram"> | null>(null);
  const lines = useRef<IPriceLine[]>([]);

  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: css("--color-mist"),
        fontFamily: "var(--font-num), ui-monospace, monospace",
        fontSize: 11,
        attributionLogo: true,
      },
      grid: {
        vertLines: { color: "rgba(37,56,71,0.45)" },
        horzLines: { color: "rgba(37,56,71,0.45)" },
      },
      rightPriceScale: { borderColor: css("--color-rule") },
      timeScale: { borderColor: css("--color-rule"), timeVisible: true, secondsVisible: false },
      crosshair: { mode: CrosshairMode.Normal },
      localization: { priceFormatter: (p: number) => fmtPrice(p) },
    });
    candleSeries.current = c.addSeries(CandlestickSeries, {
      upColor: css("--color-long"),
      downColor: css("--color-short"),
      borderVisible: false,
      wickUpColor: css("--color-long"),
      wickDownColor: css("--color-short"),
      priceFormat: { type: "custom", formatter: (p: number) => fmtPrice(p), minMove: 1e-12 },
    });
    volSeries.current = c.addSeries(HistogramSeries, {
      priceScaleId: "vol",
      priceFormat: { type: "volume" },
      color: "rgba(127,180,255,0.22)",
    });
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    candleSeries.current.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.22 } });
    chart.current = c;
    return () => {
      c.remove();
      chart.current = null;
      candleSeries.current = null;
      volSeries.current = null;
      lines.current = [];
    };
  }, []);

  useEffect(() => {
    if (!candleSeries.current || !volSeries.current) return;
    const sorted = [...candles].sort((a, b) => a.t - b.t);
    candleSeries.current.setData(
      sorted.map((k) => ({ time: k.t as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c })),
    );
    volSeries.current.setData(sorted.map((k) => ({ time: k.t as UTCTimestamp, value: k.v })));
  }, [candles]);

  useEffect(() => {
    const s = candleSeries.current;
    if (!s) return;
    for (const l of lines.current) s.removePriceLine(l);
    lines.current = [];
    if (indexPrice)
      lines.current.push(
        s.createPriceLine({ price: indexPrice, color: css("--color-fog"), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: "Index" }),
      );
    if (liqPrice)
      lines.current.push(
        s.createPriceLine({ price: liqPrice, color: css("--color-guard"), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "Your liq." }),
      );
  }, [indexPrice, liqPrice, candles]);

  return <div ref={el} className="h-[380px] w-full" role="img" aria-label="Hourly price candles" />;
}
