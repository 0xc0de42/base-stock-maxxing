import { setTimeout as delay } from "node:timers/promises";
import { runDatabaseCommand } from "./activation.js";

const args = process.argv.slice(2);
const operation = args.length === 1 ? args[0] : "";
try {
  // Compose readiness can precede the first local checkpoint. Wait only for
  // the read-only prerequisite. Never retry a failed proof or DDL transaction.
  const started = performance.now();
  let reportAt = started;
  for (;;) {
    const result = await runDatabaseCommand(operation, process.env);
    if (result.kind === "ok") break;
    const { code } = result.error;
    const now = performance.now();
    if (
      operation !== "publish" ||
      !["LOCAL_HEAD_UNAVAILABLE", "PONDER_NOT_READY", "LOCAL_HEAD_READ_FAILED", "LOCAL_HEAD_TIMEOUT"].includes(code) ||
      now - started >= 120_000
    ) {
      console.error(operation === "publish" ? `FUSION_PUBLISH_FAILURE ${code}` : code);
      process.exitCode = 1;
      break;
    }
    if (now >= reportAt) {
      console.error(JSON.stringify({ check: "local-head", code, elapsedMs: Math.round(now - started) }));
      reportAt = now + 10_000;
    }
    await delay(1000);
  }
} catch {
  console.error("UNEXPECTED_DATABASE_COMMAND_FAILURE");
  process.exitCode = 1;
}
