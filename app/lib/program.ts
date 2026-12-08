/**
 * On-chain client for the Tailguard Anchor program.
 *
 * lib/idl/tailguard.json is a copy of ../target/idl/tailguard.json (`pnpm sync-idl`).
 * Anchor 1.2 emits no TS types, so the decoded accounts are typed by hand below.
 */
import { AnchorProvider, BN, Program, type Idl, type Wallet } from "@anchor-lang/core";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import rawIdl from "./idl/tailguard.json";

const IDL = rawIdl as unknown as Idl;

export const PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_PROGRAM_ID || (IDL as { address: string }).address,
);

// ---------------------------------------------------------------- PDAs

const enc = (s: string) => new TextEncoder().encode(s);

export const pdas = {
  exchange: () => PublicKey.findProgramAddressSync([enc("exchange")], PROGRAM_ID)[0],
  vault: () => PublicKey.findProgramAddressSync([enc("vault")], PROGRAM_ID)[0],
  faucet: () => PublicKey.findProgramAddressSync([enc("faucet")], PROGRAM_ID)[0],
  market: (baseMint: PublicKey) =>
    PublicKey.findProgramAddressSync([enc("market"), baseMint.toBytes()], PROGRAM_ID)[0],
  position: (market: PublicKey, owner: PublicKey) =>
    PublicKey.findProgramAddressSync(
      [enc("position"), market.toBytes(), owner.toBytes()],
      PROGRAM_ID,
    )[0],
};

// ---------------------------------------------------------------- decoded state

export interface ExchangeState {
  address: PublicKey;
  admin: PublicKey;
  keeper: PublicKey;
  collateralMint: PublicKey;
  vault: PublicKey;
  takerFeeBps: number;
  liqFeeBps: number;
  maxOiToVaultBps: number;
  faucetEnabled: boolean;
  totalTraderCollateral: bigint;
  totalBadDebt: bigint;
  marketCount: number;
}

export interface MarketState {
  address: PublicKey;
  baseMint: PublicKey;
  symbol: string;
  minMmBps: number;
  maxLeverage: number;
  maxMoveBps: number;
  maxStalenessSecs: number;
  maxConfBps: number;
  indexPrice: bigint;
  confBps: number;
  lastOracleTs: number;
  mmBps: number;
  imBps: number;
  maxOiUsd: bigint;
  skewScaleUsd: bigint;
  maxFundingPerDayE9: bigint;
  riskScore: number;
  oiLong: bigint;
  oiShort: bigint;
  cumFunding: bigint;
  lastFundingTs: number;
  fundingRatePerDayE9: bigint;
  circuitBreakerHits: number;
  paused: boolean;
}

export interface PositionAccount {
  address: PublicKey;
  owner: PublicKey;
  market: PublicKey;
  size: bigint;
  entryPrice: bigint;
  collateral: bigint;
  cumFundingSnapshot: bigint;
  realizedPnl: bigint;
  lastUpdateTs: number;
}

type Raw = Record<string, unknown>;

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
function field(raw: Raw, snake: string): unknown {
  return raw[camel(snake)] ?? raw[snake];
}
const big = (raw: Raw, k: string): bigint => {
  const v = k.includes(".") ? field(field(raw, k.split(".")[0]!) as Raw, k.split(".")[1]!) : field(raw, k);
  if (v === undefined || v === null) return 0n;
  if (typeof v === "bigint") return v;
  return BigInt((v as { toString(): string }).toString());
};
const num = (raw: Raw, k: string): number => Number(big(raw, k));
const pk = (raw: Raw, k: string): PublicKey => field(raw, k) as PublicKey;
const bool = (raw: Raw, k: string): boolean => Boolean(field(raw, k));

function decodeSymbol(v: unknown): string {
  const bytes = Array.isArray(v) ? (v as number[]) : Array.from((v as Uint8Array) ?? []);
  return new TextDecoder().decode(Uint8Array.from(bytes.filter((b) => b !== 0)));
}

export function toExchange(address: PublicKey, raw: Raw): ExchangeState {
  return {
    address,
    admin: pk(raw, "admin"),
    keeper: pk(raw, "keeper"),
    collateralMint: pk(raw, "collateral_mint"),
    vault: pk(raw, "vault"),
    takerFeeBps: num(raw, "taker_fee_bps"),
    liqFeeBps: num(raw, "liq_fee_bps"),
    maxOiToVaultBps: num(raw, "max_oi_to_vault_bps"),
    faucetEnabled: bool(raw, "faucet_enabled"),
    totalTraderCollateral: big(raw, "total_trader_collateral"),
    totalBadDebt: big(raw, "total_bad_debt"),
    marketCount: num(raw, "market_count"),
  };
}

export function toMarket(address: PublicKey, raw: Raw): MarketState {
  return {
    address,
    baseMint: pk(raw, "base_mint"),
    symbol: decodeSymbol(field(raw, "symbol")),
    minMmBps: num(raw, "limits.min_mm_bps"),
    maxLeverage: num(raw, "limits.max_leverage"),
    maxMoveBps: num(raw, "limits.max_move_bps"),
    maxStalenessSecs: num(raw, "limits.max_staleness_secs"),
    maxConfBps: num(raw, "limits.max_conf_bps"),
    indexPrice: big(raw, "index_price"),
    confBps: num(raw, "conf_bps"),
    lastOracleTs: num(raw, "last_oracle_ts"),
    mmBps: num(raw, "mm_bps"),
    imBps: num(raw, "im_bps"),
    maxOiUsd: big(raw, "max_oi_usd"),
    skewScaleUsd: big(raw, "skew_scale_usd"),
    maxFundingPerDayE9: big(raw, "max_funding_per_day"),
    riskScore: num(raw, "risk_score"),
    oiLong: big(raw, "oi_long"),
    oiShort: big(raw, "oi_short"),
    cumFunding: big(raw, "cum_funding"),
    lastFundingTs: num(raw, "last_funding_ts"),
    fundingRatePerDayE9: big(raw, "funding_rate_per_day"),
    circuitBreakerHits: num(raw, "circuit_breaker_hits"),
    paused: bool(raw, "paused"),
  };
}

export function toPosition(address: PublicKey, raw: Raw): PositionAccount {
  return {
    address,
    owner: pk(raw, "owner"),
    market: pk(raw, "market"),
    size: big(raw, "size"),
    entryPrice: big(raw, "entry_price"),
    collateral: big(raw, "collateral"),
    cumFundingSnapshot: big(raw, "cum_funding_snapshot"),
    realizedPnl: big(raw, "realized_pnl"),
    lastUpdateTs: num(raw, "last_update_ts"),
  };
}

// ---------------------------------------------------------------- program

/** Read-only wallet for fetching accounts without a connected wallet. */
const readonlyWallet: Wallet = {
  publicKey: PublicKey.default,
  signTransaction: async () => {
    throw new Error("Connect a wallet to sign");
  },
  signAllTransactions: async () => {
    throw new Error("Connect a wallet to sign");
  },
} as unknown as Wallet;

export function getProgram(connection: Connection, wallet?: Wallet): Program {
  const provider = new AnchorProvider(connection, wallet ?? readonlyWallet, {
    commitment: "confirmed",
  });
  return new Program({ ...IDL, address: PROGRAM_ID.toBase58() } as Idl, provider);
}

// Anchor's generic AccountNamespace is keyed by IDL names; with an untyped Idl we index by string.
type AnyAccountClient = {
  fetchNullable(a: PublicKey): Promise<Raw | null>;
  all(): Promise<{ publicKey: PublicKey; account: Raw }[]>;
};
const accountClient = (program: Program, name: string) =>
  (program.account as unknown as Record<string, AnyAccountClient>)[name]!;

export async function fetchExchange(program: Program): Promise<ExchangeState | null> {
  const address = pdas.exchange();
  const raw = await accountClient(program, "exchange").fetchNullable(address);
  return raw ? toExchange(address, raw) : null;
}

export async function fetchMarkets(program: Program): Promise<MarketState[]> {
  const all = await accountClient(program, "market").all();
  return all.map(({ publicKey, account }) => toMarket(publicKey, account));
}

export async function fetchMarket(program: Program, baseMint: PublicKey): Promise<MarketState | null> {
  const address = pdas.market(baseMint);
  const raw = await accountClient(program, "market").fetchNullable(address);
  return raw ? toMarket(address, raw) : null;
}

export async function fetchPosition(
  program: Program,
  market: PublicKey,
  owner: PublicKey,
): Promise<PositionAccount | null> {
  const address = pdas.position(market, owner);
  const raw = await accountClient(program, "position").fetchNullable(address);
  return raw ? toPosition(address, raw) : null;
}

export async function fetchUsdcBalance(
  connection: Connection,
  mint: PublicKey,
  owner: PublicKey,
): Promise<bigint> {
  const ata = getAssociatedTokenAddressSync(mint, owner);
  try {
    const bal = await connection.getTokenAccountBalance(ata, "confirmed");
    return BigInt(bal.value.amount);
  } catch {
    return 0n;
  }
}

// ---------------------------------------------------------------- instructions

type MethodBuilder = {
  accountsPartial(a: Record<string, PublicKey>): MethodBuilder;
  instruction(): Promise<TransactionInstruction>;
};
const method = (program: Program, name: string, ...args: unknown[]): MethodBuilder =>
  (program.methods as unknown as Record<string, (...a: unknown[]) => MethodBuilder>)[name]!(
    ...args,
  );

const bn = (x: bigint) => new BN(x.toString());

export async function ixFaucet(
  program: Program,
  user: PublicKey,
  collateralMint: PublicKey,
  amount: bigint,
): Promise<TransactionInstruction[]> {
  const ata = getAssociatedTokenAddressSync(collateralMint, user);
  const ix = await method(program, "faucet", bn(amount))
    .accountsPartial({
      user,
      exchange: pdas.exchange(),
      faucetAuthority: pdas.faucet(),
      collateralMint,
      userToken: ata,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [createAssociatedTokenAccountIdempotentInstruction(user, ata, user, collateralMint), ix];
}

export async function ixOpenPositionAccount(
  program: Program,
  owner: PublicKey,
  market: PublicKey,
): Promise<TransactionInstruction> {
  return method(program, "openPositionAccount")
    .accountsPartial({
      owner,
      exchange: pdas.exchange(),
      market,
      position: pdas.position(market, owner),
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

/** deposit_collateral / withdraw_collateral / trade share one account struct (TraderAction). */
function traderAccounts(owner: PublicKey, market: PublicKey, collateralMint: PublicKey) {
  return {
    owner,
    exchange: pdas.exchange(),
    market,
    position: pdas.position(market, owner),
    collateralMint,
    vault: pdas.vault(),
    ownerToken: getAssociatedTokenAddressSync(collateralMint, owner),
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}

export async function ixDeposit(
  program: Program,
  owner: PublicKey,
  market: PublicKey,
  collateralMint: PublicKey,
  amount: bigint,
): Promise<TransactionInstruction> {
  return method(program, "depositCollateral", bn(amount))
    .accountsPartial(traderAccounts(owner, market, collateralMint))
    .instruction();
}

export async function ixWithdraw(
  program: Program,
  owner: PublicKey,
  market: PublicKey,
  collateralMint: PublicKey,
  amount: bigint,
): Promise<TransactionInstruction[]> {
  const ata = getAssociatedTokenAddressSync(collateralMint, owner);
  const ix = await method(program, "withdrawCollateral", bn(amount))
    .accountsPartial(traderAccounts(owner, market, collateralMint))
    .instruction();
  return [createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, collateralMint), ix];
}

export async function ixTrade(
  program: Program,
  owner: PublicKey,
  market: PublicKey,
  collateralMint: PublicKey,
  sizeDelta: bigint,
  acceptablePrice: bigint,
): Promise<TransactionInstruction> {
  return method(program, "trade", bn(sizeDelta), bn(acceptablePrice))
    .accountsPartial(traderAccounts(owner, market, collateralMint))
    .instruction();
}

export async function ixLiquidate(
  program: Program,
  liquidator: PublicKey,
  market: PublicKey,
  positionOwner: PublicKey,
  collateralMint: PublicKey,
): Promise<TransactionInstruction[]> {
  const ata = getAssociatedTokenAddressSync(collateralMint, liquidator);
  const ix = await method(program, "liquidate")
    .accountsPartial({
      liquidator,
      exchange: pdas.exchange(),
      market,
      position: pdas.position(market, positionOwner),
      collateralMint,
      vault: pdas.vault(),
      liquidatorToken: ata,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [
    createAssociatedTokenAccountIdempotentInstruction(liquidator, ata, liquidator, collateralMint),
    ix,
  ];
}

/**
 * Open (if needed) + deposit + trade in one transaction — the "Place order" path.
 */
export async function buildOrderTx(args: {
  program: Program;
  owner: PublicKey;
  market: PublicKey;
  collateralMint: PublicKey;
  hasPositionAccount: boolean;
  depositAmount: bigint;
  sizeDelta: bigint;
  acceptablePrice: bigint;
}): Promise<Transaction> {
  const { program, owner, market, collateralMint } = args;
  const tx = new Transaction();
  if (!args.hasPositionAccount) tx.add(await ixOpenPositionAccount(program, owner, market));
  if (args.depositAmount > 0n)
    tx.add(await ixDeposit(program, owner, market, collateralMint, args.depositAmount));
  if (args.sizeDelta !== 0n)
    tx.add(await ixTrade(program, owner, market, collateralMint, args.sizeDelta, args.acceptablePrice));
  return tx;
}
