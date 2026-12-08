"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import { Transaction, type PublicKey } from "@solana/web3.js";
import { useState } from "react";
import { useChain } from "./chain-provider";
import { TriggerOrders, usePositionTriggers } from "./trigger-orders";
import type { MarketView } from "@/lib/market-state";
import { ixCancelTrigger, ixDeposit, ixTrade, ixWithdraw, type PositionAccount } from "@/lib/program";
import type { PositionMetrics, TradingState } from "@/lib/position-metrics";
import {
  acceptablePrice,
  baseToNumber,
  e12ToNumber,
  numberToUsdc,
  simulateTrade,
  usdcToNumber,
} from "@/lib/perp-math";
import { fmtNum, fmtPrice, fmtUsd } from "@/lib/format";

const CLOSE_SLIPPAGE_BPS = 100n;

function Row({ k, v, className = "", title }: { k: string; v: React.ReactNode; className?: string; title?: string }) {
  return (
    <div className="flex flex-col gap-0.5" title={title}>
      <span className="text-[0.75rem] text-mist">{k}</span>
      <span className={`num ${className}`}>{v}</span>
    </div>
  );
}

export function PositionCard({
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
}) {
  const { publicKey } = useWallet();
  const chain = useChain();
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const triggers = usePositionTriggers(position && position.size !== 0n ? position.address : null);

  const head = (
    <div className="panel-head">
      <h2 className="panel-title">Your {view.symbol} position</h2>
      <span className="hint">Isolated margin</span>
    </div>
  );

  if (!publicKey) {
    return (
      <section className="panel">
        {head}
        <p className="px-4 py-5 text-mist text-sm">Connect a wallet to see your position.</p>
      </section>
    );
  }

  const idleCollateral = position && position.size === 0n ? position.collateral : 0n;
  if (!position || !metrics) {
    return (
      <section className="panel">
        {head}
        <div className="px-4 py-5 text-sm flex flex-wrap items-center justify-between gap-3">
          <p className="text-mist">
            No open {view.symbol} position. Pick a side and leverage in the order panel.
            {idleCollateral > 0n && ` You have ${fmtUsd(usdcToNumber(idleCollateral))} of idle collateral here.`}
          </p>
          {idleCollateral > 0n && chain.exchange && (
            <button
              className="btn"
              disabled={busy !== null}
              onClick={async () => {
                setBusy("withdraw");
                const tx = new Transaction().add(
                  ...(await ixWithdraw(chain.program, publicKey, marketPda, chain.exchange!.collateralMint, idleCollateral)),
                );
                await chain.send(tx, { pending: "Withdrawing collateral", done: "Collateral withdrawn" });
                setBusy(null);
              }}
            >
              Withdraw {fmtUsd(usdcToNumber(idleCollateral))}
            </button>
          )}
        </div>
      </section>
    );
  }

  const isLong = metrics.size > 0n;
  const pnlColor = metrics.unrealizedPnl >= 0n ? "text-long" : "text-short";
  const ratio = metrics.marginRatioBps ?? 0;
  const ratioPct = Math.min(100, ratio / 100);
  const ratioColor = ratio >= 8000 ? "var(--color-short)" : ratio >= 5000 ? "var(--color-guard)" : "var(--color-long)";

  async function reduce(fraction: number) {
    if (!publicKey || !position || !chain.exchange) return;
    const delta = -(position.size * BigInt(Math.round(fraction * 10_000))) / 10_000n;
    const sim = simulateTrade({
      position: { size: position.size, entryPrice: position.entryPrice, collateral: position.collateral },
      sizeDelta: delta,
      index: view.indexPrice,
      oiLong: view.oiLong,
      oiShort: view.oiShort,
      skewScaleUsd: view.skewScaleUsd,
      takerFeeBps,
      mmBps: view.mmBps,
      imBps: view.imBps,
    });
    const accept = acceptablePrice(sim.fill, delta > 0n, CLOSE_SLIPPAGE_BPS);
    setBusy(fraction === 1 ? "close" : "reduce");
    const tx = new Transaction().add(
      await ixTrade(chain.program, publicKey, marketPda, chain.exchange.collateralMint, delta, accept),
    );
    // A full close also cancels its take-profit / stop-loss so they can't fire on a later position.
    if (fraction === 1)
      for (const o of [triggers?.tp, triggers?.sl])
        if (o) tx.add(await ixCancelTrigger(chain.program, publicKey, o.address));
    await chain.send(tx, {
      pending: fraction === 1 ? `Closing ${view.symbol}` : `Reducing ${view.symbol} by half`,
      done: fraction === 1 ? `${view.symbol} position closed` : `${view.symbol} position halved`,
      doneDetail: `Realized about ${fmtUsd(usdcToNumber(sim.realizedPnl), { sign: true })} before fees.`,
    });
    setBusy(null);
  }

  async function moveCollateral(kind: "deposit" | "withdraw") {
    if (!publicKey || !chain.exchange) return;
    const amt = numberToUsdc(Number(amount));
    if (amt <= 0n) return;
    setBusy(kind);
    const mint = chain.exchange.collateralMint;
    const tx =
      kind === "deposit"
        ? new Transaction().add(await ixDeposit(chain.program, publicKey, marketPda, mint, amt))
        : new Transaction().add(...(await ixWithdraw(chain.program, publicKey, marketPda, mint, amt)));
    const ok = await chain.send(tx, {
      pending: kind === "deposit" ? "Adding collateral" : "Withdrawing collateral",
      done: kind === "deposit" ? "Collateral added" : "Collateral withdrawn",
    });
    if (ok) setAmount("");
    setBusy(null);
  }

  const amt = Number(amount);
  const amtUsdc = Number.isFinite(amt) && amt > 0 ? numberToUsdc(amt) : 0n;

  return (
    <section className="panel">
      {head}
      {metrics.liquidatable && (
        <p className="mx-4 mt-3 rounded-md border border-short/50 px-3 py-2 text-sm text-short">
          Equity is below maintenance margin. Any keeper can liquidate this position at the index price now.
        </p>
      )}
      <div className="px-4 py-4 grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-4">
        <Row
          k="Size"
          v={
            <>
              <span className={isLong ? "text-long" : "text-short"}>{isLong ? "Long" : "Short"}</span>{" "}
              {fmtNum(Math.abs(baseToNumber(metrics.size)))}
            </>
          }
        />
        <Row k="Notional" v={fmtUsd(usdcToNumber(metrics.notional))} />
        <Row k="Entry price" v={`$${fmtPrice(e12ToNumber(position.entryPrice), 5)}`} />
        <Row k="Index price" v={`$${fmtPrice(e12ToNumber(view.indexPrice), 5)}`} />
        <Row k="Unrealized PnL" v={fmtUsd(usdcToNumber(metrics.unrealizedPnl), { sign: true })} className={pnlColor} />
        <Row
          k="Funding owed"
          title="Accrued since your last touch; settled into collateral on your next action. Positive means you pay."
          v={fmtUsd(usdcToNumber(metrics.pendingFunding), { sign: true })}
          className={metrics.pendingFunding > 0n ? "text-short" : metrics.pendingFunding < 0n ? "text-long" : ""}
        />
        <Row k="Collateral" v={fmtUsd(usdcToNumber(position.collateral))} />
        <Row k="Equity" v={fmtUsd(usdcToNumber(metrics.equity))} />
        <Row k="Leverage" v={metrics.leverage ? `${metrics.leverage.toFixed(2)}x` : "—"} />
        <Row k="Liquidation price" v={metrics.liqPrice ? `$${fmtPrice(e12ToNumber(metrics.liqPrice), 5)}` : "None"} className="text-guard" />
        <Row k="Realized PnL" v={fmtUsd(usdcToNumber(position.realizedPnl), { sign: true })} />
        <div className="flex flex-col gap-1.5 col-span-2 sm:col-span-1">
          <span className="text-[0.75rem] text-mist" title="Maintenance margin as a share of equity. Liquidation at 100%.">
            Margin used
          </span>
          <div className="h-[6px] rounded-full bg-rule relative" aria-hidden>
            <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${ratioPct}%`, background: ratioColor }} />
          </div>
          <span className="num text-[0.8rem]" style={{ color: ratioColor }}>
            {(ratio / 100).toFixed(1)}% of equity
          </span>
        </div>
      </div>

      <div className="px-4 py-3 border-t border-rule flex flex-wrap items-end gap-3">
        <div className="flex gap-2">
          <button className="btn" disabled={busy !== null || !trading.open} onClick={() => reduce(0.5)}>
            {busy === "reduce" ? "Reducing…" : "Reduce 50%"}
          </button>
          <button className="btn" disabled={busy !== null || !trading.open} onClick={() => reduce(1)}>
            {busy === "close" ? "Closing…" : "Close position"}
          </button>
        </div>
        <div className="flex items-end gap-2 ml-auto">
          <label className="grid gap-1">
            <span className="hint">
              Collateral, withdrawable{" "}
              <button type="button" className="num underline decoration-dim" onClick={() => setAmount(String(Math.floor(usdcToNumber(metrics.withdrawable) * 100) / 100))}>
                {fmtUsd(usdcToNumber(metrics.withdrawable))}
              </button>
            </span>
            <input
              className="field w-[140px]"
              inputMode="decimal"
              placeholder="USDC"
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-label="Collateral amount in USDC"
            />
          </label>
          <button className="btn" disabled={busy !== null || amtUsdc === 0n} onClick={() => moveCollateral("deposit")}>
            {busy === "deposit" ? "Adding…" : "Add"}
          </button>
          <button
            className="btn"
            disabled={busy !== null || amtUsdc === 0n || amtUsdc > metrics.withdrawable || (trading.stale && position.size !== 0n)}
            title={trading.stale && position.size !== 0n ? "Withdrawing from an open position needs a fresh oracle." : undefined}
            onClick={() => moveCollateral("withdraw")}
          >
            {busy === "withdraw" ? "Withdrawing…" : "Withdraw"}
          </button>
        </div>
      </div>
      {!trading.open && (
        <p className="px-4 pb-3 hint">Closing and reducing resume with the next fresh oracle update.</p>
      )}
      <TriggerOrders symbol={view.symbol} position={position} marketPda={marketPda} indexPrice={view.indexPrice} triggers={triggers} />
    </section>
  );
}
