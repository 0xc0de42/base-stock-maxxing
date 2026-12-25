# Populated fork demo

Fills a disposable Base fork with portfolios and trades. Follow the
[fork setup](../DEVELOPMENT.md#local-base-fork) first, and never point it at a
fork you intend to keep.

`demo:populate` uses the same `IndexClient` create and deposit flows as the
application. It needs a deployment with `issuanceModel: "deposit"`. No published
metadata is needed: identities use inline JSON with their real names and symbols.
Without `--run` the command only prints the planned sequence. By default it plans
96 historical launches over three simulated years, rotating five pinned Clanker
constituents across six weighting profiles. These dates are simulated fork history.

```bash
FRONTEND_URL=http://127.0.0.1:3000 RPC_URL=http://127.0.0.1:8545 \
  npm --prefix frontend run demo:populate -- --run --history 96 --live-count 2 \
  --state /absolute/path/index-demo-journal
```

This finite run creates 96 historical and two live portfolios (live slots start
at least 60 seconds apart). Creation caps are 10 USDC each; later trader deposits
have 1–5 USDC caps. The 98-slot ceilings are 980 USDC for account 2 and 291 USDC
for account 3, plus ETH gas. Actual spending is lower because exact-output funding
refunds unused USDC. Fund these local wallets before running. Keep them exclusive
to the scenario. The script verifies the pinned fork, application block hash,
constituent routes, receipt identity, wallet spending, shares and collateral.

Keep the journal with the fork state. Completed slots are checked and skipped on
rerun. Confirmed transaction hashes from interrupted slots are recovered before
proceeding; an interruption without a recorded hash stops for inspection rather
than risking a duplicate. Do not delete such a reservation without checking the
wallet transaction and factory event history. Back up the fork before population;
never revert a populated fork while retaining its completed journal. A `runner.lock`
prevents concurrent writers. After a forced kill the next run recovers it once the
kernel shows that its owner is gone. If it refuses instead, follow
[Stopping a run, and its locks](../architecture/FORK-RUNTIME.md#stopping-a-run-and-its-locks).
