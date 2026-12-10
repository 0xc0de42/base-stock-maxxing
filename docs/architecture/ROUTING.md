# Basket routing

FusionExecutor executes committed, typed V3/V4 basket routes. V3 routes can use a
direct USDC pool or one intermediate WETH hop. Different basket assets can use
different route types. Discovery and quotes are tied to a chain block, and routes
must satisfy supported-pool, liquidity, exact-transfer and bounded-spend checks.

A valid collateral route does not establish a secondary market for a portfolio
share. Deposit-index Quick Buy issues shares through the vault; supported legacy
native trading paths are separate. Unsupported routes must remain unavailable
rather than being presented as executable quotes.

Current implementation: `frontend/src/fusion/live/basketRoutes.ts` and the typed
executor/vault contracts. [Historical implementation and acceptance](../archive/plans/ROUTING_IMPLEMENTATION_PLAN.md)
records the real-pool fixtures and limitations; it is not a current task list.
