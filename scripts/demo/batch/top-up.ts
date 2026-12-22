export interface WalletBalance { index: number; address: string; usdc: bigint; eth: bigint }
export interface TopUpTarget { usdc: bigint; eth: bigint }
export interface WalletTopUp { index: number; address: string; usdcMint: bigint; ethSet: bigint | null }

/**
 * Restore each public demo wallet to its initial allocation before a batch.
 * Balances above the target are left alone; nothing is ever withdrawn.
 */
export function topUpPlan(wallets: readonly WalletBalance[], target: TopUpTarget): WalletTopUp[] {
  return wallets.map(({ index, address, usdc, eth }) => ({
    index, address,
    usdcMint: usdc < target.usdc ? target.usdc - usdc : 0n,
    ethSet: eth < target.eth ? target.eth : null,
  }));
}
