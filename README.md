<div align="center">

# Fusion · Programmable indices on Base

### Build an index of tokenized stocks, community tokens and other Fusion indices.<br>Buy the whole basket with USDC and hold it as one ERC-20 token.

Creators choose the basket, set buy and sell fees, and split fees among
basket reserves, creator claim and external vault strategies.<br>
Holders can redeem through the index vault without a separate liquidity pool
for the share token.

On most memecoins, the trading fee leaves for the creator and the launchpad,
and none of it stays with holders. **Fusion keeps part of every fee in the basket.**

<sub>Built for <b>Base Stocks Maxxing</b> (Programmable Stock Markets) ·
Runs on a local fork of Base mainnet · Not deployed · Not audited ·
Demo video coming soon</sub>

**[Nested indices](#an-index-inside-an-index)** ·
**[Tokenomics](#tokenomics)** · **[Architecture](#architecture)** ·
**[Fee strategies](#fee-strategies)** · **[Browser walkthrough](#browser-walkthrough)**

</div>

---

## An index inside an index

Two portfolios created manually on a local Base fork illustrate how Fusion
indices compose. **JES** holds three Coinbase cStocks and a Clanker token.
**WMBTC** holds JES shares alongside three assets of its own.

```mermaid
flowchart TD
    buyer["Buyer pays USDC"] --> parent["WMBTC · Parent index"]
    parent --> direct["AMDc · MSFTc"]
    parent --> community["BLOOM"]
    parent --> child["JES · Nested index"]
    child --> stocks["AMDc · GOOGLc · AMZNc"]
    child --> token["noice"]
    classDef vault fill:#16365b,color:#fff,stroke:#518fde,stroke-width:2px
    classDef stock fill:#e2f4ff,color:#11395e,stroke:#649dc8
    classDef social fill:#e5f8ed,color:#11472c,stroke:#52a87a
    class parent,child vault
    class direct,stocks stock
    class community,token social
```

> A **98.999812 USDC** purchase minted **96.099178 WMBTC** for the buyer.
> In the same transaction, WMBTC spent **48.672813 USDC** to mint **47.025610 JES**
> for its own vault. The buyer received one token. Both vaults collected fees.

Notice that AMDc appears twice. A WMBTC holder has direct exposure through
WMBTC and additional exposure through JES. The two vaults keep separate
balances, so that overlap is visible in their holdings.

Each index supports up to **10 direct constituents**, **one level of nesting**
and **20 execution legs** after expanding child vaults. A parent can hold
eligible child vaults from the same factory. The [browser walkthrough](#browser-walkthrough)
shows how to assemble a similar index.

---

## Tokenomics

### What one share represents

The vault address is also the ERC-20 token address. Each share represents a
proportional claim on the assets and retained USDC recorded by that vault.

| Action | What happens to the backing | What happens to supply |
| --- | --- | --- |
| Launch | The creator funds the initial basket | One share per USDC of actual basket cost after the seed fee |
| Buy | The buyer funds a proportional slice of the assets and existing cash | The vault mints the requested shares |
| Accumulate | Part of each trading fee stays in the vault as USDC | No additional shares are issued for the fee |
| Reinvest | The creator can spend retained cash on the existing basket in a separate transaction | Supply stays constant |
| Redeem | The vault sells the holder's slice and adds their share of retained cash before fees | Redeemed shares burn. The last redemption closes the vault |

> [!TIP]
> For example, if a vault has 1,000 shares outstanding and 50 USDC in retained
> cash, each share has **0.05 USDC of cash backing** in addition to its basket
> assets. A buyer minting 100 more shares contributes 5 USDC toward that reserve,
> preserving the existing holders' cash per share before the new fee is credited.

### Buy and sell tax

The creator fixes the buy and sell rates independently at launch, from **1% to
10%** each. The protocol receives 10% of the fee, subject to a floor of 0.5%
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

The vault holds retained cash for holders. The fee escrow records separate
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
    app["Next.js · Discover and Launch"] <-->|Asset data| catalog["Catalog service · Index and prices"]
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

The creator sets five allocation weights that add up to 100% of the net fee.
The factory binds those
weights at launch, before the first purchase. Each index has
its own allocator to track its reserves.
Buys and sales credit the reserves immediately. An operator
can batch small fees into larger transactions while people continue trading.

The operator is an address set when the factory is deployed, a dedicated test
account in the demo. It only decides when to send a batch. Weights, destinations
and per-batch limits are fixed before launch, and the operator cannot withdraw
or redirect any balance. A separate guardian can pause a route.

```mermaid
flowchart TD
    net["Net fee after protocol share"] -->|40%| basket["Basket · Holder backing"]
    net -->|10%| creator["Escrow · Creator claim"]
    net -->|50%| allocator["Strategy treasury"]
    allocator -->|20% of net fee| av["Avantis · USDC reserve"]
    allocator -->|15% of net fee| llp["Lighter · USDC reserve"]
    allocator -->|15% of net fee| hlp["Hyperliquid · USDC reserve"]
    av <-->|Deposit and redeem| shares["avUSDC · Base fork"]
    llp --> eth["CCTP burn toward Ethereum"]
    hlp --> hyper["CCTP burn toward HyperEVM"]
    classDef treasury fill:#16365b,color:#fff,stroke:#518fde,stroke-width:2px
    classDef backingStyle fill:#ddf7ea,color:#124932,stroke:#40946d
    classDef feeStyle fill:#fff4dc,color:#5a3d07,stroke:#c99a2e
    class allocator treasury
    class basket backingStyle
    class creator feeStyle
```

The [100 USDC purchase](#buy-and-sell-tax) generates **1.50 USDC** in net fees.
The example column shows how that single purchase contributes to each balance.
The last column shows a separate fork run that batched fees across trades.

| Destination | Net fee weight | USDC per example purchase | Recorded result after batching on the fork |
| --- | ---: | ---: | --- |
| Basket | 40% | 0.600 | Retained cash counted in share pricing |
| Creator | 10% | 0.150 | Creator claimed the escrow credit |
| Avantis | 20% | 0.300 | Deposited 1.584331 USDC into avUSDC and recovered 1.582745 USDC across two redemptions |
| Lighter LLP route | 15% | 0.225 | Initiated a 1.188248 USDC burn toward an Ethereum test receiver |
| Hyperliquid HLP route | 15% | 0.225 | Initiated a 1.188249 USDC burn toward a HyperEVM test receiver |

The **20-transaction fork demonstration** also completed a purchase, a sale
and final redemption while both transfers were outstanding. It used a USDC-only
basket to isolate fee settlement. The [contract tests](contracts/test/fusion-strategy.js)
cover nested fee allocation and venue failures separately.

> [!NOTE]
> **What the strategies own.** The treasury holds avUSDC and idle strategy cash
> outside the basket. These balances do not enter the index's net asset value or
> redemption proceeds. Neither creators nor holders can withdraw them
> personally. Residual strategy cash remains in the treasury after closure.

> [!IMPORTANT]
> **What the bridge receipts prove.** Both routes executed source burns on the
> private fork. Destination mints, LLP and HLP positions, and return transfers
> remain outside this demonstration.

The demonstration used Base block 68,001,374. Follow the
[runner guide](docs/architecture/VAULT-STRATEGIES-DEMO.md) to reproduce it. The runner writes `report.md`
and `report.json` under `test-results/vault-strategies/<instance-id>/`.

---

## Browser walkthrough

The browser brings index creation, fee allocation and transaction review into
one flow. Frontend integration is in progress. The fork runner
reproduces the strategy transactions independently of the browser.

1. **Discover an index.** Inspect its assets and any child vaults to understand
   the full basket behind one share.
2. **Build a basket.** In **Launch**, combine AAPLc, the Clanker token USOV and
   the seeded Fusion index that holds NVDAc. The parent will hold shares of the
   NVDAc index alongside its direct assets.
3. **Set the tax.** Choose buy and sell rates independently. To follow the
   example above, set both to 2% and assign 40% to the basket, 10% to the
   creator, 20% to Avantis and 15% each to Lighter and Hyperliquid.
4. **Review the launch.** Check the assets, five weights, wallet, network and
   maximum USDC spend. The local launch cap is 5 USDC. The 100 USDC example
   illustrates a subsequent purchase.
5. **Buy and redeem.** Compare the shares minted with the USDC spent. On exit,
   review the estimated proceeds after fees and the minimum amount the wallet
   will accept.

### Local environment

Use Node.js 22, npm, Docker with a Linux amd64 engine and Compose, curl and tar.
Run `npm run setup` from the repository root to install dependencies.
The browser walkthrough and local addresses describe the integration build.
The [strategy contracts](contracts/contracts/vault/FusionFeeAllocator.sol) and
[fork runner](docs/architecture/VAULT-STRATEGIES-DEMO.md) are published. The browser
launch scripts are pending publication.
The launcher starts a disposable Base fork, deploys the contracts and checks the
application's factory and route configuration against the deployment manifest.

| Service | Local address |
| --- | --- |
| Browser | [localhost:3100](http://localhost:3100) |
| Wallet RPC | `http://127.0.0.1:18546` on chain 31337 |
| Independent strategy runner | `http://127.0.0.1:18545` on chain 31337 |

> [!WARNING]
> Use test funds only. The local accounts have publicly known keys. Check the
> RPC port before signing because both forks use the same chain ID.

---

## Development and checks

Run `npm run setup` to install dependencies without starting a demo. For an
existing deployment, configure `BASE_RPC_URL` and optionally
`FUSION_DEPLOYMENT_FILE` in the root `.env`. Run `npm run dev` to start Next.js
and the catalog service. The frontend proxies catalog requests to the backend,
which defaults to port 3001.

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
