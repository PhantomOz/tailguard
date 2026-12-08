"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Transaction } from "@solana/web3.js";
import { useWallet } from "@solana/wallet-adapter-react";
import { useState } from "react";
import { ixFaucet } from "@/lib/program";
import { usdcToNumber } from "@/lib/perp-math";
import { fmtUsd } from "@/lib/format";
import { useChain } from "./chain-provider";

const WalletMultiButton = dynamic(
  () => import("@solana/wallet-adapter-react-ui").then((m) => m.WalletMultiButton),
  { ssr: false, loading: () => <span className="btn">Connect wallet</span> },
);

const FAUCET_AMOUNT = 1_000_000_000n; // 1,000 USDC

export function Logo() {
  return (
    <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden>
      <path d="M3 19 C 9 19, 12 7, 23 6" stroke="var(--color-fog)" strokeWidth="2.4" fill="none" strokeLinecap="round" />
      <path d="M3 23 H23" stroke="var(--color-guard)" strokeWidth="2" strokeLinecap="round" />
      <path d="M3 3 H23" stroke="var(--color-guard)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function FaucetButton({ className = "" }: { className?: string }) {
  const { publicKey } = useWallet();
  const { program, exchange, send, status } = useChain();
  const [busy, setBusy] = useState(false);

  const disabledReason = !publicKey
    ? "Connect a wallet to mint test USDC"
    : status !== "live" || !exchange
      ? "The devnet program isn't live yet"
      : !exchange.faucetEnabled
        ? "Faucet is turned off"
        : null;

  async function onClick() {
    if (!publicKey || !exchange) return;
    setBusy(true);
    try {
      const tx = new Transaction().add(...(await ixFaucet(program, publicKey, exchange.collateralMint, FAUCET_AMOUNT)));
      await send(tx, { pending: "Minting 1,000 test USDC", done: "1,000 test USDC added", doneDetail: "Use it as collateral on any market." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      className={`btn btn-guard ${className}`}
      onClick={onClick}
      disabled={busy || disabledReason !== null}
      title={disabledReason ?? "Mints test USDC on devnet. It has no value."}
    >
      {busy ? "Minting…" : "Get 1,000 test USDC"}
    </button>
  );
}

function ChainStatusChip() {
  const { status, statusDetail } = useChain();
  const map = {
    loading: { text: "Connecting to devnet", color: "var(--color-mist)" },
    live: { text: "Devnet program live", color: "var(--color-long)" },
    "not-deployed": { text: "Preview mode: program not on this cluster", color: "var(--color-guard)" },
    error: { text: "RPC error", color: "var(--color-short)" },
  } as const;
  const s = map[status];
  return (
    <span className="chip !border-white/20 !text-white/80" title={statusDetail}>
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: s.color }} aria-hidden />
      {s.text}
    </span>
  );
}

const NAV: [string, string][] = [
  ["/", "Markets"],
  ["/earn", "Earn"],
  ["/portfolio", "Portfolio"],
  ["/how-it-works", "How limits are set"],
];

export function Header() {
  const { usdcBalance } = useChain();
  const pathname = usePathname();
  const isActive = (href: string) => (href === "/" ? pathname === "/" || pathname.startsWith("/market/") : pathname.startsWith(href));
  return (
    <header className="sticky top-0 z-40 bg-white/90 backdrop-blur border-b border-rule">
      <div className="bg-navy text-[0.8rem] text-white/75">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-2 flex flex-wrap gap-x-4 gap-y-1 items-center justify-between">
          <span>
            <strong className="text-white font-semibold">Devnet.</strong> Collateral is test USDC with no value. Prices
            and risk inputs are live mainnet onchain data.
          </span>
          <ChainStatusChip />
        </div>
      </div>
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-16 flex items-center gap-8">
        <Link href="/" className="flex items-center gap-2.5 shrink-0">
          <Logo />
          <span className="display text-[1.25rem]">Tailguard</span>
        </Link>
        <nav className="hidden lg:flex items-center gap-6 text-[0.9rem] font-medium text-mist">
          {NAV.map(([href, label]) => (
            <Link
              key={href}
              href={href}
              aria-current={isActive(href) ? "page" : undefined}
              className={isActive(href) ? "text-fog" : "hover:text-fog"}
            >
              {label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-3">
          {usdcBalance !== null && (
            <span className="hidden md:inline num text-sm text-mist" title="Your test USDC wallet balance">
              {fmtUsd(usdcToNumber(usdcBalance))} USDC
            </span>
          )}
          <FaucetButton className="hidden sm:inline-flex" />
          <WalletMultiButton />
        </div>
      </div>
      <nav className="lg:hidden border-t border-rule">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-10 flex items-center gap-5 overflow-x-auto text-[0.85rem] font-medium text-mist">
          {NAV.map(([href, label]) => (
            <Link
              key={href}
              href={href}
              aria-current={isActive(href) ? "page" : undefined}
              className={`whitespace-nowrap ${isActive(href) ? "text-fog" : "hover:text-fog"}`}
            >
              {label}
            </Link>
          ))}
        </div>
      </nav>
    </header>
  );
}
