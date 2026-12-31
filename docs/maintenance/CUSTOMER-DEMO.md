# Customer demo on Netlify and AWS

31 December 2026 · Proposed staging rollout · Base fork 31337

## Hosting decision

Pilot **Netlify Free** for the Next.js frontend. Keep the API, wallet RPC, Anvil, PostgreSQL, Ponder and reader on the existing Tokyo Lightsail instance. This avoids adding frontend compute to the [CPU-constrained host](STAGING-CPU.md). No provider account, deployment or DNS change is part of this planning PR.

Netlify [permits commercial projects](https://www.netlify.com/platform/) and [supports Next.js server routes through OpenNext](https://docs.netlify.com/build/frameworks/framework-setup-guides/nextjs/overview/). Its [Free plan](https://docs.netlify.com/manage/billing/billing-for-credit-based-plans/credit-based-pricing-plans/) has a hard cap of 300 credits per month. Confirm the actual demo fits before sharing a URL. Keep the seeded local demo available for screen sharing if hosting pauses.

| Profile | Frontend | API and wallet | Intended use |
| --- | --- | --- | --- |
| Local | Existing local demo | Local services | Local development and fallback demo |
| Hybrid | Loopback Next.js | AWS staging | Developer testing with remote data |
| Staging | Netlify Next.js | AWS staging | Customer demo with test funds |

## Current state

- [Manual cutover](https://github.com/investifi/base-stock-maxxing/actions/runs/52910703518) committed the indexed backend at `c66b1a7`. [Release attempt 3](https://github.com/investifi/base-stock-maxxing/actions/runs/52900452096/attempts/3) passed AWS preflight but failed the Preview upload. The stable alias returned HTTP 402 DEPLOYMENT_DISABLED. A direct upload confirmed the team block.
- The separate seed attempt verified the deployment and stopped at `funded` when the app configuration returned HTTP 402. Its manifest reported zero verified launches and 113 missing. Preserve the journal and verify actual chain state before resuming.
- Both RPCs use chain ID 31337. Local wallets use `http://127.0.0.1:8546` and staging uses `https://rpc-stg.jitterlabs.xyz`. Their fork state differs. The [staging API](https://api-stg.jitterlabs.xyz/api/v1/health) requires an authorized Preview identity. An anonymous 401 is expected.

## 1. Prove the Netlify deployment and AWS integration

- [ ] Confirm the organization owner and create a Free site with automatic publication disabled. Record its assigned HTTPS origin. Use `fusion-stg.netlify.app` only if assigned. Prefer `demo.jitterlabs.xyz` after DNS ownership and TLS verification. The separate `fusion.web.app` address requires a [Firebase Hosting site](https://firebase.google.com/docs/hosting/multisites).
- [ ] Build an unpublished candidate from the validated commit in GitHub Actions. Pin Node 22, install locked root and frontend dependencies, build the frontend with access to shared packages and verify the OpenNext output includes server functions. Test direct loads of launch and portfolio routes, image assets, API routes, streaming, cold starts and long-running review requests against provider limits.
- [ ] Use staging settings `ENV=STAGING`, `APP_ENV=stage`, `BACKEND_URL=https://api-stg.jitterlabs.xyz`, `WALLET_RPC_URL=https://rpc-stg.jitterlabs.xyz` and `EXPECTED_CHAIN_ID=31337`. Derive public and recovery origins from the approved deployment configuration. Keep port 8545 private.
- [ ] Separate credential acquisition in the [frontend service](../../frontend/src/fusion/catalog/service.ts) from [API verification](../../backend/src/http/auth.ts). Define distinct hosted identities for Netlify and Vercel. Select a verified workload identity or a short-lived server credential scoped to the staging deployment. Prove issuance, expiry, rotation and revocation on the Free plan before proceeding. Fail closed on missing configuration. Preserve Vercel OIDC checks for existing deployments.
- [ ] Keep secrets out of the browser, logs, static bundles and untrusted PR builds. Verify unauthenticated requests return 401 and expired, wrong-site, wrong-environment and revoked credentials fail. Test authenticated configuration, health, inventory, wallet reads and order review. Preserve the RPC method and origin restrictions.
- [ ] Measure credits for a deploy, an idle open tab and a representative customer session including polling, functions and bandwidth. Forecast monthly usage with headroom for retries. Pause rollout if the budget, authentication or runtime checks fail. Seek owner approval before spending or changing public DNS.

## 2. Enable local frontend development against staging

- [ ] Add a dedicated hybrid command which starts only Next.js on loopback. Require an explicit staging profile, strict origin allowlist and a short-lived, revocable developer identity on the server. Design this separately from Preview OIDC. Keep developer credentials separate from hosted deployment credentials. Reject developer tokens on public deployment routes. Never place credentials in browser variables or expose port 8545.
- [ ] Start with read-only access. Verify the remote manifest, instance, pin and generation before displaying wallet actions. Clear cached local state on profile changes. Test expired credentials, wrong origins, a local wallet with the same chain ID and an interrupted connection. Require normal wallet confirmation and final simulation before enabling writes.
- [ ] Document configuration and revocation. Verify stopping the hybrid frontend ends access. This mode supports developer review while the hosted alias is unavailable. The existing staging batch still requires the approved alias.

## 3. Switch staging and resume the seed

- [ ] Keep GitHub Actions as the single publisher. Add a Netlify candidate job alongside the existing [Vercel workflow](../../.github/workflows/deploy-vercel.yml) and select one provider per release. Pass a verified site ID, immutable deploy ID, URL and source SHA to the [AWS coordinator](../../.github/workflows/deploy-lightsail.yml). Preserve the [release gate](CI-OPTIMIZATION.md), host lease, supersession check and manual Anvil restart boundary.
- [ ] Replace the fixed alias in the [release policy](../../scripts/deploy/staging-policy.mts) and [batch endpoint](../../scripts/demo/batch/endpoints.ts) with one reviewed staging origin. Update frontend validation, smoke checks, recovery links, tests and architecture documentation together. Reject mismatches, redirects and arbitrary origins before writes.
- [ ] Verify image, candidate SHA, pin, generation, manifests and wallet configuration. Authorize the candidate for handover, run authenticated smoke checks, publish that same deploy, repeat checks on the stable origin and retire the previous authorization. Rehearse a failed promotion and [recovery](../architecture/LIGHTSAIL-DEPLOYMENT.md) on a fixture first.
- [ ] Record the last working deploy and matching API authorization. On failure restore them together and verify the alias. For the first cutover the disabled Vercel alias cannot serve as rollback. Withdraw failed access, preserve the actual fork and journals, and use the local demo until recovery.
- [ ] Use one journal-aware writer. Verify the original SHA, fork identity, funding and receipts under the deployment lock. Allow the normal release batch to resume the matching journal. If master advanced, reconcile the old journal before scheduling a new batch. Never run manual and workflow writers together. Confirm completion, launch counts, canonical receipts, indexed visibility and no duplicate funding.
- [ ] Test desktop and mobile with a fresh session, wrong network, wallet rejection and disconnected browsing. Verify stock and Clanker availability against fresh evidence, launch, buy and redeem using test funds only. Check response times and index lag against the [CPU audit](STAGING-CPU.md). Publish the URL only after these checks pass.
