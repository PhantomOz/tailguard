/**
 * End-to-end smoke test of the app's own on-chain client (lib/program.ts) and
 * off-chain math (lib/perp-math.ts) against a live cluster:
 * faucet → open+deposit+trade in one tx → verify the preview matched the chain → close → withdraw.
 *
 *   RPC_URL=http://127.0.0.1:8899 pnpm smoke
 *   RPC_URL=https://api.devnet.solana.com FUNDER=~/.config/solana/id.json pnpm smoke   # devnet: fund from a keypair, not the faucet airdrop
 *
 * SMOKE_LP=1 adds a second flow: LP deposit 500 → withdraw every share (round trip loses at most
 * a few units), then open a small long, place a take-profit far above and a stop-loss far below,
 * read both order accounts, cancel the TP, and close the position (cancelling the SL in the same tx).
 * Needs the LP mint initialized (init_lp_mint) and fresh oracles on every market with open interest.
 */
import { Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import type { Wallet } from "@anchor-lang/core";
import type { Program } from "@anchor-lang/core";
import type { PublicKey } from "@solana/web3.js";
import {
  TRIGGER_STOP_LOSS, TRIGGER_TAKE_PROFIT, buildOrderTx, fetchExchange, fetchLpPool, fetchMarkets, fetchPosition,
  fetchPositionTriggers, fetchUsdcBalance, getProgram, ixCancelTrigger, ixFaucet, ixLpDeposit, ixLpWithdraw,
  ixPlaceTrigger, ixTrade, ixWithdraw, pdas, type ExchangeState, type MarketState,
} from "../lib/program";
import { acceptablePrice, simulateTrade, sizeForNotional } from "../lib/perp-math";
import { lpAssetsForShares, lpSharesForDeposit, navOf, triggerFires } from "../lib/lp-math";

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

  if (process.env.SMOKE_LP === "1") await lpAndTriggerFlow({ conn, program, user: user.publicKey, send, ex, symbol: m.symbol });
  console.log("SMOKE OK");
}

async function lpAndTriggerFlow(args: {
  conn: Connection;
  program: Program;
  user: PublicKey;
  send: (tx: Transaction) => Promise<string>;
  ex: ExchangeState;
  symbol: string;
}) {
  const { conn, program, user, send, ex } = args;
  console.log("--- LP + trigger orders ---");
  await send(new Transaction().add(...(await ixFaucet(program, user, ex.collateralMint, 1_000n * USDC))));

  // 1. LP round trip
  const pool0 = await fetchLpPool(conn);
  assert(pool0.lpSupply !== null, "LP mint initialized (run init_lp_mint)");
  const markets: MarketState[] = await fetchMarkets(program);
  const freshEx = (await fetchExchange(program))!;
  assert(markets.length === freshEx.marketCount, `fetched every market (${markets.length}/${freshEx.marketCount})`);
  const keys = markets.map((x) => x.address);
  const nav0 = navOf(pool0.vaultAmount, freshEx.totalTraderCollateral, markets);
  const empty = pool0.vaultAmount === freshEx.totalTraderCollateral && pool0.lpSupply === 0n;
  const amount = 500n * USDC;
  const expectShares = lpSharesForDeposit(amount, empty ? 0n : nav0.nav, pool0.lpSupply);
  const usdcBefore = await fetchUsdcBalance(conn, ex.collateralMint, user);

  await send(new Transaction().add(...(await ixLpDeposit(program, user, ex.collateralMint, keys, amount))));
  const shares = await fetchUsdcBalance(conn, pdas.lpMint(), user);
  console.log(`lp_deposit ${amount} → ${shares} LP (preview ${expectShares}, NAV ${nav0.nav}, supply ${pool0.lpSupply})`);
  assert(shares > 0n, "minted LP shares");
  // exact unless a keeper moved an index price between the read and the deposit
  if (shares !== expectShares) console.warn(`WARN: minted ${shares} LP, preview said ${expectShares} (did an oracle update land in between?)`);

  const pool1 = await fetchLpPool(conn);
  const nav1 = navOf(pool1.vaultAmount, freshEx.totalTraderCollateral, await fetchMarkets(program));
  const expectBack = lpAssetsForShares(shares, nav1.nav, pool1.lpSupply!);
  await send(new Transaction().add(...(await ixLpWithdraw(program, user, ex.collateralMint, keys, shares))));
  const usdcAfter = await fetchUsdcBalance(conn, ex.collateralMint, user);
  const loss = usdcBefore - usdcAfter;
  console.log(`lp_withdraw ${shares} LP → ${amount - loss} USDC (preview ${expectBack}); round trip lost ${loss} units`);
  assert((await fetchUsdcBalance(conn, pdas.lpMint(), user)) === 0n, "all LP shares burned");
  assert(loss >= 0n && loss <= 5n, `LP round trip loses at most a few units (lost ${loss})`);

  // 2. trigger orders on a small long
  const m = (await fetchMarkets(program)).find((x) => x.symbol === args.symbol)!;
  const size = sizeForNotional(150n * USDC, m.indexPrice);
  const sim = simulateTrade({
    position: { size: 0n, entryPrice: 0n, collateral: 100n * USDC },
    sizeDelta: size,
    index: m.indexPrice,
    oiLong: m.oiLong,
    oiShort: m.oiShort,
    skewScaleUsd: m.skewScaleUsd,
    takerFeeBps: ex.takerFeeBps,
    mmBps: m.mmBps,
    imBps: m.imBps,
  });
  await send(
    await buildOrderTx({
      program, owner: user, market: m.address, collateralMint: ex.collateralMint, hasPositionAccount: true,
      depositAmount: 100n * USDC, sizeDelta: size, acceptablePrice: acceptablePrice(sim.fill, true, 50n),
    }),
  );
  const p = (await fetchPosition(program, m.address, user))!;
  assert(p.size === size, "small long opened");

  const tpPrice = m.indexPrice * 10n;
  const slPrice = m.indexPrice / 10n;
  await send(
    new Transaction().add(
      await ixPlaceTrigger(program, user, m.address, { kind: TRIGGER_TAKE_PROFIT, triggerPrice: tpPrice, size: 0n, maxSlippageBps: 100 }),
      await ixPlaceTrigger(program, user, m.address, { kind: TRIGGER_STOP_LOSS, triggerPrice: slPrice, size: 0n, maxSlippageBps: 100 }),
    ),
  );
  const t1 = await fetchPositionTriggers(program, p.address);
  assert(t1.tp && t1.sl, "both orders exist");
  assert(t1.tp.kind === TRIGGER_TAKE_PROFIT && t1.tp.side === 1 && t1.tp.triggerPrice === tpPrice, "TP fields");
  assert(t1.sl.kind === TRIGGER_STOP_LOSS && t1.sl.side === 1 && t1.sl.triggerPrice === slPrice, "SL fields");
  assert(t1.tp.owner.equals(user) && t1.tp.market.equals(m.address) && t1.tp.position.equals(p.address), "order links");
  assert(t1.tp.maxSlippageBps === 100 && t1.tp.size === 0n, "order size / slippage");
  assert(!triggerFires(t1.tp.kind, 1, tpPrice, m.indexPrice) && !triggerFires(t1.sl.kind, 1, slPrice, m.indexPrice), "neither fires now");
  console.log(`placed TP ${tpPrice} and SL ${slPrice} at index ${m.indexPrice}`);

  await send(new Transaction().add(await ixCancelTrigger(program, user, t1.tp.address)));
  const t2 = await fetchPositionTriggers(program, p.address);
  assert(t2.tp === null && t2.sl !== null, "TP cancelled, SL still active");

  await send(
    new Transaction().add(
      await ixTrade(program, user, m.address, ex.collateralMint, -size, 0n),
      await ixCancelTrigger(program, user, t2.sl.address),
    ),
  );
  const closed = (await fetchPosition(program, m.address, user))!;
  const t3 = await fetchPositionTriggers(program, p.address);
  assert(closed.size === 0n, "position closed");
  assert(t3.tp === null && t3.sl === null, "no orders left");
  await send(new Transaction().add(...(await ixWithdraw(program, user, m.address, ex.collateralMint, closed.collateral))));
  console.log("LP + trigger flow OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
