import { run } from "./index";

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  console.error(`easy-ping: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
