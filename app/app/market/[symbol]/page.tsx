import type { Metadata } from "next";
import { MarketPage } from "@/components/market-page";

export async function generateMetadata({ params }: { params: Promise<{ symbol: string }> }): Promise<Metadata> {
  const { symbol } = await params;
  return { title: `${symbol.toUpperCase()}-PERP · Tailguard` };
}

export default async function Page({ params }: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await params;
  return <MarketPage symbol={symbol} />;
}
