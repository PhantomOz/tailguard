/**
 * Wallet activity from transaction logs: signatures of the wallet and its position PDAs,
 * then each transaction's Anchor events. Public RPCs rate-limit hard, so transactions are
 * fetched with small concurrency, 429s are retried with backoff, and progress is reported
 * so the UI can show whatever has loaded.
 */
import { EventParser, type Program } from "@anchor-lang/core";
import type { Connection, PublicKey } from "@solana/web3.js";

export type ActivityKind =
  | "trade"
  | "liquidation"
  | "collateral"
  | "lp-deposit"
  | "lp-withdraw"
  | "trigger-executed"
  | "trigger-placed"
  | "trigger-closed";

export interface ActivityItem {
  id: string;
  signature: string;
  slot: number;
  blockTime: number | null;
  kind: ActivityKind;
  market: string | null;
  /** Event fields, snake_case keys, numbers as bigint. */
  data: Record<string, bigint | number | string | boolean>;
}

export interface ActivityProgress {
  items: ActivityItem[];
  signaturesFound: number;
  transactionsLoaded: number;
  transactionsFailed: number;
  done: boolean;
}

const EVENT_KIND: Record<string, ActivityKind> = {
  TradeExecuted: "trade",
  Liquidated: "liquidation",
  CollateralChanged: "collateral",
  LpDeposited: "lp-deposit",
  LpWithdrawn: "lp-withdraw",
  TriggerExecuted: "trigger-executed",
  TriggerPlaced: "trigger-placed",
  TriggerClosed: "trigger-closed",
};

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** Normalize an Anchor-decoded event: snake_case keys; BN → bigint; PublicKey → base58. */
export function normalizeEvent(raw: Record<string, unknown>): Record<string, bigint | number | string | boolean> {
  const out: Record<string, bigint | number | string | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = snake(k);
    if (typeof v === "number" || typeof v === "boolean" || typeof v === "string" || typeof v === "bigint") out[key] = v;
    else if (v && typeof (v as { toBase58?: unknown }).toBase58 === "function") out[key] = (v as PublicKey).toBase58();
    else if (v && typeof (v as { toString?: unknown }).toString === "function") {
      const s = (v as { toString(): string }).toString();
      out[key] = /^-?\d+$/.test(s) ? BigInt(s) : s;
    }
  }
  return out;
}

/** Events in a transaction's logs that concern `owner`. */
export function parseActivity(
  program: Program,
  owner: string,
  tx: { signature: string; slot: number; blockTime: number | null; logs: string[] },
): ActivityItem[] {
  const parser = new EventParser(program.programId, program.coder);
  const items: ActivityItem[] = [];
  let i = 0;
  for (const ev of parser.parseLogs(tx.logs)) {
    const kind = EVENT_KIND[ev.name] ?? EVENT_KIND[ev.name.charAt(0).toUpperCase() + ev.name.slice(1)];
    if (!kind) continue;
    const data = normalizeEvent(ev.data as Record<string, unknown>);
    if (data.owner !== owner) continue;
    items.push({
      id: `${tx.signature}:${i++}`,
      signature: tx.signature,
      slot: tx.slot,
      blockTime: tx.blockTime,
      kind,
      market: typeof data.market === "string" ? data.market : null,
      data,
    });
  }
  return items;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isRateLimit = (e: unknown) => /429|Too Many Requests|rate limit/i.test(e instanceof Error ? e.message : String(e));

async function withRetry<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  let delay = 600;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= tries || !isRateLimit(e)) throw e;
      await sleep(delay);
      delay *= 2;
    }
  }
}

export async function loadActivity(args: {
  connection: Connection;
  program: Program;
  owner: PublicKey;
  /** The owner's position PDAs (liquidations and trigger executions are signed by others). */
  extraAddresses: PublicKey[];
  limitPerAddress?: number;
  concurrency?: number;
  onProgress(p: ActivityProgress): void;
  signal?: { cancelled: boolean };
}): Promise<ActivityProgress> {
  const { connection, program, owner, onProgress, signal } = args;
  const limit = args.limitPerAddress ?? 25;
  const progress: ActivityProgress = { items: [], signaturesFound: 0, transactionsLoaded: 0, transactionsFailed: 0, done: false };
  const emit = () => !signal?.cancelled && onProgress({ ...progress, items: [...progress.items] });

  // 1. signatures, sequentially (one RPC call per address)
  const sigs = new Map<string, { slot: number; blockTime: number | null }>();
  for (const addr of [owner, ...args.extraAddresses]) {
    if (signal?.cancelled) return progress;
    try {
      const list = await withRetry(() => connection.getSignaturesForAddress(addr, { limit }, "confirmed"));
      for (const s of list) if (!s.err) sigs.set(s.signature, { slot: s.slot, blockTime: s.blockTime ?? null });
    } catch {
      progress.transactionsFailed += 1;
    }
  }
  progress.signaturesFound = sigs.size;
  emit();

  // 2. transactions, newest first, small concurrency
  const queue = [...sigs.entries()].sort((a, b) => b[1].slot - a[1].slot);
  const ownerKey = owner.toBase58();
  const worker = async () => {
    for (;;) {
      if (signal?.cancelled) return;
      const next = queue.shift();
      if (!next) return;
      const [signature, meta] = next;
      try {
        const tx = await withRetry(() =>
          connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }),
        );
        const logs = tx?.meta?.logMessages ?? [];
        progress.items.push(
          ...parseActivity(program, ownerKey, { signature, slot: meta.slot, blockTime: tx?.blockTime ?? meta.blockTime, logs }),
        );
        progress.items.sort((a, b) => b.slot - a.slot || a.id.localeCompare(b.id));
        progress.transactionsLoaded += 1;
      } catch {
        progress.transactionsFailed += 1;
      }
      emit();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, args.concurrency ?? 3) }, worker));
  progress.done = true;
  emit();
  return progress;
}
