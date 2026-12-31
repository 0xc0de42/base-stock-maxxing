# Customer demo on Netlify with AWS staging

Proposed architecture for the [Tokyo compute-optimized migration](../architecture/AWS-LIGHTSAIL.md#proposed-migration-to-compute-optimized-lightsail).
Keep one indexed backend and fork on Lightsail. The staging frontend moves to
Next.js behind Caddy on that host. Netlify serves a separately published customer
frontend. Vercel is reserved for disposable fixture previews. These are proposed
roles. No provider, DNS or workflow changes ship with this document.

| Source | Destination | Data and permissions |
| --- | --- | --- |
| Validated `master` release | Lightsail staging, proposed `stg.jitterlabs.xyz` | Only the staging coordinator can deploy AWS and run the release batch |
| Push to protected `netlify/demo` | Stable customer URL, proposed `demo.jitterlabs.xyz` | Approved demo identity, restricted wallet and test funds |
| Other trusted `netlify/**` pushes | Isolated Netlify candidates | Fixture data unless explicitly authorized for rehearsal |
| Disposable `preview/**` PR | Vercel fixture preview | No live service identity |
| Local demo | Loopback | Independent seeded fork and screen-sharing fallback |

## Handoff recorded on 31 December 2026

- [Manual cutover](https://github.com/investifi/base-stock-maxxing/actions/runs/52910703518) committed the indexed backend at `c66b1a7`. [Release attempt 3](https://github.com/investifi/base-stock-maxxing/actions/runs/52900452096/attempts/3) passed AWS preflight but failed the Preview upload. The stable alias returned HTTP 402 DEPLOYMENT_DISABLED. A direct upload confirmed the team block.
- The separate seed attempt verified the deployment and stopped at `funded` when the app configuration returned HTTP 402. Its manifest reported zero verified launches and 113 missing. Preserve the journal and verify actual chain state before resuming.
- Both RPCs use chain ID 31337. Local wallets use `http://127.0.0.1:8546` and staging uses `https://rpc-stg.jitterlabs.xyz`. Their fork state differs. The [staging API](https://api-stg.jitterlabs.xyz/api/v1/health) requires an authorized Preview identity. An anonymous 401 is expected.

## Staging and seed recovery

Complete the host handoff with the existing release before changing frontend
ownership. Keep the API and restricted wallet origins stable. Build Next.js in
GitHub Actions and run the validated image in Compose. Verify memory headroom,
API latency and index lag with the populated fork and both frontends active.
Keep Caddy in maintenance mode until local checks pass.

Replace Vercel-specific assumptions in the [release policy](../../scripts/deploy/staging-policy.mts),
[coordinator](../../scripts/deploy/staging-release.mts) and [batch endpoint](../../scripts/demo/batch/endpoints.ts)
with the approved AWS staging origin and release identity. Check the exact SHA,
image, runtime manifest, generation and fork pin before writes. The staging
batch uses the AWS frontend for configuration, artwork and simulations. Neither
a demo publication nor server boot may launch it.

Under the deployment lease, reconcile the original funded journal against
canonical receipts, balances and indexed launches. Resume only a matching
journal with one writer. If master advanced, reconcile the old batch before
authorizing a new one. Verify launch counts, indexed visibility and absence
of duplicate funding. Keep the manual fork reset boundary.

## Customer publication

- Use GitHub Actions as the only publisher. Filter pushes to `netlify/**`,
  exclude deletions, and disable duplicate provider Git builds. Neither a PR,
  a tag nor a master push publishes a demo. Restrict production credentials
  and stable promotion to the protected `netlify/demo` ref. Keep AWS deployment
  credentials out of all demo jobs.
- Before making the organization repository private, verify environment
  protections and prove a [CLI deployment](https://docs.netlify.com/deploy/create-deploys/)
  without linking the repository. Confirm [plan eligibility](https://www.netlify.com/pricing/)
  and measure publication, bandwidth and function usage against the Free cap.
  Do not assume private organization Git integration is included.
- Build a candidate from the exact validated SHA with Node 22, locked root
  and frontend dependencies, shared packages and the OpenNext adapter.
  Verify the site ID, immutable deploy ID and source revision. Confirm DNS
  ownership and TLS before adopting either proposed hostname.
- Separate staging and demo credentials in the [frontend service](../../frontend/src/fusion/catalog/service.ts)
  and [API verifier](../../backend/src/http/auth.ts). Prove issuance, expiry,
  rotation and revocation of a server-only demo identity. Preserve the existing
  Vercel checks during transition. Reject missing, expired, revoked, wrong-site
  and wrong-environment credentials. Never put secrets in browser bundles.
- Bind public and recovery links, identity URLs and wallet origin checks to
  reviewed origins. Reject redirects and unexpected origins. Keep port 8545
  private and preserve restricted RPC methods. Test authenticated health,
  configuration, inventory, wallet reads and order review.
- Smoke-test the candidate, then publish the same verified deploy to the stable
  URL only if still current and compatible with AWS. Repeat checks there.
  Keep the live demo authorized independently across staging releases.
  Check compatibility after each AWS release and pause writes on a fork or
  contract mismatch. Avoid disruptive staging changes during demonstrations.

## Customer acceptance

Test fresh desktop and mobile sessions, direct launch and portfolio URLs,
images, streaming, cold starts and long reviews against provider limits.
Verify disconnected browsing, wrong network, rejection, simulation, launch,
buy and redemption with test funds. Check stock and Clanker freshness.
Confirm the wallet is on the intended fork even when both chains report 31337.
On failure withhold the URL, revoke failed candidate access and use the local
demo. Preserve the fork and journals.

## Optional developer access after cutover

- [ ] Add a dedicated hybrid command which starts only Next.js on loopback. Require an explicit staging profile, strict origin allowlist and a short-lived, revocable developer identity on the server. Design this separately from Preview OIDC. Keep developer credentials separate from hosted deployment credentials. Reject developer tokens on public deployment routes. Never place credentials in browser variables or expose port 8545.
- [ ] Start with read-only access. Verify the remote manifest, instance, pin and generation before displaying wallet actions. Clear cached local state on profile changes. Test expired credentials, wrong origins, a local wallet with the same chain ID and an interrupted connection. Require normal wallet confirmation and final simulation before enabling writes.
- [ ] Document configuration and revocation. Verify stopping the hybrid frontend ends access. This mode supports developer review without publishing a customer build. The existing staging batch still requires the approved alias.
