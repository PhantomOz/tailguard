/**
 * End-to-end smoke test of the app's own on-chain client (lib/program.ts) and
 * off-chain math (lib/perp-math.ts) against a live cluster:
 * faucet → open+deposit+trade in one tx → verify the preview matched the chain → close → withdraw.
 *
 *   RPC_URL=http://127.0.0.1:8899 pnpm smoke
 *   RPC_URL=https://api.devnet.solana.com FUNDER=~/.config/solana/id.json pnpm smoke   # devnet: fund from a keypair, not the faucet airdrop
 */
import { Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import type { Wallet } from "@anchor-lang/core";
import {
  buildOrderTx, fetchExchange, fetchMarkets, fetchPosition, getProgram, ixFaucet, ixTrade, ixWithdraw,
} from "../lib/program";
import { simulateTrade, sizeForNotional } from "../lib/perp-math";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8899";
const USDC = 1_000_000n;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const user = Keypair.generate();
  if (process.env.FUNDER) {
    const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.FUNDER.replace(/^~/, process.env.HOME ?? ""), "utf8"))));
    await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: user.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })), [funder]);
  } else {
    const sig = await conn.requestAirdrop(user.publicKey, 2 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
  }
  const wallet = {
    publicKey: user.publicKey,
    signTransaction: async (tx: Transaction) => (tx.partialSign(user), tx),
    signAllTransactions: async (txs: Transaction[]) => txs.map((t) => (t.partialSign(user), t)),
  } as unknown as Wallet;
  const program = getProgram(conn, wallet);
  const send = (tx: Transaction) => sendAndConfirmTransaction(conn, tx, [user]);

  const ex = await fetchExchange(program);
  assert(ex, "exchange exists");
  const markets = await fetchMarkets(program);
  const m = markets.find((x) => x.symbol === "BONK");
  assert(m && !m.paused, "BONK market live");
  console.log(`BONK index ${m.indexPrice} MM ${m.mmBps} IM ${m.imBps} OI cap $${m.maxOiUsd / USDC}`);

  await send(new Transaction().add(...(await ixFaucet(program, user.publicKey, ex.collateralMint, 1_000n * USDC))));

  // 4x long: $200 collateral, $800 notional (under the live BONK OI cap)
  const size = sizeForNotional(800n * USDC, m.indexPrice);
  const preview = simulateTrade({
    position: { size: 0n, entryPrice: 0n, collateral: 200n * USDC },
    sizeDelta: size,
    index: m.indexPrice,
    oiLong: m.oiLong,
    oiShort: m.oiShort,
    skewScaleUsd: m.skewScaleUsd,
    takerFeeBps: ex.takerFeeBps,
    mmBps: m.mmBps,
    imBps: m.imBps,
  } as Parameters<typeof simulateTrade>[0]);
  const tx = await buildOrderTx({
    program,
    owner: user.publicKey,
    market: m.address,
    collateralMint: ex.collateralMint,
    hasPositionAccount: false,
    depositAmount: 200n * USDC,
    sizeDelta: size,
    acceptablePrice: (preview.fill * 1_005n) / 1_000n,
  });
  await send(tx);
  const p = await fetchPosition(program, m.address, user.publicKey);
  assert(p, "position exists");
  console.log(`opened size ${p.size} entry ${p.entryPrice} (preview ${preview.fill}) collateral ${p.collateral} (preview ${preview.collateralAfter})`);
  assert(p.size === size, "size matches");
  assert(p.entryPrice === preview.fill, "fill price matches the off-chain preview exactly");
  assert(p.collateral === preview.collateralAfter, "collateral after fee matches the preview exactly");

  await send(new Transaction().add(await ixTrade(program, user.publicKey, m.address, ex.collateralMint, -size, 0n)));
  const closed = await fetchPosition(program, m.address, user.publicKey);
  assert(closed && closed.size === 0n, "closed");
  await send(new Transaction().add(...(await ixWithdraw(program, user.publicKey, m.address, ex.collateralMint, closed.collateral))));
  const after = await fetchPosition(program, m.address, user.publicKey);
  assert(after && after.collateral === 0n, "withdrawn");
  console.log(`closed and withdrew ${closed.collateral} (round trip cost ${200n * USDC - closed.collateral} = fees + premium)`);
  console.log("SMOKE OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
