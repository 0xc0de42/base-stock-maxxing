# Customer demo on AWS staging

The proposed [Tokyo host](../architecture/AWS-LIGHTSAIL.md#proposed-migration-to-compute-optimized-lightsail)
serves staging and customer demonstrations from one validated release.
Changes to staging affect the demo immediately. Pause disruptive releases,
resets and seed jobs during scheduled presentations.

| Entry point | Destination | Purpose |
| --- | --- | --- |
| Validated `master` release | Lightsail | Next.js, indexed API and test fork |
| `fusion.jitterlabs.xyz` | Caddy → Next.js | Browser UI and same-origin application routes |
| `rpc-stg.jitterlabs.xyz` | Caddy → restricted wallet listener | Test wallets on chain 31337 |
| Disposable `preview/**` PR | Vercel fixture preview | Visual review without staging credentials or live data |
| Local demo | Loopback | Independent seeded fork and screen-sharing fallback |

## Frontend and release boundary

At cutover, point the Cloudflare DNS-only A record for `fusion.jitterlabs.xyz` to the Lightsail static IPv4 address and use
Caddy for HTTPS. Bind the public app origin, recovery links, metadata URLs,
wallet origin checks and [batch endpoint](../../scripts/demo/batch/endpoints.ts)
to the same reviewed staging URL. Verify public and internal routing separately.
A rehearsal can resolve that hostname privately to the isolated host with
trusted test TLS. Preserve normal certificate and origin checks.

The release image contains the Node 22 Next.js build beside the backend and indexer.
Next.js is the seventh service in the
[release topology checks](../../scripts/deploy/staging-policy.mts), startup,
shutdown and restart verification. A [master release](../architecture/LIGHTSAIL-DEPLOYMENT.md#coordinated-release-sequence)
needs no Vercel access and leaves the running fork intact. Preview publication
stays independent. This is implemented and tested against a simulated host. The live
switch has not happened.

## Demo population and resets

| Event | Expected behavior |
| --- | --- |
| Explicit initial installation or manual reset | Bootstrap the new fork, then populate once after readiness checks |
| Each newly deployed `master` SHA | Append one demo batch to the running fork, even when only application code changed |
| Retry of the same deployment | Resume the matching journal or verify the completed batch without duplicate writes |
| Preview, skipped deployment, failed activation or reboot | Leave population untouched |

The [batch step](../architecture/LIGHTSAIL-DEPLOYMENT.md#demo-batch-per-release) runs for
every deployed SHA. Its bounded-history guard reports blocked population separately
from deployment success. Under the
release lease, it [pauses visitors' wallet submissions](../architecture/FORK-RUNTIME.md#pausing-public-submissions)
and runs the validated release's batch against the existing Anvil instance.
Visitors can browse and get quotes throughout. A transaction sent during a batch is
refused with a message to try again, so don't merge to `master` during a presentation.
At cutover, verify receipts and indexed visibility.
Test two consecutive deployments with identical seed inputs but different SHAs.
Verify that the fork identity and prior holdings survive. Only an explicit
operator action can reset the fork.

## Private API and public demo access

Have the browser call Next.js on its own origin. Only the Next.js server
calls Fusion on the private Compose API network. Keep the raw node, database
and API container ports unpublished. Inventory consumers of the existing
public API hostname before retiring its Caddy route. Move authenticated
probes to the private network or exercise them through the frontend.

A dedicated [service credential](../architecture/LIGHTSAIL-DEPLOYMENT.md#service-credential)
is mounted read-only into the two services. It is bound to the active release,
replaced on every deployment, restart and boot, and renewed daily. Fusion rejects
missing, expired, stale and wrong-environment credentials. Keep credentials out of
Terraform, launch data, browser variables, artifacts and logs.

Change the [stage schema](../../packages/fusion-read/src/serviceSettings.ts),
[private backend URL validation](../../packages/fusion-read/src/splitConfig.ts),
[service client](../../frontend/src/fusion/catalog/service.ts) and
[API verifier](../../backend/src/http/auth.ts) together.

The demo is public. Visitors can browse without a password, invitation or
wallet. The application shows a test-funds notice and requires wallet confirmation
and final simulation for transactions. Keep method and origin restrictions, bound public
RPC and upload traffic, and keep funding and administrative operations private.
Visitors use the [public prefunded demo accounts](../DEMO.md#accounts-and-public-test-keys).
Their keys are shared. Use test funds only and a separate development wallet.
Check funding on staging before sharing the demo. A faucet is out of scope.

## Prove reproducibility and readiness

- Exercise the [fresh installation](../architecture/AWS-LIGHTSAIL.md#fresh-staging-installation)
  twice on isolated empty volumes. Preserve the verified staging Base block
  and hash for both builds. Use the same reviewed inputs and compare
  expected assets, funding, contracts, launch counts, canonical receipts and
  indexed visibility within each run. Record differences in generated addresses,
  hashes and timestamps. The [batch runner](../../scripts/demo/bootstrap.ts)
  requires an already initialized fork. A new release batch cannot bootstrap
  an empty one. Interrupt and resume a batch with one writer and verify no
  duplicate funding or launches.
- Treat this as a new fork. Old holdings, pending transactions and journals
  do not carry over. Invalidate stale client state and verify the live deployment
  before wallet actions. Local and staging wallets can both report 31337.
- Test direct launch and portfolio links, images, disconnected browsing,
  wrong network, rejection, launch, buy and redemption with test funds on
  desktop and mobile. Repeat a transaction after an unattended clean reboot.
  Verify the same fork state and no automatic population.
- Measure empty, populated idle, active browsing and transaction workloads.
  Proposed targets are sustained CPU below 50% idle and 75% active, at least
  750 MB available RAM under representative load, no OOM or unexpected restarts
  and no sustained index backlog. Record API latency and peak memory during
  population and reboot.
- Back up the new matched fork, database, identities and journals after
  population and before destructive maintenance. Verify an isolated restore.
  A failed check keeps customer access closed for operator review.
