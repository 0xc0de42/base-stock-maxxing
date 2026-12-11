import { fileURLToPath } from "node:url";

export default {
  reactStrictMode: true,
  // All three routes share one shell and its wallet, catalog and transaction subscriptions.
  async rewrites() {
    return [
      { source: "/launch", destination: "/" },
      { source: "/portfolio/:path*", destination: "/" },
    ];
  },
  webpack(config) {
    // Shared source packages use NodeNext-compatible .js imports for their .ts files.
    config.resolve.extensionAlias = { ...config.resolve.extensionAlias, ".js": [".ts", ".tsx", ".js"] };
    return config;
  },
  outputFileTracingRoot: fileURLToPath(new URL("../", import.meta.url)),
};
