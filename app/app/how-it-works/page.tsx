import Link from "next/link";
import { CgAttribution } from "@/components/cg-attribution";

export const metadata = { title: "How limits are set · Tailguard" };

const steps: { title: string; body: string }[] = [
  {
    title: "Price the index from where the token trades",
    body: "We read every Solana DEX pool for the token from CoinGecko onchain data, drop pools under $25k, and take the liquidity-weighted median. The index is the median of that spot price, a 60-minute TWAP and the last 5-minute close. How much the pools disagree becomes the on-chain confidence value.",
  },
  {
    title: "Size margin by measured volatility",
    body: "Maintenance margin covers a 99.5% one-hour move (EWMA of hourly returns) plus the liquidation fee, and grows 1.5× when mint or freeze authority isn't renounced. Initial margin is twice that, which sets max leverage.",
  },
  {
    title: "Cap open interest below the cost of manipulation",
    body: "We compute the USD needed to push the pools that hold half the index weight by one maintenance margin. Open interest per side is capped at half that, and at 10% of daily volume, so moving the oracle to liquidate others costs more than it pays. This is the Mango Markets failure, priced in.",
  },
  {
    title: "Bound the keeper on-chain",
    body: "A keeper pushes prices and parameters every 30 seconds. The program checks every push against admin hard limits: minimum margin, maximum leverage, a 15% per-update circuit breaker, staleness and confidence. A compromised keeper cannot set 0% margin or teleport the price.",
  },
];

export default function HowItWorks() {
  return (
    <article className="pt-10 max-w-[68ch]">
      <h1 className="display text-[2.4rem] leading-[1.05]">How Tailguard sets each market&apos;s limits</h1>
      <p className="mt-4 text-mist leading-relaxed">
        Long-tail tokens are what people want leverage on, and they are where perp venues get hurt: thin pools make the
        oracle cheap to move, and static parameters give a week-old token the same leverage as BONK. Tailguard derives
        every limit from live onchain data and shows its work on each market page.
      </p>
      <ol className="mt-8 grid gap-6">
        {steps.map((s, i) => (
          <li key={s.title} className="grid grid-cols-[2rem_1fr] gap-3">
            <span className="num text-guard text-lg">{i + 1}</span>
            <div>
              <h2 className="font-semibold text-lg">{s.title}</h2>
              <p className="text-mist mt-1 leading-relaxed">{s.body}</p>
            </div>
          </li>
        ))}
      </ol>
      <p className="mt-8">
        <Link href="/market/BONK" className="btn">
          See the numbers for BONK
        </Link>
      </p>
      <CgAttribution className="mt-8" />
    </article>
  );
}
