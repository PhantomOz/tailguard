"use client";

import { positionChange } from "@/lib/position-change";
import Link from "next/link";
import { Transaction, type PublicKey } from "@solana/web3.js";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useEffect, useMemo, useState } from "react";
import { explorerTx, useChain } from "./chain-provider";
import { CgAttribution } from "./cg-attribution";
import { useNow } from "@/lib/use-now";
import {
  TRIGGER_TAKE_PROFIT,
  fetchPositionsByOwner,
  fetchTriggerOrders,
  ixCancelTrigger,
  type MarketState,
  type PositionAccount,
  type TriggerOrderAccount,
} from "@/lib/program";
import { positionMetrics } from "@/lib/position-metrics";
import { lpAssetsForShares, triggerOrderVoid } from "@/lib/lp-math";
import { baseToNumber, e12ToNumber, usdcToNumber } from "@/lib/perp-math";
import { fmtNum, fmtPrice, fmtUsd, shortAddr } from "@/lib/format";
import { loadActivity, type ActivityItem, type ActivityProgress } from "@/lib/history";
import { usePool } from "@/lib/use-pool";

interface Holdings {
  key: string;
  positions: PositionAccount[];
  orders: TriggerOrderAccount[];
}

export function PortfolioPage() {
  const { publicKey } = useWallet();
  const chain = useChain();
  const now = useNow(5000);
  const [holdings, setHoldings] = useState<Holdings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const owner = publicKey?.toBase58() ?? null;

  useEffect(() => {
    let alive = true;
    if (!publicKey || chain.status !== "live") return;
    const key = publicKey.toBase58();
    Promise.all([fetchPositionsByOwner(chain.program, publicKey), fetchTriggerOrders(chain.program, { owner: publicKey })])
      .then(([positions, orders]) => {
        if (!alive) return;
        setHoldings({ key, positions, orders });
        setLoadError(null);
      })
      .catch((e: unknown) => alive && setLoadError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [publicKey, chain.program, chain.status, chain.tick]);

  const marketsByAddress = useMemo(() => {
    const map = new Map<string, MarketState>();
    for (const m of chain.markets.values()) map.set(m.address.toBase58(), m);
    return map;
  }, [chain.markets]);

  const current = holdings && holdings.key === owner ? holdings : null;

  return (
    <div className="pt-8 grid gap-4 [&>*]:min-w-0">
      <div className="max-w-[72ch]">
        <h1 className="display text-[2.2rem] leading-tight">Portfolio</h1>
        <p className="text-mist mt-2">Your positions on every market, your share of the house pool, and recent activity.</p>
      </div>

      {!publicKey ? (
        <p className="panel px-5 py-6 text-mist">Connect a wallet to see your portfolio.</p>
      ) : chain.status !== "live" ? (
        <p className="panel px-5 py-6 text-mist">
          {chain.status === "loading" ? "Connecting to devnet…" : "The devnet program isn't live on this cluster."}
        </p>
      ) : (
        <>
          <PositionsPanel
            holdings={current}
            error={loadError}
            marketsByAddress={marketsByAddress}
            now={now}
          />
          <LpPanel now={now} />
          <ActivityPanel owner={publicKey} positions={current?.positions ?? null} marketsByAddress={marketsByAddress} />
        </>
      )}
    </div>
  );
}

function PositionsPanel({
  holdings,
  error,
  marketsByAddress,
  now,
}: {
  holdings: Holdings | null;
  error: string | null;
  marketsByAddress: Map<string, MarketState>;
  now: number;
}) {
  const open = holdings?.positions.filter((p) => p.size !== 0n) ?? [];
  const idle = holdings?.positions.filter((p) => p.size === 0n && p.collateral > 0n) ?? [];
  const ordersByPosition = new Map<string, TriggerOrderAccount[]>();
  for (const o of holdings?.orders ?? []) {
    const k = o.position.toBase58();
    ordersByPosition.set(k, [...(ordersByPosition.get(k) ?? []), o]);
  }
  const positionByKey = new Map((holdings?.positions ?? []).map((p) => [p.address.toBase58(), p]));
  const stray = (holdings?.orders ?? []).filter((o) => triggerOrderVoid(o, positionByKey.get(o.position.toBase58()) ?? null));

  return (
    <section className="panel overflow-hidden">
      <div className="panel-head">
        <h2 className="panel-title">Positions</h2>
        <span className="hint">Marked at the on-chain index price</span>
      </div>
      {error && <p className="px-5 py-3 text-sm text-short">Couldn&apos;t load positions: {error}</p>}
      <div className="overflow-x-auto">
        <table className="grid-table w-full min-w-[1080px]">
          <thead>
            <tr>
              <th>Market</th>
              <th>Size</th>
              <th>Entry</th>
              <th>Mark</th>
              <th>Unrealized PnL</th>
              <th>Equity</th>
              <th>Margin used</th>
              <th>Liquidation price</th>
              <th>Take profit / stop loss</th>
            </tr>
          </thead>
          <tbody>
            {!holdings && !error && (
              <tr>
                <td colSpan={9}>
                  <div className="h-7 rounded bg-deck-2 animate-pulse" />
                </td>
              </tr>
            )}
            {holdings && open.length === 0 && (
              <tr>
                <td colSpan={9} className="!text-left text-mist">
                  No open positions.{" "}
                  <Link href="/" className="underline text-fog">
                    Pick a market
                  </Link>
                  .
                </td>
              </tr>
            )}
            {open.map((p) => {
              const m = marketsByAddress.get(p.market.toBase58());
              if (!m) return null;
              const met = positionMetrics(p, { ...m, source: "chain" }, now);
              const long = p.size > 0n;
              const ratio = met.marginRatioBps ?? 0;
              const orders = ordersByPosition.get(p.address.toBase58()) ?? [];
              const tp = orders.find((o) => o.kind === TRIGGER_TAKE_PROFIT && o.side === (long ? 1 : -1));
              const sl = orders.find((o) => o.kind !== TRIGGER_TAKE_PROFIT && o.side === (long ? 1 : -1));
              return (
                <tr key={p.address.toBase58()}>
                  <td>
                    <Link href={`/market/${m.symbol}`} className="hover:underline">
                      <span className="display text-[1.05rem]">{m.symbol}</span>
                      <span className="text-mist text-sm">-PERP</span>
                    </Link>
                  </td>
                  <td className="num">
                    <span className={long ? "text-long" : "text-short"}>{long ? "Long" : "Short"}</span>{" "}
                    {fmtNum(Math.abs(baseToNumber(p.size)))}
                    <div className="text-[0.75rem] text-mist">{fmtUsd(usdcToNumber(met.notional))}</div>
                  </td>
                  <td className="num">${fmtPrice(e12ToNumber(p.entryPrice), 5)}</td>
                  <td className="num">${fmtPrice(e12ToNumber(m.indexPrice), 5)}</td>
                  <td className={`num ${met.unrealizedPnl >= 0n ? "text-long" : "text-short"}`}>
                    {fmtUsd(usdcToNumber(met.unrealizedPnl), { sign: true })}
                  </td>
                  <td className="num">{fmtUsd(usdcToNumber(met.equity))}</td>
                  <td
                    className="num"
                    style={{ color: ratio >= 8000 ? "var(--color-short)" : ratio >= 5000 ? "var(--color-guard)" : undefined }}
                    title="Maintenance margin as a share of equity. Liquidation at 100%."
                  >
                    {(ratio / 100).toFixed(1)}%
                  </td>
                  <td className="num text-guard">{met.liqPrice ? `$${fmtPrice(e12ToNumber(met.liqPrice), 5)}` : "None"}</td>
                  <td className="num text-[0.85rem]">
                    <div>
                      <span className="text-mist">TP </span>
                      {tp ? `$${fmtPrice(e12ToNumber(tp.triggerPrice), 5)}` : "—"}
                    </div>
                    <div>
                      <span className="text-mist">SL </span>
                      {sl ? `$${fmtPrice(e12ToNumber(sl.triggerPrice), 5)}` : "—"}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {idle.length > 0 && (
        <p className="px-5 py-3 border-t border-rule text-sm text-mist">
          Idle collateral in closed positions:{" "}
          {idle.map((p, i) => {
            const m = marketsByAddress.get(p.market.toBase58());
            return (
              <span key={p.address.toBase58()}>
                {i > 0 && ", "}
                <Link href={m ? `/market/${m.symbol}` : "/"} className="underline text-fog">
                  {m?.symbol ?? shortAddr(p.market.toBase58())}
                </Link>{" "}
                <span className="num">{fmtUsd(usdcToNumber(p.collateral))}</span>
              </span>
            );
          })}
          . Withdraw it from the market page.
        </p>
      )}
      {stray.length > 0 && <StrayOrders orders={stray} marketsByAddress={marketsByAddress} />}
      <div className="px-5 py-3 border-t border-rule flex justify-end">
        <CgAttribution />
      </div>
    </section>
  );
}

/** Orders whose position closed, changed side or was reopened: void, waiting for the crank. The owner can cancel to get rent back now. */
function StrayOrders({ orders, marketsByAddress }: { orders: TriggerOrderAccount[]; marketsByAddress: Map<string, MarketState> }) {
  const { publicKey } = useWallet();
  const chain = useChain();
  const [busy, setBusy] = useState(false);
  async function cancelAll() {
    if (!publicKey) return;
    setBusy(true);
    try {
      const tx = new Transaction();
      for (const o of orders) tx.add(await ixCancelTrigger(chain.program, publicKey, o.address));
      await chain.send(tx, { pending: "Cancelling void orders", done: "Void orders cancelled", doneDetail: "Rent returned to your wallet." });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="px-5 py-3 border-t border-rule flex flex-wrap items-center justify-between gap-3 text-sm">
      <p className="text-mist">
        {orders.length} take-profit or stop-loss order{orders.length === 1 ? "" : "s"} no longer match an open position (
        {orders.map((o) => marketsByAddress.get(o.market.toBase58())?.symbol ?? shortAddr(o.market.toBase58())).join(", ")}). They won&apos;t
        trade, but a new position on the same side would reuse them.
      </p>
      <button className="btn" disabled={busy} onClick={cancelAll}>
        {busy ? "Cancelling…" : "Cancel them"}
      </button>
    </div>
  );
}

function LpPanel({ now }: { now: number }) {
  const { pool, lpBalance } = usePool(now);
  const supply = pool?.lpSupply ?? 0n;
  const value = pool && lpBalance !== null ? lpAssetsForShares(lpBalance, pool.navForMath < 0n ? 0n : pool.navForMath, supply) : null;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">House pool</h2>
        <Link href="/earn" className="hint underline">
          Deposit or withdraw
        </Link>
      </div>
      <div className="px-5 py-4 grid grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-4">
        {(
          [
            ["Your LP tokens", lpBalance === null ? "—" : fmtNum(usdcToNumber(lpBalance), 4)],
            ["Value", value === null ? "—" : fmtUsd(usdcToNumber(value))],
            ["Share of pool", lpBalance !== null && supply > 0n ? `${((Number(lpBalance) / Number(supply)) * 100).toFixed(2)}%` : "—"],
            ["Value per LP token", pool?.sharePrice != null ? `$${pool.sharePrice.toFixed(6)}` : "—"],
          ] as const
        ).map(([k, v]) => (
          <div key={k} className="flex flex-col gap-0.5">
            <span className="text-[0.75rem] text-mist">{k}</span>
            <span className="num">{v}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

const SIDE = (n: bigint | number) => (Number(n) > 0 ? "long" : "short");
const big = (v: unknown): bigint => (typeof v === "bigint" ? v : typeof v === "number" ? BigInt(v) : 0n);

function describe(item: ActivityItem): { action: string; detail: string; amount: string | null; tone?: "long" | "short" } {
  const d = item.data;
  switch (item.kind) {
    case "trade": {
      const delta = big(d.size_delta);
      const nw = big(d.new_size);
      const old = nw - delta;
      const ch = positionChange(old, delta);
      const action = {
        open: `Opened ${SIDE(nw)}`,
        close: `Closed ${SIDE(old)}`,
        flip: `Closed ${SIDE(old)}, opened ${SIDE(nw)}`,
        increase: `Increased ${SIDE(nw)}`,
        reduce: `Reduced ${SIDE(nw)}`,
      }[ch.kind];
      const pnl = big(d.realized_pnl);
      return {
        action,
        detail: `${fmtNum(Math.abs(baseToNumber(delta)))} at $${fmtPrice(e12ToNumber(big(d.fill_price)), 5)}, fee ${fmtUsd(usdcToNumber(big(d.fee)))}`,
        amount: pnl !== 0n ? fmtUsd(usdcToNumber(pnl), { sign: true }) : null,
        tone: pnl > 0n ? "long" : pnl < 0n ? "short" : undefined,
      };
    }
    case "liquidation":
      return {
        action: `Liquidated ${SIDE(big(d.size))}`,
        detail: `${fmtNum(Math.abs(baseToNumber(big(d.size))))} at $${fmtPrice(e12ToNumber(big(d.index_price)), 5)}, equity ${fmtUsd(usdcToNumber(big(d.equity)))}`,
        amount: big(d.bad_debt) > 0n ? `bad debt ${fmtUsd(usdcToNumber(big(d.bad_debt)))}` : null,
        tone: "short",
      };
    case "collateral": {
      const delta = big(d.delta);
      return {
        action: delta >= 0n ? "Added collateral" : "Withdrew collateral",
        detail: `Collateral now ${fmtUsd(usdcToNumber(big(d.collateral)))}`,
        amount: fmtUsd(usdcToNumber(delta), { sign: true }),
      };
    }
    case "lp-deposit":
      return {
        action: "Deposited to pool",
        detail: `${fmtNum(usdcToNumber(big(d.shares)), 4)} LP tokens minted`,
        amount: fmtUsd(usdcToNumber(big(d.amount))),
      };
    case "lp-withdraw":
      return {
        action: "Withdrew from pool",
        detail: `${fmtNum(usdcToNumber(big(d.shares)), 4)} LP tokens burned`,
        amount: fmtUsd(usdcToNumber(big(d.amount))),
      };
    case "trigger-executed":
      return {
        action: `${Number(d.kind) === TRIGGER_TAKE_PROFIT ? "Take profit" : "Stop loss"} executed`,
        detail: `Trigger $${fmtPrice(e12ToNumber(big(d.trigger_price)), 5)}, index $${fmtPrice(e12ToNumber(big(d.index_price)), 5)}, filled $${fmtPrice(e12ToNumber(big(d.fill_price)), 5)}`,
        amount: null,
      };
    case "trigger-placed":
      return {
        action: `${Number(d.kind) === TRIGGER_TAKE_PROFIT ? "Take profit" : "Stop loss"} set`,
        detail: `At $${fmtPrice(e12ToNumber(big(d.trigger_price)), 5)} on a ${SIDE(Number(d.side))}`,
        amount: null,
      };
    case "trigger-closed":
      return {
        action: `${Number(d.kind) === TRIGGER_TAKE_PROFIT ? "Take profit" : "Stop loss"} ${Number(d.reason) === 0 ? "cancelled" : "voided"}`,
        detail: Number(d.reason) === 0 ? "Cancelled by you" : "The position had closed or changed side",
        amount: null,
      };
  }
}

function ActivityPanel({
  owner,
  positions,
  marketsByAddress,
}: {
  owner: PublicKey;
  positions: PositionAccount[] | null;
  marketsByAddress: Map<string, MarketState>;
}) {
  const { connection } = useConnection();
  const chain = useChain();
  const [progress, setProgress] = useState<{ key: string; p: ActivityProgress } | null>(null);
  const [nonce, setNonce] = useState(0);
  const posKeys = positions?.map((p) => p.address.toBase58()).sort().join(",") ?? null;
  const runKey = `${owner.toBase58()}|${posKeys}|${nonce}`;

  useEffect(() => {
    if (posKeys === null) return;
    const signal = { cancelled: false };
    const extra = (positions ?? []).map((p) => p.address);
    void loadActivity({
      connection,
      program: chain.program,
      owner,
      extraAddresses: extra,
      limitPerAddress: 25,
      concurrency: 3,
      signal,
      onProgress: (p) => setProgress({ key: runKey, p }),
    });
    return () => {
      signal.cancelled = true;
    };
    // positions identity changes every poll; posKeys is the stable dependency
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, chain.program, owner, posKeys, runKey]);

  const p = progress && progress.key === runKey ? progress.p : null;
  const items = p?.items ?? [];

  return (
    <section className="panel overflow-hidden">
      <div className="panel-head">
        <h2 className="panel-title">Activity</h2>
        <span className="hint flex items-center gap-3">
          {!p
            ? "Finding transactions…"
            : p.done
              ? `${p.transactionsLoaded} of ${p.signaturesFound} recent transactions read${p.transactionsFailed ? `, ${p.transactionsFailed} failed (RPC limit)` : ""}`
              : `Reading transactions ${p.transactionsLoaded + p.transactionsFailed} of ${p.signaturesFound}…`}
          {p?.done && (
            <button className="underline" onClick={() => setNonce((n) => n + 1)}>
              Reload
            </button>
          )}
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="grid-table w-full min-w-[860px]">
          <thead>
            <tr>
              <th>Time</th>
              <th>Market</th>
              <th>Action</th>
              <th>Details</th>
              <th>Amount</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && (
              <tr>
                <td colSpan={6} className="!text-left text-mist">
                  {p?.done ? "No Tailguard activity in your last 25 transactions per account." : "Loading…"}
                </td>
              </tr>
            )}
            {items.map((it) => {
              const d = describe(it);
              const m = it.market ? marketsByAddress.get(it.market) : undefined;
              return (
                <tr key={it.id}>
                  <td className="num text-mist whitespace-nowrap">
                    {it.blockTime ? new Date(it.blockTime * 1000).toLocaleString() : `slot ${it.slot}`}
                  </td>
                  <td>{it.kind.startsWith("lp-") ? "Pool" : m ? m.symbol : it.market ? shortAddr(it.market) : "—"}</td>
                  <td className={d.tone === "long" ? "text-long" : d.tone === "short" ? "text-short" : ""}>{d.action}</td>
                  <td className="num text-mist text-[0.85rem]">{d.detail}</td>
                  <td className={`num ${d.tone === "long" ? "text-long" : d.tone === "short" ? "text-short" : ""}`}>{d.amount ?? "—"}</td>
                  <td>
                    <a href={explorerTx(it.signature)} target="_blank" rel="noreferrer" className="num underline decoration-dim">
                      {shortAddr(it.signature, 6)}
                    </a>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
