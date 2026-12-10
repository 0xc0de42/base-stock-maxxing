> Archived historical record; commands and local evidence paths describe that
> session, not current entrypoints. See [documentation](../../README.md) and
> [open work](../../OPEN-WORK.md). Raw test-results links may be unavailable.

# Milestone 4 fork basket proposal

**Pending review.** The repository and its reachable Git history name LONG$/ABR/BNKR/EAT/CLANKER without tying those five selections to contract addresses. Eligibility for the original selections is unresolved. The following five addresses are a proposed fork fixture.

## Evidence at Base block 68,001,374

Local Anvil on port 8545 reported chain 31337 and fork hash `0xe59d9b04b4044d250b012a37c1dced71be412a66dd88cffae37cea3e5636d9a4`. At local block 68,001,380, the deployed Fusion factory returned the configured executor, adapter and USDC. The adapter returned the configured native factory, hook and PoolManager. Subsequent local RPC calls timed out. The historical native reads below used public Base RPC at the matching block and hash. The deployed local executor's per-token route validation remains unconfirmed.

The fixture totals 1 USDC at V4 spot, split 20% per leg. Amounts round down to the nearest raw token unit. Each token has 18 decimals. At the pinned block each token returned the bound factory, and that factory returned true for `isLaunchToken`. For each registered pool ID, the hook identified an initialized direct token/USDC pool. The sorted currencies, fee 0, tick spacing 200 and bound hook reproduced its pool ID. Each pool had nonzero sqrt price and active liquidity of 2,002,241,434,318,933,123 in V4 liquidity units.

| Name (symbol) | Base token address | Raw amount for 20% | Fork funding holder |
|---|---|---:|---|
| Test Token (TEST) | `0xc6113b61cCf7184C44C12016E6739ac40f48CcCC` | 49825266092321072530214 | `0xaa8d6f5A785304628bA68aA54A1941702665d58C` |
| Migrant colective insuranse (MIGRANT AID) | `0x4b6b5e2E19491C1C19c90EdFBb4A2fE397EEcccc` | 49851181967724656909613 | `0xc4a2caA2a3364533aA3018eCd007518bc070aC63` |
| Skinny (SKINNY) | `0x88D029c6F6158d47E40b52c8aB1B32548F0FCcCC` | 49827774057621068522970 | `0x66f6AacD21E9a8D700f225C4B2F73455B97766F7` |
| ReBoot (ReBoot) | `0xb39f8E33eF5856e114af9c73d7E30c30045BcCcC` | 49876173636193718130591 | `0x66f6AacD21E9a8D700f225C4B2F73455B97766F7` |
| Tt (Tt) | `0xdcF8B29Eb7A835945f41d4F8d24351d4aa5bCCcC` | 49864252142866252652426 | `0x482cE623e27018BE490059f04F168046882F303F` |

Each holder's pinned balance exceeded its target amount. A read-only ERC-20 transfer simulation from each holder returned true. The Base V4 Quoter at `0x0d5e0f971ed27fbff6c2837bf31316121532048d` quoted 0.202031 USDC for each exact output, or **1.010155 USDC** for all five. The 20% weights measure backing at spot. These quotes cover only constituent purchases.

For a fork-only USDC funding source, `0x7284d41b5b852f2bd4c99bdf95043d84452d299c` had 1,906.553025 USDC at the pin and a read-only 100 USDC transfer returned true. The native factory registered USDC with six decimals and returned a zero native launch fee. The launch still needs gas and a separately sized USDC budget for reserve and creator shares. Wallet funding, approvals, complete creation simulation, and launch are pending. No chain state was changed during this investigation.
