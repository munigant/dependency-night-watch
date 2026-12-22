import { relative } from "node:path";
import { resetSavedState } from "./state-reset.js";

try {
  const projectRoot = process.cwd();
  const result = resetSavedState(projectRoot);
  console.log(`Backup: ${relative(projectRoot, result.backupPath)}`);
  console.log(`Requeued ${result.requeuedJobs.length} job(s). Current queue (${result.queue.length}):`);
  for (const job of result.queue) console.log(`- ${job.packageName}@${job.latest} [${job.status}]`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
