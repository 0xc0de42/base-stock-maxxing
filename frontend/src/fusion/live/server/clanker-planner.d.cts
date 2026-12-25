import type { AbstractProvider } from "ethers" with { "resolution-mode": "import" };
export function buildPlan(args: {
  provider: AbstractProvider;
  config: Record<string, unknown>;
  manifest: unknown;
  artifactLoader: (name: string) => Promise<{ abi: unknown }>;
  onProgress?: (attempts: number) => void;
}): Promise<Record<string, unknown>>;
export function predictVaultLocal(factory: string, implementation: string, creator: string, salt: string): string;
export function nativeCreatorSalt(vault: string, salt: string): string;
export function scopedSalt(adapter: string, vault: string, salt: string): string;
export function mineSalt(
  adapter: string,
  deployer: string,
  initCodeHash: string,
  options: {
    startNonce?: string | bigint;
    maxIterations?: number;
    vaultForSalt: (salt: string) => string;
    onProgress?: (attempts: number) => void;
  },
): Promise<{ salt: string; vault: string; token: string; attempts: number }>;
