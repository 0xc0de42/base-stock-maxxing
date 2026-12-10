# Fusion on Clanker v5

This system creates a native Clanker v5 token on Base and backs its outstanding
shares with the Fusion basket. A separate Fusion factory, adapter, vault
implementation, inventory custodian, executor and price guard serve this venue.
It does not depend on the Bankr system.

**The native launch purchase is an additional cost, separate from basket
collateral.** Clanker first puts its entire fixed supply into its locked native
pool. Fusion must purchase the shares it needs for unissued inventory and the
creator. A reserve close to the maximum supply can be prohibitively expensive.
The planner below makes that obligation explicit; it does not invent a cheap
initial allocation or assume that a chosen quote budget will buy enough.

The exact deployed interfaces, addresses, reviewed source hashes and native
limitations are recorded in
[`contracts/clanker/PROVENANCE.md`](../contracts/clanker/PROVENANCE.md).
The public primary sources are the
[Clanker v5 reference](https://clanker.gitbook.io/documentation/references/core-contracts/v5),
the [pinned official SDK](https://github.com/clanker-devco/clanker-sdk/tree/336375a39e449bfdc8c65af7458770a29007393c)
and the verified native-source responses linked in that provenance document.

## Read-only launch planner

`scripts/plan-clanker.cjs` reads a deployed Fusion system and prepares the exact
native launch configuration. It never creates a signer, requests a private key,
grants approvals or broadcasts a transaction. `--simulate` uses `eth_call`; the
simulation persists no state.

```bash
npm run compile
node ../scripts/contracts/plan-clanker.cjs --help

node ../scripts/contracts/plan-clanker.cjs \
  --manifest deployments/clanker-base.json \
  --config launch-clanker.json \
  --out plans/clanker.json

node ../scripts/contracts/plan-clanker.cjs \
  --manifest deployments/clanker-base.json \
  --config launch-clanker.json \
  --simulate \
  --out plans/clanker-simulated.json
```

Set `BASE_RPC_URL` to a working Base JSON-RPC endpoint, or pass `--rpc URL`.
Keep provider credentials out of checked-in files. The planner does not include
the endpoint in its plan. `--help` works without an RPC, deployment or compiled
artifacts.

The manifest format from the generic deployment script is:

```json
{
  "schemaVersion": 1,
  "venue": "clanker",
  "chainId": 8453,
  "settlementToken": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "maxSupply": "READ_FROM_DEPLOYMENT",
  "contracts": {
    "inventory": "DEPLOYED_ADDRESS",
    "executor": "DEPLOYED_ADDRESS",
    "guard": "DEPLOYED_ADDRESS",
    "adapter": "DEPLOYED_ADDRESS",
    "implementation": "DEPLOYED_ADDRESS",
    "factory": "DEPLOYED_ADDRESS"
  }
}
```

Use the actual generated manifest, not these placeholders. A deployed Fusion
factory can also be supplied through `config.factory` or `--factory ADDRESS`.
The quote token and maximum supply are always read from that factory. Provided
manifest fields are checked against live configuration.

### Launch input

All token amounts are **raw decimal-unit integers**, preferably JSON strings.
Native Clanker token shares have 18 decimals. A USDC quote amount has 6 decimals;
for example, `"1000000000"` is 1,000 USDC. Do not supply human-readable amounts
such as `"1000 USDC"` or JavaScript numbers too large to represent exactly.

This is a complete syntactic example for a quote-only basket. Replace the
creator, allocation sizes, backing, rates and budgets with the intended values.
The numbers are not a sufficient-funding estimate or a recommendation. They
assume a 100-billion-token cap for the share example; the script reads and
validates the actual deployed/native cap.

```json
{
  "creator": "0x1111111111111111111111111111111111111111",
  "name": "Fusion Basket",
  "symbol": "FUSION",
  "metadataURI": "ipfs://REPLACE_WITH_METADATA",
  "seedShares": "80000000000000000000000000000",
  "minCreatorShares": "10000000000000000000000000000",
  "quoteBudget": "1000000000",
  "validForSeconds": 1800,
  "mode": "inKind",
  "options": {
    "version": 1,
    "buyTaxRate": "2000000",
    "sellTaxRate": "3000000",
    "dividendAllocationShare": "40000000",
    "minimumDividendHolding": "1000000000000000000",
    "antiSnipeEnabled": false,
    "metadataEditable": false
  },
  "basket": {
    "assets": ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"],
    "amounts": ["5000000000"],
    "routes": [[]]
  },
  "revenue": {
    "denominator": 10000,
    "accumulation": 6000,
    "retirement": 2000,
    "minStrategyQuote": "10000000"
  }
}
```

`seedShares` is the initial **total outstanding supply**, including AMM-held
shares. It is not just the creator allocation. `minCreatorShares` is a floor
for the creator's actual allocation and must be positive and strictly below
`seedShares`. The actual allocation is determined by the native purchase.

The example uses 5,000 USDC as basket backing and a separate 1,000 USDC native
purchase budget. The creator therefore needs at least 6,000 USDC and an
allowance of that combined amount to the Fusion factory for an in-kind
creation. Native launch fees and transaction gas are separate. A launch will
still fail if the 1,000 USDC budget cannot acquire the required shares.

`basket.assets` must be strictly sorted by address with no duplicates. Amounts
and route arrays must have the same length. A quote-token constituent has an
empty route. Other constituents can have empty routes for in-kind-only use;
quote-funded acquisition needs supported, committed Uniswap v4 routes.
The planner checks supplied routes through the deployed immutable executor.

For `"mode": "withQuote"`, also provide `maxQuote`. That maximum must fund
both basket acquisition and `quoteBudget`; setting it equal to `quoteBudget`
does not fund a nonempty basket. The generated unsigned call uses
`createVaultWithQuote`. In-kind mode uses `createVaultInKind`.

You can omit `basket` and `revenue` while preparing a token salt and native
options, but the output will report that a complete creation transaction and
funding simulation are missing.

### Native fee options

Rates use **100,000,000 = 100%**. They are not basis points.

| Input | Example | Meaning |
| --- | --- | --- |
| `buyTaxRate` | `2000000` | Total ordinary 2% buy fee, including Clanker's protocol allocation |
| `sellTaxRate` | `3000000` | Total ordinary 3% sell fee |
| `dividendAllocationShare` | `40000000` | 40% of the remainder after protocol fees goes to native holder dividends |
| `minimumDividendHolding` | `1000000000000000000` | One whole native token, subject to the live native minimum |
| `antiSnipeEnabled` | `false` | No optional opening surcharge |
| `metadataEditable` | `false` | Recommended: this Fusion vault exposes no native metadata-administration method |

The adapter retains a positive native vault-revenue allocation: dividend share
must be strictly below 100%. With dividends disabled, set both dividend share
and minimum holding to zero. Burn and integrator allocations are zero.

The planner fills `expectedConfigVersion`, `expectedQuoteRevision` and
`expectedStartTick` from the same pinned block. You may supply them explicitly
to insist on a previously reviewed configuration; a mismatch becomes a blocker.
The quote has its own revision because a quote-price update need not change
the factory-wide revision. Tax bounds, native supply, quote decimals and
minimum dividend holdings are read and checked as well.

The returned `protocolData` is the exact 320-byte `OptionsV5` encoding expected
by this adapter. Unknown option fields are rejected. An old launchpad's tax
duration, custom LP percentage or dividend-token address cannot be passed
through as if Clanker supported them.

The native protocol allocation is carved out of the total ordinary fee; it is
not added on top. For a 2% buy fee, a 0.5% protocol floor and a 40% dividend
allocation, the distribution on a 1,000-quote-unit trade is:

| Recipient or use | Quote units |
| --- | ---: |
| Protocol | 5 |
| Native holder dividends | 6 |
| Fusion vault revenue | 9 |

With the example vault's 60% accumulation, 20% retirement and 20% creator
weights, those 9 vault units become 5.4 accumulation, 1.8 retirement and 1.8
creator revenue. These vault weights divide **net revenue received by Fusion**;
they do not bypass or reallocate the external native protocol charge.
The script reports the exact current-policy fee numerators and basis-point
breakdown for both trading sides.

### What the output means

The JSON plan contains:

- The Base chain ID and pinned block number, hash and timestamp.
- Live Fusion/native contract addresses, reciprocal wiring and native policy.
- Decoded options and the final ABI-encoded `LaunchConfig`.
- Predicted Fusion vault and native token, scoped salt, token init-code hash,
  token deployer, native `PoolKey` and pool ID.
- Required reserve, minimum purchase, minimum creator allocation, native fee,
  quote budget and the percentage of total supply that must be purchased.
- Required creator balances and allowances, including quote collateral in the
  combined in-kind allowance when applicable.
- A complete unsigned creation transaction when basket/revenue are provided.
- Launch blockers, warnings, independent strategy-readiness blockers and the
  optional `eth_call` result.

All contract reads, code checks, balances and the optional simulation use one
explicit block number. The planner rechecks its block hash afterward and
rejects a changed snapshot. This protects consistency within a plan; it does
not reserve future chain state. A new version, quote revision, prior salt use,
expired deadline or different balances can invalidate a later transaction.

Exit codes are `0` for a plan with no launch blockers and a successful full
snapshot simulation, `2` for a written blocked plan, and `1` for malformed
inputs, unavailable artifacts, missing RPC or a failed essential read.
`--help` exits successfully without any network access.

`simulation-passed-at-snapshot` means the full creation call succeeded against
that snapshot. It is not a signed transaction, a live deployment, a quote for
a future block or an independent audit. The factory's creation ABI returns
the vault address, so the plan does not claim to know the exact eventual
creator allocation from the simulation return value.

## Salt and vault prediction

The same user salt participates in two separate CREATE2 scopes:

```text
Fusion clone scope = keccak256(abi.encode(creator, userSalt))
Native creator salt = keccak256(abi.encode(predictedVault, userSalt))
Native token scope = keccak256(abi.encode(fusionClankerAdapter, nativeCreatorSalt))
```

The planner obtains the vault from the deployed
`FusionFactory.predictVault(creator, userSalt)` and obtains the native token
deployer and exact init-code hash from
`FusionClankerAdapter.tokenAddressInputs(vault, quote, config)`. It computes the
Fusion EIP1167 clone address locally for each candidate user salt, derives the
vault-specific native salt, and mines a native token address ending in `cccc`.
It then compares the final local clone prediction with the deployed factory
and rereads the final init-code hash and native prediction. Binding the native
salt to the vault prevents another creator from copying and consuming the
victim's namespace through the shared adapter.

There is no circular address dependency in the verified native v5 token
constructor: its init code contains native factory, dividend flag, token
metadata, hook/genesis recipient and supply; it does not contain the Fusion
vault address or user salt. The constructor hash is therefore constant during
mining, even though the salt now depends on the candidate vault. The final
reread detects an incompatible change instead of assuming that independence
forever.

`--salt BYTES32` validates an already selected salt without searching. Otherwise
the planner searches sequential candidate salts from `--start-nonce`, with a
bounded `--max-iterations`. Mining is local hashing. It sends no transactions.

## Reserve acquisition and backing

Let `M` be the native fixed cap, `S` the requested initial outstanding supply,
`Cmin` the minimum creator shares and `A` the actual purchased amount.

```text
Unissued reserve             = M - S
Minimum native purchase      = M - S + Cmin
Actual creator shares        = A - (M - S)
Remaining pool/hook balances  = M - A
Initial outstanding supply   = S
```

Fusion backs all `S` outstanding shares. AMM-held shares are redeemable and
participate in the same basket claim; they cannot be omitted from the backing
denominator. The common vault refuses a purchase that fails the reserve and
creator minimum, and refuses a result that exhausts the whole native supply.

The reserve is fixed-supply inventory, not a right to mint more native tokens.
Issuance releases inventory against additional proportional backing. Redemption
returns shares into inventory and pays proportional backing. Retirement buys
outstanding shares and returns them to inventory, increasing basket backing
per remaining outstanding share. Total ERC20 supply does not change.

Buying nearly all native supply causes severe price movement. For intuition
only, a simple one-sided constant-product model requires roughly 9 times the
initial fully diluted valuation to buy 90% of supply, or 99 times to buy 99%,
before fees. Native v5 uses its actual concentrated-liquidity range and rounding,
so that illustration is not a native quote. The script reports the purchase
fraction and requires a complete simulation to validate a chosen budget.

## Holder dividends and inventory custody

The native dividend tracker excludes the Uniswap v4 PoolManager by mandatory
rule. Fusion therefore holds unissued shares physically in PoolManager and
records its inventory as ERC6909 claims. Persistent unissued inventory must
not sit as ordinary ERC20 shares in the vault, where it could be counted as a
holder. The adapter checks the tracker's native bindings, PoolManager identity
and mandatory exclusion before accepting the launch.

**Clanker's native holder dividends are paid in the pool quote currency.** The
original Fusion feature that could use an arbitrary dividend reward token is
not supplied by this native integration. An arbitrary basket asset cannot be
selected as a native Clanker dividend token without a separate distribution
system.

When there are no eligible dividend shares, the native hook redirects that
allocation to its protocol recipient. This can happen during the initial
native purchase before any eligible holder exists. Those redirected funds do
not become Fusion backing. Native dividend administration and its emergency
withdrawal powers remain part of the external platform's trust model, as
described in the source-provenance document.

## Liquidity, strategy prerequisites and parity limits

Native Clanker v5 locks its launch liquidity. **Native automatic LP recycling,
custom initial LP allocations and post-launch LP deposits/withdrawals are not
implemented here.** Additional liquidity would require a separately designed
pool; it must not be described as the original feature working through the
native hook. The native launch also does not provide a tax-expiry duration or
an arbitrary wallet-to-wallet transfer tax.

The Fusion executor uses committed routes. Accumulation into non-quote assets
and retirement additionally use the independent canonical Uniswap V3 price guard.
The native Clanker launch creates a V4 market; it does not create or mature the
V3 reference market required by that guard. The planner explicitly reports
strategy readiness as unverified when such a strategy is enabled. Quote-only
accumulation transfers cash into basket backing and needs no external swap or
price reference. Treasury strategies that require trading
can remain unavailable until those route, liquidity and oracle requirements are
met; primary in-kind issuance and redemption do not depend on that oracle.

With `antiSnipeEnabled=true`, the ordinary fee ceiling stored by the vault does
not include the temporary opening surcharge. A retirement attempt can fail its
minimum output during that period. The ordinary creator/dividend fee split
does not represent the surcharge's distribution.

## Verification commands

```bash
npx hardhat test test/clanker-adapter.js
npx hardhat test test/clanker-system.js
npx hardhat test test/clanker-planner.js
```

Adapter tests use native ABI mocks to exercise binding, actual received supply,
minimum reserve, quote handling, fee attribution and hostile results. The system
test uses the real Uniswap v4 PoolManager for ERC6909 inventory and the real
Fusion factory, adapter and vault; its native launch trade remains a mock.
These checks do not replace a funded full-call simulation against a working
Base RPC. No live fork execution or public-chain launch is claimed by the
local test suite.
