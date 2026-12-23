import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "../../packages/catalog-contracts/src/result.js";
import { fixture } from "./staging-fixture.mjs";
import { ANVIL_BINARY_PATH, anvilUnchanged, detachedDependents, exitState, namespaceReport, reattachTopology, recoverMode, sanitizedLog,
  stoppedBinary, type ExitState, type ReattachTopology } from "../../scripts/deploy/staging-anvil-recover-policy.mjs";
import { deployComposeFiles } from "../../scripts/deploy/staging-host.mjs";
import type { Container } from "../../scripts/deploy/staging-policy.mjs";

const code = (result: { kind: string; error?: { code: string } }) => result.kind === "error" ? result.error?.code : "ok";
const CURRENT = fixture().before.current;
const FILES = deployComposeFiles(CURRENT);
const ACCEPTED = [FILES, [CURRENT + "/candidate.compose.json"]];

/** Today's staging: fixed ingress, backend and gateway from the current release, all joined to Anvil by ID. */
function serving(): Container[] {
  const { anvil, backend, gateway, ingress } = fixture().before.containers;
  return [anvil, { ...backend, configFiles: FILES }, { ...gateway, configFiles: FILES }, ingress];
}
function topology(containers = serving()): ReattachTopology {
  const parsed = reattachTopology(containers, ACCEPTED);
  assert.equal(parsed.kind, "ok", code(parsed));
  if (parsed.kind !== "ok") throw new Error("unreachable");
  return parsed.value;
}
function exit(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ status: "exited", running: false, exitCode: 137, oomKilled: true, error: "", startedAt: "2026-12-21T00:00:00.123456789Z",
    finishedAt: "2026-12-23T03:04:05.5Z", restartCount: 0, binarySources: [ANVIL_BINARY_PATH, null], ...overrides });
}
function state(overrides: Record<string, unknown> = {}): ExitState {
  const parsed = exitState(exit(overrides));
  assert.equal(parsed.kind, "ok", code(parsed));
  if (parsed.kind !== "ok") throw new Error("unreachable");
  return parsed.value;
}

test("recover chooses its state from Anvil alone: stopped, or serving; a running unhealthy Anvil is refused", () => {
  const [anvil, ...rest] = serving();
  assert.ok(anvil);
  const stopped = recoverMode([{ ...anvil, running: false, health: "unhealthy" }, ...rest]);
  assert.equal(stopped.kind === "ok" && stopped.value.kind, "anvil-stopped");
  const live = recoverMode(serving());
  assert.equal(live.kind === "ok" && live.value.kind, "anvil-serving");
  assert.equal(code(recoverMode([{ ...anvil, health: "starting" }, ...rest])), "RECOVER_ANVIL_UNHEALTHY");
  assert.equal(code(recoverMode(rest)), "AMBIGUOUS_STAGING_CONTAINERS");
  assert.equal(code(recoverMode([anvil, { ...anvil, id: "8".repeat(64) }, ...rest])), "AMBIGUOUS_STAGING_CONTAINERS");
});

test("the exit evidence of a stopped or OOM-killed Anvil is parsed strictly", () => {
  const killed = state();
  assert.deepEqual({ exitCode: killed.exitCode, oomKilled: killed.oomKilled, restartCount: killed.restartCount, binarySources: killed.binarySources },
    { exitCode: 137, oomKilled: true, restartCount: 0, binarySources: [ANVIL_BINARY_PATH] });
  const crashed = state({ exitCode: 1, oomKilled: false, error: "" });
  assert.equal(crashed.oomKilled, false);
  assert.equal(code(exitState(exit({ running: true, status: "running" }))), "ANVIL_NOT_STOPPED");
  for (const overrides of [{ exitCode: "137" }, { oomKilled: "true" }, { finishedAt: "never" }, { restartCount: -1 }, { status: "Exited (137)" }])
    assert.equal(code(exitState(exit(overrides))), "ANVIL_EXIT_EVIDENCE_INVALID", JSON.stringify(overrides));
  assert.equal(code(exitState("not json")), "ANVIL_EXIT_EVIDENCE_INVALID");
});

test("a stopped Anvil may start only the reviewed host binary, unchanged since its last start", () => {
  const started = Math.floor(Date.parse("2026-12-21T00:00:00Z") / 1000);
  assert.deepEqual(stoppedBinary(state(), `${started - 86_400}\n`), { kind: "ok", value: { unchangedSinceStart: true } });
  assert.deepEqual(stoppedBinary(state(), String(started)), { kind: "ok", value: { unchangedSinceStart: true } });
  assert.deepEqual(stoppedBinary(state(), String(started + 1)), { kind: "ok", value: { unchangedSinceStart: false } });
  assert.equal(code(stoppedBinary(state({ binarySources: ["/tmp/anvil"] }), String(started))), "ANVIL_BINARY_MOUNT_CHANGED");
  assert.equal(code(stoppedBinary(state({ binarySources: [null] }), String(started))), "ANVIL_BINARY_MOUNT_CHANGED");
  for (const output of ["", "-1", "1.5", "soon"]) assert.equal(code(stoppedBinary(state(), output)), "ANVIL_BINARY_AGE_INVALID");
});

test("exit logs never carry the archive URL or key, in any encoding, and keep the last 200 lines", () => {
  const key = "restartSentinel0123456789", url = `https://base-mainnet.g.alchemy.com/v2/${key}`;
  const older = "olderKeyAbcdef0123456789xyz";
  const text = [
    `\u001b[31mError: fork ${url} failed\u001b[0m`,
    `request to ${encodeURIComponent(url)} refused`,
    `json {"url":"${url.replaceAll("/", "\\/")}"}`,
    `bare key ${key} and an older one ${older}`,
    `previous provider wss://example.invalid/ws/${older}?x=1`,
    "head 0x" + "ab".repeat(32) + " container " + "c".repeat(64) + " method eth_getBlockByNumber",
  ].join("\n");
  const lines = sanitizedLog(text, [url, key]);
  for (const line of lines) {
    assert.doesNotMatch(line, new RegExp(key + "|" + older + "|alchemy|example\\.invalid|%2F|\u001b", "i"), line);
  }
  assert.equal(lines.length, 6);
  // Hashes, container IDs and method names stay readable.
  assert.match(lines[5] ?? "", new RegExp("0x" + "ab".repeat(32) + " container " + "c".repeat(64) + " method eth_getBlockByNumber"));
  const long = sanitizedLog(Array.from({ length: 250 }, (_, index) => `line ${index} ${"x".repeat(600)}`).join("\n"), []);
  assert.equal(long.length, 200);
  assert.match(long[0] ?? "", /^line 50 /);
  assert.ok(long.every(line => line.length <= 500));
});

test("re-attachment needs a serving Anvil and the current release's fixed-ingress dependents", () => {
  assert.equal(code(reattachTopology(serving(), ACCEPTED)), "ok");
  const [anvil, backend, gateway, ingress] = serving();
  assert.ok(anvil && backend && gateway && ingress);
  const cases: Array<[Container[], string]> = [
    [[anvil, backend, gateway], "RECOVER_INGRESS_REQUIRED"],
    [[{ ...anvil, running: false }, backend, gateway, ingress], "RECOVER_ANVIL_UNHEALTHY"],
    [[anvil, backend, gateway, ingress, { ...gateway, id: "8".repeat(64), service: "sidecar", imageRef: "busybox" }], "UNREVIEWED_STAGING_CONTAINER"],
    [[anvil, backend, gateway, { ...ingress, imageRef: "caddy:latest" }], "UNREVIEWED_STAGING_INGRESS"],
    [[{ ...anvil, ports: [] }, backend, gateway, ingress], "UNEXPECTED_PUBLIC_CONTAINER_PORT"],
    [[anvil, { ...backend, networkMode: "bridge" }, gateway, ingress], "SHARED_ANVIL_NAMESPACE_REQUIRED"],
    [[anvil, { ...backend, mounts: [] }, gateway, ingress], "PERSISTENT_VOLUME_MAPPING_CHANGED"],
    [[anvil, backend, { ...gateway, configFiles: deployComposeFiles(CURRENT + "-older") }, ingress], "RECOVER_CONFIGURATION_MISMATCH"],
    [[anvil, backend, gateway, { ...ingress, configFiles: ["/tmp/compose.yaml"] }], "RECOVER_CONFIGURATION_MISMATCH"],
  ];
  for (const [containers, expected] of cases) assert.equal(code(reattachTopology(containers, ACCEPTED)), expected, expected);
  // Caddy may come from an earlier restart; unhealthy dependents are what recover repairs.
  assert.equal(code(reattachTopology([anvil, { ...backend, health: "unhealthy" }, gateway, { ...ingress, running: false }], ACCEPTED)), "ok");
  // A release creates backend and gateway from its rendered candidate file (the live staging state).
  const rendered = [CURRENT + "/candidate.compose.json"];
  assert.equal(code(reattachTopology([anvil, { ...backend, configFiles: rendered }, { ...gateway, configFiles: rendered }, ingress], ACCEPTED)), "ok");
  assert.equal(code(reattachTopology([anvil, { ...backend, configFiles: [CURRENT + "-older/candidate.compose.json"] }, gateway, ingress], ACCEPTED)),
    "RECOVER_CONFIGURATION_MISMATCH");
});

test("namespace inodes tell detached dependents apart although all show container:<anvil id>", () => {
  const found = topology();
  const ids = [found.anvil.id, found.backend.id, found.gateway.id, found.ingress.id];
  const report = (anvil: string, others: string[]) => namespaceReport([`${ids[0]} ${anvil}`, ...others.map((ns, index) => `${ids[index + 1]} ${ns}`)].join("\n") + "\n", ids);
  const attached = report("net:[4026532001]", ["net:[4026532001]", "net:[4026532001]", "net:[4026532001]"]);
  assert.equal(attached.kind, "ok");
  if (attached.kind === "ok") assert.equal(code(detachedDependents(found, attached.value)), "RECOVER_NOT_NEEDED");
  // Today's staging: Anvil's process restarted, the dependents still live in the namespace it left.
  const detached = report("net:[4026532001]", ["net:[4026531840]", "net:[4026531840]", "net:[4026531840]"]);
  assert.equal(detached.kind, "ok");
  if (detached.kind === "ok") assert.deepEqual(detachedDependents(found, detached.value), { kind: "ok", value: [
    { service: "backend", id: found.backend.id, cause: "other-namespace" }, { service: "gateway", id: found.gateway.id, cause: "other-namespace" },
    { service: "caddy", id: found.ingress.id, cause: "other-namespace" }] });
  const partly = report("net:[4026532001]", ["net:[4026532001]", "none", "net:[4026532001]"]);
  if (partly.kind === "ok") assert.deepEqual(detachedDependents(found, partly.value), { kind: "ok", value: [{ service: "gateway", id: found.gateway.id, cause: "not-running" }] });
  const unreadable = new Map([[found.anvil.id, none()], [found.backend.id, some("1")], [found.gateway.id, some("1")], [found.ingress.id, some("1")]]);
  assert.equal(code(detachedDependents(found, unreadable)), "ANVIL_NAMESPACE_UNREADABLE");
  for (const output of ["", `${ids[0]} net:[1]`, `${ids[0]} net:[1]\n${ids[0]} net:[1]\n${ids[1]} net:[1]\n${ids[2]} net:[1]`,
    `${"7".repeat(64)} net:[1]\n${ids[1]} net:[1]\n${ids[2]} net:[1]\n${ids[3]} net:[1]`, `${ids[0]} /proc/1/ns/net\n${ids[1]} none\n${ids[2]} none\n${ids[3]} none`])
    assert.equal(code(namespaceReport(output, ids)), "NAMESPACE_REPORT_INVALID", output);
});

test("re-attachment must leave Anvil's container, start time and restart count unchanged", () => {
  const { anvil } = topology();
  assert.equal(code(anvilUnchanged(anvil, { ...anvil })), "ok");
  for (const after of [{ ...anvil, startedAt: "2026-12-23T00:00:00.000000000Z" }, { ...anvil, restarts: 1 }, { ...anvil, id: "1".repeat(64) },
    { ...anvil, running: false }]) assert.equal(code(anvilUnchanged(anvil, after)), "ANVIL_CHANGED_DURING_RECOVERY");
});
