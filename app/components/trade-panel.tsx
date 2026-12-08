"use client";

import { positionChange } from "@/lib/position-change";
import { useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import { useMemo, useState } from "react";
import { useChain } from "./chain-provider";
import { FaucetButton } from "./header";
import { effectiveMaxLeverage, type MarketView } from "@/lib/market-state";
import type { PositionAccount } from "@/lib/program";
import { buildOrderTx } from "@/lib/program";
import type { PositionMetrics, TradingState } from "@/lib/position-metrics";
import {
  BPS,
  abs,
  acceptablePrice,
  baseToNumber,
  e12ToNumber,
  notional,
  numberToUsdc,
  simulateTrade,
  sizeForNotional,
  usdcToNumber,
} from "@/lib/perp-math";
import { fmtNum, fmtPct, fmtPrice, fmtUsd } from "@/lib/format";

type Side = "long" | "short";
const SLIPPAGES = [10n, 50n, 100n]; // bps

export function TradePanel({
  view,
  position,
  metrics,
  trading,
  marketPda,
  takerFeeBps,
}: {
  view: MarketView;
  position: PositionAccount | null;
  metrics: PositionMetrics | null;
  trading: TradingState;
  marketPda: PublicKey;
  takerFeeBps: number;
  now: number;
}) {
  const { publicKey } = useWallet();
  const chain = useChain();
  const [side, setSide] = useState<Side>("long");
  const [collateralStr, setCollateralStr] = useState("100");
  const maxLev = effectiveMaxLeverage(view);
  const [levRaw, setLev] = useState(Math.min(3, maxLev));
  const lev = Math.min(levRaw, maxLev);
  const [slip, setSlip] = useState(50n);
  const [busy, setBusy] = useState(false);

  const collateralNum = Number(collateralStr);
  const deposit = Number.isFinite(collateralNum) && collateralNum > 0 ? numberToUsdc(collateralNum) : 0n;
  const index = view.indexPrice;
  const notionalUsd = numberToUsdc(usdcToNumber(deposit) * lev);
  const sizeAbs = sizeForNotional(notionalUsd, index);
  const sizeDelta = side === "long" ? sizeAbs : -sizeAbs;

  // Existing collateral (net of unsettled funding) counts toward the post-trade margin.
  const existingColl = position ? (metrics ? position.collateral - metrics.pendingFunding : position.collateral) : 0n;
  const sim = useMemo(
    () =>
      sizeAbs > 0n && index > 0n
        ? simulateTrade({
            position: {
              size: position?.size ?? 0n,
              entryPrice: position?.entryPrice ?? 0n,
              collateral: (existingColl < 0n ? 0n : existingColl) + deposit,
            },
            sizeDelta,
            index,
            oiLong: view.oiLong,
            oiShort: view.oiShort,
            skewScaleUsd: view.skewScaleUsd,
            takerFeeBps,
            mmBps: view.mmBps,
            imBps: view.imBps,
          })
        : null,
    [sizeAbs, sizeDelta, index, position, existingColl, deposit, view, takerFeeBps],
  );

  // One position per market: an opposite-side order reduces, closes or flips it.
  const change = position && sizeAbs > 0n ? positionChange(position.size, sizeDelta) : null;
  const heldSide = position && position.size > 0n ? "long" : "short";
  const otherSide = heldSide === "long" ? "short" : "long";

  const premiumBps = sim && index > 0n ? Number(((sim.fill - index) * BPS * 100n) / index) / 100 : 0;
  const accept = sim ? acceptablePrice(sim.fill, side === "long", slip) : 0n;

  // ---- checks mirror the program's trade() requirements
  const problems: string[] = [];
  if (!publicKey) problems.push("Connect a wallet to trade.");
  else if (view.source !== "chain") problems.push("This market isn't live on devnet yet; you're looking at the engine's proposed parameters.");
  if (!trading.open) problems.push(...trading.reasons);
  if (sim && sim.riskIncreasing && trading.reduceOnly) problems.push(...trading.reasons.filter((r) => r.includes("reducing")));
  if (sim && sim.riskIncreasing && sim.equityAfter < sim.imRequired)
    problems.push(`Equity after the trade (${fmtUsd(usdcToNumber(sim.equityAfter))}) is below the initial margin of ${fmtUsd(usdcToNumber(sim.imRequired))}. Add collateral or lower leverage.`);
  if (sim && sim.riskIncreasing && sim.sideOiAfter > view.maxOiUsd)
    problems.push(`This would take ${side} open interest to ${fmtUsd(usdcToNumber(sim.sideOiAfter), { compact: true })}, above the ${fmtUsd(usdcToNumber(view.maxOiUsd), { compact: true })} cap set by pool depth.`);
  if (publicKey && chain.usdcBalance !== null && deposit > chain.usdcBalance)
    problems.push(`You have ${fmtUsd(usdcToNumber(chain.usdcBalance))} test USDC. Mint more with the faucet.`);
  if (deposit === 0n) problems.push("Enter the USDC collateral for this order.");

  const blocked = problems.length > 0 || !sim;
  const needsFaucet = publicKey && chain.usdcBalance !== null && chain.usdcBalance < deposit;

  async function place() {
    if (!publicKey || !chain.exchange || !sim) return;
    setBusy(true);
    try {
      const tx = await buildOrderTx({
        program: chain.program,
        owner: publicKey,
        market: marketPda,
        collateralMint: chain.exchange.collateralMint,
        hasPositionAccount: position !== null,
        depositAmount: deposit,
        sizeDelta,
        acceptablePrice: accept,
      });
      await chain.send(tx, {
        pending: change?.kind === "flip" ? `Closing ${heldSide}, opening ${otherSide} ${view.symbol}` : `Opening ${side} ${view.symbol}`,
        done: change?.kind === "flip" ? `Flipped to ${otherSide} ${view.symbol}` : `${side === "long" ? "Long" : "Short"} ${view.symbol} filled`,
        doneDetail: `${fmtNum(baseToNumber(abs(sizeDelta)))} ${view.symbol} at about $${fmtPrice(e12ToNumber(sim.fill))}`,
      });
    } finally {
      setBusy(false);
    }
  }

  const pct = maxLev > 1 ? ((lev - 1) / (maxLev - 1)) * 100 : 100;
  const ticks = Array.from(new Set([1, Math.round(maxLev / 2), maxLev])).filter((x) => x >= 1);

  return (
    <section className="panel self-start lg:sticky lg:top-[100px]" aria-label="Order">
      <div className="grid grid-cols-2 p-1.5 gap-1.5 border-b border-rule">
        {(["long", "short"] as const).map((s) => (
          <button
            key={s}
            onClick={() => setSide(s)}
            aria-pressed={side === s}
            className={`rounded-md py-2 font-semibold text-sm transition-colors ${
              side === s
                ? s === "long"
                  ? "bg-long/15 text-long ring-1 ring-long/50"
                  : "bg-short/15 text-short ring-1 ring-short/50"
                : "text-mist hover:text-fog"
            }`}
          >
            {s === "long" ? "Long" : "Short"}
          </button>
        ))}
      </div>

      <div className="p-4 grid gap-4">
        <label className="grid gap-1.5">
          <span className="flex justify-between text-sm">
            <span>Collateral</span>
            {chain.usdcBalance !== null && (
              <button
                type="button"
                className="hint hover:text-fog"
                onClick={() => setCollateralStr(String(Math.floor(usdcToNumber(chain.usdcBalance!) * 100) / 100))}
              >
                Wallet {fmtUsd(usdcToNumber(chain.usdcBalance))}
              </button>
            )}
          </span>
          <div className="relative">
            <input
              className="field pr-16 text-lg"
              inputMode="decimal"
              value={collateralStr}
              onChange={(e) => setCollateralStr(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-label="Collateral in USDC"
            />
            <span className="absolute right-3 top-1/2 -translate-y-1/2 text-mist text-sm">USDC</span>
          </div>
        </label>

        <div className="grid gap-1.5">
          <div className="flex justify-between items-baseline text-sm">
            <span>Leverage</span>
            <span className="num text-lg">{lev.toFixed(lev % 1 ? 1 : 0)}x</span>
          </div>
          <input
            type="range"
            className="lev"
            min={1}
            max={maxLev}
            step={0.5}
            value={lev}
            onChange={(e) => setLev(Number(e.target.value))}
            style={{ ["--pct" as string]: `${pct}%` }}
            aria-label="Leverage"
            disabled={maxLev <= 1}
          />
          <div className="flex justify-between num text-[0.72rem] text-mist">
            {ticks.map((t) => (
              <button key={t} type="button" className={`hover:text-fog ${t === maxLev ? "text-guard" : ""}`} onClick={() => setLev(t)}>
                {t}x
              </button>
            ))}
          </div>
          <p className="hint">
            Capped at <span className="text-guard num">{maxLev}x</span>: initial margin {fmtPct(view.imBps / 10_000, 2)} set from
            measured volatility; the program never allows more than {view.maxLeverage}x.
          </p>
        </div>

        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 text-sm border-t border-rule pt-3">
          <dt className="text-mist">Size</dt>
          <dd className="num text-right">
            {fmtNum(baseToNumber(sizeAbs))} {view.symbol}
            <span className="text-mist"> / {fmtUsd(usdcToNumber(notional(sizeAbs, index)))}</span>
          </dd>
          <dt className="text-mist" title="Index adjusted by the average skew premium before and after your trade.">
            Est. fill price
          </dt>
          <dd className="num text-right">
            ${sim ? fmtPrice(e12ToNumber(sim.fill), 5) : "—"}
            <span className={premiumBps === 0 ? "text-mist" : (premiumBps > 0) === (side === "long") ? "text-short" : "text-long"}>
              {" "}
              {premiumBps >= 0 ? "+" : ""}
              {premiumBps.toFixed(2)} bps
            </span>
          </dd>
          <dt className="text-mist">Taker fee ({(takerFeeBps / 100).toFixed(2)}%)</dt>
          <dd className="num text-right">{sim ? fmtUsd(usdcToNumber(sim.fee)) : "—"}</dd>
          <dt className="text-mist">Initial margin required</dt>
          <dd className="num text-right">{sim ? fmtUsd(usdcToNumber(sim.imRequired)) : "—"}</dd>
          <dt className="text-mist">Equity after</dt>
          <dd className={`num text-right ${sim && sim.equityAfter < sim.imRequired ? "text-short" : ""}`}>
            {sim ? fmtUsd(usdcToNumber(sim.equityAfter)) : "—"}
          </dd>
          <dt className="text-mist">Liquidation price</dt>
          <dd className="num text-right text-guard">
            {sim?.liqPrice ? `$${fmtPrice(e12ToNumber(sim.liqPrice), 5)}` : "—"}
          </dd>
          {position && position.size !== 0n && (
            <>
              <dt className="text-mist">Position after</dt>
              <dd className="num text-right">{sim ? `${fmtNum(baseToNumber(sim.newSize))} ${view.symbol}` : "—"}</dd>
            </>
          )}
          <dt className="text-mist">Max slippage</dt>
          <dd className="flex gap-1 justify-end">
            {SLIPPAGES.map((s) => (
              <button
                key={s.toString()}
                type="button"
                onClick={() => setSlip(s)}
                aria-pressed={slip === s}
                className={`num text-[0.72rem] px-1.5 rounded ${slip === s ? "bg-deck-2 text-fog ring-1 ring-rule" : "text-mist"}`}
              >
                {Number(s) / 100}%
              </button>
            ))}
          </dd>
        </dl>

        {change && (change.kind === "flip" || change.kind === "close" || change.kind === "reduce") && (
          <div
            role="note"
            className={`rounded-lg border px-3 py-2.5 text-[0.8rem] leading-snug ${change.kind === "flip" ? "border-guard/50 bg-guard/10" : "border-rule bg-deck-2"}`}
          >
            {change.kind === "flip" ? (
              <>
                <p className="font-medium text-fog">This closes your {heldSide} and opens a {otherSide}.</p>
                <p className="mt-1 text-mist">
                  You hold one {view.symbol} position. This order closes all{" "}
                  <span className="num">{fmtNum(baseToNumber(change.closed))}</span> {view.symbol} of your {heldSide}
                  {sim ? (
                    <>
                      {" "}(realizing <span className="num">{fmtUsd(usdcToNumber(sim.realizedPnl), { sign: true })}</span>)
                    </>
                  ) : null}
                  , then opens a <span className="num">{fmtNum(baseToNumber(change.opened))}</span> {view.symbol} {otherSide}.
                  Take-profit and stop-loss orders on the {heldSide} stop applying.
                </p>
              </>
            ) : change.kind === "close" ? (
              <p className="text-mist">
                This closes your whole {heldSide}
                {sim ? (
                  <>
                    {" "}and realizes <span className="num">{fmtUsd(usdcToNumber(sim.realizedPnl), { sign: true })}</span>
                  </>
                ) : null}
                . Close from the position card to also withdraw collateral and cancel its TP/SL.
              </p>
            ) : (
              <p className="text-mist">
                This reduces your {heldSide} by <span className="num">{fmtNum(baseToNumber(change.closed))}</span> {view.symbol}
                ; it doesn&apos;t open a {otherSide}.
              </p>
            )}
          </div>
        )}

        {problems.length > 0 && publicKey && (
          <ul className="grid gap-1.5 text-[0.8rem] text-guard">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}

        <button
          className={`btn ${side === "long" ? "btn-long" : "btn-short"} w-full py-3 text-base`}
          disabled={blocked || busy}
          onClick={place}
        >
          {busy
            ? "Waiting for wallet…"
            : !publicKey
              ? "Connect a wallet to trade"
              : change?.kind === "flip"
                ? `Close ${heldSide}, open ${otherSide} ${view.symbol}`
                : change?.kind === "close"
                  ? `Close ${heldSide} ${view.symbol}`
                  : change?.kind === "reduce"
                    ? `Reduce ${heldSide} ${view.symbol}`
                    : `${side === "long" ? "Long" : "Short"} ${view.symbol} ${lev.toFixed(lev % 1 ? 1 : 0)}x`}
        </button>
        {needsFaucet && <FaucetButton className="w-full" />}
        <p className="hint">
          Deposits your collateral into an isolated {view.symbol} position, then trades in the same transaction. A
          blowup here can&apos;t touch your other markets.
        </p>
      </div>
    </section>
  );
}
