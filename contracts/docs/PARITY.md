# Migration parity and intentional boundaries

Compared with `fusion-codebase-as-is-2026-12-08.zip`, SHA256 `3b2dce4d10a1e5c5b60fca05876553c2212947fa4515ec8ab5bf692b8ae385ba`, specifically `fusion-master/treasury/contracts/flap` and the current treasury mechanism description. This compares implemented behavior, not just contract names.

| Fusion capability | Clanker system |
| --- | --- |
| Fixed ERC20 maximum supply; variable outstanding supply | Preserved |
| Fully backed pool and creator shares | Preserved |
| Reserve inventory outside outstanding supply | ERC6909 custody; reserve purchased at launch |
| Creator seed collateral in kind | Preserved |
| Creator seed collateral from quote | Atomic v4 exact-output acquisition |
| In-kind issuance and redemption | Preserved with conservative rounding |
| Quote issuance and redemption | Atomic, typed v4 routing |
| Nested Fusion constituent | Supported as an exact-transfer token |
| Creator revenue, accumulation cash, retirement cash | Separate accounting preserved |
| Pending native fees block strategy-bearing issuance | Escrow balance check |
| Exit while fee service is unavailable | In-kind redemption remains available |
| Proportional accumulation | Implemented; new v3 reference requirements |
| Retirement into reserve, not supply burn | Implemented; reference required for new share |
| Native holder reward allocation | Optional quote dividends and native minimum holding |
| Unissued inventory excluded from holder rewards | Mandatory PoolManager exclusion |
| Native liquidity allocation | Unavailable in the selected Clanker v5 native design |
| Arbitrary reward asset / self-token dividends | Not implemented |
| Finite ordinary tax duration | Unavailable in selected native model |
| Launch anti-sniper behavior | Native boolean/policy, not old anti-farmer duration |
| Freely chosen two-sided LP funding and initial price | Replaced by native launch curve |
| Eventual zero-outstanding closure | May be blocked by inaccessible native shares |
| Old asynchronous VaultEx operations and ABI | Replaced by atomic calls |
| Existing chain state, balances or holders migrated | Not performed; separate asset/state transition needed |

## Revenue conversion example

For an old net-tax allocation of 30% dividends, 10% liquidity, 30% accumulation, 20% retirement and 10% creator:

Clanker cannot reproduce the 10% LP allocation. Its optional native dividend share is expressed on a 100,000,000 scale, so 30% is `30_000_000`. The missing liquidity allocation requires a product decision about reallocation; the implementation does not silently redirect it. Once a supported allocation is chosen, set the denominator to the actual remaining Fusion share and retain accumulation/retirement relative weights inside it.

One basis point equals 10,000 Clanker tax units. Native allowed ranges, minimum protocol charges and live policy apply alongside Fusion validation.
