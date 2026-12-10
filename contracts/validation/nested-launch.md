# Milestone 7 nested backing on a local Base fork

B launched with 1,000,000 existing A shares transferred from the creator. A second in-kind deposit issued one B share. Redeeming 2,438,555.608991861817605558 B then paid the creator exactly 2,438.555611430417429035 A. The creator’s TESTING balance and A’s vault backing stayed constant through redemption.

## Fork and provenance

The source Anvil on port 18547 was at block 68001385, hash `0xc53fb97842318d587407e399186053c9d3ba11489b98ba5af81f1149d1862060`, before and after the run. All transactions used the clone on port 28747, chain 31337. The diagnostic used the existing launch planner and native and Fusion wiring checks from the native launch diagnostic. The clone funded account 2 with 10 USDC from the same local impersonated holder used by the seed diagnostic. Its A came from the existing portfolio launch.

| Identity | Address |
|---|---|
| Fusion factory | `0xFff8C4f16Dabfa26ac0B4f3D9b94E47873799dD6` |
| A token | `0xE0974D1a108128ad467c58327972FF44Bd3CcCcc` |
| A vault | `0xCC0D42c1e8AFB83aEC81eAce3D94E565228C5657` |
| A underlying (TESTING) | `0xf002d2E7b0b85b741F8beF97844e9Af019f6CccC` |
| B token | `0x6ed4f63cd744f5698a9fCAfDBdcC9Bef85e2CCcC` |
| B vault | `0x41d04391477bB69a2744d91392897Af861bEC046` |

A passed the Fusion factory’s vaultOf and isVault checks, and the vault’s factory and token matched. Its share token has 18 decimals and the native V5 factory recognizes it. The A vault’s pool key hashes to the native creator-rights pool ID, and the hook reports an initialized A/USDC pool. B accepted that key as its constituent route. Both launch and subsequent transfers delivered exact A amounts. Quote-funded issuance, swaps and executable exit prices were outside this run.

## Accounting and receipts

All values in the table are raw units (18 decimals). At every B checkpoint the actual A balance equaled recorded collateral, outstanding plus inventory equaled the cap, and both the vault’s custody credit and the inventory contract’s PoolManager ERC6909 balance equaled inventory.

| B checkpoint | A collateral | B outstanding | B inventory |
|---|---:|---:|---:|
| Launch | 1000000000000000000000000 | 999999999000000000000000000 | 1000000000000000000 |
| Issue | 1000000001000000001000001 | 1000000000000000000000000000 | 0 |
| Redeem | 997561445388569583570966 | 997561444391008138182394442 | 2438555608991861817605558 |

The issue cost of 1000000001000001 A units matched the ceiling of the pro-rata deposit. Redemption matched the floor of pre-redemption collateral times redeemed shares divided by outstanding supply, the contract preview, and the creator’s wallet delta. A reconciled to 10 TESTING, 999,999,999 outstanding shares and 1 inventory share before B launched, after launch and after redemption. Redeeming B transferred existing A shares and did not execute a redemption in A.

| Operation | Clone block | Transaction |
|---|---:|---|
| Launch B | 68001389 | `0x56a38c213a2916234689eaff7913bae82e9809499d1d44dea39bd98cba7f5a82` |
| Issue B | 68001391 | `0x5e9014cf050b4dc48e3a810fc27a65b777a36e5b17d051c295f5f0a658203e08` |
| Redeem B | 68001393 | `0xc9ca360bea0dd569b08eeb477c8b3533b273dbfd0eca244f57fd0becdc092f92` |

## Rewards and remaining milestone coverage

The original A token and pool both returned the zero address for the dividend tracker. A second run used the [Milestone 8 dividend-enabled A](../../docs/archive/milestones/MILESTONE-8-FORK-EVIDENCE.md) to test a parent vault with a positive entitlement.

### Dividend-enabled child

**B earned 0.012310 USDC in A’s tracker. An unrelated caller could not collect it for B, and B holders received no direct distribution.** The tracker authorizes the holder or its designated claim helper. That helper takes the holder from its own caller. The deployed FusionVault has no entry point to call either contract for child dividends. Its own `claimRevenue()` collects launch-adapter escrow for B’s token. [Native tracker source bundle](https://sourcify.dev/server/v2/contract/8453/0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0?fields=sources) · [Designated helper source](https://sourcify.dev/server/v2/contract/8453/0xe896454E417400a9d7766497764e4dEBf91534BD?fields=sources) · [FusionVault](../contracts/common/FusionVault.sol)

The local source on port 19547 remained at block 68001407, hash `0xd7bac279f081c0225b0711dfe88d071810f79214709eab97b0eb22b496f10c3e`. All transactions used a new Anvil clone on loopback port 29747, chain 31337. On this branch B token `0x6ed4f63cd744f5698a9fCAfDBdcC9Bef85e2CCcC` and vault `0x41d04391477bB69a2744d91392897Af861bEC046` launched with 1,000,000 shares of A (`0xA28f8e4eC2B699c1B66211578BAD9a585FE1CCCc`). B’s configured split was 50% creator, 30% accumulation and 20% retirement.

| Clone action | Block | Receipt |
|---|---:|---|
| Launch B in kind | 68001411 | `0x91d22e53785dd7cdb78d730bd5dde52e00c681dec2e0b5567dc8b06ad709e115` |
| Trader buys A with 5 USDC in its Clanker V5 pool | 68001413 | `0xb8959396f66552a1a2ed3dba4f610efc7ad33a67aab83df659a85705992b73e1` |
| Unrelated caller runs B.syncRevenue() | 68001414 | `0x852bcd92d2dc393fa7f57cf7707c187a83ba9535be12a2e58da8f3850d73dc39` |

A’s verified tracker `0x45d6684f4E3C732D8325eA0Cc92B187ef5059715` reported Base USDC (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, six decimals) as the reward currency and B’s vault as its receiver. B was eligible and unexcluded, above the 10,000 A minimum. The buy raised `withdrawableDividendOf(B)` from 0 to 12,310 raw USDC units.

At block 68001413, estimating `withdrawDividendsFor(B, false)` from `0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65` reverted with `Unauthorized()` (`0x82b42900`), before submission. The same caller’s simulated `claimDividends([(A, false)])` on the designated helper returned zero paid and `[false]`. A read-only tracker call with B as the simulated sender returned true. That isolates caller authorization as the blocker. No vault impersonation transaction or substitute payment was used.

After sync, B still had zero USDC and the tracker still owed B all 12,310 units. Sync emitted no revenue event. Creator credit, accumulation cash and retirement cash all stayed zero. B’s separate launch-adapter escrow held a 0.150000 USDC entitlement throughout. Actual and recorded B collateral stayed at 1,000,000 A, and A’s actual and recorded collateral stayed at 10 TESTING. The creator’s B position still previewed 2,438.555611430417429035 A and zero strategy cash on redemption. The creator’s USDC balance stayed at 0.376987. The unpaid child entitlement therefore produced neither additional redeemable backing nor a holder payment in this run.

FusionVault.initialize requires deployed constituent code and sets the basket once. finalize rejects the vault’s own share token. Among genuine launches through this factory, each constituent Fusion share must therefore already exist before its parent launches, and existing baskets have no membership setter. The contract allows other ERC20 constituents without traversing their dependencies or requiring Fusion registry membership. This run covers one registered child and one parent. UI selection, arbitrary-token graph validation, bounded recursive valuation, incomplete prices and the effect of a subsequent change to A’s backing remain unverified.

## Reproduction

With the seed node and manifest from the native launch diagnostic available, start a fresh clone and run the script from the repository root in a second shell. The script checks the exact source URL, local chain ID and seeded tip hash before sending transactions. It prints receipt hashes, block hashes and raw accounting values.

```sh
anvil --silent --host 127.0.0.1 --port 28747 --chain-id 31337 --fork-url http://127.0.0.1:18547 --fork-block-number 68001385
```

```sh
LOCAL_BASE_RPC_URL=http://127.0.0.1:28747 node tests/fork/contracts/diagnose-nested-launch.cjs /tmp/m4-diag-manifest.json
```
