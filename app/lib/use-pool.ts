"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useEffect, useMemo, useState } from "react";
import { useChain } from "@/components/chain-provider";
import { fetchLpPool, fetchUsdcBalance, pdas, type LpPoolState } from "./program";
import { LP_VIRTUAL, navOf, type NavResult } from "./lp-math";
import { notional } from "./perp-math";

export interface PoolView extends NavResult {
  vaultAmount: bigint;
  /** null = LP mint not initialized on this cluster. */
  lpSupply: bigint | null;
  totalTraderCollateral: bigint;
  /** The program prices an empty pool (no house liquidity, no shares) at NAV 0. */
  empty: boolean;
  /** NAV used for previews: 0 for an empty pool. */
  navForMath: bigint;
  /** USDC per whole LP token. */
  sharePrice: number | null;
  /** Σ cum_fees_usd across markets. */
  feesAllTime: bigint;
  volumeAllTime: bigint;
  /** Σ notional OI at index across all markets. */
  oiNotional: bigint;
  /** House liquidity × max_oi_to_vault_bps: the OI the vault can carry. */
  oiCapacity: bigint;
  /** Markets with open interest whose oracle is too old for lp_deposit / lp_withdraw. */
  staleMarkets: string[];
}

/** Reads vault + LP mint, and joins them with the Exchange and Market accounts from ChainProvider. */
export function usePool(nowSec: number): { pool: PoolView | null; error: string | null; lpBalance: bigint | null } {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const chain = useChain();
  const [raw, setRaw] = useState<LpPoolState | null>(null);
  const [lp, setLp] = useState<{ key: string; bal: bigint } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    if (chain.status !== "live") return;
    fetchLpPool(connection)
      .then((r) => {
        if (!alive) return;
        setRaw(r);
        setError(null);
      })
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)));
    if (publicKey) {
      const key = publicKey.toBase58();
      fetchUsdcBalance(connection, pdas.lpMint(), publicKey)
        .then((bal) => alive && setLp({ key, bal }))
        .catch(() => alive && setLp({ key, bal: 0n }));
    }
    return () => {
      alive = false;
    };
  }, [connection, publicKey, chain.status, chain.tick]);

  const pool = useMemo<PoolView | null>(() => {
    const ex = chain.exchange;
    if (!raw || !ex) return null;
    const markets = [...chain.markets.values()];
    const r = navOf(raw.vaultAmount, ex.totalTraderCollateral, markets);
    const supply = raw.lpSupply ?? 0n;
    const empty = raw.vaultAmount === ex.totalTraderCollateral && supply === 0n;
    const navForMath = empty ? 0n : r.nav;
    const house = raw.vaultAmount - ex.totalTraderCollateral;
    let oi = 0n;
    let fees = 0n;
    let vol = 0n;
    const stale: string[] = [];
    for (const m of markets) {
      oi += notional(m.oiLong + m.oiShort, m.indexPrice);
      fees += m.cumFeesUsd;
      vol += m.cumVolumeUsd;
      if ((m.oiLong > 0n || m.oiShort > 0n) && (m.lastOracleTs === 0 || nowSec - m.lastOracleTs > m.maxStalenessSecs))
        stale.push(m.symbol);
    }
    return {
      ...r,
      vaultAmount: raw.vaultAmount,
      lpSupply: raw.lpSupply,
      totalTraderCollateral: ex.totalTraderCollateral,
      empty,
      navForMath,
      sharePrice: navForMath >= 0n ? Number(navForMath + LP_VIRTUAL) / Number(supply + LP_VIRTUAL) : null,
      feesAllTime: fees,
      volumeAllTime: vol,
      oiNotional: oi,
      oiCapacity: house > 0n ? (house * BigInt(ex.maxOiToVaultBps)) / 10_000n : 0n,
      staleMarkets: stale,
    };
  }, [raw, chain.exchange, chain.markets, nowSec]);

  const lpBalance = publicKey && lp && lp.key === publicKey.toBase58() ? lp.bal : null;
  return { pool, error, lpBalance };
}
