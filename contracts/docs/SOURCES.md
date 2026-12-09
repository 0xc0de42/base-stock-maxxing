# Source and dependency provenance

Research snapshot: 8 December 2026. Onchain configuration can change; planners pin current terms, addresses and a block snapshot before a launch is signed.

## Fusion baseline

Original supplied snapshot: `fusion-codebase-as-is-2026-12-08.zip`, SHA256 `3b2dce4d10a1e5c5b60fca05876553c2212947fa4515ec8ab5bf692b8ae385ba`. The treasury source and latest productionalization context establish fixed total supply, reserve custody, in-kind operations, revenue segregation and both treasury strategies. Historical documents describing a different model do not override the current source.

## Native launch sources

- [Clanker v5 contracts and semantics](https://clanker.gitbook.io/documentation/references/core-contracts/v5).
- [Clanker creator rewards and fees](https://github.com/clanker-devco/DOCS/blob/main/general/creator-rewards-and-fees.md).
- [Bankr Launch SDK overview](https://docs.bankr.bot/token-launching/launch-sdk/overview/).
- [Bankr launch configuration](https://docs.bankr.bot/token-launching/launch-sdk/configuration/).
- [Bankr fee waterfall](https://docs.bankr.bot/token-launching/launch-sdk/fees/).
- [Bankr chain addresses](https://docs.bankr.bot/token-launching/launch-sdk/chains/).
- [Bankr custom launchpad](https://docs.bankr.bot/token-launching/launch-sdk/your-own-launchpad/).

Each venue directory's `PROVENANCE.md` gives exact verified-source paths, matching status, source/package hashes and ABI correspondence. Interfaces are extracted subsets of the reviewed native ABI, not invented callback interfaces. The Bankr adapter targets the ordinary native launch suite, not Bankr IndexVault; native IndexVault would change Fusion's issuance and retirement model.

## Execution and EVM

- [Uniswap v4 PoolManager and core source](https://github.com/Uniswap/v4-core).
- [Uniswap v3 oracle consultation](https://github.com/Uniswap/v3-periphery/blob/main/contracts/libraries/OracleLibrary.sol).
- [Uniswap v3 Base deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments).
- [OP Ecotone execution changes, including EIP-1153 and MCOPY](https://specs.optimism.io/protocol/ecotone/overview.html).
- [Base Dencun/Ecotone support](https://www.base.org/blog/how-base-is-driving-down-fees-across-the-board-with-eip-4844).

Pinned runtime dependencies: OpenZeppelin Contracts 5.6.1 and Uniswap v4-core 1.0.2. Development versions and integrity hashes are in `package-lock.json`. Tests deploy the published real v4 PoolManager bytecode. The v3 factory/pool fixtures are upstream artifacts, with their own source receipt and license in `test/fixtures`. Local native launch doubles are plainly named `Mocks` and are not deployment dependencies.

These source checks and local test results are engineering verification. They are not a third-party audit, a proof of native launch affordability, or a successful Base fork/deployment receipt.
