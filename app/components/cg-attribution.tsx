/** Required CoinGecko attribution — render wherever CoinGecko data is shown. */
export function CgAttribution({ className = "" }: { className?: string }) {
  return (
    <p className={`hint ${className}`}>
      Data provided by{" "}
      <a
        href="https://www.coingecko.com/en/api"
        target="_blank"
        rel="noreferrer"
        className="text-fog underline underline-offset-2 decoration-dim hover:decoration-fog"
      >
        CoinGecko
      </a>
    </p>
  );
}
