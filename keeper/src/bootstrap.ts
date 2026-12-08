/**
 * Idempotent cluster bootstrap:
 *  1. test USDC mint whose mint authority is the program's faucet PDA
 *  2. exchange + vault
 *  3. one market per entry in config/markets.json (hard limits from the config)
 *  4. LP mint, and house liquidity deposited by the admin as the first LP
 *  5. keeper keypair funded with SOL for oracle pushes
 * Writes config/<cluster>.json for the app and keeper.
 */
import BN from 'bn.js';
import { createAssociatedTokenAccountIdempotent, createMint, getAccount } from '@solana/spl-token';
import { LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import {
  accounts, CLUSTER, DEPLOY_CONFIG_PATH, RPC_URL, adminKeypair, connection, keeperKeypair, loadMarkets, log, pdas, program, symbolBytes,
  type DeployConfig,
} from './chain.js';

const HOUSE_LIQUIDITY_USDC = Number(process.env.HOUSE_LIQUIDITY_USDC ?? 250_000);
const USDC = 1_000_000;

async function main() {
  const conn = connection();
  const admin = adminKeypair();
  const keeper = keeperKeypair();
  const prog = program(admin, conn);
  const pid = prog.programId;
  const P = pdas(pid);
  const cfg = loadMarkets();
  const prev: Partial<DeployConfig> = existsSync(DEPLOY_CONFIG_PATH) ? JSON.parse(readFileSync(DEPLOY_CONFIG_PATH, 'utf8')) : {};
  log(`cluster=${CLUSTER} rpc=${RPC_URL} program=${pid.toBase58()} admin=${admin.publicKey.toBase58()}`);

  // 1+2. exchange (and the mint it points at)
  let exchange = await accounts(prog).exchange.fetchNullable(P.exchange);
  let mint: PublicKey;
  if (exchange) {
    mint = exchange.collateralMint as PublicKey;
    log('exchange exists; collateral mint', mint.toBase58());
  } else {
    mint = prev.collateralMint && prev.programId === pid.toBase58() ? new PublicKey(prev.collateralMint) : await createMint(conn, admin, P.faucet, null, 6);
    log('test USDC mint', mint.toBase58());
    await prog.methods
      .initializeExchange({
        keeper: keeper.publicKey,
        takerFeeBps: cfg.defaults.takerFeeBps,
        liqFeeBps: cfg.defaults.liqFeeBps,
        maxOiToVaultBps: 5_000,
        faucetEnabled: true,
      })
      .accountsPartial({ admin: admin.publicKey, exchange: P.exchange, collateralMint: mint, vault: P.vault, tokenProgram: TOKEN_PROGRAM_ID })
      .rpc();
    exchange = await accounts(prog).exchange.fetch(P.exchange);
    log('exchange initialized');
  }

  // 3. markets
  const markets: DeployConfig['markets'] = [];
  for (const m of cfg.markets) {
    const baseMint = new PublicKey(m.mint);
    const market = P.market(baseMint);
    if (!(await accounts(prog).market.fetchNullable(market))) {
      await prog.methods
        .createMarket(baseMint, symbolBytes(m.symbol), {
          minMmBps: m.minMmBps,
          maxLeverage: m.maxLeverage,
          maxMoveBps: cfg.defaults.maxMoveBps,
          maxStalenessSecs: cfg.defaults.maxStalenessSecs,
          maxConfBps: cfg.defaults.maxConfBps,
        })
        .accountsPartial({ admin: admin.publicKey, exchange: P.exchange, market })
        .rpc();
      log(`market ${m.symbol} created`, market.toBase58());
    }
    markets.push({ symbol: m.symbol, mint: m.mint, market: market.toBase58() });
  }

  // 4. LP pool: the admin seeds house liquidity as the first LP (shares 1:1)
  if (!(await conn.getAccountInfo(P.lpMint))) {
    await prog.methods
      .initLpMint()
      .accountsPartial({ admin: admin.publicKey, exchange: P.exchange, lpMint: P.lpMint, tokenProgram: TOKEN_PROGRAM_ID })
      .rpc();
    log('LP mint', P.lpMint.toBase58());
  }
  const vault = await getAccount(conn, P.vault);
  const ex = await accounts(prog).exchange.fetch(P.exchange);
  const have = (Number(vault.amount) - Number(ex.totalTraderCollateral.toString())) / USDC;
  if (have < HOUSE_LIQUIDITY_USDC) {
    const ata = await createAssociatedTokenAccountIdempotent(conn, admin, mint, admin.publicKey);
    const lpAta = await createAssociatedTokenAccountIdempotent(conn, admin, P.lpMint, admin.publicKey);
    let need = Math.ceil(HOUSE_LIQUIDITY_USDC - have);
    while (need > 0) {
      const ixs = [];
      for (let i = 0; i < 5 && need > 0; i++) {
        const amt = Math.min(need, 10_000);
        ixs.push(
          await prog.methods
            .faucet(new BN(amt * USDC))
            .accountsPartial({ user: admin.publicKey, exchange: P.exchange, collateralMint: mint, faucetAuthority: P.faucet, userToken: ata })
            .instruction(),
        );
        need -= amt;
      }
      await sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [admin]);
    }
    const bal = await getAccount(conn, ata);
    await prog.methods
      .lpDeposit(new BN(bal.amount.toString()))
      .accountsPartial({
        owner: admin.publicKey,
        exchange: P.exchange,
        collateralMint: mint,
        vault: P.vault,
        lpMint: P.lpMint,
        ownerToken: ata,
        ownerLp: lpAta,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts(markets.map((m) => ({ pubkey: new PublicKey(m.market), isSigner: false, isWritable: false })))
      .rpc();
    log(`house liquidity ~${HOUSE_LIQUIDITY_USDC} USDC deposited by the admin as LP`);
  }

  // 5. keeper SOL for fees
  const kbal = await conn.getBalance(keeper.publicKey);
  if (kbal < 0.3 * LAMPORTS_PER_SOL) {
    await sendAndConfirmTransaction(
      conn,
      new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: keeper.publicKey, lamports: 0.5 * LAMPORTS_PER_SOL })),
      [admin],
    );
    log('keeper funded', keeper.publicKey.toBase58());
  }

  const out: DeployConfig = {
    cluster: CLUSTER,
    rpcUrl: RPC_URL,
    programId: pid.toBase58(),
    collateralMint: mint.toBase58(),
    exchange: P.exchange.toBase58(),
    vault: P.vault.toBase58(),
    lpMint: P.lpMint.toBase58(),
    keeper: keeper.publicKey.toBase58(),
    markets,
  };
  writeFileSync(DEPLOY_CONFIG_PATH, JSON.stringify(out, null, 2) + '\n');
  log('wrote', DEPLOY_CONFIG_PATH);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
