# Native ETH bridge on Base

Use the unhooked ETH/USDC V4 pool with fee 500 and tick spacing 10. The
executor can settle both hops during one PoolManager unlock. The Clanker
leg consumes the bridge's entire ETH output on purchase. On sale the bridge
consumes the Clanker leg's entire ETH output. Only USDC and the portfolio token
cross the executor's settlement boundary.

## Fork evidence

The feasibility run used a disposable Anvil chain (31337) forked from Base
(8453) at block **77231149**, hash
`0x3a677963adbb42aee2a68a3b64af23050f2632d2340c6a69e20049f29c853f54`.
The V4 Quoter at `0x0d5e0f971ed27fbff6c2837bf31316121532048d` returned
PoolManager `0x498581fF718922c3f8e6A244956aF099B2652b2b`.
Each bridge uses USDC `0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`
as currency1 and zero hooks. Currency0 is zero for native ETH or
`0x4200000000000000000000000000000000000006` for WETH.

| Currency0 | Fee / spacing | Pool ID | Active liquidity |
| --- | --- | --- | ---: |
| ETH | 100 / 1 | `0xe87077fd043c1a6afa5256104acb1d1eb5ca5bc031ee57f9d96c8172ead4bef8` | 13005217088006 |
| ETH | 500 / 10 | `0x96d4b53a38337a5733179751781178a2613306063c511b78cd02684739288c0a` | 27173816214221022 |
| ETH | 3000 / 60 | `0xe070797535b13431808f8fc81fdbe7b41362960ed0b55bc2b6117c49c51b7eb9` | 61857180448171558 |
| ETH | 10000 / 200 | `0xa7d23af8df40bfaa36d3635aa84475d53f635b1fdf42a99d3cd40bad59190100` | 23282124696192 |
| WETH | 3000 / 60 | `0x1d8c55f347727c0fb4f5e1b65cdb93639e0c7102580a7d345e1144cd5a718f54` | 12860263863025511 |

Pool IDs use keccak256 of the ABI-encoded PoolKey. For each ID the manager's
pool mapping starts at keccak256 of the ABI-encoded ID and uint256(6).
The low 160 bits of the first word give sqrtPriceX96 and offset 3 gives
active liquidity in V4 units. This value changes when a swap crosses ticks.

### Bridge quotes

Each cell shows exact-output buy cost / exact-input sale proceeds in USDC
at the same pin. Parentheses give the adverse deviation in basis points
from each pool's own spot price, including fees and price impact. Spot in
USDC per ETH equals sqrtPriceX96 squared times 10^12 divided by 2^192.

| ETH or WETH | ETH 500, spot 1574.524276 | ETH 3000, spot 1577.397530 | WETH 3000, spot 1578.151495 |
| ---: | ---: | ---: | ---: |
| 0.01 | 15.755321 / 15.735172 (6.40 / 6.40) | 15.829465 / 15.718681 (35.18 / 35.05) | 15.837419 / 15.725811 (35.42 / 35.30) |
| 0.1 | 157.573907 / 157.331060 (7.72 / 7.71) | 158.303787 / 157.177765 (35.76 / 35.63) | 158.418221 / 157.214559 (38.21 / 38.06) |
| 1 | 1577.947030 / 1571.247235 (21.74 / 20.81) | 1583.951958 / 1570.873139 (41.55 / 41.36) | 1588.600097 / 1567.803470 (66.21 / 65.57) |

ETH 500 gave the best execution on both sides across these sizes. The
WETH comparison assumes 1:1 conversion and excludes wrap/unwrap gas.
The native path avoids those calls. These are measurements at one block.

### Clanker V5 round trip

Factory `0x572e88d3cd7f23e4241eb6cedd96667271bf09a0` returned spacing 200
and hook `0x5E320eA6278107968C119942E57d876c5F922AcC`. The native LGUY pool
`0x21e9aba8170e8dcf7b722b27ec4e05aa90ed7f02db50ebe391d15155b1d61b90`
had active liquidity 51213569438806623581007. The hook's poolConfig confirmed
ETH as currency0 and LGUY `0x7b20abfb424cbf63c2392dfcdc0e7eed3482cccc`
as currency1. Another indexed example, GATE
`0x150f0dfb04ba9ea0ead9f836b1f985013094cccc`, had the same active liquidity
in pool `0x1420470ccb3f6f9dc597f9d681ccecb5e6ab3054d680fad5033cf4f166f78002`.

The V5 PoolKey fee is zero. The hook charged fees on both legs, with LGUY
configured for 1% buy tax and 3% sell tax. Its 20-second anti-snipe window had
expired. Both swaps used empty hook data. Use the returned currency deltas
and full-path quotes to account for hook fees.

Before production changes, an in-memory build of V4Executor at `1eaf134`
allowed zero as an intermediate currency. The probe funded only the local
payer with 100,000 USDC through Anvil's storage override (balance slot 9),
approved the executor and sent two local transactions.

| Operation | USDC | Gas used | Local transaction |
| --- | ---: | ---: | --- |
| exactOutput 1,000,000 LGUY | −4.193423 | 425020 | `0x430ccc77dc4754cfd5cbce8e9cc5dd4997513d24f24b5d64f5410cf578745a13` |
| exactInput 1,000,000 LGUY | +4.021918 | 375604 | `0xc9497e200fb7e39af88f79469d3791ff252d4da47dca7e3511bd9fbec26ba5f3` |

Both unlocks passed the zero intermediate delta check. The payer finished
with zero LGUY and 99,999.828495 USDC. At the original pin the independent
sale quote was 4.013834 USDC. The actual sale used post-purchase liquidity.
An independent sale quote for 10,000,000 LGUY reverted at the pin. Check
both directions at the intended size even when active liquidity is positive.

## Rechecking the pin

With the upstream URL already exported, start a dedicated Anvil instance
in one terminal. Keep the fork separate from the populated demo.

```sh
anvil --fork-url "$BASE_FORK_UPSTREAM_RPC_URL" --fork-block-number 77231149 \
  --chain-id 31337 --port 18549 --silent
```

In another terminal, verify the block hash, bindings, LGUY fee configuration
and the 0.1 ETH quote pair. For the other rows change the amount in wei,
currency0, fee and spacing.

```sh
export ETH_RPC_URL=http://127.0.0.1:18549
cast block 77231149 --field hash
quoter=0x0d5e0f971ed27fbff6c2837bf31316121532048d
factory=0x572e88d3cd7f23e4241eb6cedd96667271bf09a0
hook=$(cast call "$factory" 'hook()(address)')
cast call "$factory" 'tickSpacing()(int24)'
cast call "$quoter" 'poolManager()(address)'
cast call "$hook" 'poolConfig(bytes32)' 0x21e9aba8170e8dcf7b722b27ec4e05aa90ed7f02db50ebe391d15155b1d61b90
zero=0x0000000000000000000000000000000000000000
usdc=0x833589fcd6edb6e08f4c7c32d4f71b54bda02913
for method in quoteExactOutput quoteExactInput
do
  cast call --block 77231149 "$quoter" \
    "$method((address,(address,uint24,int24,address,bytes)[],uint128))(uint256,uint256)" \
    "($zero,[($usdc,500,10,$zero,0x)],100000000000000000)"
done
```

## Policy 2 portfolio verification

At the same Base pin, the compiled LocalClankerVaultFactory and
LocalClankerVaultExecution used FusionExecutor and AeroStockExecutor against
real pool state. Each creator launched with 500,000 LGUY plus the amounts
below. A second account bought the same share count, then redeemed its half
of the supply. The creator redeemed the remainder. Values are USDC including
fees, measured from the accounts' balances.

| Basket | Launch cost | Purchase cost | Partial payout | Final payout |
| --- | ---: | ---: | ---: | ---: |
| ETH · LGUY | 2.138426 | 2.163492 | 2.004866 | 2.023937 |
| STOCK · LGUY + 0.0025 AAPLc | 3.013307 | 3.047638 | 2.858377 | 2.886413 |
| MIX · LGUY + 100,000 boar + 100 AX1 | 2.802285 | 2.834469 | 2.633632 | 2.659303 |

AAPLc used pool `0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6`.
The boar pool `0xef256e214c45aab706ca54d6e2c5d0ca42b87895a43e97b382ea012d13e78e49`
used the WETH 3000 bridge above. AX1 traded directly against USDC in
`0x28752b1c1be27a1d5947dc880dd7d969de945f7a7718d6f3747776dfd536ea76`.

Registration simulations rejected the ETH 3000 bridge and the initialized
USOV pool with zero active liquidity. Before each purchase and redemption,
the test tightened the simulated limit by one micro-USDC. All nine submitted
transactions reverted. The test checked backing, account balances and
unchanged ETH/WETH balances through execution. All vaults closed with zero
supply, cash and collateral.

### Reproduce the portfolio test

Use a fresh Base Anvil with B-20 precompiles enabled. Start this from the
repository root with the upstream URL exported, then run `npm run test:native-fork`
in a second terminal. The test funds two local accounts by overriding USDC
balances and restores its snapshot on exit. Receipt hashes identify one local
run and may change with the fork clock.

```sh
.demo-local/base-foundry/anvil --base --fork-url "$BASE_FORK_UPSTREAM_RPC_URL" \
  --fork-block-number 77231149 --chain-id 31337 --port 18557 --silent
```

<details>
<summary>Local registration and portfolio receipts</summary>

| Operation | Transaction hash | Gas used |
| --- | --- | ---: |
| LGUY | `0x856178c3a89ebacbdfc0f5e8a1b850611efd95f234f6f46722c03d0089f54bb2` | 450264 |
| AX1 | `0x29c4ec8b826dfb96a6041e632dac3b4e20438088ee92ee957e5898da632f9c75` | 174722 |
| boar | `0x1f60c2d0b3eb7f034678f00f3364361623c2a7b8ba68657146072a8351a031ab` | 516608 |
| ETH launch | `0xf9e8341ee19fa80f97b5c03c17c6eeb0568bf34b0e86cd76eae0e52b56a0b88c` | 1743712 |
| ETH rejected buy | `0xb106fcd906ae50783e5cddae529380aae38fe0ff1745dfcdba5cab50e029a415` | reverted |
| ETH buy | `0xeab39deab78b46f5413245d6ed24ec161049a189b0bf6f968d8cc75440586a7c` | 661292 |
| ETH rejected partial | `0x1b54b72d7fa571bf7289725275500da26f1b5ea001e99d378c5800bafbbc0e34` | reverted |
| ETH partial | `0xa834f44eed0ae29a127c0d9b20bd7902d01d246d262a98b57108db75d8ccf7a4` | 640613 |
| ETH rejected full | `0x6c45965e194c8c2259e7972df1e037460176a502840e966334692aa137bf9ba2` | reverted |
| ETH full | `0xd03d39b0e1a75ddf98bc65e8f5a6daa048ca54ef64fa54c84705a9a45758002d` | 620266 |
| STOCK launch | `0x2f3f9b34e8f23d72cd77d98c9a8ae94f845e8392fbdc49322291c610dc39b8b2` | 2300201 |
| STOCK rejected buy | `0x3a4afa787485643129814dd0ba2c9bb28726e7bfe0567e622a42d68b53294921` | reverted |
| STOCK buy | `0x6db0af0063d4110b4d19706bc7e85a1afabc9eb47cdefc251225a43aff378bfa` | 1082413 |
| STOCK rejected partial | `0x76ae3e42a17818e3510746482bd8b7998075c8c57ebf086e9207519aa7ab9119` | reverted |
| STOCK partial | `0x37034cc5dae0f6db33eee06705ab53d8865a7d993caed8ef762b49cfcb8162f3` | 1015411 |
| STOCK rejected full | `0xfdf348dfed096d78b8a3c4486734a145551101df9fd97c7b13414f3144bf9ca4` | reverted |
| STOCK full | `0x3c833291eb7998aae3f06807a305e06b93027ccc760bda4d15de0b1cc418b78b` | 983030 |
| MIX launch | `0x9ec73f10fb7491bd608bd5465606ea6e5971aadcb6cff540aa6144a43c40a761` | 2633715 |
| MIX rejected buy | `0x948f1e757ecceb1cea816a6951eeae716deac54e951bde73b36f4db204496c40` | reverted |
| MIX buy | `0xdd7d303283087e965b3b2f5609fae2a167929b736a9fc4750f1f945f61296758` | 1390925 |
| MIX rejected partial | `0x1bdd2653bee99d8fdc231a2bde496034f6fa17f82b05b1220500ad694dedbc1a` | reverted |
| MIX partial | `0xfc1922bddf701f567fce22741c2eff37c3483e0a7650334f16455d2826d7439b` | 1323833 |
| MIX rejected full | `0x7b2ed2a4864af8f4d1942d57a22120b1f009e9f3cef39f686dafdf667fd2d8db` | reverted |
| MIX full | `0xdf70b0c5595a3c0678de43f094331a751d8a5454aed748f11c6d7a303c3da5f8` | 1303472 |

</details>

## Populated local browser verification

On the same Base pin, the policy 2 demo verified 96 original and 17 curated
vaults before the browser test. The reader found 17 launches in the one-hour
window and verified another 18 from historical receipts. At a settled head,
17 passed the route checks, including five native ETH pairs. Two candidates
failed structural checks, 14 failed liquidity checks and two failed the sale
quote. These counts describe one feed sample and fork.

The browser selected KIT from Trending and paired it with AAPLc at equal
weights. The vault at `0x594cDB02295aB89485b26CdB0923CD8d6A939526` used
the approved bridge and KIT pool
`0xfd33a23e775f46699156519b7dab46b9b44dce6932ffe00bbb14606a2dac2281`.
The wallets approved USDC and used the existing launch and trade flows.

| Local operation | Transaction hash |
| --- | --- |
| KIT registration | `0xb24dfeaa48d6259f152e9619370ea412f99fb333398b7d65ffec8af0ffe758b4` |
| Creator approval | `0x5e9a724b5ef82900644954fd5f9ff7b5685f9c98b5aaed03f0c632384a09de85` |
| Launch | `0xbddcdd4394883d18cbe833fb945c9f04e08c959a3d4230a0e7e5356919991b6b` |
| Buyer approval | `0xc443b9a49755629e4dd5bac9b7b4a4e643ac5a38f646aa8ef15d316fa4e4dc86` |
| Purchase | `0x0be72ebe3f7d3e58f7bade70b20373726cae83b748f09b2c92519c7be5e5ae2b` |
| Half redemption | `0x254d2a7f537d53733be5433bdfae086464690bffd12ff8754ceb59984b621d7b` |
| Remaining buyer shares | `0x817adc5456b360b67166ba91fe2478ad995490d388bb97b79ffd05d4a77be92b` |

The local wallet endpoint intermittently returned HTTP 503 during confirmation.
The browser harness resumed from the saved transaction journal and reconciled
the original hashes. The live staging frontend returned HTTP 402
(`DEPLOYMENT_DISABLED`). The isolated staging profile passed a fork restart
and index regeneration. The [cutover gates](INDEXER-CUTOVER.md) remain open.

The creator spent 4.949993 USDC for 4.900493 shares. A second wallet spent
4.949992 USDC for 4.899435760537497176 shares and redeemed them in equal
halves for 2.387734 and 2.387486 USDC. Its final share balance was zero.
The creator retained the entire remaining supply of 4.900493 shares.
The separate disposable portfolio tests above cover closing the vault.
The vault, factory, policy executor, market executor and stock executor
retained zero ETH and WETH at the four settlement blocks. Browser polling
stalled on the final sale. The exit result was independently verified from
the mined receipt, USDC balances, vault balances and share supply.
