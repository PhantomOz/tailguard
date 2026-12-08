/**
 * Shared on-chain plumbing for the keeper and bootstrap scripts:
 * connection, keypairs, the Anchor program client and PDA derivation.
 */
import { AnchorProvider, Program, type Idl } from '@anchor-lang/core';
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// repo-root .env first, then keeper/.env; real env vars always win
loadEnv({ path: [join(ROOT, '.env'), join(ROOT, 'keeper', '.env')], quiet: true });
export const IDL_PATH = join(ROOT, 'target', 'idl', 'tailguard.json');
export const MARKETS_PATH = join(ROOT, 'config', 'markets.json');

export const RPC_URL = process.env.RPC_URL ?? 'https://api.devnet.solana.com';
export const CLUSTER = process.env.CLUSTER ?? (RPC_URL.includes('localhost') || RPC_URL.includes('127.0.0.1') ? 'localnet' : 'devnet');
export const DEPLOY_CONFIG_PATH = join(ROOT, 'config', `${CLUSTER}.json`);

export interface MarketConfig {
  symbol: string;
  mint: string;
  maxLeverage: number;
  minMmBps: number;
}
export interface MarketsFile {
  markets: MarketConfig[];
  defaults: { maxMoveBps: number; maxStalenessSecs: number; maxConfBps: number; liqFeeBps: number; takerFeeBps: number };
}
export interface DeployConfig {
  cluster: string;
  rpcUrl: string;
  programId: string;
  collateralMint: string;
  exchange: string;
  vault: string;
  lpMint?: string;
  keeper: string;
  markets: { symbol: string; mint: string; market: string }[];
}

export function loadKeypair(path: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
}

/** Admin: ADMIN_KEYPAIR or the Solana CLI default wallet. */
export function adminKeypair(): Keypair {
  return loadKeypair(process.env.ADMIN_KEYPAIR ?? join(homedir(), '.config', 'solana', 'id.json'));
}

/** Keeper: KEEPER_KEYPAIR, else keeper/.keys/keeper.json (created on first use). */
export function keeperKeypair(): Keypair {
  const path = process.env.KEEPER_KEYPAIR ?? join(ROOT, 'keeper', '.keys', 'keeper.json');
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    const kp = Keypair.generate();
    writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
    return kp;
  }
  return loadKeypair(path);
}

export function loadMarkets(): MarketsFile {
  return JSON.parse(readFileSync(MARKETS_PATH, 'utf8')) as MarketsFile;
}

export function loadDeployConfig(): DeployConfig {
  return JSON.parse(readFileSync(DEPLOY_CONFIG_PATH, 'utf8')) as DeployConfig;
}

export function connection(): Connection {
  return new Connection(RPC_URL, 'confirmed');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TailguardProgram = Program<any>;

export function program(signer: Keypair, conn = connection()): TailguardProgram {
  const idl = JSON.parse(readFileSync(IDL_PATH, 'utf8')) as Idl;
  const provider = new AnchorProvider(conn, keypairWallet(signer), { commitment: 'confirmed' });
  return new Program(idl, provider);
}

/** Minimal Anchor wallet over a Keypair (the ESM build of @anchor-lang/core omits NodeWallet). */
export function keypairWallet(kp: Keypair) {
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]);
    else tx.partialSign(kp);
    return tx;
  };
  return {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
  };
}

export const seeds = {
  exchange: Buffer.from('exchange'),
  vault: Buffer.from('vault'),
  faucet: Buffer.from('faucet'),
  market: Buffer.from('market'),
  position: Buffer.from('position'),
  lpMint: Buffer.from('lp_mint'),
  trigger: Buffer.from('trigger'),
};

export function pdas(programId: PublicKey) {
  const find = (s: Buffer[]) => PublicKey.findProgramAddressSync(s, programId)[0];
  return {
    exchange: find([seeds.exchange]),
    vault: find([seeds.vault]),
    faucet: find([seeds.faucet]),
    market: (baseMint: PublicKey) => find([seeds.market, baseMint.toBuffer()]),
    position: (market: PublicKey, owner: PublicKey) => find([seeds.position, market.toBuffer(), owner.toBuffer()]),
    lpMint: find([seeds.lpMint]),
    trigger: (position: PublicKey, kind: number) => find([seeds.trigger, position.toBuffer(), Buffer.from([kind])]),
  };
}

export function symbolBytes(symbol: string): number[] {
  const out = new Array<number>(16).fill(0);
  Buffer.from(symbol, 'utf8').subarray(0, 16).forEach((b, i) => (out[i] = b));
  return out;
}

export const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** Untyped account namespace (the IDL is loaded at runtime, so names aren't known to tsc). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const accounts = (p: TailguardProgram): Record<'exchange' | 'market' | 'position' | 'triggerOrder', any> => p.account as any;
