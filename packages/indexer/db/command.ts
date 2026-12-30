import { setTimeout as delay } from "node:timers/promises";
import { runDatabaseCommand } from "./activation.js";

const args = process.argv.slice(2);
const operation = args.length === 1 ? args[0] : "";
try {
  // /ready can precede the first scoped stream_head. Retry that read-only
  // precondition alone, never a failed DDL transaction or invalid credentials.
  const deadline = performance.now() + 30_000;
  let result = await runDatabaseCommand(operation, process.env);
  while (
    operation === "publish" &&
    result.kind === "error" &&
    result.error.code === "LOCAL_HEAD_UNAVAILABLE" &&
    performance.now() < deadline
  ) {
    await delay(1000);
    result = await runDatabaseCommand(operation, process.env);
  }
  if (result.kind === "error") {
    console.error(result.error.code);
    process.exitCode = 1;
  }
} catch {
  console.error("UNEXPECTED_DATABASE_COMMAND_FAILURE");
  process.exitCode = 1;
}
