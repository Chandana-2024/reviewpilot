import "dotenv/config";
import { redactWorkerSecrets, startWorkerRuntime } from "./worker/index.js";

try {
  await startWorkerRuntime();
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  console.error(
    JSON.stringify({
      level: "error",
      msg: "ReviewPilot background worker failed to start.",
      error: redactWorkerSecrets(msg)
    })
  );
  process.exitCode = 1;
}
