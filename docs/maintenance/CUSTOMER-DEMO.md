# Customer demo recovery and hosting plan

31 December 2026 · Fusion staging only · Base fork 31337

## Release decision

For a hosted customer demo, first ask the existing team owner to resolve Vercel's fair-use block and confirm a commercial plan, quota and cost. This keeps the existing authenticated Preview deployment path. A second free account cannot preserve the current project identity. Vercel restricts Hobby to personal or non-commercial use under its [terms](https://vercel.com/legal/terms). Do not open another account to evade the block. Require explicit owner approval for spending, provider accounts and public DNS changes.

Until hosting is ready, demonstrate the seeded local demo by screen share. Verify the local chain, loaded markets and wallet state first. Keep customer keys, real deposits and production networks out of the demo. For a shareable URL prefer an organization-controlled name such as `demo.jitterlabs.xyz` after ownership and TLS checks.

## Current state

- [Manual cutover](https://github.com/investifi/base-stock-maxxing/actions/runs/52910703518) committed the indexed backend at `c66b1a7`. [Release attempt 3](https://github.com/investifi/base-stock-maxxing/actions/runs/52900452096/attempts/3) passed AWS preflight but failed the Preview upload. The stable alias returned HTTP 402 DEPLOYMENT_DISABLED. A direct upload confirmed the team block.
- The separate seed attempt verified the deployment and stopped at `funded` when the app configuration returned HTTP 402. Its manifest reported zero verified launches and 113 missing. Preserve the journal and verify actual chain state before resuming.
- Both RPCs use chain ID 31337. Local wallets use `http://127.0.0.1:8546` and staging uses `https://rpc-stg.jitterlabs.xyz`. Their fork state differs. The [staging API](https://api-stg.jitterlabs.xyz/api/v1/health) requires an authorized Preview identity. An anonymous 401 is expected.

## 1. Restore the current path first

- [ ] Obtain provider confirmation that deployment and runtime access have resumed. Confirm the exact owner, project, Preview OIDC issuer, audience, deployment allowlist, quota and stable alias. Keep production separate. Verify the [CI gate](CI-OPTIMIZATION.md) and recheck master before selecting a release.
- [ ] Run the supported release flow using fresh preflight evidence. Check candidate SHA, image, fork pin, generation, manifests, wallet origin and API identity. Authorize the candidate alongside the previous deployment for handover. Test authenticated configuration, health, inventory and review. Confirm unsigned, expired and wrong-project requests fail.
- [ ] Promote only after smoke checks. Test the stable alias and narrow authorization to the verified deployment. On failure use the [release recovery procedure](../architecture/LIGHTSAIL-DEPLOYMENT.md) and keep the actual fork. A disabled previous alias cannot provide a working rollback. Keep the local demo available.
- [ ] Use one journal-aware writer. Verify the original SHA, fork identity, funding and receipts under the deployment lock. Allow the normal release batch to resume the matching journal. If master advanced, reconcile the old journal before scheduling a new batch. Never run manual and workflow writers together. Confirm completion, launch counts, canonical receipts, indexed visibility and no duplicate funding.
- [ ] Test desktop and mobile with a fresh session, wrong network, wallet rejection and disconnected browsing. Verify stock and Clanker availability against fresh evidence, launch, buy and redeem using test funds only. Check response times and index lag against the [CPU audit](STAGING-CPU.md). Publish the URL only after these checks pass.

## 2. Enable local frontend development against staging

- [ ] Add a dedicated hybrid command which starts only Next.js on loopback. Require an explicit staging profile, strict origin allowlist and a short-lived, revocable developer identity on the server. Design this separately from Preview OIDC. Keep existing Preview validation mandatory on the public path. Never place credentials in browser variables or expose port 8545.
- [ ] Start with read-only access. Verify the remote manifest, instance, pin and generation before displaying wallet actions. Clear cached local state on profile changes. Test expired credentials, wrong origins, a local wallet with the same chain ID and an interrupted connection. Require normal wallet confirmation and final simulation before enabling writes.
- [ ] Document configuration and revocation. Verify stopping the hybrid frontend ends access. This mode supports developer review while the hosted alias is unavailable. The existing staging batch still requires the approved alias.

## 3. Evaluate Firebase if the organization wants web.app

The [Firebase Hosting site ID](https://firebase.google.com/docs/hosting/multisites) determines the globally unique hostname. A 404 at `fusion.web.app` does not establish availability or ownership. Verify control of site ID `fusion` in the organization's Firebase project before promising that address. If unavailable, select another site ID or use a verified custom domain.

- [ ] Compare the cost and availability of a managed Next.js runtime with restoring Vercel. Static hosting alone cannot run the current authenticated server routes. [Firebase Hosting with Cloud Functions](https://firebase.google.com/docs/hosting/functions) requires the Blaze plan for the Node runtime. Confirm budget and access with the owner before provisioning. Avoid adding frontend load to the throttled Lightsail instance.
- [ ] Prototype on a separate test origin. Validate SSR, API routes, streaming, caching, timeouts and deployment rollback. Define trusted service identity and key rotation, restrict issuer, audience and revision, and test rejection of forged or stale requests. Keep the Vercel path intact until the alternative passes.
- [ ] Update the [release origin](../../scripts/deploy/staging-policy.mts), [batch endpoint](../../scripts/demo/batch/endpoints.ts), frontend origin checks, backend authentication, wallet rules, CI handoff, smoke checks and architecture documentation together. Preserve explicit allowlists. Exercise a failed promotion and recovery on a fixture.
- [ ] Compare both providers on authenticated user journeys, operating cost, quota alerts and time to restore. Record the decision and keep a verified rollback target before changing DNS.
