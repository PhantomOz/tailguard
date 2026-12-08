import { describe, expect, it } from "vitest";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { BorshCoder, type Idl } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import rawIdl from "./idl/tailguard.json";
import { parseActivity } from "./history";
import {
  TRIGGER_STOP_LOSS,
  TRIGGER_TAKE_PROFIT,
  buildOrderTx,
  ixCancelTrigger,
  ixExecuteTrigger,
  ixLpDeposit,
  ixLpWithdraw,
  ixPlaceTrigger,
  getProgram,
  ixDeposit,
  ixFaucet,
  ixLiquidate,
  ixOpenPositionAccount,
  ixTrade,
  ixWithdraw,
  pdas,
  toMarket,
} from "./program";

// Instruction building must not need the network (dead RPC on purpose).
const program = getProgram(new Connection("http://127.0.0.1:1"));
const owner = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey;
const market = pdas.market(new PublicKey("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"));

describe("program client vs IDL", () => {
  it("builds every trader instruction offline with the PDAs from DESIGN.md", async () => {
    const [, faucet] = await ixFaucet(program, owner, mint, 1_000_000_000n);
    expect(faucet!.keys.map((k) => k.pubkey.toBase58())).toContain(pdas.faucet().toBase58());

    const open = await ixOpenPositionAccount(program, owner, market);
    expect(open.keys.map((k) => k.pubkey.toBase58())).toContain(pdas.position(market, owner).toBase58());

    for (const ix of [
      await ixDeposit(program, owner, market, mint, 1n),
      (await ixWithdraw(program, owner, market, mint, 1n))[1]!,
      await ixTrade(program, owner, market, mint, -5n, 7n),
      (await ixLiquidate(program, owner, market, owner, mint))[1]!,
    ]) {
      const keys = ix.keys.map((k) => k.pubkey.toBase58());
      expect(keys).toContain(pdas.vault().toBase58());
      expect(keys).toContain(pdas.exchange().toBase58());
      expect(keys).toContain(market.toBase58());
    }

    const tx = await buildOrderTx({ program, owner, market, collateralMint: mint, hasPositionAccount: false, depositAmount: 5n, sizeDelta: 3n, acceptablePrice: 9n });
    expect(tx.instructions).toHaveLength(3);
  });

  it("decodes a Market with nested limits", () => {
    const m = toMarket(market, {
      baseMint: mint,
      symbol: [66, 79, 78, 75, 0, 0],
      limits: { minMmBps: 300, maxLeverage: 10, maxMoveBps: 1500, maxStalenessSecs: 120, maxConfBps: 300 },
      maxFundingPerDay: { toString: () => "1000" },
      fundingRatePerDay: { toString: () => "-5" },
      paused: false,
    });
    expect(m.symbol).toBe("BONK");
    expect(m.maxLeverage).toBe(10);
    expect(m.maxFundingPerDayE9).toBe(1000n);
    expect(m.fundingRatePerDayE9).toBe(-5n);
  });
});

describe("LP and trigger-order instructions", () => {
  const markets = [market, pdas.market(Keypair.generate().publicKey)];

  it("lp_deposit / lp_withdraw pass every market as readonly remaining accounts", async () => {
    const dep = await ixLpDeposit(program, owner, mint, markets, 500_000_000n);
    expect(dep).toHaveLength(2); // LP ATA (idempotent) + lp_deposit
    const ix = dep[1]!;
    const keys = ix.keys.map((k) => k.pubkey.toBase58());
    expect(keys).toContain(pdas.lpMint().toBase58());
    expect(keys).toContain(getAssociatedTokenAddressSync(pdas.lpMint(), owner).toBase58());
    const tail = ix.keys.slice(-markets.length);
    expect(tail.map((k) => k.pubkey.toBase58())).toEqual(markets.map((m) => m.toBase58()));
    expect(tail.every((k) => !k.isWritable && !k.isSigner)).toBe(true);

    const wd = await ixLpWithdraw(program, owner, mint, markets, 1n);
    expect(wd).toHaveLength(3);
    expect(wd[2]!.keys.slice(-markets.length).map((k) => k.pubkey.toBase58())).toEqual(markets.map((m) => m.toBase58()));
  });

  it("place / cancel / execute use the trigger PDA [\"trigger\", position, kind]", async () => {
    const position = pdas.position(market, owner);
    const tp = pdas.trigger(position, TRIGGER_TAKE_PROFIT);
    const sl = pdas.trigger(position, TRIGGER_STOP_LOSS);
    expect(tp.equals(sl)).toBe(false);
    const place = await ixPlaceTrigger(program, owner, market, { kind: TRIGGER_STOP_LOSS, triggerPrice: 7n, size: 0n, maxSlippageBps: 100 });
    expect(place.keys.map((k) => k.pubkey.toBase58())).toContain(sl.toBase58());
    const cancel = await ixCancelTrigger(program, owner, sl);
    expect(cancel.keys.map((k) => k.pubkey.toBase58())).toEqual([owner.toBase58(), sl.toBase58()]);
    const exec = await ixExecuteTrigger(program, Keypair.generate().publicKey, { address: tp, owner, market, position });
    const keys = exec.keys.map((k) => k.pubkey.toBase58());
    expect(keys).toContain(position.toBase58());
    expect(keys).toContain(pdas.vault().toBase58());
    expect(exec.keys.find((k) => k.pubkey.equals(owner))!.isWritable).toBe(true);
  });

  it("decodes Market stats fields", () => {
    const m = toMarket(market, {
      symbol: [87, 73, 70],
      limits: {},
      longEntrySum: { toString: () => "340282366920938463463374607431768211455" },
      cumFeesUsd: { toString: () => "12345" },
      tradeCount: { toString: () => "9" },
    });
    expect(m.longEntrySum).toBe(2n ** 128n - 1n);
    expect(m.cumFeesUsd).toBe(12_345n);
    expect(m.tradeCount).toBe(9);
  });

  it("parses Anchor events from transaction logs, keeping only the owner's", () => {
    const enc = (name: string, data: Record<string, unknown>) => {
      const ev = (rawIdl as { events: { name: string; discriminator: number[] }[] }).events.find((e) => e.name === name)!;
      const body = new BorshCoder(rawIdl as unknown as Idl).types.encode(name, data);
      return `Program data: ${Buffer.concat([Buffer.from(ev.discriminator), body]).toString("base64")}`;
    };
    const other = Keypair.generate().publicKey;
    const trade = {
      market, owner, size_delta: new BN(5_000_000), new_size: new BN(5_000_000), fill_price: new BN(1_000_000_000_000),
      index_price: new BN(1_000_000_000_000), fee: new BN(3), realized_pnl: new BN(0), funding_paid: new BN(0),
      collateral: new BN(10), bad_debt: new BN(0),
    };
    const pid = program.programId.toBase58();
    const logs = [
      `Program ${pid} invoke [1]`,
      enc("TradeExecuted", trade),
      enc("TradeExecuted", { ...trade, owner: other }),
      enc("LpDeposited", { owner, amount: new BN(500), shares: new BN(499), nav_before: new BN(0), supply_before: new BN(0) }),
      `Program ${pid} success`,
    ];
    const items = parseActivity(program, owner.toBase58(), { signature: "sig", slot: 1, blockTime: null, logs });
    expect(items.map((i) => i.kind)).toEqual(["trade", "lp-deposit"]);
    expect(items[0]!.data.size_delta).toBe(5_000_000n);
    expect(items[0]!.market).toBe(market.toBase58());
    expect(items[1]!.data.shares).toBe(499n);
  });
});
