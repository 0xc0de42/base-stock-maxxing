# Staging operator checks

## Deployment history

The original manual install on 21 December 2026 ran
`feat/split-dev-stage@d1adc1a6e81009ab56e4e700654dd9c7095dcd41` on
`fusion-staging-tokyo` in Tokyo. It created and funded the 31337 fork
at Base block `73277761`, hash
`0xee366d4121534ee690796c7b3e4cb3a0606b98621d8f2f1b51dd6f786b50350a`.
These are historical facts. Determine the actual release, pin, checkpoint
and Preview ID from the host before maintenance. Never initialize over an
existing fork.

The indexed stack requires a [manual first cutover](INDEXER-CUTOVER.md).
The existing deployment remains in place during development. A populated,
pruned restore and rollback rehearsal on an isolated copy remain open.
Use disposable fixtures for synthetic tests. A test fixture cannot establish
the recovery of existing holdings or the continuity of operators' journals.
Never use the local `demo:split` or preset launcher on staging.

## Reachability

The indexed deployment uses these bindings in
`/opt/base-stock/env/stage/`. Adapt the
[stage templates](../../deploy/env/stage/) and keep role files private
(mode 0600). The release workflow checks the exact origins before changing
applications.

| Setting | Staging value |
| --- | --- |
| `compose.env` selectors | `ENV=STAGING` with `APP_ENV=stage` supplied by deployment tooling |
| `compose.env` launch window | `CLANKER_BACKFILL_HOURS=1` by default. Change it through a manual `config` restart with a new generation. |
| `compose.env` hostnames | `STAGING_API_HOST=api-stg.jitterlabs.xyz` and `STAGING_RPC_HOST=rpc-stg.jitterlabs.xyz` |
| `frontend.env` service and wallet | `BACKEND_URL=https://api-stg.jitterlabs.xyz` and `WALLET_RPC_URL=https://rpc-stg.jitterlabs.xyz` |
| `frontend.env` and `backend.env` app origin | `PUBLIC_APP_ORIGIN=https://fusion-stg.vercel.app` |
| Frontend recovery origin | `NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN=https://fusion-stg.vercel.app` |
| Fusion authentication | `BACKEND_AUTH_MODE=oidc`, [reviewed owner and project](../../scripts/deploy/staging-policy.mts), `STAGE_DEPLOYMENT_IDS_FILE=/run/fusion/stage/preview/deployments` |

Check both DNS-only A records against the instance's static IPv4 before
certificate issuance. Only Caddy publishes TCP 80 and 443. Preserve all
operator SSH sources including `lightsail-connect` when reviewing firewall
changes. A Terraform public ports update replaces the whole rule set.
Use [temporary SSH access](LIGHTSAIL-DEPLOYMENT.md#ssh-transport-contract)
and remove only the added source on completion.

Keep the manual workflow's `STAGING_BASE_FORK_UPSTREAM_RPC_URL` secret
separate from Ponder's read-only archive URL on the host. Never put either
in an API setting, command line, report or public artifact. Restore the
[private status, Preview and approval directories](INDEXER-CUTOVER.md#prepare-the-offline-handoff)
before restarting after a reboot.

## Verification

Inspect the project without dumping rendered configuration or credentials.

```sh
sudo readlink -e /opt/base-stock/current
sudo docker ps --all --filter label=com.docker.compose.project=fusion-lightsail \
  --format '{{.Names}} {{.Image}} {{.Status}} {{.Ports}}'
```

After cutover, expect `anvil`, `postgres`, `reader`, `ponder`, `backend`
and `caddy`. Follow the [release checks](LIGHTSAIL-DEPLOYMENT.md#fixed-https-ingress)
and verify the following before ending maintenance.

1. Compare the deployment socket's runtime and health with the private chain
   checkpoint and restricted wallet. Verify generation, pin, canonical
   height and hash, consumer progress, Base coverage and route backlog.
   Independently check balances, holdings, valuation gaps and a verified
   exit on the isolated rehearsal copy.
2. Verify unauthenticated API health returns 401. Check the authorized Preview
   and stable alias, including `/api/config`, health, read-only RPC, desktop
   and mobile views. Keep the release and wallet checks separate.
3. Test wallets must use the restricted HTTPS wallet on chain 31337.
   Reconcile pending nonces, signed hashes, receipts and the browser journal
   against the same fork. Follow [transaction recovery](TRANSACTION-RECOVERY.md)
   for missing evidence. A timeout cannot establish that a transaction was
   never sent.
4. For a failed release or restart inspect the owner of
   `/opt/base-stock/deployment.active`, the release directory's `phase`,
   actual containers, both pointers and the backup checksums. Follow the
   [restart policy](LIGHTSAIL-DEPLOYMENT.md#manual-anvil-restart) or
   [first-switch recovery procedure](INDEXER-CUTOVER.md#abort-or-recover).
   Preserve unresolved operation records and keep traffic blocked for an
   unverified fork.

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
