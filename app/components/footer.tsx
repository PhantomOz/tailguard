import { CgAttribution } from "./cg-attribution";

export function Footer() {
  return (
    <footer className="border-t border-rule mt-8">
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-5 flex flex-wrap items-center justify-between gap-3">
        <p className="hint max-w-[70ch]">
          Tailguard runs on Solana devnet with test USDC. Index prices, volatility and liquidity are live
          mainnet onchain data. Not financial advice; nothing here is real money.
        </p>
        <CgAttribution />
      </div>
    </footer>
  );
}
