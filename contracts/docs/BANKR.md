# Legacy Bankr position compatibility

Native Fusion creation now supports Clanker only. Bankr-specific Solidity launch
contracts, deploy/plan helpers and creation artifacts have been retired.
`POST /api/bankr/prepare` returns `410 UNSUPPORTED_LAUNCH_VENUE`.

Bankr tokens and Stocks remain catalog sources. Existing configured Bankr Fusion
positions retain registry reads, verified routes, redemption and holder claims.
See [migration inventory](../../docs/architecture/clanker-only-launches.md).
