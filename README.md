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
**[Browser walkthrough](#browser-walkthrough)**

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
- **Fees have a purpose.** Creators split the net fee between retained USDC
  for share backing and a separate creator claim.
  The vault records the split from the first purchase.

### Stock coverage

The app lists all 136 stocks on [Base's list](https://www.base.org/markets/stocks).
[41 of them](backend/src/catalog/cstockPools.json) have a reviewed market. Each deployment decides which it can trade, and the rest are shown but can't be bought.

---

## An index inside an index

A historical browser run combined **AAPLc**, **AX1** and shares of a Fusion vault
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

The creator launched the mixed index in that run. A second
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
The creator chose to retain 70% of the net fee for holders and claim 30%.

```mermaid
flowchart TD
    gross["100 USDC purchase"] --> backing["98.00 · Basket and existing cash"]
    gross --> fee["2.00 · Total buy fee"]
    fee --> protocol["0.50 · Protocol (the 0.5% floor applies)"]
    fee --> net["1.50 · Net fee"]
    net -->|70%| reserve["1.05 · Retained USDC"]
    net -->|30%| creator["0.45 · Creator claim"]
    classDef backingStyle fill:#ddf7ea,color:#124932,stroke:#40946d
    classDef feeStyle fill:#fff4dc,color:#5a3d07,stroke:#c99a2e
    classDef grossStyle fill:#16365b,color:#fff,stroke:#518fde,stroke-width:2px
    class backing,reserve backingStyle
    class fee,protocol,net,creator feeStyle
    class gross grossStyle
```

Retained USDC immediately becomes part of the backing for all outstanding shares. The fee escrow records separate
creator and protocol claims. When the last holder exits, they receive their
share of previously retained cash as part of gross proceeds. The creator
receives the portion of the final fee that would otherwise have accumulated.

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
    app["Next.js · Markets and Launch"] <-->|Asset data| catalog["Fusion API"]
    catalog <-->|Indexed data| database["PostgreSQL 16"]
    ponder["Ponder"] -->|Chain events| database
    reader["Private reader"] -->|Observations and previews| database
    app -->|Review| wallet["User wallet"]
    wallet -->|Create| factory["Factory"]
    factory -->|Deploy and seed| vault["Fusion vault · ERC-20 shares"]
    wallet -->|Buy or redeem| vault
    vault --> execution["Execution registry"]
    execution --> stocks["Aerodrome · cStocks"]
    execution --> tokens["Uniswap V3 / V4 · Clanker"]
    vault -->|USDC| nested["Child Fusion vault"]
    vault --> fees["Fee escrow"]
    classDef core fill:#16365b,color:#fff,stroke:#518fde,stroke-width:2px
    class vault,nested core
```

- **Discovery.** The [indexed backend](docs/architecture/INDEXER-RUNTIME.md) combines eligible Clanker launches,
  listed cStocks and registered Fusion vaults. Trending alternates eligible Clankers
  with stocks and uses the [Clanker ranking](docs/architecture/CLANKER-INDEX.md)
  when available. Selecting an asset checks the current route before registration.
- **Execution.** The vault buys exact asset quantities and refunds unused USDC.
  On policy 2 forks, [native ETH pairs](docs/architecture/NATIVE-BRIDGE.md)
  settle through the USDC/ETH pool without a separate wallet wrapping step.
  It settles child vault shares directly in USDC. If a required trade fails or
  exceeds the user's limits, the whole transaction reverts.
- **Settlement.** The vault records collateral and retained cash separately
  from fee claims.

See the [catalog service](docs/architecture/CATALOG-SERVER.md),
[market execution](docs/architecture/CLANKER-VAULT-EXECUTION.md) and
[transaction recovery](docs/architecture/TRANSACTION-RECOVERY.md) guides.

---

## Browser walkthrough

The browser handles launch, deposit and redemption. Start the [local environment](#local-environment)
before following these steps.

1. **Open Markets.** Select an index and inspect its assets and any child
   vaults to see what backs one share.
2. **Build a basket.** In **Launch**, combine AAPLc and the seeded Chipmakers
   index (D0001). The parent holds child shares alongside its direct assets.
   The historical AX1 example above requires a separately eligible launch.
3. **Set the tax.** Choose buy and sell rates independently. To follow the
   example above, set both to 2% and assign 70% to the basket and 30% to the creator.
4. **Review the launch.** Check the assets, fee weights, wallet, network and
   maximum USDC spend. The local launch cap is 5 USDC. The 100 USDC example
   illustrates a subsequent purchase.
5. **Buy and redeem.** Compare the shares minted with the USDC spent. On exit,
   review the estimated proceeds after fees and the minimum amount the wallet
   will accept.

### Local environment

Use Node.js 22.12+ or 24, npm, Linux amd64 Docker with current Compose,
curl and tar. Run `npm run setup` from the repository root. Configure the
[fork settings](docs/architecture/FORK-RUNTIME.md) from [.env.example](.env.example)
without overwriting existing credentials. Supply an archive URL for Anvil
and a separate read-only archive URL for Ponder, or set
`CLANKER_INDEX_ENABLED=0` to omit the Base launch source.

Use `FORK_MODE=fresh npm run demo:preset` on a new project. The default
showcase seeds 96 original portfolios and 17 curated portfolios using
stocks and child vaults. No Clanker launches are required. Use
`npm run demo:preset -- resume` for saved indexed projects. Keep the generated
`.demo-local/<project>.env` private with the matching volumes. Follow the
[fork guide](docs/architecture/FORK-RUNTIME.md) for older deployments.

Open [the local builder](http://127.0.0.1:3000/launch) after population.
Enter a name and symbol, then open **Basket → Trending** or **Clanker**.
Look for the ETH pair label. Each new fork block triggers fresh eligibility
checks, so the list can briefly shrink while the seed trades are running.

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

On a resumed preset, inspect `npm run demo:preset -- curated-plan`. To add the
collection to that deployment and verify it, run

```sh
npm run demo:preset -- curated-add
npm run demo:preset -- curated-verify
```

Search Markets for `AI Overlords`. If a launch is
blocked, keep the saved journal and follow the
[collection recovery guide](docs/architecture/CLANKER-VAULT-DEMO.md#fusion-curated).

| Service | Local address |
| --- | --- |
| Indexed browser | [127.0.0.1:3000](http://127.0.0.1:3000) |
| Wallet RPC | `http://127.0.0.1:8546` on chain 31337 |

> [!WARNING]
> Use test funds only. The local accounts have publicly known keys. Check the
> RPC port and chain ID before signing.

---

## Development and checks

For a local deployment use the [fork runtime guide](docs/architecture/FORK-RUNTIME.md). Run `npm run demo:local` for the foreground stack. Run `npm run test:fork-startup` to check the startup contract.

| Command | Coverage |
| --- | --- |
| `npm run repo:check` | Repository layout, entry points, documentation links and ignore rules |
| `npm run typecheck:tools` | TypeScript tooling |
| `npm run test:unit` | Catalog, indexer, baseline, frontend, demo and tooling suites |
| `npm --prefix contracts run validate` | Solidity compilation, exports, tests and contract size limits |
| `npm run validate` | Broader validation including local chain integration and build |

Install Chromium with `npx playwright install chromium` for browser checks.
Keep generated receipts, screenshots and logs in the ignored `test-results/`
directory.

### Further reading

- [Frontend](frontend/README.md) · [Backend](backend/README.md) · [Contracts](contracts/README.md)
- [Catalog and pricing](docs/architecture/CATALOG-SERVER.md) · [Clanker index](docs/architecture/CLANKER-INDEX.md)
- [Wallet transaction recovery](docs/architecture/TRANSACTION-RECOVERY.md) · [Development and deployment](docs/DEVELOPMENT.md)
