import { fileURLToPath } from "node:url";

// Supported launchers perform fork preflight before Next can bind a socket.
export default function config(phase) {
  const serving = phase === "phase-development-server" || phase === "phase-production-server";
  // Split requests verify the remote runtime. Vercel does not run the local launcher.
  const split = process.env.APP_ENV === "dev" || process.env.APP_ENV === "stage";
  if (serving && !split && (!process.env.RPC_URL || process.env.FUSION_PREFLIGHT_COMPLETE !== "1")) {
    throw new Error("Run the validated frontend launcher with RPC_URL configured.");
  }
  return settings;
}

const settings = {
  reactStrictMode: true,
  // `npm run lint:frontend` checks these rules. The build must not run them a second time.
  eslint: { ignoreDuringBuilds: true },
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
