> Archived historical record; commands and local evidence paths describe that
> session, not current entrypoints. See [documentation](../../README.md) and
> [open work](../../OPEN-WORK.md). Raw test-results links may be unavailable.

# USDT deposits and withdrawals

The original portfolio detail page has a USDT panel for a verified router on the connected local deployment (chain 31337). Open a registered market from Discover. The form reads share precision from that market and accepts up to six decimals for USDT and USDC.

| Action | Wallet approval | Execution limits |
| --- | --- | --- |
| Deposit USDT | Maximum gross USDT input to the reviewed router | Mint the exact share quantity. Acquire the specified USDC budget within the USDT cap. The router converts unused USDC back to USDT and refunds the unspent amount. Review shows simulated net USDT spend. |
| Withdraw USDT | Exact share quantity to the reviewed router | Redeem the specified shares. The minimum is the funded quote multiplied by one minus the selected slippage, rounded down to six decimals. The default is 1%. The form accepts 0–20% in 0.01% increments. A minimum below one raw USDT unit blocks preparation. |

A review lasts 300 seconds of chain time. An approval authorizes only the displayed amount. If a smaller nonzero allowance exists, the backend resets it to zero first. After approval the panel prepares again, displays the funded simulation and requires a separate confirmation. Editing a field discards the review. The execution path checks the wallet, deployment, block, deadline and allowances and simulates again before submission. A confirmed receipt triggers a snapshot refresh.

## Browser verification

Mobile Chromium (390 × 844) opened the original Discover market detail on a disposable Anvil clone of the router-enabled fork. The test used the injected wallet interface and local unlocked account 1. Catalog responses were stubbed empty. Market reads, quotes, approvals, writes and receipts used the fork.

| Operation | Reviewed limits | Observed wallet balance change | Confirmed block |
| --- | --- | --- | --- |
| Deposit | 20,000 M6USDT shares, 1 USDC basket budget, 2 USDT cap | −0.200604 USDT | 68001395 |
| Withdraw | 20,000 M6USDT shares, 1% slippage, 0.198396 USDT minimum | +0.200400 USDT | 68001397 |

The browser check decoded both approvals, verified each wallet balance change against the displayed simulation, and checked that the displayed snapshot reached each receipt block. Changing the cap discarded the old review. A seven-decimal cap was rejected, and a 2,000,000 USDT cap above the wallet balance blocked confirmation without a signature. Opening the same detail with a routerless manifest displayed the missing-router message and blocked the USDT form.

The checked vault was `0x104a807021896C9cD3a02CC6B17De5b218682857` and the router was `0x0c34697FaE71E6cD4480F6B53ac90f4CE9C61957`. Other portfolios need executable settlement routes for every non-USDC constituent. The browser round trip used a USDC-only basket.

To repeat from the frontend directory, point `USDT_TEST_RPC` at a disposable, seeded loopback Anvil clone, `USDT_TEST_MANIFEST` at its manifest, and `FRONTEND_URL` at the local frontend. Run `node scripts/original-usdt.browser.mjs`. The script submits four local transactions and expects fresh allowances for the two approvals.

## Combined second-wallet lifecycle

Local account 1 (`0x70997970C51812dc3A010C7d01b50e0d17dc79C8`) was distinct from each creator. Each action used LiveBackend to prepare, approve, prepare again and execute the funded simulation. All eight exact approvals and eight actions confirmed on disposable loopback clones (chain 31337). Decoded approvals matched the reviewed token, spender and amount, and each allowance returned to zero. Wallet changes matched funded quotes. Router events matched the wallet, vault, share amount and net USDT. Recorded collateral and the vault’s actual token balance moved by the previewed amounts.

### M6USDT with USDC collateral

The clone of port 20476 started at block 68001389 using the browser check’s vault and router. The wallet started with 1 USDC, 9.999796 USDT and zero shares.

| Action | Exact approval | Wallet received | Approval / execution blocks | Execution receipt |
| --- | ---: | ---: | --- | --- |
| `poolBuy` | 1.000000 USDC | 157,816.259469129903000482 shares | 68001391 / 68001392 | `0xfdde3f28b0a78ba99cbfb059019f68fff25774063c74e8f37990ae833e98b260` |
| `poolSell` | 157,816.259469129903000482 shares | 0.960400 USDC | 68001393 / 68001394 | `0xce1130a08a5a194882198480a054b41944d4b1563234a3c9a2a6719846988543` |
| `depositUsdt` | 2.000000 USDT | 20,000.000000000000000000 shares | 68001395 / 68001396 | `0x691ab114f52892def85a479d8b72dc78366a4cbd8c9c672c588fa5a2a1d395e9` |
| `redeemUsdt` | 20,000.000000000000000000 shares | 0.200400 USDT | 68001397 / 68001398 | `0xb230dfa18aab1170331b30a3e3b6c237e7c4ef9f89eb33135f5a0ad3c11d94ce` |

Both pool trades preserved 999,900,000 outstanding shares, 100,000 inventory shares and 10,000.000001 USDC collateral. The mint spent 0.200604 USDT against a 1 USDC budget, added 0.200021 USDC collateral and moved 20,000 shares from inventory to outstanding. Redemption returned those shares to inventory and removed 0.200020 USDC collateral. The wallet finished with 0.960400 USDC, 9.999592 USDT and zero shares. The vault finished with 10,000.000002 USDC, one raw unit above its starting balance after rounding.

### LV5D with TESTING collateral

A separate clone of port 18547 started at block 68001385. A router deployed against the existing factory at block 68001386 and recorded in a temporary manifest served vault `0xCC0D42c1e8AFB83aEC81eAce3D94E565228C5657`. The basket held 10 TESTING with a committed TESTING/USDC route. The wallet started with 500 USDC, 2 USDT and zero shares. With one share initially in inventory, the wallet redeemed its remaining pool-bought shares before minting them back.

| Action | Exact approval | Wallet received | Approval / execution blocks | Execution receipt |
| --- | ---: | ---: | --- | --- |
| `poolBuy` | 500.000000 USDC | 108,412,055.777321153925976852 shares | 68001389 / 68001390 | `0x0bc070d665b342ec22c5e166bd49f4bb32e3368eed5149bd32ff9260d62aac00` |
| `poolSell` | 10,841,205.577732115392597685 shares | 53.226002 USDC | 68001391 / 68001392 | `0x243d93a9e46e5835b076ae853246a7af727239ceeb19ccdbfa58aa9bc2f009b3` |
| `redeemUsdt` | 97,570,850.199589038533379167 shares | 0.000002 USDT | 68001393 / 68001394 | `0x756e4036bdac5bce7389d01a5fb55ca536c173e77e34160060a67dac17cedd4d` |
| `depositUsdt` | 2.000000 USDT | 97,570,850.199589038533379167 shares | 68001395 / 68001396 | `0x5d08f32542c96b6e7df1092f1ef254af77593aabe909e9af26fe8f97c79ded6c` |

Both pool trades preserved vault supply and collateral. Redemption moved 97,570,850.199589038533379167 shares into inventory and sold 0.975708502971598888 TESTING. Minting them back spent 0.000207 USDT against a 1 USDC budget and bought 0.975708502971598889 TESTING. Outstanding supply returned to 999,999,999 shares, inventory to one share, and vault collateral ended one raw TESTING unit above its start. The wallet finished with 53.226002 USDC, 1.999795 USDT and the reminted shares. Both source heads retained their starting hashes.
