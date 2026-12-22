import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resetSavedState } from "../src/state-reset.js";
import type { ProgressState, UpdateJob } from "../src/types.js";

function createJob(status: UpdateJob["status"], phase: UpdateJob["phase"], id: string): UpdateJob {
  return {
    id,
    packageName: id,
    current: "1.0.0",
    wanted: "1.0.1",
    latest: "1.0.1",
    risk: "patch",
    branch: `chore/${id}`,
    status,
    phase,
    attempts: 3,
    testFailures: ["old failure"],
    error: "old error"
  };
}

test("reset backs up saved state and requeues failed jobs without touching completed jobs", () => {
  const root = mkdtempSync(join(tmpdir(), "dependency-night-watch-reset-"));
  try {
    const stateDirectory = join(root, ".dependency-night-watch");
    mkdirSync(stateDirectory, { recursive: true });
    const state: ProgressState = {
      version: 1,
      targetRepoUrl: "https://github.com/owner/repo.git",
      jobs: [
        createJob("skipped", "tests_failed", "skipped"),
        createJob("retry_later", "applied", "retry-later"),
        createJob("updated", "tests_passed", "updated"),
        createJob("pr_open", "pr_open", "pr-open")
      ],
      cycle: 4,
      lastStep: "cycle.completed",
      updatedAt: "2026-01-01T00:00:00.000+00:00"
    };
    const original = `${JSON.stringify(state, null, 2)}\n`;
    writeFileSync(join(stateDirectory, "state.json"), original, "utf8");

    const result = resetSavedState(root);
    const backup = readFileSync(result.backupPath, "utf8");
    const saved = JSON.parse(readFileSync(join(stateDirectory, "state.json"), "utf8")) as ProgressState;

    assert.equal(backup, original);
    assert.deepEqual(result.requeuedJobs.map((job) => job.id), ["skipped", "retry-later"]);
    assert.deepEqual(result.queue.map((job) => job.id), ["skipped", "retry-later"]);
    assert.deepEqual(saved.jobs.map((job) => job.status), ["queued", "queued", "updated", "pr_open"]);
    assert.deepEqual(saved.jobs[0]?.testFailures, []);
    assert.equal(saved.jobs[0]?.attempts, 0);
    assert.equal(saved.jobs[0]?.error, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
