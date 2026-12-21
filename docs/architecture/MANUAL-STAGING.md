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
- Services: Anvil, backend, gateway and two Cloudflare tunnel connectors;
  no frontend container.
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

The services have no published host ports. Both gateway listeners are private
to the shared Anvil network namespace. Two Cloudflare Quick Tunnel containers
share that namespace and provide HTTPS ingress:

- Service: `https://boulevard-reprint-consultants-assured.trycloudflare.com`
  forwards to port 8080, which requires Vercel OIDC.
- Wallet: `https://cal-powerpoint-english-increases.trycloudflare.com`
  forwards to port 8546, which restricts RPC methods and checks wallet writes.

The connectors are defined in the host release's `deploy/compose.tunnels.yaml`,
using `cloudflare/cloudflared` pinned to digest
`sha256:1984c699f48667554b8249e4f4953bf3d217ec20a9f6974a3770fb79712087e4`.
No inbound HTTP or raw RPC firewall ports were opened.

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
inspected. No custom DNS records or named account tunnels were created.
Bare-IP HTTP is rejected by the current staging configuration contract.

Quick Tunnel addresses are temporary and change when a connector restarts.
After a restart, obtain its new URL from the connector logs, rebuild a candidate
frontend with updated build/runtime bindings, authorize its deployment ID at the
gateway, verify it, then move the alias. Do not claim this setup provides stable
ingress or automatic recovery. A named tunnel with stable DNS remains a follow-up.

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

Use the base and stage Compose files together when inspecting this runtime:

```sh
cd /opt/base-stock/current/deploy
sudo env ENV=STAGING APP_ENV=stage docker compose \
  -p fusion-lightsail \
  --env-file /opt/base-stock/env/stage/compose.env \
  -f compose.yaml -f compose.stage.yaml -f compose.tunnels.yaml ps
```

The `demo:split` launcher on this source branch is hardcoded to local dev.
Do not use it to operate this host. SSH uses short-lived Lightsail credentials
and a temporary single-IP firewall rule during operator work; SSM is not
configured. Obtain fresh access for subsequent operations.
