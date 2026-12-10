> Archived historical record; commands and local evidence paths describe that
> session, not current entrypoints. See [documentation](../../README.md) and
> [open work](../../OPEN-WORK.md). Raw test-results links may be unavailable.

# Milestone 8 fork evidence

Real Clanker V5 swaps produced collectible USDC revenue on both portfolios. The dividend-enabled portfolio also paid two holders. Both enabled treasury strategies stopped during preparation because their independent V3 reference pools were absent.

## Fork and method

The upstream Base block was 68,001,374 (`0xe59d9b04b4044d250b012a37c1dced71be412a66dd88cffae37cea3e5636d9a4`). Anvil on loopback port 19547 forked the seeded local chain at block 68,001,385 (`0xc53fb97842318d587407e399186053c9d3ba11489b98ba5af81f1149d1862060`). All diagnostic transactions used port 19547, chain ID 31337. Receipt hashes below belong to that local branch.

The deployment manifest was `/tmp/m4-diag-manifest.json`. The second launch used the existing Clanker planner and the same Fusion factory. Fork-holder transfers supplied TESTING and USDC. Anvil impersonation and ETH gas funding were used solely for funding locally. The diagnostic used node-managed signers. For each market, the trader bought with 5 USDC and sold half of the shares received. Swaps used the existing LiveBackend approval, re-quote, simulation and execution paths with 1% slippage tolerance. Revenue and reward operations used LiveBackend.prepareAction and execute. Reads compared the venue's official FeeEscrow.owed(vault, USDC) with the vault's unclaimedRevenue.

| Market | Share token | Vault |
| --- | --- | --- |
| Seeded | `0xE0974D1a108128ad467c58327972FF44Bd3CcCcc` | `0xCC0D42c1e8AFB83aEC81eAce3D94E565228C5657` |
| Dividend-enabled | `0xA28f8e4eC2B699c1B66211578BAD9a585FE1CCCc` | `0x933e789860C4380db4785134459444dC7db430DF` |

## Escrow, creator and holder balances

Amounts in this table are **USDC** with six decimals. The trader submitted both markets' collection and creator-forwarding transactions. The creator and trader used different accounts.

| Observation | Seeded | Dividend-enabled |
| --- | ---: | ---: |
| Vault escrow debt before diagnostic trades | 0.150000 | 0.075000 |
| Vault escrow debt after buy | 0.225000 | 0.112500 |
| Vault escrow debt after sell | 0.261772 | 0.130886 |
| Vault escrow debt after claimRevenue | 0 | 0 |
| Vault USDC received on collection | 0.261772 | 0.130886 |
| Creator credit booked, then paid in full by forwardRevenue | 0.261772 | 0.065443 |
| Accumulation cash retained | 0 | 0.039265 |
| Retirement cash retained | 0 | 0.026178 |

After forwarding, creator credit was zero in both vaults, and the caller's USDC balance was unchanged by forwarding. Both vaults retained 10 TESTING of recorded collateral.

The seeded token reported dividends disabled and a zero tracker. The live venue returned DIVIDENDS_DISABLED, and claim preparation reported “No payable native holder dividend is available.”

The second launch had 2% buy and sell taxes, a 50% dividend allocation of post-protocol revenue, and a 10,000-share minimum holding. The native tracker was `0x45d6684f4E3C732D8325eA0Cc92B187ef5059715`. The venue verified its bindings and mandatory PoolManager exclusion. The creator's claimable USDC rose from zero to 0.037499 after the buy and 0.049772 after the sell. The creator's reward claim increased their USDC balance from 0.327215 to 0.376987 and cleared the claim. Repeat preparation reported no payable dividend. The trader separately claimed 0.006113 USDC, raising their balance from 14.804926 to 14.811039 and clearing their claim.

The ETH forwarding check used a separate 0.001 ETH transfer into the seeded vault. At block 68,001,398 the vault held that amount. At 68,001,399 forwardNativeRevenue emptied it. The call trace shows the vault paid creator `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC`, whose delegated account immediately sent the full value to `0xcc04506d439d338bde8ebbb074f17a54b7673b95`. That recipient's balance rose from 59,047,072,308,430,738 to 60,047,072,308,430,738 wei. An initial assertion expecting the creator to retain ETH failed. The receipt trace and adjacent-block balances account for the full transfer. The swap fees above were denominated in USDC.

## Treasury readiness

The seeded configuration had zero strategy weights. LiveBackend rejected each action as disabled. The second portfolio enabled accumulation at 30% and retirement at 20%, with a minimum of one raw USDC unit. Both cash accounts exceeded that minimum. Both last-execution timestamps were zero at fork timestamp 1796790903, so the 1,800-second cooldowns had elapsed.

| Strategy | Canonical V3 reference required against USDC | Observed result at fee tier 3000 |
| --- | --- | --- |
| Accumulation | TESTING at `0xf002d2E7b0b85b741F8beF97844e9Af019f6CccC` | Factory returned zero address |
| Retirement | The portfolio's own share token | Factory returned zero address for each portfolio |

The guard's immutable factory was `0x33128a8fC17869897dcE68Ed026d694621f6FDfD`. Direct bounds calls failed for all three pairs. LiveBackend preparation on the enabled portfolio returned “No usable V3 reference price is available” for each action. The missing pools prevent observation and liquidity checks from succeeding. Successful treasury execution and a subsequent cooldown rejection remain unverified.

## Local receipt ledger

| Market | Action | Block | Transaction |
| --- | --- | ---: | --- |
| Dividend-enabled | Launch | 68001391 | `0xb6e5a893a6a5a18c94690278b3e7fe2ede8ea81feceeb73ef70ed0aec5969199` |
| Seeded | poolBuy | 68001393 | `0x5ee66af9f0746cd226fc8c96ee56e04eddbab200a7fd07800fd2466fa2849629` |
| Seeded | poolSell | 68001395 | `0x89327faf5c4826575eb3984d9fe9263e4d7d5671286bad51302fa39548eefbd3` |
| Seeded | claimRevenue | 68001396 | `0x35ace400672d50dcfc9f0e6a16a37cada0e40a454362e13b90ceb40b1d016353` |
| Seeded | forwardRevenue | 68001397 | `0x603915b9c827df83320fc6896329c31cbabbf9883f6e4385f91627718803ee89` |
| Seeded | forwardNativeRevenue | 68001399 | `0x2978072800c5441c678d559ba7704625683f01cd05b8f90a18e683912f3b3723` |
| Dividend-enabled | poolBuy | 68001401 | `0x5ae273c6d59a50a0bd332dbaeecd56544a2adc8c8ccc4c2f93086d5cae395c19` |
| Dividend-enabled | poolSell | 68001403 | `0x926c3f33f4e236ac5f124208f2fd6d4af34485a23a3e017eef13aec538d07ab5` |
| Dividend-enabled | claimRevenue | 68001404 | `0xdd546fbdb81cd72648ad502eda769d6550f34c02142ba7eb99a93bc3a655bde7` |
| Dividend-enabled | forwardRevenue | 68001405 | `0x75f920ee6214f95acdabc5016ff32e8bb919b4443992354b1e1b9fc7eacea112` |
| Dividend-enabled | claimRewards | 68001406 | `0x7f1d70fff531032d719f85e827321b73c57cb4b8f7319926530cf3693fce60a1` |
| Dividend-enabled | claimRewards | 68001407 | `0xf29025fe6f1a803834a5de7a0886404928ef10be76d2d276cbb42d4dbca2228e` |

## Follow-up with funded V3 reference pools

**Retirement executed and its cooldown expired at exactly 1,800 seconds. Accumulation passed the oracle check but failed swap simulation.** This follow-up forked the dividend-enabled portfolio after the final reward claim above, at local block 68,001,407 (`0xd7bac279f081c0225b0711dfe88d071810f79214709eab97b0eb22b496f10c3e`). All writes in this section went to a separate loopback Anvil on port 19648, chain ID 31337.

The local LP initialized two fee-3000 pools through the Base V3 NonfungiblePositionManager at `0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1`. Its factory matched the guard's immutable factory. Each initial price used the corresponding V4 PoolManager spot before fees. The LP supplied real USDC, TESTING from a fork holder, and portfolio shares from earlier local trades. These were locally created markets with seeded prices. Their observations came from the deployed V3 pool code.

| Reference against USDC | Local V3 pool | Position tick range | Active liquidity at block 68,001,421 | Guard high price (E36) | Guard max input (raw USDC) |
| --- | --- | --- | ---: | ---: | ---: |
| TESTING | `0xe5055B857855CCF4Da558c72B2b4237553ca714B` | 400500 to 400680 | 160603943761835 | 4089559091547262316 | 3215 |
| Portfolio share | `0xD68D5BF56c3CDEE1353ad83e2Aac95bb1c0600b7` | 400440 to 400620 | 246348761182691059 | 4114580388333966843 | 4947567 |

The LP requested four observation slots and minted in-range liquidity at blocks 68,001,416 and 68,001,419 respectively. Both bounds calls initially reverted. After advancing local chain time by 1,801 seconds and mining, TESTING passed. The share pool still reported observation cardinality one because initialization and mint shared a timestamp. A partial liquidity removal at block 68,001,421 wrote the next observation. Both pools then reported cardinality four and passed. At timestamp 1796792845 the latest observations were 1,819 seconds old for TESTING and zero seconds old for the share pool.

**Retirement.** LiveBackend prepared and executed a 0.010000 USDC buyback at block 68,001,422. The receipt emitted `Retired(10000, 2429642614698351880613)`. Outstanding supply fell and vault inventory rose by exactly 2,429.642614698351880613 shares. Retirement cash fell from 0.026178 to 0.016178 USDC and vault USDC fell from 0.065443 to 0.055443. TESTING collateral and accumulation cash were unchanged. Immediate repeat preparation reported 1,800 seconds remaining and a direct repeat call reverted with `InvalidAmount()`. After mining at 1,799 seconds, preparation reported one second remaining. At exactly 1,800 seconds the same budget passed simulation again. Only the first retirement was submitted.

**Accumulation.** With 10 TESTING recorded as collateral, a scale of 10 WAD requested another 100 TESTING. The vault held 39,265 raw USDC units of accumulation cash, and the guard allowed up to 3,215 units by liquidity. The binding price cap for this purchase was 408 units. A read-only exact-output call through the real V4 executor with the same route and output required 446 units. TESTING's native pool reported a 10% ordinary buy tax. LiveBackend returned `SIMULATION_FAILED` for the accumulation and submitted no transaction. Exact-output quotes for 10 and 500 TESTING also exceeded their price caps (45 versus 40 and 2,228 versus 2,044 raw USDC units). Successful accumulation and its post-execution cooldown remain unverified on this portfolio.

| Follow-up transaction | Local block | Receipt hash |
| --- | ---: | --- |
| Mint TESTING/USDC liquidity | 68001416 | `0xfebba6e4ee3cdab92197fe0b18244d95f252326a0e2d337df3552d576cd40b13` |
| Mint share/USDC liquidity | 68001419 | `0x8a07a10955aacd0df66a5ba933ed633ec3de9e101d123e257c9fc18348d18071` |
| Partially remove share/USDC liquidity | 68001421 | `0xc7b9cc6c812c9cfcc78af0f6c80ddb5d87ec625bd1dd5b7ee115428915dafac6` |
| Execute retirement | 68001422 | `0x8f64d44d8d1ff75728bfe8ce4da1badede7ac1b3ba0d39795d5b8e7043eec5ce` |

## Positive accumulation with a 1% native V5 constituent

A separate loopback Anvil on port 19649 forked the same local block 68,001,407. The existing planner and factory launched a USDC-backed native V5 portfolio (M8CASH) with a 1% ordinary buy tax, the minimum permitted by the fork's factory. They then launched a second portfolio (M8BASK) backed by 1,000 M8CASH. Each launch used a 10 USDC creator buy. Calling `claimRevenue` on each vault collected 0.050000 USDC and booked 0.015000 to accumulation, 0.010000 to retirement and 0.025000 to the creator.

| Portfolio | Native share token | Vault |
| --- | --- | --- |
| M8CASH | `0x8050B6413c0D30Ed7cF086bF59CD233c3409CccC` | `0x6Ce574aEe440783fDC5188Ee446238481B83066D` |
| M8BASK | `0x4e765AE6eb8a6B2406f0AA9206A98EC728B2CcCC` | `0x5843D75A7329878FdaC0E9D638dbE23a25fa3328` |

The LP initialized the canonical fee-3000 M8CASH/USDC V3 pool at `0x78c020901c7B22d9441502a1bAfC79AC6Fb26067` using the observed native V4 spot (`sqrtPriceX96 = 159025650125300248284`). The guard rejected the newly funded pool. After advancing local chain time by 1,801 seconds, a partial in-range liquidity removal wrote a fresh observation. The V3 spot still matched initialization, observation cardinality was four and active liquidity was 36,375,875,348,422,092. The unchanged guard returned a high price of 4,109,235,176,225,900,593 (E36) and a maximum input of 730,119 raw USDC units.

| Accumulation via LiveBackend | Before | After | Receipt |
| --- | --- | --- | --- |
| M8BASK bought 1,000 M8CASH at scale 1 WAD | 1,000 M8CASH collateral, 0.015000 USDC accumulation cash | 2,000 M8CASH collateral, 0.010930 USDC accumulation cash | Block 68001424, `0x5b2fd8d86feba8e5a9ba52d979b43ca0af39feba5982a9272564fc45a2b24dfd` |
| M8CASH allocated USDC to backing at scale 0.001 WAD | 10.000000 USDC collateral, 0.015000 USDC accumulation cash | 10.010000 USDC collateral, 0.005000 USDC accumulation cash | Block 68001423, `0xaf66ab640e8a743d3c2d66d46cfe53f1ca7d2ab0de3ef79b51dce4c644129054` |

For M8BASK, the price cap on the 1,000-token purchase was 4,109 raw USDC units. The receipt emitted `Accumulated(4070, 1000000000000000000)`. The vault spent exactly 0.004070 USDC and its M8CASH token balance rose by exactly 1,000. For M8CASH, the receipt emitted `Accumulated(10000, 1000000000000000)` and the vault's USDC balance stayed at 10.050000 as cash became collateral. Both vaults preserved outstanding supply, inventory, retirement cash and creator credit.

Immediate repeat preparation reported 1,800 seconds of cooldown for each vault. For M8BASK, a direct repeat call with the original scale reverted with `InvalidAmount()` at 1,799 seconds and returned a simulated spend of 8,140 raw USDC units at exactly 1,800 seconds. LiveBackend separately rejected a 0.1 WAD scale with one second remaining and passed simulation at expiry. These boundary checks used reads only.

| Supporting transaction on port 19649 | Local block | Receipt hash |
| --- | ---: | --- |
| Launch M8CASH | 68001410 | `0x2174a38523039234a6881a41cca9483ad8b230c701de6073b350b0a620a45398` |
| Launch M8BASK | 68001414 | `0x7946f5cca0794738f1ea6a6cc33a3cae81ae50e0b6a3ab323e89d18a8af17b29` |
| Claim M8CASH revenue | 68001415 | `0x2f0165ad1eda2df41efffe1e5f1825b7cce3347d26cc0a753b49c7f1116e6562` |
| Claim M8BASK revenue | 68001416 | `0x655d90674d14d7b5624eafa17fbebc6b7cdd16fdb55599f52d4d7bcc99563f8f` |
| Mint M8CASH/USDC V3 liquidity | 68001421 | `0x8a054a4f30cc1d1dfd96535118229ae4badc47f76cf4fe7ec49b9ac408bfa3e9` |
| Partially remove M8CASH/USDC V3 liquidity | 68001422 | `0x19a7a72d6c254a55fe071c948a322d75133a1be40baa9893544a640a4ae2a55a` |
