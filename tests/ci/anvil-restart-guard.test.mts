/** Repository guard: staging Anvil never restarts by itself, and only the manual restart path changes its lifecycle. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { parseEnv } from "node:util";
import { z } from "zod";
import { composeOverride } from "../../scripts/deploy/staging-policy.mjs";
import { restartOverride } from "../../scripts/deploy/staging-anvil-policy.mjs";
import { MANUAL_RESTART_PATHS, anvilLifecycleViolations, deployToolingFiles, type LifecycleReason, type SourceKind } from "./anvil-lifecycle.mjs";
import { RELEASE, fixture } from "./staging-fixture.mjs";
import { renderStageCompose } from "./stage-compose.mjs";

/** Nothing starts by itself: the boot coordinator orders every service behind its checks. */
const EXPECTED_RESTART = { anvil: "no", backend: "no", frontend: "no", reader: "no", ponder: "no", postgres: "no", caddy: "no" } as const;
const renderedServices = z.object({ services: z.record(z.string(), z.object({ restart: z.string().optional() }).passthrough()) });

function restartPolicyProblems(config: unknown): string[] {
  const parsed = renderedServices.safeParse(config);
  if (!parsed.success) return ["rendered Compose config has no services"];
  return Object.entries(EXPECTED_RESTART).flatMap(([service, expected]) => {
    const actual = parsed.data.services[service]?.restart;
    return actual === expected ? [] : [`${service}: restart ${actual === undefined ? "unset" : JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`];
  });
}

const environment = { ...parseEnv(readFileSync("deploy/env/stage/compose.env.example", "utf8")), SPLIT_IMAGE: "fusion-release:test" } as Record<string, string>;
const anvilUpstream = "https://archive.invalid/restart-guard";

function renderedPolicy(override?: Parameters<typeof renderStageCompose>[1]["override"]): string[] {
  const { status, stderr, stdout } = renderStageCompose(environment, override === undefined ? { anvilUpstream } : { anvilUpstream, override });
  assert.equal(status, 0, stderr);
  return restartPolicyProblems(JSON.parse(stdout));
}

test("Docker never starts a service of the rendered staging stack on its own", () => {
  assert.deepEqual(renderedPolicy(), []);
  // What releases and the manual restart actually deploy: the same files plus their release.override.json.
  const image = "sha256:" + "b".repeat(64);
  assert.deepEqual(renderedPolicy(composeOverride(fixture().before, image, RELEASE)), []);
  assert.deepEqual(renderedPolicy(restartOverride({ anvil: "sha256:" + "a".repeat(64), backend: image }, RELEASE)), []);
});

test("the restart policy check rejects any other policy, including an override that brings back unless-stopped", () => {
  const services = (anvil: Record<string, string>) => ({ services: { anvil, backend: { restart: "no" }, frontend: { restart: "no" },
    reader: { restart: "no" }, ponder: { restart: "no" }, postgres: { restart: "no" }, caddy: { restart: "no" } } });
  for (const policy of ["unless-stopped", "always", "on-failure", "on-failure:3"])
    assert.deepEqual(restartPolicyProblems(services({ restart: policy })), [`anvil: restart ${JSON.stringify(policy)}, expected "no"`]);
  assert.deepEqual(restartPolicyProblems(services({})), ['anvil: restart unset, expected "no"']);
  assert.deepEqual(restartPolicyProblems({ services: { anvil: { restart: "no" } } }), [
    'backend: restart unset, expected "no"', 'frontend: restart unset, expected "no"', 'reader: restart unset, expected "no"', 'ponder: restart unset, expected "no"',
    'postgres: restart unset, expected "no"', 'caddy: restart unset, expected "no"']);
  assert.deepEqual(renderedPolicy({ services: { anvil: { restart: "unless-stopped" } } }), ['anvil: restart "unless-stopped", expected "no"']);
  assert.deepEqual(renderedPolicy({ services: { caddy: { restart: "unless-stopped" } } }), ['caddy: restart "unless-stopped", expected "no"']);
});

test("no workflow or deploy script outside the manual restart path stops, starts, restarts, recreates or removes Anvil", () => {
  const files = deployToolingFiles(".");
  const paths = files.map(file => file.path);
  // The guard must keep seeing the release path; a moved directory must not make it pass vacuously.
  for (const expected of [".github/workflows/deploy-lightsail.yml", "scripts/deploy/staging-release.mts", "scripts/deploy/staging-populate.mts",
    "scripts/deploy/staging-host.mts", ...MANUAL_RESTART_PATHS]) assert.ok(paths.includes(expected), expected);
  for (const path of MANUAL_RESTART_PATHS) assert.ok(existsSync(path), path);
  const allowed = new Set<string>(MANUAL_RESTART_PATHS);
  const found = files.filter(file => !allowed.has(file.path))
    .flatMap(file => anvilLifecycleViolations(readFileSync(file.path, "utf8"), file.kind).map(violation => ({ path: file.path, ...violation })));
  assert.deepEqual(found, []);
});

test("the manual restart script is exempt because it does change Anvil's lifecycle", () => {
  const violations = anvilLifecycleViolations(readFileSync("scripts/deploy/staging-anvil.mts", "utf8"), "typescript");
  assert.ok(violations.some(violation => /docker stop .*anvil\.id/.test(violation.command)), JSON.stringify(violations));
});

test("an Anvil command injected into the real release script is caught", () => {
  const source = readFileSync("scripts/deploy/staging-release.mts", "utf8");
  for (const [from, to] of [["stop --timeout 90 frontend backend reader ponder", "stop --timeout 90 frontend backend reader ponder anvil"],
    ["--force-recreate --wait --wait-timeout 300 reader ponder\\n", "--force-recreate --wait --wait-timeout 300 reader ponder anvil\\n"],
    ["up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 reader ponder", "up -d --no-build --pull never --force-recreate --wait --wait-timeout 300 reader ponder"]] as const) {
    assert.ok(source.includes(from), from);
    assert.notDeepEqual(anvilLifecycleViolations(source.replace(from, to), "typescript"), [], to);
  }
});

const violating: Array<[SourceKind, string, LifecycleReason]> = [
  ["shell", "docker compose -p fusion-lightsail up -d", "ALL_SERVICES"],
  ["shell", "docker compose up -d --no-deps --force-recreate anvil", "TARGETS_ANVIL"],
  ["shell", "docker compose --profile jobs run --rm bootstrap node x.cjs", "STARTS_DEPENDENCIES"],
  ["shell", "docker compose up -d --wait backend", "STARTS_DEPENDENCIES"],
  ["shell", "sudo docker-compose restart 'anvil'", "TARGETS_ANVIL"],
  ["shell", "docker compose stop", "ALL_SERVICES"],
  ["shell", "docker compose rm -f", "ALL_SERVICES"],
  ["shell", "cd /opt/base-stock/current && docker compose down", "ALL_SERVICES"],
  ["shell", "docker compose -f a.yaml \\\n  -f b.yaml \\\n  restart anvil", "TARGETS_ANVIL"],
  ["shell", "docker restart fusion-lightsail-anvil-1", "TARGETS_ANVIL"],
  ["shell", "docker container rm -f \"$(docker ps -aq --filter label=com.docker.compose.service=anvil)\"", "TARGETS_ANVIL"],
  ["shell", "docker ps -q --filter name=anvil | xargs docker stop", "TARGETS_ANVIL"],
  ["shell", "docker update --restart=unless-stopped anvil", "TARGETS_ANVIL"],
  ["shell", "test -f x; docker start anvil || true", "TARGETS_ANVIL"],
  ["shell", "sudo systemctl restart docker", "STOPS_DOCKER_OR_HOST"],
  ["shell", "aws lightsail reboot-instance --instance-name fusion-staging-tokyo", "STOPS_DOCKER_OR_HOST"],
  ["shell", "then sudo reboot", "STOPS_DOCKER_OR_HOST"],
  ["typescript", "const body = `${compose(sourceFiles(plan), plan.image)} restart anvil\\n`;", "TARGETS_ANVIL"],
  ["typescript", "`timeout 120 ${deployedCompose(plan)} up -d --no-build --force-recreate --wait --wait-timeout 300 reader ponder\\n`", "STARTS_DEPENDENCIES"],
  ["typescript", "`${previousCompose} stop --timeout 90 backend reader ponder ` +\n    `anvil\\n` +", "TARGETS_ANVIL"],
  ["typescript", "`${compose(files, image)} up -d --no-deps ${\"anvil\"}`", "TARGETS_ANVIL"],
  ["typescript", "`docker stop --time 120 ${q(plan.before.containers.anvil.id)} >/dev/null\\n`", "TARGETS_ANVIL"],
  ["typescript", "spawnSync(\"docker\", [\"compose\", \"-p\", project, \"restart\", \"anvil\"]);", "TARGETS_ANVIL"],
  ["typescript", "await host(`docker kill ${q(topology.value.anvil.id)}`, \"kill\");", "TARGETS_ANVIL"],
  ["typescript", "await client.send(new RebootInstanceCommand({ instanceName }));", "STOPS_DOCKER_OR_HOST"],
];

test("the lifecycle scanner catches direct, all-service, dependency and host-level Anvil changes", () => {
  for (const [kind, source, reason] of violating)
    assert.deepEqual(anvilLifecycleViolations(source, kind).map(violation => violation.reason), [reason], source);
});

const harmless: Array<[SourceKind, string]> = [
  ["shell", "# docker compose restart anvil"],
  ["shell", "          docker load --input image.tar # never docker restart anvil here"],
  ["typescript", "// docker compose up -d anvil"],
  ["typescript", "/** Releases never `docker restart anvil`;\n * nor `docker compose down`. */\nexport const x = 1;"],
  ["shell", "docker inspect --format '{{.RestartCount}} {{.State.Running}}' fusion-lightsail-anvil-1"],
  ["shell", "test \"$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' anvil)\" = no"],
  ["shell", "docker compose exec -T anvil node /app/scripts/demo/runtime.cts health-anvil"],
  ["shell", "docker compose logs --tail=50 anvil"],
  ["shell", "docker compose -p fusion-lightsail -f a.yaml -f b.yaml config --format json > candidate.compose.json"],
  ["shell", "docker restart health-anvil-probe"],
  ["shell", "docker stop --time 90 'fusion-lightsail-batch-0123456789ab' >/dev/null"],
  ["shell", "echo 'Anvil restarts only through the manual staging-anvil workflow.'"],
  ["shell", "test -x /opt/base-stock/bin/anvil && rm -f /opt/base-stock/deployment.active"],
  ["typescript", "`${compose([directory + \"/previous.compose.json\"], plan.before.containers.anvil.imageId)} stop --timeout 90 backend reader ponder\\n`"],
  ["typescript", "`timeout --signal=TERM --kill-after=15s 330 ${deployedCompose(plan)} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 backend\\n`"],
  ["typescript", "`timeout 600 ${composeCommand} --profile jobs run --rm --no-deps -T ` +\n    `--name ${q(name)} -e ${q(\"A=\" + b)} bootstrap node bootstrap.cjs --batch ${q(sha)} `"],
  ["typescript", "const healthcheck = [\"CMD\", \"node\", \"/app/scripts/demo/runtime.cts\", \"health-anvil\"];"],
  ["typescript", "const url = \"https://example.invalid//docker/restart/anvil\";"],
];

test("the lifecycle scanner ignores comments, reads, probes and the existing application-only commands", () => {
  for (const [kind, source] of harmless) assert.deepEqual(anvilLifecycleViolations(source, kind), [], source);
});
