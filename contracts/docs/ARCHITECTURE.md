# Fusion on Base: contract architecture

Implementation candidate, 8 December 2026. This is a source migration and new deployment architecture. It does not upgrade an existing Fusion vault, bridge its collateral, transfer existing holders, or deploy to a public chain.

## Independent systems

Each package deploys six contracts: a venue adapter, a venue factory, a FusionVault implementation, FusionInventory, V4Executor and V3TwapGuard. Every launched portfolio is an immutable EIP-1167 clone of that package's vault implementation. There is no proxy upgrade administrator, mutable execution allowlist, arbitrary router-call endpoint or privileged withdrawal of basket backing.

The common source is copied into each package. The Clanker system does not call the Bankr system, and the Bankr system does not call the Clanker system. They use the existing canonical Base Uniswap PoolManager as external infrastructure; each has its own inventory credit accounts and executors.

| Contract | Responsibility |
| --- | --- |
| FusionClankerFactory / FusionBankrFactory | Validate the launch, clone the vault deterministically, fund collateral, invoke the native adapter and finalize distribution atomically. |
| FusionClankerAdapter / FusionBankrAdapter | Construct the exact supported native launch parameters; bind token, pool, reserve and revenue to the intended vault; collect that venue's realized fees. |
| FusionVault | Basket backing, fixed-supply inventory issuance, redemption, creator credit, accumulation and retirement. |
| FusionInventory | Hold reserve shares as ERC6909 PoolManager claims, with separate nontransferable credit for each depositing vault. |
| V4Executor | Typed, atomic Uniswap v4 swaps with exact input or output, fixed hook permissions, and no arbitrary external-call data. |
| V3TwapGuard | Mature direct Uniswap v3 reference price, spot deviation check and conservative liquidity-based trade bound. |

```mermaid
flowchart TD
  C["Creator"] --> F["Venue Fusion factory"]
  F --> V["Portfolio vault"]
  F --> A["Venue adapter"]
  A --> N["Native launch suite"]
  N --> V
  V --> I["Inventory claims"]
  V --> X["V4 executor"]
  V --> G["V3 reference guard"]
```

## Fixed supply, variable outstanding supply

The launched ERC20 has a fixed total supply `M`. The vault tracks outstanding shares `S` and reserve inventory `M − S`. Issuance releases existing reserve shares; redemption and treasury retirement return existing shares to reserve. None of these operations calls a token mint or burn function.

Initial collateral backs **all** `seedShares`, including shares in native liquidity, creator shares and any noninventory rounding residue. Reserve inventory is not counted as outstanding. Tokens held inside the PoolManager are excluded from native holder rewards; representing reserve ownership as claims avoids making unissued Fusion shares eligible for dividends.

For each constituent with recorded backing `B[i]`, issuing `x` shares requires `ceil(B[i] × x / S)`. Redemption returns `floor(B[i] × x / S)`. The same upward/downward policy applies separately to accumulation cash and retirement cash. Creator credit never forms part of a holder's backing.

All supported settlement and basket tokens must use exact ordinary transfers and have at most 18 decimals. The native share has 18 decimals. Fee-on-transfer or rebasing constituents are unsupported; exact balance checks reject observed transfer mismatches. A token's later blacklist, pause or malicious behavior can still prevent its transfer. The code cannot certify an arbitrary asset's future behavior.

The basket has 1–10 sorted, distinct addresses. A constituent may itself be another Fusion share. Nested holdings do not give the outer vault administration over the inner vault. Cyclic or economically fragile baskets are not made safe merely by accepting their token addresses.

## Initial launch funding

### Clanker

Clanker v5 initially places all fixed supply into native locked liquidity. The adapter invokes the actual `createLaunchAndBuy` path. If `B` shares are acquired, finalization retains `M − S` as reserve and sends `B − (M − S)` to the creator. The native pool and any remaining noninventory tokens account for the rest of `S`.

The launch buy must acquire at least `M − S + minCreatorShares`. This quote funding is **additional to** basket collateral. Buying a large fraction of supply can be prohibitively expensive or unavailable within the curve's liquidity and price bounds. A planner cannot infer a feasible budget merely from the desired reserve percentage. A failed minimum receipt reverts the whole creation transaction, including collateral funding.

### Bankr

The adapter constructs a native immediate extra allocation of `M − P` shares to the vault, where `P` is nominal pool shares. It sets no cliff or duration and disables the normal creator vest. The vault excludes itself from rewards, releases the allocation in the same creation transaction, retains `M − S`, and gives `S − P + B` to the creator, where `B` is the optional dev-buy output.

This avoids purchasing reserve inventory. The configured launchpad must permit the requested allocation, contract vesting recipient, zero transfer cap and fee terms, and must have takeover disabled. The absolute allocation limit is 99.99%; a launchpad may impose tighter bounds. The adapter pins the expected token, resolved terms and operator payees. Its current policy permits zero optional operator take only.

Both venues create their own native one-sided liquidity and initial curve. The former Flap arbitrary two-sided liquidity deposit is not an equivalent parameter. Native liquidity is protocol-locked; it is not a redeemable LP position owned by the Fusion creator.

## Revenue accounting

Realized quote received by a vault is separated into four ledgers: recorded quote collateral, creator credit, accumulation cash and retirement cash. If quote is also a constituent, it is counted exactly once. Nonquote donations are not automatically added to recorded backing. Unreserved quote donations follow the revenue split.

`RevenueConfig` uses relative weights of the **net amount actually delivered to Fusion**, after native protocol fees, holder rewards and any native LP allocation. Let `D` be `denominator`, `A` accumulation and `R` retirement. The creator receives the remainder `(D − A − R) / D`. Fractional carries preserve the intended split across small receipts. These are not percentages of gross swap volume.

Native fee collection:

- Clanker: `FeeEscrow.owed(vault, quote)` followed by `claimFor(vault, quote)`.
- Bankr: settle the creator and decay buckets for the vault, then `withdrawFor(vault, [quote])`. A vault configures restricted claims and authorizes only its adapter before launch. Settled ledger balances remain included in pending revenue.

When either shareholder strategy is enabled, issuance rejects undispatched native fees with `DispatchRequired`. Call `vault.claimRevenue()` and obtain fresh previews. Primary in-kind redemption is independent of the fee-claim service: holders can redeem delivered backing during a fee-claim outage. A fee claim made after a holder exits does not retroactively pay that holder. After a reachable full closure, later delivered quote goes to the creator, matching the original policy.

Native holder rewards remain native, with their own claiming APIs. They do not increase Fusion basket backing. Bankr's compulsory protocol-side holder leg may pay BNKR on Base, separately from an optional creator-side quote reward allocation. Neither package implements arbitrary conversion into a creator-selected dividend asset.

## Primary execution and treasury

In-kind issuance and redemption need no price oracle and no swap route. Quote-funded creation, quote issuance and quote redemption use committed routes of at most three v4 pools. The executor supports exact output for basket acquisition and exact input for liquidation, clears all deltas atomically, and verifies actual transfers. A failed leg reverts the entire operation. This replaces the old asynchronous VaultEx workflow; there is no pending-operation escrow, keeper settlement, or cancellation ABI.

Only ERC20 currency routes are accepted. WETH is an ERC20; a pool whose currency is the zero-address native ETH sentinel is not a WETH pool and cannot be substituted. Routes are immutable after vault creation. Only hooks approved in that system's executor constructor, or hookless pools, may be used. Exact-output-incompatible hooks are unsuitable for acquisition paths.

Accumulation converts only accumulation cash into proportional increments of the recorded basket. Retirement spends only retirement cash, buys the vault's native share, sends it to reserve and reduces outstanding supply. It does not impose a NAV-discount condition; buying above NAV can reduce NAV per remaining share even when market-price checks pass.

Treasury execution requires a direct reference pool for `asset/settlementToken` in the canonical Uniswap v3 factory at one fixed fee tier. The guard consults 1,800 seconds, rejects an observation older than 3,600 seconds, rejects spot deviations beyond 2%, and caps each swap at 1% of conservative virtual quote liquidity using the lower of current and harmonic-mean liquidity. Prices use `1e36` raw quote units per raw asset unit, avoiding truncation for cheap 18-decimal shares against 6-decimal USDC. The two strategies each have a 30-minute cooldown.

**A newly launched v4 token does not automatically have a qualifying v3 reference pool.** Retirement therefore cannot execute until that separate reference exists and matures. The same condition applies to accumulation constituents. Route fees exceeding the 2% reference allowance can also prevent accumulation. Retirement separately allows the ordinary native buy tax; temporary higher launch taxes can still cause a revert. Missing or unsuitable references fail closed, while strategy cash remains included in in-kind redemption. A DEX TWAP is not proof of an unmanipulable fair price, especially with thin or attacker-controlled liquidity.

## Inaccessible native share balances

Native pool rounding can leave inaccessible shares. Bankr sends seed-liquidity dust to its burn address; Clanker may retain rounding residue in the hook. The systems conservatively count every share outside reserve as outstanding. This preserves backing but may prevent `S` from ever reaching zero and leave proportional collateral permanently in the vault. There is no administrator sweep or silent write-off of those shares.

## Public API guide

| Method | Purpose and required bounds |
| --- | --- |
| `factory.predictVault(creator, salt)` | Determine the clone address before preparing native token terms. |
| `factory.createVaultInKind(basket, launch, revenue)` | Creator supplies exact basket amounts and a separate launch quote budget. |
| `factory.createVaultWithQuote(basket, launch, revenue, maxQuote)` | Exact-output acquisition and launch; `maxQuote` covers both collateral and launch funding. |
| `vault.previewDeposit(shares)` | Rounded-up base contributions; may raise `DispatchRequired`. |
| `vault.previewRedeem(shares)` | Rounded-down base entitlements. |
| `vault.previewStrategyCash(shares, issuance)` | Both strategy-cash contributions or entitlements, including delivered but unsynced revenue. |
| `vault.depositInKind(shares, caps, maxStrategy, deadline)` | Acquire shares against exact proportional basket and strategy contributions. |
| `vault.depositInKindFor(beneficiary, shares, caps, maxStrategy, deadline)` | Same contribution, shares sent to a specified eligible beneficiary. |
| `vault.depositQuote(shares, maxQuote, deadline)` | Atomic basket acquisition, strategy funding and issuance; refund unused budget. |
| `vault.redeemInKind(shares, minima, minQuote, deadline)` | Return basket and shareholder cash; `minQuote` includes any quote constituent. |
| `vault.redeemQuote(shares, minQuote, deadline)` | Atomic liquidation with an aggregate minimum quote receipt. |
| `vault.claimRevenue()` / `syncRevenue()` | Collect native fees and/or classify already delivered quote. |
| `vault.forwardTaxRevenue()` | Anyone may trigger payment, but it goes only to the immutable creator. |
| `vault.executeAccumulation(scaleWad)` | Guarded proportional basket acquisition from accumulation cash. |
| `vault.executeRetirement(budget)` | Guarded native-share repurchase into reserve. |

Amounts are raw token units, deadlines are Unix seconds and basket arrays follow sorted `constituents()` order. Clients must use both base and strategy previews. Quote redemption requires a positive aggregate minimum; an all-zero in-kind payout is rejected. Calling a primary-market method requires approval to the vault; initial launch funding requires approval to the factory. The old Flap ABI is not retained.

## Deployment and operational boundary

Use `npm ci`, then `npm run validate`. The compiler is pinned locally to Solidity 0.8.39 with optimizer 200, viaIR and Cancun. Transient storage is required. Do not compile these contracts for an older EVM and assume equivalent behavior.

The deployment script produces seven unsigned Clanker deployment transactions (including the Quick Buy router) and records their predicted addresses and nonce order. `--broadcast` is an explicit operator option, not part of validation. Bankr's adapter permanently binds the factory predicted at deployment time; keep the exact deployment order and use a deployer with no concurrent transactions. An interrupted partial deployment requires inspecting receipts before any retry.

Before public use, the remaining integration work is concrete: obtain a usable Base RPC and native launchpad terms, simulate real launch budgets and reserve acquisition, run end-to-end tests against current native contracts including actual dividend accrual and LP compounding, establish suitable reference pools, and obtain independent security review. Local native mocks verify interface and rejection behavior; they do not prove a live launch's economic feasibility or native reward accounting.
