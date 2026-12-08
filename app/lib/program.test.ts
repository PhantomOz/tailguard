import { describe, expect, it } from "vitest";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  buildOrderTx,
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
