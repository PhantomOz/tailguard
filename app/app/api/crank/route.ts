/**
 * On-demand keeper ("pull crank").
 *
 * Long-tail markets don't need a server pushing every 30s forever — they need a
 * fresh oracle when someone is about to trade, and liquidations when someone
 * is underwater. Open market pages call POST /api/crank?symbol=BONK; the server
 *   1. pushes the risk engine's current output on-chain if the stored oracle is
 *      older than MIN_PUSH_INTERVAL_SECS (only LIVE CoinGecko data is ever pushed),
 *   2. liquidates any position in that market below maintenance margin,
 *   3. executes take-profit / stop-loss orders whose trigger the index has crossed, and
 *      closes orders whose position has since closed or changed side.
 * The standalone keeper (keeper/) does the same on a loop for every market.
 *
 * Needs KEEPER_SECRET_KEY (JSON byte array of the exchange's keeper keypair).
 */
import { sendAndPoll } from "@/lib/confirm";
import { NextRequest, NextResponse } from "next/server";
import BN from "bn.js";
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { Program, Wallet } from "@anchor-lang/core";
import { findMarket, getEntry } from "@/lib/server/data";
import { OFFSETS, fetchExchange, fetchMarket, getProgram, ixExecuteTrigger, pdas, toPosition, toTriggerOrder } from "@/lib/program";
import { triggerFires, triggerOrderVoid } from "@/lib/lp-math";
import { equity, fundingOwed, maintenanceMargin, projectedCumFunding } from "@/lib/perp-math";

export const dynamic = "force-dynamic";

const MIN_PUSH_INTERVAL_SECS = 15;
const RPC = process.env.RPC_URL || process.env.NEXT_PUBLIC_RPC_URL || "https://api.devnet.solana.com";
// Pushing synthetic demo data on-chain is only allowed for local testing.
const ALLOW_DEMO = process.env.CRANK_ALLOW_DEMO === "1";

let keeper: Keypair | null | undefined;
function keeperKey(): Keypair | null {
  if (keeper !== undefined) return keeper;
  const raw = process.env.KEEPER_SECRET_KEY;
  keeper = raw ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw) as number[])) : null;
  return keeper;
}

function walletFor(kp: Keypair): Wallet {
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]);
    else tx.partialSign(kp);
    return tx;
  };
  return {
    publicKey: kp.publicKey,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
  } as unknown as Wallet;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const methods = (p: Program) => p.methods as any;
const lastAttempt = new Map<string, number>();

export async function POST(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol") ?? "";
  const cfg = findMarket(symbol);
  if (!cfg) return NextResponse.json({ error: "unknown market" }, { status: 404 });
  const kp = keeperKey();
  if (!kp) return NextResponse.json({ pushed: false, reason: "crank not configured" });

  const now = Math.floor(Date.now() / 1000);
  // per-instance throttle so a page full of tabs can't spam the RPC
  if (now - (lastAttempt.get(cfg.mint) ?? 0) < 5) return NextResponse.json({ pushed: false, reason: "throttled" });
  lastAttempt.set(cfg.mint, now);

  const conn = new Connection(RPC, "confirmed");
  const program = getProgram(conn, walletFor(kp));
  const baseMint = new PublicKey(cfg.mint);
  const market = await fetchMarket(program, baseMint);
  if (!market) return NextResponse.json({ pushed: false, reason: "market not on chain" });

  const out: { pushed: boolean; reason?: string; signature?: string; liquidated: string[]; executed: string[] } = {
    pushed: false,
    liquidated: [],
    executed: [],
  };

  // 1. oracle
  if (now - market.lastOracleTs < MIN_PUSH_INTERVAL_SECS) {
    out.reason = "fresh";
  } else {
    const entry = await getEntry(cfg);
    if (entry.mode !== "live" && !ALLOW_DEMO) {
      out.reason = `refusing to push ${entry.mode} data`;
    } else {
      const r = entry.report;
      const o = r.onchain;
      const slot = await conn.getSlot();
      const chainNow = (await conn.getBlockTime(slot)) ?? now;
      const publishTs = Math.min(now, chainNow + 20);
      if (publishTs <= market.lastOracleTs) {
        out.reason = "fresh";
      } else {
        try {
          out.signature = await methods(program)
            .pushOracle({
              price: new BN(o.indexPriceE12.toString()),
              confBps: o.confBps,
              publishTs: new BN(publishTs),
              mmBps: o.mmBps,
              imBps: o.imBps,
              maxOiUsd: new BN(r.eligible ? o.maxOiUsdE6.toString() : "0"),
              skewScaleUsd: new BN((o.skewScaleUsdE6 > 0n ? o.skewScaleUsdE6 : 1n).toString()),
              maxFundingPerDay: new BN(o.maxFundingPerDayE9.toString()),
              riskScore: o.riskScore,
            })
            .accountsPartial({ keeper: kp.publicKey, exchange: pdas.exchange(), market: market.address })
            .transaction()
            .then((tx: Transaction) => sendAndPoll(conn, tx, kp));
          out.pushed = true;
        } catch (e) {
          out.reason = e instanceof Error ? e.message.split("\n")[0] : String(e);
        }
      }
    }
  }

  // 2. liquidations in this market (positions store `market` at offset 8 + 32)
  try {
    const fresh = (await fetchMarket(program, baseMint)) ?? market;
    const ex = await fetchExchange(program);
    const accts = await conn.getProgramAccounts(program.programId, {
      filters: [{ memcmp: { offset: 40, bytes: fresh.address.toBase58() } }],
    });
    for (const a of accts) {
      let raw;
      try {
        raw = program.coder.accounts.decode("Position", a.account.data);
      } catch {
        continue;
      }
      const p = toPosition(a.pubkey, raw);
      if (p.size === 0n || !ex) continue;
      const cum = projectedCumFunding(fresh.cumFunding, fresh.lastFundingTs, fresh.fundingRatePerDayE9, fresh.indexPrice, now);
      const pending = fundingOwed(p.size, cum, p.cumFundingSnapshot);
      const eq = equity(p.collateral, p.size, p.entryPrice, fresh.indexPrice, pending);
      if (eq >= maintenanceMargin(p.size, fresh.indexPrice, fresh.mmBps)) continue;
      const ata = getAssociatedTokenAddressSync(ex.collateralMint, kp.publicKey);
      try {
        const ix = await methods(program)
          .liquidate()
          .accountsPartial({
            liquidator: kp.publicKey,
            exchange: pdas.exchange(),
            market: fresh.address,
            position: a.pubkey,
            collateralMint: ex.collateralMint,
            vault: pdas.vault(),
            liquidatorToken: ata,
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .instruction();
        const tx = new Transaction().add(
          createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, ata, kp.publicKey, ex.collateralMint),
          ix,
        );
        out.liquidated.push(await sendAndPoll(conn, tx, kp));
      } catch (e) {
        console.error("[crank] liquidation failed", e instanceof Error ? e.message : e);
      }
    }
  } catch (e) {
    console.error("[crank] liquidation scan failed", e instanceof Error ? e.message : e);
  }

  // 3. trigger orders in this market (TriggerOrder stores `market` at offset 8 + 32)
  try {
    const fresh = (await fetchMarket(program, baseMint)) ?? market;
    const stale = fresh.lastOracleTs === 0 || now - fresh.lastOracleTs > fresh.maxStalenessSecs;
    const orders = await conn.getProgramAccounts(program.programId, {
      filters: [{ memcmp: { offset: OFFSETS.triggerMarket, bytes: fresh.address.toBase58() } }],
    });
    const decoded = orders.flatMap((a) => {
      try {
        return [toTriggerOrder(a.pubkey, program.coder.accounts.decode("TriggerOrder", a.account.data))];
      } catch {
        return [];
      }
    });
    if (decoded.length > 0) {
      const positions = await conn.getMultipleAccountsInfo(decoded.map((o) => o.position), "confirmed");
      for (const [i, o] of decoded.entries()) {
        const info = positions[i];
        let pos: ReturnType<typeof toPosition> | null = null;
        if (info) {
          try {
            pos = toPosition(o.position, program.coder.accounts.decode("Position", info.data));
          } catch {
            continue;
          }
        }
        const voided = triggerOrderVoid(o, pos); // program just closes the order, no oracle needed
        if (!voided && (stale || fresh.paused || !triggerFires(o.kind, o.side, o.triggerPrice, fresh.indexPrice))) continue;
        try {
          const ix = await ixExecuteTrigger(program, kp.publicKey, o);
          out.executed.push(await sendAndPoll(conn, new Transaction().add(ix), kp));
        } catch (e) {
          console.error("[crank] trigger execution failed", o.address.toBase58(), e instanceof Error ? e.message : e);
        }
      }
    }
  } catch (e) {
    console.error("[crank] trigger scan failed", e instanceof Error ? e.message : e);
  }

  return NextResponse.json(out);
}
