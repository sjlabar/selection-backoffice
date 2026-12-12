import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // forbidden() returns HTTP 403 only when this flag is on.
  // Without it the call is an unhandled 500.
  experimental: {
    authInterrupts: true,
  },
};

export default nextConfig;
