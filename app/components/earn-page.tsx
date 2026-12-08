"use client";

import Link from "next/link";
import { Transaction } from "@solana/web3.js";
import { useWallet } from "@solana/wallet-adapter-react";
import { useState } from "react";
import { useChain } from "./chain-provider";
import { CgAttribution } from "./cg-attribution";
import { FaucetButton } from "./header";
import { useNow } from "@/lib/use-now";
import { ixLpDeposit, ixLpWithdraw } from "@/lib/program";
import { lpAssetsForShares, lpSharesForDeposit, maxWithdrawableUsd, withdrawKeepsExposure } from "@/lib/lp-math";
import { numberToUsdc, usdcToNumber } from "@/lib/perp-math";
import { fmtNum, fmtUsd } from "@/lib/format";
import { usePool, type PoolView } from "@/lib/use-pool";

/** LP tokens and USDC both use 6 decimals. */
const toUnits = (s: string): bigint => {
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? numberToUsdc(n) : 0n;
};
const units = (x: bigint) => usdcToNumber(x);

function Stat({ label, children, sub, title }: { label: string; children: React.ReactNode; sub?: React.ReactNode; title?: string }) {
  return (
    <div className="flex flex-col gap-1 min-w-0" title={title}>
      <span className="text-[0.8rem] text-mist">{label}</span>
      <span className="num text-[1.35rem] leading-tight">{children}</span>
      {sub && <span className="num text-[0.78rem] text-mist">{sub}</span>}
    </div>
  );
}

export function EarnPage() {
  const now = useNow(5000);
  const chain = useChain();
  const { pool, error, lpBalance } = usePool(now);

  const notLive = chain.status !== "live";
  const noMint = pool !== null && pool.lpSupply === null;

  return (
    <div className="pt-8 grid gap-4 [&>*]:min-w-0">
      <div className="max-w-[72ch]">
        <h1 className="display text-[2.2rem] leading-tight">Earn</h1>
        <p className="text-mist mt-2 leading-relaxed">
          Deposit test USDC into the house vault. Every trade on Tailguard settles against this pool, so LPs earn what
          the house earns and pay what it pays. Your share is an LP token whose value follows the pool.
        </p>
      </div>

      {notLive && (
        <p className="panel px-4 py-3 text-sm text-mist">
          {chain.status === "loading" ? "Connecting to devnet…" : "The devnet program isn't live on this cluster, so there is no pool to show."}
        </p>
      )}
      {noMint && (
        <p className="panel px-4 py-3 text-sm text-guard">The LP token hasn&apos;t been created on this cluster yet. The admin runs init_lp_mint once.</p>
      )}
      {error && <p className="panel px-4 py-3 text-sm text-short">Couldn&apos;t read the vault: {error}</p>}

      <PoolStats pool={pool} lpBalance={lpBalance} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_380px] [&>*]:min-w-0">
        <Explainer />
        <LpForm pool={pool} lpBalance={lpBalance} />
      </div>
    </div>
  );
}

function PoolStats({ pool, lpBalance }: { pool: PoolView | null; lpBalance: bigint | null }) {
  const { publicKey } = useWallet();
  const supply = pool?.lpSupply ?? 0n;
  const yourValue = pool && lpBalance !== null ? lpAssetsForShares(lpBalance, pool.navForMath < 0n ? 0n : pool.navForMath, supply) : null;
  const usedPct = pool && pool.oiCapacity > 0n ? Math.min(100, (Number(pool.oiNotional) / Number(pool.oiCapacity)) * 100) : 0;

  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">House pool</h2>
        <span className="hint">Read from the vault, LP mint and market accounts</span>
      </div>
      <div className="px-5 py-5 grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-x-6 gap-y-5">
        <Stat
          label="Pool value"
          title="Vault balance minus traders' collateral minus traders' unrealized PnL at the index price."
          sub={pool ? `Traders' open PnL ${fmtUsd(units(pool.tradersUpnl), { sign: true })}` : undefined}
        >
          {pool ? fmtUsd(units(pool.navForMath)) : "—"}
        </Stat>
        <Stat label="LP tokens" sub="6 decimals">
          {pool?.lpSupply != null ? fmtNum(units(pool.lpSupply)) : "—"}
        </Stat>
        <Stat label="Value per LP token" title="(pool value + 1) / (LP supply + 1), the same virtual offset the program uses.">
          {pool?.sharePrice != null ? `$${pool.sharePrice.toFixed(6)}` : "—"}
        </Stat>
        <Stat label="Fees earned, all time" title="Sum of every market's taker fees. Fees go to the vault, so to LPs.">
          {pool ? fmtUsd(units(pool.feesAllTime)) : "—"}
        </Stat>
        <div className="flex flex-col gap-1.5 col-span-2 min-w-0">
          <span className="text-[0.8rem] text-mist" title="Open interest across all markets against what the house liquidity can carry at the exchange's exposure limit.">
            Open interest vs capacity
          </span>
          <span className="num text-[1.35rem] leading-tight">
            {pool ? fmtUsd(units(pool.oiNotional), { compact: true }) : "—"}
            <span className="text-mist text-[0.95rem]"> of {pool ? fmtUsd(units(pool.oiCapacity), { compact: true }) : "—"}</span>
          </span>
          <div className="relative h-[6px] rounded-full bg-rule" aria-hidden>
            <div className="absolute inset-y-0 left-0 rounded-full bg-engine" style={{ width: `${usedPct}%` }} />
            <div className="absolute -top-[2px] -bottom-[2px] right-0 w-[2px] bg-guard" />
          </div>
        </div>
      </div>
      <div className="px-5 py-4 border-t border-rule grid grid-cols-2 md:grid-cols-3 gap-x-6 gap-y-4">
        <Stat label="Your LP tokens">{!publicKey ? "Connect a wallet" : lpBalance === null ? "—" : fmtNum(units(lpBalance), 4)}</Stat>
        <Stat label="Your LP value" sub={pool && lpBalance && supply > 0n ? `${((Number(lpBalance) / Number(supply)) * 100).toFixed(2)}% of the pool` : undefined}>
          {yourValue === null ? "—" : fmtUsd(units(yourValue))}
        </Stat>
        <div className="flex items-end justify-between gap-3 col-span-2 md:col-span-1">
          <span className="hint">Pool value moves with the index prices the keeper pushes on-chain.</span>
          <CgAttribution className="shrink-0" />
        </div>
      </div>
    </section>
  );
}

function Explainer() {
  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">Where the return comes from</h2>
      </div>
      <div className="px-5 py-5 grid gap-5 text-[0.95rem] leading-relaxed">
        <div>
          <h3 className="font-semibold">The pool earns</h3>
          <ul className="mt-2 grid gap-1.5 text-mist list-disc pl-5">
            <li>
              <span className="text-fog">Taker fees</span> on every trade and liquidation.
            </li>
            <li>
              <span className="text-fog">Trader losses.</span> The house is the counterparty to every position, so when a
              trader closes at a loss, the loss stays in the vault.
            </li>
            <li>
              <span className="text-fog">Liquidation remainders.</span> Collateral left after the liquidator&apos;s fee stays
              with the house.
            </li>
            <li>
              <span className="text-fog">Net funding</span> the house collects while it carries the skew.
            </li>
          </ul>
        </div>
        <div>
          <h3 className="font-semibold">The pool pays</h3>
          <ul className="mt-2 grid gap-1.5 text-mist list-disc pl-5">
            <li>
              <span className="text-fog">Trader profits.</span> A winning trade is paid out of the vault.
            </li>
            <li>
              <span className="text-fog">Bad debt</span> when a position loses more than its collateral before it is
              liquidated.
            </li>
          </ul>
        </div>
        <div>
          <h3 className="font-semibold">How your share is priced</h3>
          <p className="mt-2 text-mist">
            The program counts traders&apos; open profit and loss at the index price before it mints or burns LP tokens.
            You can&apos;t deposit just before a known trader loss or withdraw just before a known trader win: both are
            already in the price. Deposits and withdrawals round down by at most one unit.
          </p>
        </div>
        <div>
          <h3 className="font-semibold text-guard">Risks</h3>
          <ul className="mt-2 grid gap-1.5 text-mist list-disc pl-5">
            <li>
              Long-tail tokens move fast. If traders are on the right side of a big move, the pool value drops by what they
              make.
            </li>
            <li>
              Withdrawals stop when the house liquidity left behind could no longer carry open interest at the exchange&apos;s
              exposure limit. Your tokens keep their value; you can exit once positions close or more LPs join.
            </li>
            <li>
              Deposits and withdrawals need a fresh oracle on every market with open positions. A stale market pauses both
              until the next keeper push.
            </li>
            <li>This is devnet. The USDC is a test token with no value.</li>
          </ul>
        </div>
      </div>
    </section>
  );
}

function LpForm({ pool, lpBalance }: { pool: PoolView | null; lpBalance: bigint | null }) {
  const { publicKey } = useWallet();
  const chain = useChain();
  const [tab, setTab] = useState<"deposit" | "withdraw">("deposit");
  const [depositStr, setDepositStr] = useState("");
  const [sharesStr, setSharesStr] = useState("");
  const [busy, setBusy] = useState(false);

  const ex = chain.exchange;
  const supply = pool?.lpSupply ?? 0n;
  const nav = pool?.navForMath ?? 0n;
  const marketKeys = [...chain.markets.values()].map((m) => m.address);
  const marketsComplete = ex !== null && marketKeys.length === ex.marketCount;

  const depositAmt = toUnits(depositStr);
  const shares = toUnits(sharesStr);
  const depositShares = pool && nav >= 0n ? lpSharesForDeposit(depositAmt, nav, supply) : 0n;
  const withdrawUsd = pool && nav > 0n ? lpAssetsForShares(shares, nav, supply) : 0n;
  const exposureOk =
    pool && ex
      ? withdrawKeepsExposure({
          vaultAmount: pool.vaultAmount,
          totalTraderCollateral: pool.totalTraderCollateral,
          amount: withdrawUsd,
          totalOiNotional: pool.totalOiNotional,
          maxOiToVaultBps: ex.maxOiToVaultBps,
          nav,
        })
      : false;
  const maxOut =
    pool && ex
      ? maxWithdrawableUsd({
          vaultAmount: pool.vaultAmount,
          totalTraderCollateral: pool.totalTraderCollateral,
          totalOiNotional: pool.totalOiNotional,
          maxOiToVaultBps: ex.maxOiToVaultBps,
          nav,
        })
      : 0n;

  let blocker: string | null = null;
  if (!publicKey) blocker = "Connect a wallet.";
  else if (!pool || !ex) blocker = "Loading the pool.";
  else if (pool.lpSupply === null) blocker = "The LP token isn't created on this cluster yet.";
  else if (!marketsComplete) blocker = "Loading every market (the program needs all of them to price the pool).";
  else if (pool.staleMarkets.length > 0)
    blocker = `Waiting for a fresh oracle on ${pool.staleMarkets.join(", ")}. Open the market page to trigger an update.`;
  else if (!pool.empty && pool.nav <= 0n) blocker = "Pool value is not positive, so the program refuses LP actions.";

  let formError: string | null = null;
  if (tab === "deposit" && depositAmt > 0n) {
    if (chain.usdcBalance !== null && depositAmt > chain.usdcBalance) formError = "More than your USDC balance.";
    else if (depositShares === 0n) formError = "Too small to mint a single LP unit.";
  }
  if (tab === "withdraw" && shares > 0n) {
    if (lpBalance !== null && shares > lpBalance) formError = "More than your LP balance.";
    else if (withdrawUsd === 0n) formError = "Too small to pay out a single USDC unit.";
    else if (!exposureOk)
      formError = `Open interest needs the house liquidity to stay put. At most ${fmtUsd(units(maxOut))} can leave the pool right now.`;
  }

  // The program prices LP tokens at index for every market with open interest and
  // rejects a stale oracle, so refresh those prices right before asking the wallet.
  async function refreshPrices() {
    const live = [...chain.markets.values()].filter((m) => m.oiLong > 0n || m.oiShort > 0n);
    await Promise.all(
      live.map((m) => fetch(`/api/crank?symbol=${encodeURIComponent(m.symbol)}`, { method: "POST" }).catch(() => undefined)),
    );
  }

  async function submit() {
    if (!publicKey || !ex || blocker || formError) return;
    setBusy(true);
    try {
      await refreshPrices();
      if (tab === "deposit") {
        const tx = new Transaction().add(...(await ixLpDeposit(chain.program, publicKey, ex.collateralMint, marketKeys, depositAmt)));
        const ok = await chain.send(tx, {
          pending: `Depositing ${fmtUsd(units(depositAmt))}`,
          done: "Deposited into the pool",
          doneDetail: `About ${fmtNum(units(depositShares), 4)} LP tokens minted.`,
        });
        if (ok) setDepositStr("");
      } else {
        const tx = new Transaction().add(...(await ixLpWithdraw(chain.program, publicKey, ex.collateralMint, marketKeys, shares)));
        const ok = await chain.send(tx, {
          pending: `Withdrawing ${fmtNum(units(shares), 4)} LP tokens`,
          done: "Withdrawn from the pool",
          doneDetail: `About ${fmtUsd(units(withdrawUsd))} sent to your wallet.`,
        });
        if (ok) setSharesStr("");
      }
    } finally {
      setBusy(false);
    }
  }

  const amountValid = tab === "deposit" ? depositAmt > 0n : shares > 0n;

  return (
    <section className="panel self-start">
      <div className="grid grid-cols-2 p-1.5 gap-1.5 border-b border-rule">
        {(["deposit", "withdraw"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            aria-pressed={tab === t}
            className={`rounded-md py-2 font-semibold text-sm transition-colors ${
              tab === t ? "bg-engine/10 text-engine ring-1 ring-engine/40" : "text-mist hover:text-fog"
            }`}
          >
            {t === "deposit" ? "Deposit" : "Withdraw"}
          </button>
        ))}
      </div>
      <div className="p-4 grid gap-4">
        {tab === "deposit" ? (
          <label className="grid gap-1.5">
            <span className="flex justify-between text-sm">
              <span>Amount</span>
              {chain.usdcBalance !== null && (
                <button
                  type="button"
                  className="num text-mist underline decoration-dim"
                  onClick={() => setDepositStr(String(Math.floor(units(chain.usdcBalance!) * 100) / 100))}
                >
                  Wallet {fmtUsd(units(chain.usdcBalance))}
                </button>
              )}
            </span>
            <input
              className="field"
              inputMode="decimal"
              placeholder="USDC"
              value={depositStr}
              onChange={(e) => setDepositStr(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-label="Deposit amount in USDC"
            />
          </label>
        ) : (
          <label className="grid gap-1.5">
            <span className="flex justify-between text-sm">
              <span>LP tokens</span>
              {lpBalance !== null && (
                <button
                  type="button"
                  className="num text-mist underline decoration-dim"
                  onClick={() => setSharesStr(units(lpBalance).toFixed(6))}
                  disabled={lpBalance === 0n}
                >
                  Max {fmtNum(units(lpBalance), 4)}
                </button>
              )}
            </span>
            <input
              className="field"
              inputMode="decimal"
              placeholder="LP tokens"
              value={sharesStr}
              onChange={(e) => setSharesStr(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-label="LP tokens to withdraw"
            />
          </label>
        )}

        <dl className="grid gap-1.5 text-sm">
          {tab === "deposit" ? (
            <div className="flex justify-between">
              <dt className="text-mist">You receive</dt>
              <dd className="num">{depositAmt > 0n ? `${fmtNum(units(depositShares), 6)} LP` : "—"}</dd>
            </div>
          ) : (
            <>
              <div className="flex justify-between">
                <dt className="text-mist">You receive</dt>
                <dd className="num">{shares > 0n ? fmtUsd(units(withdrawUsd)) : "—"}</dd>
              </div>
              <div className="flex justify-between" title="House liquidity that can leave without breaking the exposure limit on open interest.">
                <dt className="text-mist">Can leave the pool now</dt>
                <dd className="num text-guard">{pool ? fmtUsd(units(maxOut)) : "—"}</dd>
              </div>
            </>
          )}
          <div className="flex justify-between">
            <dt className="text-mist">Value per LP token</dt>
            <dd className="num">{pool?.sharePrice != null ? `$${pool.sharePrice.toFixed(6)}` : "—"}</dd>
          </div>
        </dl>

        {formError && <p className="text-sm text-short">{formError}</p>}
        {blocker && publicKey && <p className="text-sm text-mist">{blocker}</p>}

        {publicKey && chain.usdcBalance === 0n && tab === "deposit" ? (
          <FaucetButton />
        ) : (
          <button
            className="btn btn-long w-full !py-3"
            disabled={busy || blocker !== null || formError !== null || !amountValid}
            onClick={submit}
          >
            {busy ? "Confirming…" : !publicKey ? "Connect a wallet" : tab === "deposit" ? "Deposit USDC" : "Withdraw USDC"}
          </button>
        )}
        <p className="hint">
          Your LP token account is created in the same transaction if you don&apos;t have one.{" "}
          <Link href="/portfolio" className="underline">
            See your history
          </Link>
          .
        </p>
      </div>
    </section>
  );
}
