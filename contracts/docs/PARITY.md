# Migration parity and intentional boundaries

Compared with `fusion-codebase-as-is-2026-12-08.zip`, SHA256 `3b2dce4d10a1e5c5b60fca05876553c2212947fa4515ec8ab5bf692b8ae385ba`, specifically `fusion-master/treasury/contracts/flap` and the current treasury mechanism description. This compares implemented behavior, not just contract names.

| Fusion capability | Clanker system | Bankr system |
| --- | --- | --- |
| Fixed ERC20 maximum supply; variable outstanding supply | Preserved | Preserved |
| Fully backed pool and creator shares | Preserved | Preserved |
| Reserve inventory outside outstanding supply | ERC6909 custody; reserve purchased at launch | ERC6909 custody; reserve received by immediate native allocation |
| Creator seed collateral in kind | Preserved | Preserved |
| Creator seed collateral from quote | Atomic v4 exact-output acquisition | Atomic v4 exact-output acquisition |
| In-kind issuance and redemption | Preserved with conservative rounding | Preserved with conservative rounding |
| Quote issuance and redemption | Atomic, typed v4 routing | Atomic, typed v4 routing |
| Nested Fusion constituent | Supported as an exact-transfer token | Supported as an exact-transfer token |
| Creator revenue, accumulation cash, retirement cash | Separate accounting preserved | Separate accounting preserved |
| Pending native fees block strategy-bearing issuance | Escrow balance check | Bucket and settled-ledger balance check |
| Exit while fee service is unavailable | In-kind redemption remains available | In-kind redemption remains available |
| Proportional accumulation | Implemented; new v3 reference requirements | Implemented; new v3 reference requirements |
| Retirement into reserve, not supply burn | Implemented; reference required for new share | Implemented; reference required for new share |
| Native holder reward allocation | Optional quote dividends and native minimum holding | Optional creator-side quote holder share; protocol-side native rewards also apply |
| Unissued inventory excluded from holder rewards | Mandatory PoolManager exclusion | PoolManager exclusion; vault excludes itself before allocation release |
| Native liquidity allocation | Unavailable in the selected Clanker v5 native design | Optional native `autoLpBps` retained |
| Arbitrary reward asset / self-token dividends | Not implemented | Not implemented |
| Finite ordinary tax duration | Unavailable in selected native model | Not implemented; flat native buy/sell schedules |
| Launch anti-sniper behavior | Native boolean/policy, not old anti-farmer duration | Native launch snipe schedule not exposed in this adapter revision |
| Freely chosen two-sided LP funding and initial price | Replaced by native launch curve | Replaced by native launch curve |
| Eventual zero-outstanding closure | May be blocked by inaccessible native shares | May be blocked by burned native rounding dust |
| Old asynchronous VaultEx operations and ABI | Replaced by atomic calls | Replaced by atomic calls |
| Existing chain state, balances or holders migrated | Not performed; separate asset/state transition needed | Not performed; separate asset/state transition needed |

## Revenue conversion example

For an old net-tax allocation of 30% dividends, 10% liquidity, 30% accumulation, 20% retirement and 10% creator:

Bankr can express `holdersBps=3000`, `autoLpBps=1000`, with Fusion `RevenueConfig={denominator:6000, accumulation:3000, retirement:2000, minStrategyQuote:...}`. This preserves the split of the corresponding creator-side residual; Bankr's own fee waterfall and additional native holder leg remain different from Flap's. It is not a claim of equal gross-volume returns.

Clanker cannot reproduce the 10% LP allocation. Its optional native dividend share is expressed on a 100,000,000 scale, so 30% is `30_000_000`. The missing liquidity allocation requires a product decision about reallocation; the implementation does not silently redirect it. Once a supported allocation is chosen, set the denominator to the actual remaining Fusion share and retain accumulation/retirement relative weights inside it.

Tax units also differ: one basis point is 10,000 Clanker tax units or 100 Bankr pips. Native allowed ranges, minimum protocol charges, launchpad bounds and live policy apply in addition to Fusion validation. Both adapters leave a positive native revenue residual for Fusion.

## What independent means

Each ZIP has its own production contracts, dependency lock, compiler configuration, tests, read-only launch planner and deploy command. A package can be extracted, installed, compiled and tested without the other ZIP. Deploying one does not deploy or register anything in the other. This is source-level independence and state separation; both still depend on their selected native launch suite and canonical Uniswap infrastructure.
