# Fusion v6 strategy demonstration

The V6 contracts run on disposable chain 31337. Fresh indexed demos and the isolated V6 browser fixture both launch portfolios with a binding fee split. This runner exercises Avantis operator actions on a separate, pinned fork. The indexed preset can also resume an existing V5 checkpoint.

## Run locally

Use the repository's Node dependencies and the pinned Linux amd64 Base Anvil binary. The [setup script](../../scripts/contracts/strategy-fork-setup.mts) checks the binary with the existing [installer](../../scripts/demo/base-anvil.cts). A first install uses Docker to check architecture and downloads the pinned release. Public Base RPC access and historical state at block 68,001,374 are required.

From the repository root, export these values in both terminals.

```sh
export DISPOSABLE_VAULT_FORK=1
export LOCAL_BASE_RPC_URL=http://127.0.0.1:18545
export FUSION_BASE_FORK_FILE="$PWD/test-results/vault-strategies/base-pin.json"
```

In the first terminal, start a fresh fork and wait for the funding confirmation. Leave the process running.

```sh
node --import ./scripts/register.mjs scripts/contracts/strategy-fork-setup.mts
```

The fixture verifies the upstream chain and block hash, checks the USDC and avUSDC proxy implementations and token identities, then transfers 10,000 local USDC to each of two test accounts. It mines two setup blocks. Use this RPC exclusively for the demonstration. The shared preset on 8545 is rejected.

In the second terminal, review the fixed manifest and simulate the next unsubmitted transaction. The default mode is read-only. Run `npm --prefix contracts run validate` first if rebuilding the artifacts.

```sh
node --import ./scripts/register.mjs tests/fork/vault-strategies.mts review
```

After reviewing the configuration, this command executes the full scenario or resumes the same run.

```sh
node --import ./scripts/register.mjs tests/fork/vault-strategies.mts execute
```

The [runner](../../tests/fork/vault-strategies.mts) stores a manifest, transaction journal, Markdown summary and JSON evidence in `test-results/vault-strategies/<anvil-instance-id>/`. Each deployment records its complete creation size and gas used. The report includes the repository revision and artifact manifest hash. The JSON contains raw units, signed deltas, block hashes, receipt identifiers, logs and minimum outputs. The demonstration uses USDC as the only constituent for exact reconciliation. It exercises the real forked strategy contracts without relying on stock or Clanker swaps.

Use these read-only checks after execution, then stop the private fork with Ctrl+C. A fresh fork gets its own journal.

```sh
node --import ./scripts/register.mjs tests/fork/vault-strategies.mts inspect
node --import ./scripts/register.mjs tests/fork/strategy-recovery.mts
```

The journal records intent, calldata hash, sender, nonce and parent block before submission. A missing response keeps the operation unresolved. On this single-writer, automining fork, the next block must contain the matching transaction. The runner verifies its full calldata, chain, value and receipt, then replays the corresponding historical balance checks. A changed instance, altered review, unknown outcome or reverted transaction stops progress. The recovery check drops the approval, Avantis investment and guardian pause responses in memory and verifies that neither the chain head nor saved journal changes.

## Settlement

[The factory](../../contracts/contracts/vault/FusionStrategyFactory.sol) creates a deterministic share token and binds its [allocator](../../contracts/contracts/vault/FusionFeeAllocator.sol) before the first purchase. The launch cap is 5 USDC. The runner reserves 1% headroom and verifies actual spend, refund and minted shares. Later buys and sales have separate 1% limits. The example charges a 2% inclusive fee on both directions with the existing protocol clamp. The remaining fee uses these immutable basis-point weights.

| Destination | Example | Control | Accounting |
| --- | ---: | ---: | --- |
| Basket | 4,000 | 4,000 | Retained cash used in share pricing |
| Creator | 1,000 | 6,000 | Escrow claim, independent of protocol escrow credit |
| Avantis | 5,000 | 0 | Allocator cash, strategy-owned avUSDC and cost basis |
| Reserved slots 3 and 4 | 0 | 0 | Must be zero |

`createPortfolio(creation, weights)` requires matching accumulation, a weight sum of 10,000 and zero reserved slots. The five-slot weight tuple, the three-slot route arrays and the `FeeAllocated` and `Configured` event fields keep their legacy V6 encoding; every reserved position is zero. [The vault](../../contracts/contracts/vault/FusionStrategyVault.sol) exposes `previewAllocation(gross, isDeposit, shares)`. The last enabled non-basket leg receives rounding dust. At final exit the ordinary basket portion goes to the creator and all strategy credits survive. `FeeAllocated` reports each amount. Strategy balances never count toward NAV or redemption proceeds. Creator rotation applies only to future creator credits.

Only the operator can invest or unwind. The guardian can pause new Avantis investments. Buy and sell transactions fund the local ledger without calling venues. The Avantis threshold is 1 USDC with a 5 USDC per-operation ceiling for this fixture. The runner verifies that seed credits stay idle and batches fees from subsequent trades. These are demonstration settings.

Route 0 uses [AvantisStrategy](../../contracts/contracts/vault/AvantisStrategy.sol). Deposit and redemption check executable previews, current capacity, exact balance changes, 0.1% output tolerance in the runner and a separate five-minute expiry. Partial exits release proportional cost. Full unwind returns USDC only to the allocator, including after a pause or close. Route slots 1 and 2 are reserved: they cannot be configured, credited or paused.

The demonstration ends after a creator claim, partial and full Avantis exits, an Avantis pause, another purchase, redemptions and closeout. The control remains funded and isolated. Deterministic Hardhat tests separately cover venue failures, reserved slots and accounting boundaries.

## Evidence limits

Only Avantis execution on the private fork is demonstrated. No public transaction is claimed. Organizer acceptance of fork evidence remains unconfirmed. V6 retains residual cash in the allocator after close with no beneficiary, payout or discretionary sweep. The [fixed treasury policy](./V6-TREASURY-SETTLEMENT.md) applies only to a separately approved future version.
