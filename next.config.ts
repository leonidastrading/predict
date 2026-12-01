import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["pg"],
  poweredByHeader: false,
  // The page was renamed from "Gaps" to "Spreads"; old links still work.
  async redirects() {
    return [{ source: "/gaps", destination: "/spreads", permanent: true }];
  },
};

export default nextConfig;
