# Bankr preparation source provenance

The native ABI subset in `bankr-native.json` is the exact selected JSON from `@bankr/launch-sdk@1.0.0` `dist/abis/generated.js`. The adjacent file records SDK commit `edd0f73d6075f82defa4964984e59d64d0da399f` and native contract commit `5bffed4ea0936473fb09c6fd027312762f5bf692`. The SDK MIT license is retained in `BANKR-SDK-LICENSE.txt`.

`fusion-bankr-abis.json` contains the compiled ABIs for the reviewed Fusion Bankr adapter and factory. The protocol tuple is checked against `contracts/contracts/bankr/FusionBankrAdapter.sol` by the focused frontend test. `venues/bankr-published.json` contains exact selected native factory, deployer, distributor and settings ABI entries, plus the production adapter's `buildParams` entry. These are not hand-invented transaction signatures.

`bankr-planner.cjs` is adapted from the packaged `contracts/scripts/plan-bankr.cjs`: filesystem/CLI entry points were removed, artifact imports are fixed, the report includes its block timestamp, and native default FDV placement was added from the official SDK's `dist/economics.js` and `dist/launch/planChecks.js`. It retains the native `payeesOf` tuple hash, `settings.resolve`, `computeTokenAddress`, vesting escrow prediction, `hashLaunchTerms`, authorization digest and allocation/quote/policy checks. The native adapter remains the launch caller. The helper never creates a wallet, signs, registers a pad, sends a transaction or claims successful creation.

Initial placement follows the SDK's 200-tick floor and curve scaling (`0:1`, `1:0.25`, `2:1`) from the effective native pad policy. The authoritative tick bounds come from `settings.startTickBounds`. Native resolution and the later full Fusion creation simulation remain necessary.

`provenance.json` contains reproducible SHA-256 values for these vendored inputs and modified planner, plus primary-source URLs. Recompute the relevant entries and rerun focused tests when any reviewed source changes.
