<div align="center">

# Fusion · Programmable indices on Base

### Build an index of tokenized stocks, community tokens and other Fusion indices.<br>Buy the whole basket with USDC and hold it as one ERC-20 token.

Creators set the basket, buy and sell fees, and the share of revenue that stays
in the index.<br>Holders can redeem through the vault without a separate
liquidity pool for the share token.

<sub>Built for <b>Base Stocks Maxxing</b> · Programmable Stock Markets ·
Local Base mainnet fork · Unaudited</sub>

**[Why Fusion](#why-fusion)** · **[Nested indices](#an-index-inside-an-index)** ·
**[Tokenomics](#tokenomics)** · **[Architecture](#architecture)** ·
**[Fee strategies](#fee-strategies)** · **[Browser walkthrough](#browser-walkthrough)**

</div>

---

## Why Fusion

**One purchase can fund an entire theme.** A community can pair its token
with a basket of tokenized stocks. A second creator can include shares of
that basket in a broader index. A buyer pays in USDC and holds one ERC-20
token while the vault handles the underlying trades.

| For | What Fusion makes possible |
| --- | --- |
| Creators | Launch a basket, publish its fee split and earn the configured creator share on deposits and redemptions. |
| Holders | Inspect the underlying assets, buy a proportional share and redeem through the vault for USDC. |
| Communities | Combine a Clanker token with cStocks and direct part of the trading fees back into the basket. |
| Index builders | Use an existing Fusion vault as a constituent and let it manage its own backing. |

### What makes the index programmable?

- **The vault is the token.** Its ERC-20 supply expands on funded deposits and
  contracts on redemption. The creator sets the initial basket composition.
  The relative market values of the holdings can drift as prices change.
- **A basket trade is atomic.** The vault enforces a spending cap on entry
  and minimum net proceeds on exit. If one required trade fails, the whole
  transaction reverts. Redemption depends on liquidity in the underlying markets.
- **Fees have a purpose.** Creators can retain USDC as share backing, earn a
  separate claim and reserve funds for an [Avantis strategy](#fee-strategies).
  The vault records the split from the first purchase.

### On the roadmap

Trader-managed strategies are a planned extension. The app lists all 136 stocks on [Base's list](https://www.base.org/markets/stocks).
[41 of them](backend/src/catalog/cstockPools.json) have a reviewed market. Each deployment decides which it can trade, and the rest are shown but can't be bought.

---

## An index inside an index

The browser demo combines **AAPLc**, **AX1** and shares of a Fusion vault
holding **NVDAc**. The parent vault owns the child shares. The child vault
holds the NVDAc.

```mermaid
flowchart TD
    buyer["Buyer pays USDC"] --> parent["Mixed index"]
    parent --> direct["AAPLc"]
    parent --> community["AX1 · Clanker token"]
    parent --> child["Fusion NVDAc Leaf"]
    child --> stocks["NVDAc"]
    classDef vault fill:#16365b,color:#fff,stroke:#518fde,stroke-width:2px
    classDef stock fill:#e2f4ff,color:#11395e,stroke:#649dc8
    classDef social fill:#e5f8ed,color:#11472c,stroke:#52a87a
    class parent,child vault
    class direct,stocks stock
    class community social
```

In a recorded browser run, the creator launched the mixed index. A second
wallet bought shares and then sold half its position. Amounts below come
from the local fork receipts, with shares rounded to six decimal places.

| Action | Wallet change in USDC | Parent share change | Parent fee in USDC |
| --- | ---: | ---: | ---: |
| Creator launches | −4.949997 | +4.850997 | 0.099000 |
| Second wallet buys | −4.949996 | +4.818030 | 0.099000 |
| Second wallet sells half | +2.329949 | −2.409015 | 0.047550 |

The second wallet's purchase sent **1.622902 USDC** of its total spend
through the child vault. The parent received **1.577420 child shares**.
The child charged **0.032459 USDC** within that amount. A single wallet
transaction can therefore include fees at both levels.

Each vault supports **10 direct constituents**, **one level of nesting** and
**20 execution legs** after expanding child vaults. A child must belong to
the same factory and hold no other indices. The browser rejects routes where
a child reuses a pool already needed by another leg because that would make
the fee quote unreliable.

---

## Tokenomics

### What one share represents

The vault address is also the ERC-20 token address. Each share represents a
proportional claim on the assets and retained USDC recorded by that vault.

| Action | What happens to the backing | What happens to supply |
| --- | --- | --- |
| Launch | The creator funds the initial basket | One share per USDC of actual basket cost after the seed fee |
| Buy | The buyer funds a proportional slice of the assets and existing cash | The vault mints the requested shares |
| Accumulate | The selected accumulation share stays in the vault as USDC | No additional shares are issued for the fee |
| Reinvest | The creator can spend retained cash on proportional basket purchases in a separate contract call | Supply stays constant |
| Redeem | The vault sells the holder's slice and adds their share of retained cash before fees | Redeemed shares burn. The last redemption closes the vault |

> [!TIP]
> For example, if a vault has 1,000 shares outstanding and 50 USDC in retained
> cash, each share has **0.05 USDC of cash backing** in addition to its basket
> assets. A buyer minting 100 more shares contributes 5 USDC toward that reserve,
> preserving the existing holders' cash per share before the new fee is credited.

### Buy and sell tax

The creator sets separate **1% to 10%** rates for deposits and redemptions.
Both rates are fixed at launch. Wallet-to-wallet share transfers do not incur
these vault fees. The protocol receives 10% of the fee, subject to a floor of 0.5%
and a ceiling of 1% of the gross trade. That amount comes out of the quoted fee.

Consider a **100 USDC** purchase in an existing index with a **2% buy tax**.
The creator chose to retain 40% of the net fee for holders, claim 10%
and allocate 50% across three strategies.

```mermaid
flowchart TD
    gross["100 USDC purchase"] --> backing["98.00 · Basket and existing cash"]
    gross --> fee["2.00 · Total buy fee"]
    fee --> protocol["0.50 · Protocol (the 0.5% floor applies)"]
    fee --> net["1.50 · Net fee"]
    net -->|40%| reserve["0.60 · Retained USDC"]
    net -->|10%| creator["0.15 · Creator claim"]
    net -->|50%| treasury["0.75 · Strategy treasury"]
    classDef backingStyle fill:#ddf7ea,color:#124932,stroke:#40946d
    classDef feeStyle fill:#fff4dc,color:#5a3d07,stroke:#c99a2e
    classDef grossStyle fill:#16365b,color:#fff,stroke:#518fde,stroke-width:2px
    class backing,reserve backingStyle
    class fee,protocol,net,creator,treasury feeStyle
    class gross grossStyle
```

Retained USDC immediately becomes part of the backing for all outstanding shares. The fee escrow records separate
creator and protocol claims. When the last holder exits, they receive their
share of previously retained cash as part of gross proceeds. The creator
receives the portion of the final fee that would otherwise have accumulated.
The three strategy allocations keep their usual weights on that final trade.

Each nested vault charges its own rate on the amount routed through it. The
[fee policy](contracts/contracts/vault/VaultFeePolicy.sol) defines rounding,
and the [vault accounting guide](docs/architecture/CLANKER-VAULT.md) covers
share pricing, reinvestment and closeout.

---

## Architecture

Fusion separates market discovery from trade execution. The catalog helps
people find assets. The wallet authorizes a specific transaction, and the
vault enforces the user's spending cap or minimum proceeds on-chain.

```mermaid
flowchart TD
    app["Next.js · Markets and Launch"] <-->|Asset data| catalog["Catalog service · Index and prices"]
    app -->|Review| wallet["User wallet"]
    wallet -->|Create| factory["Factory"]
    factory -->|Deploy and seed| vault["Fusion vault · ERC-20 shares"]
    wallet -->|Buy or redeem| vault
    vault --> execution["Execution registry"]
    execution --> stocks["Aerodrome · cStocks"]
    execution --> tokens["Uniswap V3 / V4 · Clanker"]
    vault -->|USDC| nested["Child Fusion vault"]
    vault --> fees["Fee escrow"]
    vault -->|Strategy fees| strategies["Strategy allocator"]
    classDef core fill:#16365b,color:#fff,stroke:#518fde,stroke-width:2px
    class vault,nested core
```

- **Discovery.** The backend combines the Clanker index, approved cStock pools
  and registered Fusion vaults. The browser checks route eligibility separately
  from displayed prices.
- **Execution.** The vault buys exact asset quantities and refunds unused USDC.
  It settles child vault shares directly in USDC. If a required trade fails or
  exceeds the user's limits, the whole transaction reverts.
- **Settlement.** The vault records collateral and retained cash separately
  from fee claims. The allocator tracks each strategy's USDC balance.
  External investments run in separate transactions.

See the [catalog service](docs/architecture/CATALOG-SERVER.md),
[market execution](docs/architecture/CLANKER-VAULT-EXECUTION.md) and
[transaction recovery](docs/architecture/TRANSACTION-RECOVERY.md) guides.

---

## Fee strategies

The [factory](contracts/contracts/vault/FusionStrategyFactory.sol) binds the
basket, creator and Avantis weights, totaling 100% of the net fee, before the
first mint. Each index gets its own [allocator](contracts/contracts/vault/FusionFeeAllocator.sol).
Selecting Avantis reserves USDC for that route. An operator invests it later,
so the vault can keep trading during a venue outage.

The weight tuple keeps the five-slot V6 encoding. The last two slots are
reserved and must be zero; the allocator rejects any other value.

The operator chooses timing, amounts, deadlines and execution limits within
the configured route. The browser demo allows investments of **1 to 5 USDC**
per operation. The operator cannot redirect funds to a personal wallet. A
guardian can pause new Avantis investments. The operator can still redeem
avUSDC back into the treasury during a pause or after closure.

```mermaid
flowchart TD
    net["Net fee after protocol share"] -->|40%| basket["Basket · Holder backing"]
    net -->|10%| creator["Escrow · Creator claim"]
    net -->|50%| allocator["Strategy treasury · Avantis USDC reserve"]
    allocator <-->|Deposit and redeem| shares["avUSDC · Base fork"]
    classDef treasury fill:#16365b,color:#fff,stroke:#518fde,stroke-width:2px
    classDef backingStyle fill:#ddf7ea,color:#124932,stroke:#40946d
    classDef feeStyle fill:#fff4dc,color:#5a3d07,stroke:#c99a2e
    class allocator treasury
    class basket backingStyle
    class creator feeStyle
```

The [100 USDC purchase](#buy-and-sell-tax) generates **1.50 USDC** in net fees.

| Destination | Net fee weight | USDC per example purchase | Effect |
| --- | ---: | ---: | --- |
| Basket | 40% | 0.600 | Retained USDC backs the shares |
| Creator | 10% | 0.150 | Escrow credits the creator separately |
| Avantis | 50% | 0.750 | Credited to the strategy treasury for the operator to deposit into avUSDC |

The [operator run](docs/architecture/V6-BROWSER.md) batches fees from multiple
trades in the mixed index, invests and unwinds Avantis, and keeps trading while
the Avantis route is paused. Its report records the amounts and realized gain
or loss. The [contract tests](contracts/test/fusion-strategy.js) cover nested
fee allocation, venue failures, reserved slots and final redemption.

> [!NOTE]
> **Treasury ownership.** External positions and idle strategy cash are
> excluded from share backing and redemption proceeds. The treasury has no
> designated beneficiary or payout function. Unwound avUSDC proceeds stay in
> the treasury after all shares are redeemed.

The [standalone runner](docs/architecture/VAULT-STRATEGIES-DEMO.md#run-locally)
uses a separate USDC-only basket to isolate fee settlement. Both experiments
start at Base block 68,001,374. Their transactions and balances are independent.

---

## Browser walkthrough

The browser handles launch, deposit and redemption. The operator runs strategy
transactions separately. Start the [local environment](#local-environment)
before following these steps.

1. **Open Markets.** Select an index and inspect its assets and any child
   vaults to see what backs one share.
2. **Build a basket.** In **Launch**, combine AAPLc, the Clanker token AX1 and
   the seeded Fusion index that holds NVDAc. The parent will hold shares of the
   NVDAc index alongside its direct assets.
3. **Set the tax.** Choose buy and sell rates independently. To follow the
   example above, set both to 2% and assign 40% to the basket, 10% to the
   creator and 50% to Avantis.
4. **Review the launch.** Check the assets, fee weights, wallet, network and
   maximum USDC spend. The local launch cap is 5 USDC. The 100 USDC example
   illustrates a subsequent purchase.
5. **Buy and redeem.** Compare the shares minted with the USDC spent. On exit,
   review the estimated proceeds after fees and the minimum amount the wallet
   will accept.

### Local environment

Use Node.js 22, npm, Docker with a Linux amd64 engine and Compose, curl and tar.
The fork needs access to historical Base state. Run the commands below from
the repository root in a checkout that includes the browser integration.
If `npm run` does not list the browser launcher, use the [standalone contract
walkthrough](docs/architecture/VAULT-STRATEGIES-DEMO.md#run-locally) to test
the fee strategies without the UI.

```sh
npm run setup
npm run demo:preset -- resume
npm run demo:preset -- curated-plan
```

Configure the [explicit fork settings](docs/architecture/FORK-RUNTIME.md) before launching. Use `resume` for an existing saved demo. On a new installation use
`FORK_MODE=fresh npm run demo:preset` instead. Fresh startup archives
the previous chain and seeds 96 original portfolios followed by 36
Fusion Curated slots through direct V6 contract calls. For the three end-to-end
cases, use `npm run demo:smoke` in a separate project with the
[smoke configuration](docs/architecture/FORK-RUNTIME.md#performance-checks). Set `DEMO_CURATED=0` to omit the curated phase
on a fresh start.

Fast population checks the selected routes before the first portfolio mint.
It groups independent transactions into local Anvil blocks. Keep other writers
off the fork until the preset reports ready. Fresh runs print a reusable
snapshot ID after verification. To capture a later verified demo or restore
a saved one with the same project and scenario, use

```sh
npm run demo:preset -- snapshot
npm run demo:preset -- restore <id>
```

Restore archives the active generation and verifies the saved portfolios
without minting again. The original snapshot remains available. Restore requires
a [matching preset fingerprint](docs/architecture/FORK-RUNTIME.md#reusable-snapshots).
Older snapshots without a fingerprint require their original launcher.

On a resumed preset, inspect the read-only plan above. To add the
collection to that deployment and verify it, run

```sh
npm run demo:preset -- curated-add
npm run demo:preset -- curated-verify
```

Search Markets for `FC @`, `@memelab` or `FCZOO`. If a launch is
blocked, keep the saved journal and follow the
[collection recovery guide](docs/architecture/CLANKER-VAULT-DEMO.md#fusion-curated).

| Service | Local address |
| --- | --- |
| Indexed browser | [127.0.0.1:3000](http://127.0.0.1:3000) |
| Wallet RPC | `http://127.0.0.1:8545` on chain 31337 |
| Independent strategy runner | `http://127.0.0.1:18545` on chain 31337 |

The [separate operator fixture](docs/architecture/V6-BROWSER.md)
uses its own chain and ports.

> [!WARNING]
> Use test funds only. The local accounts have publicly known keys. Check the
> RPC port before signing because both forks use the same chain ID.

---

## Development and checks

For a local deployment use the [fork runtime guide](docs/architecture/FORK-RUNTIME.md). Set `RPC_URL` and all required settings explicitly. Run `npm run dev` to start both servers. Run `npm run test:fork-startup` to check the startup contract.

| Command | Coverage |
| --- | --- |
| `npm run repo:check` | Repository layout, entry points, documentation links and ignore rules |
| `npm run typecheck:tools` | TypeScript tooling |
| `npm run test:unit` | Catalog, frontend, demo and tooling suites |
| `npm --prefix contracts run validate` | Solidity compilation, exports, tests and contract size limits |
| `npm run validate` | Broader validation including local chain integration and build |
| `npm run qa:fork -- --help` | Available opt-in fork scenarios |

Install Chromium with `npx playwright install chromium` for browser checks.
Keep generated receipts, screenshots and logs in the ignored `test-results/`
directory.

### Further reading

- [Frontend](frontend/README.md) · [Backend](backend/README.md) · [Contracts](contracts/README.md)
- [Catalog and pricing](docs/architecture/CATALOG-SERVER.md) · [Clanker index](docs/architecture/CLANKER-INDEX.md)
- [Wallet transaction recovery](docs/architecture/TRANSACTION-RECOVERY.md) · [Development and deployment](docs/DEVELOPMENT.md)
