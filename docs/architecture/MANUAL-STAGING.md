# Manual staging deployment

## Current runtime

On 21 December 2026, the split runtime was built and installed directly on
`fusion-staging-tokyo` in AWS account `982030430321`, region `ap-northeast-1`.
No GitHub Actions workflow was triggered for this deployment.

- Host: `52.194.117.1`, Ubuntu, Linux amd64.
- Source: `feat/split-dev-stage`, commit
  `d1adc1a6e81009ab56e4e700654dd9c7095dcd41`.
- Image: `fusion-staging:d1adc1a`, image ID
  `sha256:c92fd903c4b99f588f839cb98a6af53dc3c1d198ae0b2f85406f8fb71f792f1a`.
- Release directory: `/opt/base-stock/releases/d1adc1a`.
- Current release pointer: `/opt/base-stock/current`.
- Compose project: `fusion-lightsail`.
- Services: Anvil, backend, gateway and, at the time, two Cloudflare Quick
  Tunnel connectors (since retired in the repository; see Reachability); no
  frontend container.
- Selectors: `ENV=STAGING`, `APP_ENV=stage`.
- Configuration: `/opt/base-stock/env/stage/{compose,anvil,backend,gateway}.env`.
- Persistent volumes: `fusion-lightsail_chain`, `fusion-lightsail_catalog`,
  `fusion-lightsail_cache`.

This was a fresh fork on an empty host, not a migration of an existing runtime.
Local chain ID is `31337`; the upstream Base pin is block `73277761`, hash
`0xee366d4121534ee690796c7b3e4cb3a0606b98621d8f2f1b51dd6f786b50350a`.
Bootstrap completed, including contract deployment and test-account funding.
Do not repeat fresh initialization or delete these volumes during a release.

## Reachability

The manual deployment had no published host ports. Both gateway listeners are
private to the shared Anvil network namespace; two Cloudflare Quick Tunnel
containers in that namespace provided temporary `trycloudflare.com` HTTPS
addresses for port 8080 (Vercel OIDC) and port 8546 (restricted wallet RPC).

The repository replaces the Quick Tunnels with fixed origins. Caddy runs in the
same namespace, defined in `deploy/compose.ingress.yaml` and `deploy/Caddyfile`,
and the anvil service publishes TCP 80/443 for it:

- Service: `https://api-stg.jitterlabs.xyz` forwards to port 8080.
- Wallet: `https://rpc-stg.jitterlabs.xyz` forwards to port 8546.

Until the [one-time cutover](#cutover-to-the-fixed-origins) has run, the live
host keeps the tunnel topology and automated releases stop at preflight:
Caddy is missing, the connectors are unreviewed containers and the host
bindings do not match the fixed origins. No host state changes before that
check. [LIGHTSAIL-DEPLOYMENT.md](LIGHTSAIL-DEPLOYMENT.md#fixed-https-ingress)
describes the fixed-ingress checks.

The existing frontend alias is `https://fusion-stg.vercel.app` in Vercel project
`fusion` (`prj_6tdL8I7iKYXqXnfEOxu42k1k0SWp`). It now points to deployment
`dpl_6PzUCUeCWuJXfa8qDzx7KSVwkgCN`, rebuilt from the previous staged deployment
`dpl_Cmswy2db7NKZVinhTXTpEaqFHCTt` with the new endpoint bindings. Both build
and runtime selectors are `ENV=STAGING`, `APP_ENV=stage`. The gateway explicitly
allows the candidate deployment ID. Its configuration and health endpoints and
read-only RPC were checked before moving the alias. The alias was then checked
in a browser. No UI components were changed.

The frontend bindings are recorded on the host in
`/opt/base-stock/env/stage/frontend.env`; deployment identity is recorded in
`/opt/base-stock/current/frontend.json`.

Cloudflare access was restored and the account's `jitterlabs.xyz` zone was
inspected. At the time of the manual deployment no custom DNS records or named
account tunnels existed. Bare-IP HTTP is rejected by the staging configuration
contract.

## Cutover to the fixed origins

The cutover is a supervised, one-time operator procedure. It changes the
firewall, DNS, a GitHub secret and the host env files by hand. Then the
[manual Anvil restart](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart) workflow
swaps the tunnels for Caddy. Perform the steps in this order:

1. Merge the fixed-ingress change to `master`. Master releases fail preflight
   until step 6 completes, without touching the host.
2. Open TCP 80 and 443 to `0.0.0.0/0` and confirm that the instance has its
   attached static IPv4. If Terraform manages the instance, apply only a reviewed
   saved plan (see `infra/aws/lightsail/README.md`). Its
   `aws_lightsail_instance_public_ports` resource replaces the whole firewall,
   so the plan must keep every SSH source the operator relies on, including
   the `lightsail-connect` browser alias.
3. In the Cloudflare zone `jitterlabs.xyz`, create A records
   `api-stg.jitterlabs.xyz` and `rpc-stg.jitterlabs.xyz` that point to the static
   IP. Set them to DNS-only, not proxied. Wait until `dig +short` returns the
   static IP for both names. Caddy requests Let's Encrypt certificates with
   HTTP-01 on first start, so a missing or proxied record fails issuance and
   counts against the rate limit.
4. Set the repository secret `STAGING_BASE_FORK_UPSTREAM_RPC_URL` to the Alchemy
   Base mainnet URL `https://base-mainnet.g.alchemy.com/v2/<key>`. Never write
   the key into the repository, an issue or a log.
5. On the host, over operator SSH, edit only these keys and keep both files at
   mode 0600:
   - `/opt/base-stock/env/stage/compose.env`:
     `STAGING_API_HOST=api-stg.jitterlabs.xyz` and
     `STAGING_RPC_HOST=rpc-stg.jitterlabs.xyz`.
   - `/opt/base-stock/env/stage/frontend.env`:
     `BACKEND_URL=https://api-stg.jitterlabs.xyz` and
     `WALLET_RPC_URL=https://rpc-stg.jitterlabs.xyz`.

   Leave the tunnel containers running, because they still serve the current
   frontend. Confirm that `/opt/base-stock/deployment.active` is absent. Free
   disk space must cover the chain and cache volumes times 1.2, plus 1 GiB.
6. In Actions, dispatch **Restart staging Anvil** on `master` with reason
   `upstream`. The plan line reports `changes.anvilEnv: true` and
   `retiredTunnels: 2`. The restart backs up the fork, installs `anvil.env`,
   removes the tunnel connectors and starts Anvil, backend, gateway and Caddy.
   HTTPS verification retries for up to 10 minutes while Caddy obtains the
   certificates.
7. Re-run all jobs of the latest `master` Validate run. Its release rebuilds the
   frontend with the fixed origins, moves `fusion-stg.vercel.app` and appends that
   commit's demo batch.
8. In each test wallet, change the staging network's RPC URL to
   `https://rpc-stg.jitterlabs.xyz` (chain ID 31337). A wallet that used the
   retired tunnel can hold a pending approval at nonce 2 that never reached the
   fork. Compare the wallet's pending nonce with `eth_getTransactionCount` for its
   address at `latest` on the wallet origin. Clear the wallet's stale activity and
   nonce data, for example with MetaMask's *Clear activity tab data*, so the next
   transaction uses the fork's nonce.
9. Smoke test one mint through `fusion-stg.vercel.app` with a test wallet. The
   approval, the creation and their receipts must succeed.

If the restart fails after its `starting` phase, it keeps the lease and
releases stay blocked. Inspect `docker ps`, the restart directory's `phase` file
and `/opt/base-stock/backups/anvil-<run>-<attempt>/`. That directory holds
`chain.tar`, `cache.tar`, the previous `anvil.env` and `SHA256SUMS`. Restore if
needed, then remove `/opt/base-stock/deployment.active` and dispatch the restart
again. An earlier failure restores the original containers by itself.

## Demo batches

A committed master release appends one demo batch to this fork if contracts or
demo code changed since the last completed batch, as described in [LIGHTSAIL-DEPLOYMENT.md](LIGHTSAIL-DEPLOYMENT.md#demo-batch-per-release).
The batch step's log carries the `staging-populate` summary. Each batch's journal and
manifest stay on the chain volume:

```sh
chain="$(sudo docker volume inspect --format '{{.Mountpoint}}' fusion-lightsail_chain)"
sudo ls "$chain/batches"
sudo cat "$chain/batches/<full-sha>/manifest.json"
```

The batch reads `/api/config`, `/api/rpc` and the artwork from the stable
alias without following redirects, so the alias must be public. Vercel
Authentication (`ssoProtection`) on project `fusion` was turned off on
23 December 2026 for that reason and so anyone can open the staging showcase;
it had been `all_except_custom_domains`, which covered `fusion-stg.vercel.app`.
If protection is turned back on, the alias answers with a redirect to the Vercel
login, the originals step stops with `BATCH_ORIGINALS_FAILED` and `populate.log`
names `APP_CONFIG_REDIRECTED` (deployment protection). Other network failures
name their cause code, such as `ECONNREFUSED`, never the request URL. The CI
staging smoke still sends the existing automation bypass and passes either way.

`npm run demo:preset -- batches [<sha> <sha>]` lists or compares manifests on a
local preset's chain volume. Staging has no checkout to run it from, so read
the files above or copy them to a local volume for comparison.

## Verification

The image build passed, including contract compilation and frontend build/type
validation. Backend and shared-contract typechecks, 10 split integration tests,
and 11 fork-startup tests passed locally.

On the AWS host, Anvil and backend passed their health checks. Runtime metadata
returned HTTP 200. The service gateway returned 401 without authentication;
wallet RPC returned chain ID `31337` and rejected `anvil_setBalance` with
`GATEWAY_REJECTED`.

After connecting HTTPS ingress, the frontend's `/api/config` returned
`configured: true`, `/api/v1/health` returned `status: ok`, and its read-only RPC
proxy returned chain ID `31337`. Desktop and mobile browser checks of
`fusion-stg.vercel.app` loaded the Fusion shell without startup errors, JavaScript
exceptions or failed application requests. The registry is empty because this
fresh fork has no community markets yet. Browser wallet signing and trading were
not exercised.

A graceful stop, fork resume, and bootstrap verification preserved the fork pin,
contracts, routes, accounts and funding checkpoint. Anvil, backend and gateway
were started again and backend readiness passed. Temporary operator SSH firewall
rules and local short-lived SSH credentials were removed after verification;
the host retains only the Lightsail browser-connect SSH rule.

After the cutover, use the base, stage and ingress Compose files together when
inspecting this runtime:

```sh
cd /opt/base-stock/current/deploy
sudo env ENV=STAGING APP_ENV=stage docker compose \
  -p fusion-lightsail \
  --env-file /opt/base-stock/env/stage/compose.env \
  -f compose.yaml -f compose.stage.yaml -f compose.ingress.yaml ps
```

The `demo:split` launcher on this source branch is hardcoded to local dev.
Do not use it to operate this host. SSH uses short-lived Lightsail credentials
and a temporary single-IP firewall rule during operator work; SSM is not
configured. Obtain fresh access for subsequent operations.
