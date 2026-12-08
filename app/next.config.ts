import type { NextConfig } from "next";
import path from "node:path";

// The risk engine lives in ../risk and is symlinked in as @tailguard/risk, so the
// workspace root for bundling/tracing is the repo root.
const repoRoot = path.resolve(import.meta.dirname, "..");

const nextConfig: NextConfig = {
  reactCompiler: true,
  outputFileTracingRoot: repoRoot,
  serverExternalPackages: [],
  turbopack: {
    root: repoRoot,
    // @anchor-lang/core's browser bundle has a dead `require("fs")` (NodeWallet); stub it.
    resolveAlias: { fs: { browser: "./lib/empty.ts" } },
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
