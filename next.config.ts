import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // forbidden() returns HTTP 403 only when this flag is on.
  // Without it the call is an unhandled 500.
  experimental: {
    authInterrupts: true,
    serverActions: {
      // Courier statements can be larger than the 1 MB default. 9 MB leaves
      // room for multipart overhead around an 8 MB file.
      bodySizeLimit: "9mb",
    },
  },
};

export default nextConfig;
