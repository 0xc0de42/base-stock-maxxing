# Fusion on Bankr native infrastructure

This system uses **Bankr's native Launch SDK/Hook contracts on Base**. Fusion
continues to own basket accounting, fixed-cap inventory, in-kind issue/redeem,
accumulation, retirement, and nesting. Bankr supplies the share token, launch
curve, immutable liquidity, quote-side trading fees, optional holder dividends,
optional automatic LP, and fee custody. It does not use Bankr IndexVaults or the
hosted Agent API.

## Contracts and source version

| Component | Base address |
|---|---|
| Native launch factory | `0x8cdE4Edb9A51909eef93F102f5Ce1b950769792E` |
| Native Hook | `0xf8Df392d399aF9c1235B02e5df8c56fEdb7978Cc` |
| Fee ledger | `0x7C836e937831Cd5931A1ACbB9117dF9714D7d1F7` |
| Settings | `0xdaaee43D50D7b081C6b990eD362E2d4cFc56e1aa` |
| Launchpad registry | `0x893Bfef8dD523e9cf28f91498eE305Cbeb37ac80` |
| Uniswap v4 PoolManager | `0x498581fF718922c3f8e6A244956aF099B2652b2b` |
| Holder rewards deployer | `0x91DD41b8DFfAC2ca59FAD5Cd2bB8fa032189F245` |
| Escrow implementation | `0xa93b63846dcDf351B489d9b528aFe9a670FC7592` |

These addresses are pinned to `@bankr/launch-sdk@1.0.0`, contract source commit
`5bffed4ea0936473fb09c6fd027312762f5bf692`. The relevant source was retrieved
from Sourcify and matched deployed Base runtime bytecode. The adapter rejects
noncanonical factory/ledger/hook/manager wiring outside local chain ID 31337.
It pins its Hook generation for life; an upstream hook rotation needs review
and a new Fusion deployment. The complete evidence and exact interface subset
are in [contract provenance](../contracts/bankr/PROVENANCE.md).

Primary references:

- [Bankr configuration](https://docs.bankr.bot/token-launching/launch-sdk/configuration/)
- [Bankr launch options](https://docs.bankr.bot/token-launching/launch-sdk/options/)
- [Bankr fee accounting](https://docs.bankr.bot/token-launching/launch-sdk/fees/)
- [Bankr supported chains and deployed addresses](https://docs.bankr.bot/token-launching/launch-sdk/chains/)
- [SDK source](https://github.com/BankrBot/launch-sdk)
- [Factory verified source](https://sourcify.dev/server/v2/contract/8453/0x8cdE4Edb9A51909eef93F102f5Ce1b950769792E?fields=all)
- [Settings verified source](https://sourcify.dev/server/v2/contract/8453/0xdaaee43D50D7b081C6b990eD362E2d4cFc56e1aa?fields=all)
- [Ledger verified source](https://sourcify.dev/server/v2/contract/8453/0x7C836e937831Cd5931A1ACbB9117dF9714D7d1F7?fields=all)
- [Holder distributor/deployer verified source](https://sourcify.dev/server/v2/contract/8453/0x91DD41b8DFfAC2ca59FAD5Cd2bB8fa032189F245?fields=all)

## What creation does

The creation transaction first deposits the entire initial basket backing. For
cap `T`, initial outstanding supply `S`, nominal native curve supply `P`, and an
optional launch buy delivering `B` shares, Bankr escrows `T − P` immediately
releasable shares to the Fusion vault. The native curve receives `P`, subject
to its rounding dust. The adapter sends all `B` bought shares to the vault.

The vault then excludes itself from its own holder distributor and calls
`release(0)` on the zero-duration escrow. It deposits `T − S` inactive shares
into the common PoolManager-backed inventory custody and gives the creator
`S − P + B`. The whole initial `S`, including liquidity-held and dead-dust
shares, remains basket-backed. There is no period between these steps in which
another transaction can buy an unbacked share.

Bankr seeds a **one-sided curve**. `quoteBudget` is a purchase from that curve,
not a V2 instruction to deposit an independently chosen token/quote pair. Native
launch-buy limits still apply. The wrapper enforces a minimum creator outcome,
the fixed cap, the expected token, the escrow quantity, and the returned pool.
The native factory sends tiny unplaced curve rounding dust to `0xdead`, without
reducing ERC20 supply; that amount stays conservatively outstanding and backed.

For native allocations, the absolute nonpool ceiling is 99.99%. A pad can be
stricter. New-pad defaults may admit only 50%, so a reserve/creator allocation
above that needs compatible native pad settings. The planner reads the actual
pad and owner limits instead of treating defaults as current state.

## Native fees and dividends

`holdersBps` and `autoLpBps` are basis points of the native creator-side remainder
after Bankr's mandatory fee treatment. They are not basis points of swap volume.
Their sum must be below 10000, leaving a positive residual for the Fusion vault.
For example, `holdersBps=2000` and `autoLpBps=1000` direct 20% and 10% of that
remainder to native quote-holder rewards and LP; the remaining 70% is paid only
to the vault and follows Fusion's own revenue split.

Two holder-reward sources must be distinguished:

- The optional creator `holdersBps` slice streams the pool's **quote asset**.
- The holder leg funded from Bankr's own cut can pay **BNKR or quote** under
  the native holder-leg configuration. It is present independently of the
  optional creator slice.

The native distributor constructor permanently excludes PoolManager, its suite
contracts, its escrow, and `0xdead`. Its `_excluded` function also explicitly
recognizes PoolManager. Thus Fusion's inactive inventory does not collect holder
dividends. The vault excludes itself before receiving escrow inventory. These
are actual native source rules, not a mutable Fusion exclusion list.

Native auto-LP uses the resolved pad/quote compound floor, cap, cadence, band,
and price guards. It needs a positive compound floor, cap at least that floor
and at least two raw quote units, sufficient fee-based swap room, and a valid
start/curve. An unlisted quote without configured compound amounts can work with
auto-LP off and fail with auto-LP on. `settings.resolve` is authoritative for
these conditions; the adapter does not invent or override compound parameters.

Both buy and sell fees are flat, independently selected, and limited to 10%
by this adapter. There is **no finite-duration fee expiry** or opening decay
schedule. Native buyback, referral allocation, vest-to-holders, and extension
callbacks are disabled here. Native Bankr supports broader features, but Fusion
retirement must return acquired shares to its own inactive inventory rather than
use a separate native buyback/burn mechanism. There is no arbitrary holder reward
token selector in this adapter.

The vault prepares restricted ledger claims before launch:

```solidity
ledger.setClaimRestricted(true);
ledger.setClaimOperator(address(adapter), true);
```

The adapter claims with `settle(bucketIds, [vault])` then
`withdrawFor(vault, [quote])`, always paying the vault. It never uses
`collectFeesFor`, which the verified implementation restricts to protocol sinks.
Pending revenue includes both bucket claims and already settled ledger balances,
preventing a settlement from hiding unclaimed strategy revenue during issuance.
The adapter rejects a creator bucket with community takeover enabled. Metadata
administrator is zero.

## WETH funding

The ordinary Bankr SDK selects native ETH for a WETH first buy. The verified
`LaunchPool.devBuy` contract also accepts `devBuyAmountIn > 0` through
`safeTransferFrom`, with no WETH exclusion. Fusion uses this direct contract
path: the creator funds `quoteBudget` in WETH, the adapter grants an exact WETH
allowance to Bankr, and native `launch` receives zero `msg.value`. The allowance
is cleared and any unspent quote is refunded to the Fusion factory. Fusion does
not unwrap WETH or accept extra native ETH for this adapter.

## Read-only creation planner

Compile the project, then run:

```bash
npm run compile
BASE_RPC_URL="$YOUR_BASE_RPC_URL" node ../scripts/contracts/plan-bankr.cjs bankr-input.json --out bankr-plan.json
```

The command never signs, broadcasts, deploys a token, or registers a native pad.
`--out` refuses to overwrite an existing file. Omit it to write JSON to stdout.
Exit code 2 means the report contains blockers; exit code 1 is an input/RPC error.

Input structure:

```json
{
  "factory": "YOUR_DEPLOYED_FUSION_BANKR_FACTORY",
  "creator": "YOUR_CREATOR_ADDRESS",
  "launch": {
    "name": "Fusion Basket",
    "symbol": "FUSION",
    "metadataURI": "ipfs://YOUR_METADATA",
    "salt": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "seedShares": "600000000000000000000000000",
    "minCreatorShares": "100000000000000000000000000",
    "quoteBudget": "0"
  },
  "bankr": {
    "poolShares": "500000000000000000000000000",
    "expectedStartTick": 0,
    "curveId": "0",
    "buyFeePips": "10000",
    "sellFeePips": "10000",
    "holdersBps": "2000",
    "autoLpBps": "1000",
    "devBuyMinOut": "0"
  }
}
```

The addresses, metadata, quantities, and **start tick** in this example must be
replaced for the intended market. It illustrates a 1-billion-share cap, read
from the deployed system. Tick zero is a placeholder, not a recommended launch
price. The helper reports native `startTickBounds`; the tick must be aligned to
200 and inside that range. Choose the desired launch valuation with Bankr's
SDK/pricing tools and verify it against native bounds. The helper never guesses
the intended valuation.

Amounts are raw integer units. `maxSupply` is read from the deployed Fusion
factory; an optional mismatching input is reported as a blocker. If buy/sell fees
are omitted, each uses the effective native pad steady-fee default. Optional
holder/LP slices default to zero. The built-in `curveId` defaults to zero
(`runner_v1`), still subject to native allowlists. Deadline defaults to the read
block timestamp plus 1800 seconds; set an explicit deadline when obtaining a
signed authorization.

The planner performs these authoritative steps at one block:

1. Reads `FusionFactory.predictVault(creator, salt)` and all adapter/native
   bindings. The native launcher is the adapter, not the creator EOA.
2. Reads native pause/gate state, registry identity/signature requirements,
   effective pad/global ranges, allocation flags/caps, quote admission/pricing,
   compound amounts, operator shares, and start-tick bounds.
3. Calls the deployed adapter's `buildParams`, which derives the native salt as
   `keccak256(abi.encode(vault, config.salt))`. This prevents different creators
   with the same public salt from colliding in Bankr's escrow CREATE2 namespace.
4. Computes the pad-payee pin with the official ABI:
   `keccak256(abi.encode(PadTerms))`, exactly as SDK `padTermsHash` does.
5. Calls `settings.resolve(adapter, 0, params)` for the authoritative resolved
   term hash and calls native `computeTokenAddress(adapter, nativeSalt, params)`
   for the token prediction. It does not reproduce token initcode or CREATE2
   calculations independently.
6. Rebuilds and re-resolves the fully pinned call, then reports the exact
   `fusionConfig`, `bankrConfig`, native parameters, predicted escrow/token,
   terms, and any blockers. The ABI JSON is an unmodified selected subset of
   the published SDK ABI.

`readyForSubmission` remains false because the helper has not simulated the full
Fusion creation with the creator's basket, balances, approvals and minimums.
Resolved pins do not mean a launch occurred or that a transaction will succeed.
If native resolution fails, the report retains canonical parameters and explicit
unresolved pins. Correct the reported native settings or input and rerun.

### Signed pads, pricing attestations and gates

Native factory deployment starts gated: only Bankr pad 0 can launch while
`launchGated` remains true. A separately registered open Fusion pad works only
when the native gate permits it. Pad 0 always requires Bankr authorization, and
SDK 1.0.0 does not obtain that signature for a third party. A custom pad with a
nonzero signer likewise requires its signer. Registration is a separate paid
transaction; the helper only reads the current `registrationBondWei` and never
performs registration.

For a signed pad, supply `bankr.authorization` with `nonce`, `deadline`, and
`signature`. The report supplies the contract-computed `nativeTermsHashForAuthorization`
and, when the authorization deadline is nonzero, the registry's
`authorizationDigest`. Obtain a signature through the pad's authorized process.
Changing any signed launch field, including launch deadline or derived salt,
requires the appropriate new authorization. Presence of a signature is not
proof of validity; the final full creation simulation validates it.

For a listed SIGNED-price quote, provide `bankr.priceAttestation` with
`priceUsdE18`, `observedAt`, `expiresAt`, and `signature` from the native pricing
authority. The helper cannot create this attestation. Listed Chainlink quotes
use native feed/sequencer freshness rules. Unlisted quotes are possible only
when native owner/pad flags permit them; their launcher selects pricing without
the listed-quote USD FDV guard.

## Execution limits and validation

Local adapter tests verify exact ABI selectors, the zero-duration allocation,
contract vesting-recipient flag, fee restrictions, exact quote budget/refund,
WETH ERC20 funding, optional native dividends/LP bounds, pending-fee accounting,
and refusal of takeover, malformed pools, insufficient creator inventory and
taxed quote transfers. Mocks do not establish current Base access or native
launch simulation. No production launch has been broadcast by this work.

Native launch pools support both exact-input and exact-output v4 swaps in the
verified Hook source. The Bankr IndexHook's separate exact-input-only rule does
not apply to these launch pools. Treasury accumulation/retirement still require
Fusion's configured mature price guard. A fresh native share pool alone does not
supply the old V2 cumulative TWAP; guard failure leaves primary in-kind operations
available and fails treasury execution closed.


## Pinned-fork acceptance

From the repository root, point `LOCAL_BASE_RPC_URL` at a fresh loopback Anvil on the pin in `contracts/config/base-fork.json`. Keep the fork clock close to that block so native quote feed freshness checks evaluate the intended history. Run these commands on the disposable fork. Use the launchpad ID printed by the first command and a fresh receipt path.

```bash
node scripts/contracts/register-bankr-fork-pad.cjs
node scripts/contracts/deploy-local.cjs --venue bankr --typed-routes \
  --launchpad-id "$BANKR_PAD_ID" --max-supply 1000000000000000000000000000 \
  --manifest "$BANKR_TEST_MANIFEST"
BANKR_TEST_MANIFEST="$BANKR_TEST_MANIFEST" BANKR_TEST_FORK_PORT="$QA_PORT" \
  npm --prefix contracts test -- test/bankr-native-fork.js
```

The test funds two development wallets with fork USDC, runs the native planner, creates through the typed factory, checks backing and custody, then buys the new shares through the verified pool. It checks the transaction receipts and restores the snapshot. The ordinary contract suite separately exercises the adapter against native mocks, including optional launch buys and fee collection.
