import type { Metadata } from "next";
import { IBM_Plex_Mono, Instrument_Sans } from "next/font/google";
import "@solana/wallet-adapter-react-ui/styles.css";
import "./globals.css";
import { Providers } from "@/components/providers";
import { Header } from "@/components/header";
import { Footer } from "@/components/footer";

const ui = Instrument_Sans({ variable: "--font-ui", subsets: ["latin"], axes: ["wdth"] });
const numFont = IBM_Plex_Mono({ variable: "--font-num", subsets: ["latin"], weight: ["400", "500", "600"] });

export const metadata: Metadata = {
  title: "Tailguard — risk-priced perps for long-tail Solana tokens",
  description:
    "Perpetual futures on BONK, WIF, POPCAT, MEW and FARTCOIN where leverage, open-interest caps, skew premium and funding come from live onchain liquidity and volatility, and every limit is shown with its formula.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${ui.variable} ${numFont.variable} h-full antialiased`}>
      <body className="min-h-full flex flex-col">
        <Providers>
          <Header />
          <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 sm:px-6 pb-12">{children}</main>
          <Footer />
        </Providers>
      </body>
    </html>
  );
}
