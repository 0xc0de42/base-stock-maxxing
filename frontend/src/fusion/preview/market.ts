import { keccak256, toUtf8Bytes } from "ethers";
import type { IndexFeeQuote, StrategyWeights } from "../index/types";
import { vaultGross, vaultPrincipal } from "../index/feePolicy";
import type { Address, BlockRef } from "../live/types";
import { asAddress } from "../live/units";

/** USDC has 6 decimals; every preview token and share has 18. */
export const WAD = 10n ** 18n;
const BLOCK_SECONDS = 2;

export interface PreviewToken {
  address: Address;
  symbol: string;
  name: string;
  source: "stocks" | "clanker";
  /** USDC base units for one whole token. */
  price: bigint;
  supplyValueUsd: number;
  volumeUsd: number;
  change24h: number;
  creator: Address;
  createdAt: number;
  image?: string;
}
export interface PreviewHolding {
  asset: Address;
  amount: bigint;
}
export interface PreviewVault {
  address: Address;
  name: string;
  symbol: string;
  metadataURI: string;
  image?: string;
  creator: Address;
  createdAt: number;
  supply: bigint;
  cash: bigint;
  volume24h: bigint;
  holdings: PreviewHolding[];
  depositRate: bigint;
  withdrawalRate: bigint;
  weights: StrategyWeights;
}
export interface PreviewSeed {
  now: number;
  account: Address;
  usdc: bigint;
  eth: bigint;
  tokens: PreviewToken[];
  vaults: PreviewVault[];
  shares: Array<[vault: Address, amount: bigint]>;
}

const key = (address: string) => address.toLowerCase();

/** The whole preview world: prices, vaults and one wallet, held in memory. A reload starts it again.
 * Its rules follow the vault contract's: shares are proportional, fees leave the traded USDC, and the basket
 * share of a fee stays in the vault as cash. */
export class PreviewMarket {
  readonly account: Address;
  readonly tokens = new Map<string, PreviewToken>();
  readonly vaults = new Map<string, PreviewVault>();
  readonly eth: bigint;
  usdc: bigint;
  /** Grows with every transaction, so readers can tell whether anything changed. */
  revision = 1;
  private readonly balances = new Map<string, bigint>();
  private readonly approvals = new Set<string>();
  private readonly images = new Map<string, string>();
  private readonly start: number;
  private head = 1;

  constructor(seed: PreviewSeed) {
    this.start = seed.now;
    this.account = seed.account;
    this.usdc = seed.usdc;
    this.eth = seed.eth;
    for (const token of seed.tokens) this.tokens.set(key(token.address), token);
    for (const vault of seed.vaults) this.vaults.set(key(vault.address), vault);
    for (const [vault, amount] of seed.shares) this.balances.set(key(vault), amount);
  }

  get block(): BlockRef {
    return this.blockAt(this.head);
  }
  blockAt(number: number): BlockRef {
    return {
      number,
      hash: keccak256(toUtf8Bytes(`fusion-preview:${this.start}:${number}`)),
      timestamp: this.start + (number - 1) * BLOCK_SECONDS,
    };
  }

  token(address: string): PreviewToken | undefined {
    return this.tokens.get(key(address));
  }
  vault(address: string): PreviewVault | undefined {
    return this.vaults.get(key(address));
  }
  shares(vault: string): bigint {
    return this.balances.get(key(vault)) ?? 0n;
  }
  approved(spender: string): boolean {
    return this.approvals.has(key(spender));
  }
  approve(spender: string): string {
    this.approvals.add(key(spender));
    return this.mine();
  }

  /** Images from launch metadata, by the URI the vault records. */
  storeImage(uri: string, image: string): void {
    this.images.set(uri, image);
  }
  imageFor(uri: string): string | undefined {
    return this.images.get(uri);
  }

  /** Spot value in USDC base units. */
  value(asset: string, amount: bigint): bigint {
    const token = this.token(asset);
    if (token) return (amount * token.price) / WAD;
    const vault = this.requireVault(asset);
    return vault.supply ? (this.backing(vault) * amount) / vault.supply : 0n;
  }
  backing(vault: PreviewVault): bigint {
    return vault.holdings.reduce((sum, { asset, amount }) => sum + this.value(asset, amount), vault.cash);
  }
  /** USDC to buy an amount. A vault inside a basket adds its own buy fee. */
  cost(asset: string, amount: bigint): bigint {
    const value = this.value(asset, amount),
      child = this.vault(asset);
    return child ? vaultGross(value, child.depositRate) : value;
  }
  /** USDC from selling an amount. A vault inside a basket keeps its own sell fee. */
  proceeds(asset: string, amount: bigint): bigint {
    const value = this.value(asset, amount),
      child = this.vault(asset);
    return child ? vaultPrincipal(value, child.withdrawalRate) : value;
  }

  create(vault: PreviewVault, spent: bigint): string {
    this.pay(spent);
    this.vaults.set(key(vault.address), vault);
    this.balances.set(key(vault.address), vault.supply);
    for (const { asset, amount } of vault.holdings) this.resizeChild(asset, amount);
    return this.mine();
  }
  deposit(address: string, shares: bigint, fees: IndexFeeQuote): string {
    const vault = this.requireVault(address);
    this.pay(fees.gross);
    this.resize(vault, shares);
    vault.cash += fees.accumulation;
    vault.volume24h += fees.gross;
    this.balances.set(key(address), this.shares(address) + shares);
    return this.mine();
  }
  redeem(address: string, shares: bigint, fees: IndexFeeQuote): string {
    const vault = this.requireVault(address),
      held = this.shares(address);
    if (shares > held) throw new Error("Enter shares within your wallet balance.");
    this.resize(vault, -shares);
    vault.cash += fees.accumulation;
    vault.volume24h += fees.gross;
    this.balances.set(key(address), held - shares);
    this.usdc += fees.gross - fees.total;
    return this.mine();
  }

  private requireVault(address: string): PreviewVault {
    const vault = this.vault(address);
    if (!vault) throw new Error("Unregistered portfolio.");
    return vault;
  }
  private pay(amount: bigint): void {
    if (amount > this.usdc) throw new Error("Your USDC balance is too low for this transaction.");
    this.usdc -= amount;
  }
  /** Issue or burn shares with a proportional part of everything the vault holds. */
  private resize(vault: PreviewVault, shares: bigint): void {
    const { supply } = vault;
    const part = (amount: bigint) => (supply + shares === 0n ? -amount : (amount * shares) / supply);
    for (const holding of vault.holdings) {
      const change = part(holding.amount);
      holding.amount += change;
      this.resizeChild(holding.asset, change);
    }
    vault.cash += part(vault.cash);
    vault.supply += shares;
  }
  private resizeChild(asset: string, shares: bigint): void {
    const child = this.vault(asset);
    if (child && shares) this.resize(child, shares);
  }
  private mine(): string {
    this.head++;
    this.revision++;
    return keccak256(toUtf8Bytes(`${this.block.hash}:transaction`));
  }
  /** The address the next launch gets. */
  nextVaultAddress(salt: string): Address {
    return asAddress("0x" + keccak256(toUtf8Bytes(`${salt}:${this.vaults.size}`)).slice(-40));
  }
}
