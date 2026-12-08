"use client";

import { confirmByPolling } from "@/lib/confirm";
import { useAnchorWallet, useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { Wallet } from "@anchor-lang/core";
import { PublicKey, type Transaction } from "@solana/web3.js";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  fetchExchange,
  fetchMarkets,
  fetchUsdcBalance,
  getProgram,
  type ExchangeState,
  type MarketState,
} from "@/lib/program";
import type { Program } from "@anchor-lang/core";
import { RPC_URL } from "./providers";
import { useToast } from "./toast";

export type ChainStatus = "loading" | "live" | "not-deployed" | "error";

interface ChainCtx {
  program: Program;
  status: ChainStatus;
  statusDetail?: string;
  exchange: ExchangeState | null;
  markets: Map<string, MarketState>;
  usdcBalance: bigint | null;
  refresh(): void;
  /** Version counter bumped after every confirmed tx and poll; use as an effect dependency. */
  tick: number;
  send(tx: Transaction, labels: TxLabels): Promise<string | null>;
}

export interface TxLabels {
  pending: string;
  done: string;
  doneDetail?: string;
}

const Ctx = createContext<ChainCtx | null>(null);

export function useChain(): ChainCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("ChainProvider missing");
  return c;
}

export function explorerTx(sig: string): string {
  if (RPC_URL.includes("devnet")) return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
  if (RPC_URL.includes("mainnet")) return `https://explorer.solana.com/tx/${sig}`;
  return `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent(RPC_URL)}`;
}

/** Pull the most useful line out of a failed Solana/Anchor transaction. */
export function describeTxError(err: unknown): string {
  const e = err as { message?: string; logs?: string[]; transactionLogs?: string[] };
  const logs = e.logs ?? e.transactionLogs ?? [];
  const anchorLine = logs.find((l) => l.includes("Error Message:"));
  if (anchorLine) return anchorLine.split("Error Message:")[1]!.trim();
  const msg = e.message ?? String(err);
  if (/User rejected/i.test(msg)) return "You rejected the transaction in your wallet.";
  if (/insufficient (lamports|funds)/i.test(msg) || /Attempt to debit an account but found no record/i.test(msg))
    return "Not enough devnet SOL for fees. Get some at faucet.solana.com.";
  return msg.length > 220 ? `${msg.slice(0, 220)}…` : msg;
}

export function ChainProvider({ children }: { children: ReactNode }) {
  const { connection } = useConnection();
  const anchorWallet = useAnchorWallet();
  const { publicKey, sendTransaction, signTransaction } = useWallet();
  const toast = useToast();

  const program = useMemo(
    () => getProgram(connection, anchorWallet as unknown as Wallet | undefined),
    [connection, anchorWallet],
  );

  const [status, setStatus] = useState<ChainStatus>("loading");
  const [statusDetail, setStatusDetail] = useState<string>();
  const [exchange, setExchange] = useState<ExchangeState | null>(null);
  const [markets, setMarkets] = useState<Map<string, MarketState>>(new Map());
  const [usdcBalance, setUsdc] = useState<bigint | null>(null);
  const [tick, setTick] = useState(0);
  const [nonce, setNonce] = useState(0);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let alive = true;
    async function poll() {
      try {
        const info = await connection.getAccountInfo(program.programId);
        if (!info?.executable) {
          if (!alive) return;
          setStatus("not-deployed");
          setStatusDetail(`Program ${program.programId.toBase58()} is not deployed on this cluster.`);
          return;
        }
        const [ex, ms] = await Promise.all([fetchExchange(program), fetchMarkets(program)]);
        if (!alive) return;
        setExchange(ex);
        setMarkets(new Map(ms.map((m) => [m.baseMint.toBase58(), m])));
        setStatus(ex ? "live" : "not-deployed");
        setStatusDetail(ex ? undefined : "Program deployed, exchange not initialized yet.");
        if (ex && publicKey) setUsdc(await fetchUsdcBalance(connection, ex.collateralMint, publicKey));
        else setUsdc(null);
      } catch (err) {
        if (!alive) return;
        setStatus("error");
        setStatusDetail(describeTxError(err));
      } finally {
        if (alive) setTick((t) => t + 1);
      }
    }
    poll();
    const id = setInterval(poll, 10_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [connection, program, publicKey, nonce]);

  const send = useCallback(
    async (tx: Transaction, labels: TxLabels) => {
      if (!publicKey) {
        toast.push({ kind: "error", title: "Connect a wallet first" });
        return null;
      }
      const id = toast.push({ kind: "pending", title: `${labels.pending}…`, detail: "Approve in your wallet" });
      try {
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
        tx.feePayer = publicKey;
        tx.recentBlockhash = blockhash;
        // Sign in the wallet, submit through the app's RPC: the wallet's own devnet
        // endpoint is often rate-limited, and the program error surfaces here instead
        // of a wallet-side "Unexpected error".
        const sig = signTransaction
          ? await connection.sendRawTransaction((await signTransaction(tx)).serialize(), { preflightCommitment: "confirmed" })
          : await sendTransaction(tx, connection);
        toast.update(id, { detail: "Confirming on devnet", href: explorerTx(sig) });
        const res = { value: await confirmByPolling(connection, sig, lastValidBlockHeight) };
        if (res.value.err) {
          const txInfo = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
          throw Object.assign(new Error(JSON.stringify(res.value.err)), { logs: txInfo?.meta?.logMessages ?? [] });
        }
        toast.update(id, { kind: "success", title: labels.done, detail: labels.doneDetail, href: explorerTx(sig) });
        refresh();
        return sig;
      } catch (err) {
        toast.update(id, { kind: "error", title: `${labels.pending} failed`, detail: describeTxError(err) });
        return null;
      }
    },
    [connection, publicKey, sendTransaction, signTransaction, toast, refresh],
  );

  const value: ChainCtx = {
    program,
    status,
    statusDetail,
    exchange,
    markets,
    usdcBalance,
    refresh,
    tick,
    send,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useMarketChain(mint: string): MarketState | undefined {
  const { markets } = useChain();
  return markets.get(new PublicKey(mint).toBase58());
}
