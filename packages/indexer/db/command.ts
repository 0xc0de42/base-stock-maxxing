import { runDatabaseCommand } from "./activation.js";

const args = process.argv.slice(2);
try {
  const result = await runDatabaseCommand(args.length === 1 ? args[0] : "", process.env);
  if (result.kind === "error") {
    console.error(result.error.code);
    process.exitCode = 1;
  }
} catch {
  console.error("UNEXPECTED_DATABASE_COMMAND_FAILURE");
  process.exitCode = 1;
}
