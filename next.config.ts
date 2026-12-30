import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["pg"],
  poweredByHeader: false,
  // TEMPORARY (2026-12-30): readable function names for one timing run.
  experimental: { turbopackMinify: false },
  // The page was renamed from "Gaps" to "Spreads"; old links still work.
  async redirects() {
    return [{ source: "/gaps", destination: "/spreads", permanent: true }];
  },
};

export default nextConfig;
