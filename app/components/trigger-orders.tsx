"use client";

import { Transaction, type PublicKey } from "@solana/web3.js";
import { useWallet } from "@solana/wallet-adapter-react";
import { useEffect, useState } from "react";
import { useChain } from "./chain-provider";
import {
  TRIGGER_STOP_LOSS,
  TRIGGER_TAKE_PROFIT,
  fetchPositionTriggers,
  ixCancelTrigger,
  ixPlaceTrigger,
  type PositionAccount,
  type TriggerKind,
  type TriggerOrderAccount,
} from "@/lib/program";
import { pnlAt, triggerDirectionError, triggerOrderVoid } from "@/lib/lp-math";
import { e12ToNumber, priceToE12, usdcToNumber } from "@/lib/perp-math";
import { fmtPrice, fmtUsd } from "@/lib/format";

/** Default max slippage for trigger execution (1%). */
export const TRIGGER_SLIPPAGE_BPS = 100;

export type PositionTriggers = { tp: TriggerOrderAccount | null; sl: TriggerOrderAccount | null };

/** Trigger orders of one position, refetched on every chain tick. */
export function usePositionTriggers(position: PublicKey | null): PositionTriggers | null {
  const chain = useChain();
  const [state, setState] = useState<{ key: string; t: PositionTriggers } | null>(null);
  const key = position?.toBase58() ?? null;
  useEffect(() => {
    let alive = true;
    if (!position || chain.status !== "live") return;
    const k = position.toBase58();
    fetchPositionTriggers(chain.program, position)
      .then((t) => alive && setState({ key: k, t }))
      .catch(() => {
        /* keep the last value; the next tick retries */
      });
    return () => {
      alive = false;
    };
  }, [position, chain.program, chain.status, chain.tick]);
  return state && state.key === key ? state.t : null;
}

const LABEL: Record<TriggerKind, string> = { 0: "Take profit", 1: "Stop loss" };

export function TriggerOrders({
  symbol,
  position,
  marketPda,
  indexPrice,
  triggers,
}: {
  symbol: string;
  position: PositionAccount;
  marketPda: PublicKey;
  indexPrice: bigint;
  /** From usePositionTriggers; null while loading. */
  triggers: PositionTriggers | null;
}) {
  return (
    <div className="px-4 py-3 border-t border-rule grid gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-semibold">Take profit and stop loss</h3>
        <span className="hint" title="Anyone, including this app's crank, may execute an order once the index crosses its price. It closes the whole position at up to 1% slippage from the index.">
          Closes the whole position, executed by the keeper
        </span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {([TRIGGER_TAKE_PROFIT, TRIGGER_STOP_LOSS] as const).map((kind) => (
          <TriggerRow
            key={kind}
            kind={kind}
            symbol={symbol}
            position={position}
            marketPda={marketPda}
            indexPrice={indexPrice}
            order={triggers ? (kind === TRIGGER_TAKE_PROFIT ? triggers.tp : triggers.sl) : null}
            loading={triggers === null}
          />
        ))}
      </div>
    </div>
  );
}

function TriggerRow({
  kind,
  symbol,
  position,
  marketPda,
  indexPrice,
  order,
  loading,
}: {
  kind: TriggerKind;
  symbol: string;
  position: PositionAccount;
  marketPda: PublicKey;
  indexPrice: bigint;
  order: TriggerOrderAccount | null;
  loading: boolean;
}) {
  const { publicKey } = useWallet();
  const chain = useChain();
  const [priceStr, setPriceStr] = useState("");
  const [busy, setBusy] = useState<"set" | "cancel" | null>(null);

  const side = position.size > 0n ? 1 : -1;
  const price = priceStr ? priceToE12(Number(priceStr)) : 0n;
  const dirError = priceStr ? triggerDirectionError(kind, side, price, indexPrice) : null;
  const estPnl = price > 0n ? pnlAt(position.size, position.entryPrice, price) : null;
  const void_ = order !== null && triggerOrderVoid(order, position);
  const label = LABEL[kind];

  async function place() {
    if (!publicKey || dirError || price <= 0n) return;
    setBusy("set");
    try {
      const tx = new Transaction();
      // one order per (position, kind): replacing = cancel + place in the same transaction
      if (order) tx.add(await ixCancelTrigger(chain.program, publicKey, order.address));
      tx.add(
        await ixPlaceTrigger(chain.program, publicKey, marketPda, {
          kind,
          triggerPrice: price,
          size: 0n,
          maxSlippageBps: TRIGGER_SLIPPAGE_BPS,
        }),
      );
      const ok = await chain.send(tx, {
        pending: `${order ? "Replacing" : "Setting"} ${symbol} ${label.toLowerCase()}`,
        done: `${label} set at $${fmtPrice(e12ToNumber(price), 5)}`,
        doneDetail: estPnl !== null ? `Estimated PnL there ${fmtUsd(usdcToNumber(estPnl), { sign: true })} before fees.` : undefined,
      });
      if (ok) setPriceStr("");
    } finally {
      setBusy(null);
    }
  }

  async function cancel() {
    if (!publicKey || !order) return;
    setBusy("cancel");
    try {
      const tx = new Transaction().add(await ixCancelTrigger(chain.program, publicKey, order.address));
      await chain.send(tx, { pending: `Cancelling ${label.toLowerCase()}`, done: `${label} cancelled`, doneDetail: "Rent returned to your wallet." });
    } finally {
      setBusy(null);
    }
  }

  const activePnl = order ? pnlAt(position.size, position.entryPrice, order.triggerPrice) : null;

  return (
    <div className="rounded-xl border border-rule p-3 grid gap-2">
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="font-medium">{label}</span>
        {loading ? (
          <span className="hint">Loading…</span>
        ) : order ? (
          <span className="chip" title={void_ ? "This order was placed on an earlier position (closed, flipped or reopened since). It will be closed without trading." : undefined}>
            <span className={`w-1.5 h-1.5 rounded-full ${void_ ? "bg-guard" : kind === TRIGGER_TAKE_PROFIT ? "bg-long" : "bg-short"}`} aria-hidden />
            {void_ ? "Void" : "Active"}
          </span>
        ) : (
          <span className="hint">Not set</span>
        )}
      </div>
      {order && (
        <div className="flex items-center justify-between gap-2 text-sm">
          <span className="num">
            ${fmtPrice(e12ToNumber(order.triggerPrice), 5)}
            {activePnl !== null && (
              <span className={`ml-2 ${activePnl >= 0n ? "text-long" : "text-short"}`}>
                {fmtUsd(usdcToNumber(activePnl), { sign: true })}
              </span>
            )}
          </span>
          <button className="btn !py-1 !px-3 !text-[0.8rem]" disabled={busy !== null} onClick={cancel}>
            {busy === "cancel" ? "Cancelling…" : "Cancel"}
          </button>
        </div>
      )}
      <div className="flex items-center gap-2">
        <input
          className="field !py-1.5"
          inputMode="decimal"
          placeholder={`${label} price, USD`}
          value={priceStr}
          onChange={(e) => setPriceStr(e.target.value.replace(/[^0-9.]/g, ""))}
          aria-label={`${label} price in USD`}
        />
        <button
          className="btn !py-1.5 shrink-0"
          disabled={busy !== null || !priceStr || price <= 0n || dirError !== null}
          onClick={place}
        >
          {busy === "set" ? "Sending…" : order ? "Replace" : "Set"}
        </button>
      </div>
      {dirError ? (
        <p className="text-[0.8rem] text-short">{dirError}</p>
      ) : estPnl !== null ? (
        <p className="text-[0.8rem] text-mist">
          Estimated PnL at that price{" "}
          <span className={`num ${estPnl >= 0n ? "text-long" : "text-short"}`}>{fmtUsd(usdcToNumber(estPnl), { sign: true })}</span>, before
          fees, funding and the skew premium.
        </p>
      ) : null}
    </div>
  );
}
