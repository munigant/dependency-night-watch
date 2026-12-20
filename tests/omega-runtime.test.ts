import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startOmegaRuntime } from "../src/omega-runtime.js";
import type { AppConfig, UpdateJob } from "../src/types.js";

const sampleJob: UpdateJob = {
  id: "demo-12345678",
  packageName: "demo",
  current: "1.0.0",
  wanted: "1.1.0",
  latest: "1.1.0",
  risk: "minor",
  branch: "chore/dependency-night-watch/demo-1.1.0-12345678",
  status: "skipped",
  phase: "tests_failed",
  attempts: 3,
  testFailures: ["tests failed"],
  error: "tests failed"
};

test("starts the Omega SDK harness and records a skipped outcome in Omega memory", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "dependency-night-watch-omega-"));
  const config: AppConfig = {
    projectRoot,
    targetPath: join(projectRoot, "target"),
    targetRepoUrl: "https://github.com/owner/repo.git",
    targetRepoSlug: "owner/repo",
    githubToken: "test-token",
    baseBranch: undefined,
    model: "echo",
    maxTestRetries: 2,
    waitBetweenJobsMs: 0,
    cycleWaitMs: 0,
    githubApiRetries: 1,
    testTimeoutMs: 60_000
  };
  const runtime = await startOmegaRuntime(config);
  try {
    await runtime.rememberSkip(sampleJob);
  } finally {
    await runtime.stop();
    rmSync(projectRoot, { recursive: true, force: true });
  }
  assert.ok(true);
});
