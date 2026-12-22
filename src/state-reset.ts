import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProgressState, UpdateJob } from "./types.js";
import { timestampWithOffset } from "./steps.js";

export interface StateResetResult {
  backupPath: string;
  requeuedJobs: UpdateJob[];
  queue: UpdateJob[];
}

export function resetSavedState(projectRoot: string): StateResetResult {
  const stateFile = join(projectRoot, ".dependency-night-watch", "state.json");
  if (!existsSync(stateFile)) throw new Error(`No saved state found at ${stateFile}`);

  const originalState = readFileSync(stateFile, "utf8");
  const state = JSON.parse(originalState) as ProgressState;
  if (state.version !== 1 || !Array.isArray(state.jobs)) throw new Error("Saved state has an unsupported format");

  const backupDirectory = join(projectRoot, "runs", "dev-tests");
  mkdirSync(backupDirectory, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = join(backupDirectory, `state-before-reset-${stamp}-${process.pid}.json`);
  copyFileSync(stateFile, backupPath, constants.COPYFILE_EXCL);

  const requeuedJobs: UpdateJob[] = [];
  for (const job of state.jobs) {
    const status = String(job.status);
    if (!["skipped", "failed", "retry_later"].includes(status) && job.phase !== "tests_failed") continue;
    job.status = "queued";
    job.phase = "queued";
    job.attempts = 0;
    job.testFailures = [];
    delete job.error;
    requeuedJobs.push(job);
  }

  state.lastStep = "maintenance.state.reset";
  state.updatedAt = timestampWithOffset();
  const temporary = `${stateFile}.reset.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, stateFile);

  return { backupPath, requeuedJobs, queue: state.jobs.filter((job) => job.status === "queued") };
}
