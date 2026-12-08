/**
 * End-to-end check that the running keeper executes trigger orders:
 * open a small long, place a take-profit already below the index (so it is
 * crossed), and wait for the keeper to close the position.
 *
 *   RPC_URL=http://127.0.0.1:8899 pnpm tsx src/e2e-trigger.ts     (keeper loop must be running)
 */
import BN from 'bn.js';
import { createAssociatedTokenAccountIdempotent, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { accounts, adminKeypair, connection, loadDeployConfig, log, pdas, program } from './chain.js';

const USDC = 1_000_000n;

async function main() {
  const conn = connection();
  const user = Keypair.generate();
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(SystemProgram.transfer({ fromPubkey: adminKeypair().publicKey, toPubkey: user.publicKey, lamports: 0.2 * LAMPORTS_PER_SOL })),
    [adminKeypair()],
  );
  const prog = program(user, conn);
  const P = pdas(prog.programId);
  const deploy = loadDeployConfig();
  const mint = new PublicKey(deploy.collateralMint);
  const wif = deploy.markets.find((m) => m.symbol === 'WIF')!;
  const market = new PublicKey(wif.market);
  const position = P.position(market, user.publicKey);
  const ata = await createAssociatedTokenAccountIdempotent(conn, user, mint, user.publicKey);
  const traderAccts = { owner: user.publicKey, exchange: P.exchange, market, position, collateralMint: mint, vault: P.vault, ownerToken: ata, tokenProgram: TOKEN_PROGRAM_ID };

  const m = await accounts(prog).market.fetch(market);
  const index = BigInt(m.indexPrice.toString());
  const size = (1_000n * USDC * 1_000_000_000_000n) / index; // ~$1,000 notional, BASE_SCALE 1e6 → size = usd*1e12/price
  await sendAndConfirmTransaction(
    conn,
    new Transaction().add(
      await prog.methods.faucet(new BN((1_000n * USDC).toString())).accountsPartial({ user: user.publicKey, exchange: P.exchange, collateralMint: mint, faucetAuthority: P.faucet, userToken: ata }).instruction(),
      await prog.methods.openPositionAccount().accountsPartial({ owner: user.publicKey, exchange: P.exchange, market, position }).instruction(),
      await prog.methods.depositCollateral(new BN((300n * USDC).toString())).accountsPartial(traderAccts).instruction(),
      await prog.methods.trade(new BN(size.toString()), new BN(((index * 102n) / 100n).toString())).accountsPartial(traderAccts).instruction(),
    ),
    [user],
  );
  const order = P.trigger(position, 0);
  await prog.methods
    .placeTriggerOrder(0, new BN(((index * 99n) / 100n).toString()), new BN(0), 200)
    .accountsPartial({ owner: user.publicKey, exchange: P.exchange, market, position, order })
    .rpc();
  log(`long ${size} WIF opened, TP placed at 99% of index; waiting for the keeper`);

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2_000));
    const p = await accounts(prog).position.fetch(position);
    if (BigInt(p.size.toString()) === 0n) {
      const gone = !(await conn.getAccountInfo(order));
      log(`keeper executed the take-profit: position closed, realized ${p.realizedPnl.toString()}, order account closed: ${gone}`);
      if (!gone) process.exit(1);
      log('E2E TRIGGER OK');
      return;
    }
  }
  throw new Error('keeper did not execute the trigger within 60s');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
