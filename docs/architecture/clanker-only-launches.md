# Clanker-only native launches

Native Fusion creation supports Clanker only. This restriction is independent of
asset provenance and of the deposit-index issuance model. Bankr tokens and Stocks
remain catalog and basket candidates. Catalog membership never establishes an
executable funding/redemption route; existing route verification, transfer review,
wallet/network checks and final transaction simulation still apply.

## Retirement boundary

Removed the Bankr Fusion factory, launch adapter, native launch interface and
mocks from Solidity compilation, their creation artifacts and export entries,
launch-only contract tests, Bankr deployment example, planner/registration CLI,
server planner and browser launch protocol. The production artifact manifest now
exports eleven contracts, including both deposit-index contracts. Deployment
planning and local deployment reject Bankr before RPC/signing with
`UNSUPPORTED_LAUNCH_VENUE`. The former preparation endpoint returns HTTP 410 with
that code. Browser and common transaction backend preparation reject it too.

Legacy Bankr manifests remain importable and readable solely to preserve existing
position access. The `Venue` union therefore remains broader than the supported
creation venue. Legacy registry discovery, factory/vault validation, read ABIs,
Bankr route readers, holder/closed-epoch claims and shared redemption execution
remain. The reviewed Bankr hook remains in executor allowlists; removing it would
break independently verified Bankr constituent routes. No Bankr deployable
bytecode remains in production exports. Historical ABI fixtures used by route
and claim tests live under `tests/helpers/bankr-legacy/`; production route reads
use `venues/bankr-published.json` and explicit getter ABIs.

No on-chain contracts were changed or deployed. Historical archived fork tests
that create Bankr portfolios are no longer runnable against this creation suite.
Existing-position fork tests need already deployed positions, not a retired
creation helper.

## Configured deployment inventory (2026-12-11)

Inspected active `frontend/config/deployment.json`, example manifests, and the
absence of `contracts/deployments/`. The active file contains one Clanker native
manifest on chain 31337; no Bankr deployment or index deployment is configured
there. `BASE_RPC_URL` is unset in this process. The example Bankr manifest contained
only placeholder Fusion addresses and has been removed.

Read-only verification against the existing loopback node confirmed chain 31337,
factory `0xdd9806a6A669581F69D17812039DA1E834ee3491`, and deployed code at block
68001930 (`0xdc89b96fe4245e32a5b4b054550ebd2ec2a6cef17c19f5029848546869f248f3`).
There were zero `PortfolioLaunched` events for that factory from its configured
deployment block 68001377 through the checked block. This is an inventory of this
configured factory only, not proof that no other positions exist.

No configured Bankr Fusion factory was available to enumerate. Remote Base Bankr
Fusion deployments and their outstanding positions remain unverified (factory and
block unknown). Their read/redemption/claim support was deliberately retained;
absence of local configuration is not treated as zero outstanding positions.
The Bankr native protocol factory is an asset-route dependency, not a configured
Fusion deployment, and was not mistaken for one during the inventory.

## Component handoff

Claude Code must remove Bankr as a native launch choice while keeping Bankr and
Stocks source filters and basket selection. Existing Bankr market details,
redemption and holder rewards must remain accessible. The HTTP error above and
existing error state are available until component wiring is complete. Codex did
not change components or claim visual verification.
