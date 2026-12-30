// This file is a disposable child process. A hard exit here must close the
// database socket without allowing the consumer to run cleanup or rollback.
import assert from "node:assert/strict";
import { Socket } from "node:net";
import { parseConsumerSettings } from "../../backend/src/indexing/settings.js";

const parsed = parseConsumerSettings(process.env);
if (parsed.kind === "error") assert.fail(parsed.error.code + " " + parsed.error.field);
const settings = parsed.value;
const ports = [settings.databaseUrl, settings.ponderSqlUrl].map((url) => new URL(url).port);

// The SQL endpoint and Fusion's own database are the only TCP destinations
// allowed to this process. Includes both pg and Node's fetch/EventSource.
Socket.prototype.connect = new Proxy(Socket.prototype.connect, {
  apply(connect, socket: Socket, args: unknown[]) {
    const [destination, host] = Array.isArray(args[0]) ? args[0] : args;
    const options = typeof destination === "object" && destination !== null ? destination : { host, port: destination };
    assert.ok(options.host === "127.0.0.1" && ports.includes(String(options.port)), "Unexpected Fusion connection");
    return Reflect.apply(connect, socket, args);
  },
});
assert.throws(() => new Socket().connect(8545, "127.0.0.1"), /Unexpected Fusion connection/);

const { startConsumer } = await import("../../backend/src/indexing/consumer.js");
const [, , mode] = process.argv;
const consumer = startConsumer(settings, {
  pageSize: 1,
  renewalMs: mode === "renew" ? 5_000 : 60_000,
  leaseMs: mode === "expire" ? 2_500 : 60_000,
  onPhase(phase, ids) {
    if (ids.length && (phase === mode || (phase === "leased" && mode === "expire"))) process.exit(73);
  },
  onError(error) {
    process.send?.(error.code);
  },
});
process.once("SIGTERM", () => {
  process.send?.("stopping");
  void consumer.stop().then((result) => {
    if (result.kind === "error") assert.fail(result.error.code);
    process.exit(0);
  });
});
const initial = await consumer.reconcile();
if (initial.kind === "ok") process.send?.("caughtUp");
else if (initial.error.code !== "STOPPED") assert.fail(JSON.stringify(initial.error));
