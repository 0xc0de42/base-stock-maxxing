# Offline Fusion valuation handoff

Use this only for the first [indexed cutover](INDEXER-CUTOVER.md). A fresh
installation skips both commands. Later restores use the matching PostgreSQL
backup. Rehearse on a private, isolated copy first. The automated test uses
synthetic journals and does not qualify a populated staging checkpoint.

Run from a checked-out candidate with installed dependencies and Node 22.24
or 24. Keep the files, logs and credentials outside version control in a
private directory. Only the export command uses the legacy driver. No command
contacts a node, starts Ponder, publishes a view or imports chain events.
The import writes only `fusion_app.valuation_mark`.

## Identify the source

Record the original quiet head (height, hash and timestamp in seconds),
`anvil_metadata.instanceId`, verified Base pin, active V5 deployment hash
and ordered deposit factories from the matching manifests. Use the old
release's Fusion history file and its WAL together. Keep the original files
and the old release for recovery. Never point the command at registry or
Clanker storage. On an offline copy, inventory scopes with

```sh
sqlite3 -readonly "$JOURNAL" 'SELECT scope, min(height), max(height), count(*) FROM history GROUP BY scope'
```

Prepare `$HANDOFF` as a private JSON file. Replace the placeholders with
independently verified lowercase addresses and 32-byte hashes, including
their `0x` prefixes. The example numbers illustrate types only.

```json
{
  "scopeId": "stage:fork",
  "generationId": "g1234",
  "head": { "number": 900, "hash": "<quiet-head-hash>", "timestamp": 1800000000 },
  "scope": [
    "<original-anvil-instance>",
    {
      "kind": "fork",
      "chainId": 31337,
      "sourceChainId": 8453,
      "instanceId": "<active-factory>:<factory-creation-block-hash>",
      "forkBlock": { "number": "700", "hash": "<base-pin-hash>" }
    },
    ["<active-factory>", "<previous-factory>", "<v2-factory>"],
    701
  ]
}
```

The four-element array is the decoded legacy key. Use the order from
`depositFactories()`, omit absent deployments and exclude native registration.
The final integer is the earliest legacy deployment block. V2 can start one
block before its factory. Compare every field with the inventory. Exactly
one key must match. Investigate any excluded scopes separately before
cutover. Do not combine histories on address or height alone.

After a verified checkpoint restore, a new local Anvil process can have a
different instance ID. Only after checking the original head hash, pin,
deployment receipts, manifests and instance on both sides, record the new
instance as top-level `restoredInstance`. Keep the original `scope` and
`head` unchanged. The candidate must still prove that exact head.

## Export

Set `OUT` to a new path on the private backup filesystem. Capture each pass
in a separate directory. Redirect stderr to a protected log as it can also
contain Node's experimental SQLite warning.

```sh
umask 077
node --import ./scripts/register.mjs scripts/indexer/valuation/export.mts \
  "$JOURNAL" "$HANDOFF" "$OUT" > "$OUT.export.json" 2> "$OUT.export.log"
```

The SQLite online backup includes committed WAL pages and excludes pending
writes. Keep `history.sqlite` offline with the old release. Only
`marks.ndjson` and its separately sealed SHA-256 from the successful export
report go to the importer. The archive contains window boundaries, block
headers, observed baskets, exact decimal integer fractions or explicit
absence, and a count and digest of the scoped creation and settlement logs.
It excludes raw events, launch lists, caches and routing data. Protect the
report and handoff independently of the archive.

## Verify the candidate and import

Run the PostgreSQL 16 bootstrap and migrations. Let Ponder independently
replay retained history to the recorded head in the inactive
`ponder_<generationId>` schema. Verify its coverage and stop the candidate
writer through the import. Keep Fusion, the reader and publication paused.
Use an unserved scope. Marks survive generation changes, so a new generation
of a serving scope is insufficient.

As the candidate table owner, give the migrator read access to these seven
relations only. Substitute the verified schema in the following commands.

```sql
GRANT USAGE ON SCHEMA ponder_g1234 TO migrator;
GRANT SELECT ON ponder_g1234.source, ponder_g1234.factory_binding,
  ponder_g1234.vault_binding, ponder_g1234.portfolio, ponder_g1234.stream_head,
  ponder_g1234.checkpoint, ponder_g1234.event_log TO migrator;
```

Supply `MIGRATOR_DATABASE_URL` through the protected process environment
using the migrator login on `postgres` or `127.0.0.1`. Set `SHA256` from the
trusted export report. Save a distinct report and error log for every run.

```sh
node --import ./scripts/register.mjs scripts/indexer/valuation/import.mts \
  "$OUT/marks.ndjson" "$HANDOFF" "$SHA256" > "$REPORT" 2> "$REPORT.log"
```

The transaction serializes against view publication and mark writers.
It detects outstanding candidate write locks at the start and end. Maintain
the writer pause throughout. The migrator cannot lock out Ponder. The tool
checks contiguous checkpoint ancestry, per-source counts, event bytes and
ordering, launch and seed bindings, and observed quantities against replayed
vault state. Historic prices come exclusively from the journal.

- Check the exit status before accepting either report. On failure, quarantine
  the entire directory and its log. A rejected export leaves no approved
  archive. A rejected import rolls back the batch. Resolve the reported
  scope, height or vault against the retained evidence and repeat from a
  fresh copy. After a lost connection at commit, verify by rerunning the
  same sealed import before proceeding.
- Compare window, event and mark totals to the selected scope. The importer
  checks raw baskets, timestamps and unreduced fractions on readback.
  Review per-vault first marks, partial counts, unsampled blocks from launch
  through the quiet head, observation and chart digests, and the 1h, 4h,
  12h, 24h, 7d and since-launch returns. An unsampled final head has no
  current valuation. Clock regressions adjust the chart without deleting
  observations.
- Repeat the same import. Expect zero inserts and improvements, identical
  digests and unchanged return windows. A complete observation survives a
  partial one. Conflicting complete observations, extra destination marks,
  or changed canonical evidence block reconciliation.
- For the final delta, pause all old writers and ingress mutations, record
  the final quiet head, bring the candidate index to that head and pause it
  again. Export the full selected scope to a new directory. Revalidate the
  entire prefix and apply only new marks and partial-to-complete upgrades.
  Repeat the readback and idempotence checks. Keep gaps explicit.
- Before publishing, revoke the temporary table-level SELECT grants on the
  seven named tables. The normal publication grants scoped column access.
  Preserve matching PostgreSQL and Anvil backups and continue the manual
  cutover. Before promotion, recovery uses the untouched legacy release.
  After new writes, use matched recovery points and reconcile the later
  writes as described in the cutover runbook.

The synthetic regression test runs with the repository's disposable
PostgreSQL 16 fixture via
`node --import ./scripts/register.mjs --test tests/integration/indexer-valuation-import.test.mts`.
