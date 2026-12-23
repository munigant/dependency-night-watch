import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { batchPullRequestTitle, writeMorningReport } from "../src/reporter.js";
import type { ProgressState, UpdateJob } from "../src/types.js";

const updated: UpdateJob = {
  id: "left-pad-a1234567",
  packageName: "left-pad",
  current: "1.0.0",
  wanted: "1.1.0",
  latest: "1.1.0",
  risk: "minor",
  branch: "chore/dependency-night-watch/left-pad-1.1.0-a1234567",
  status: "pr_open",
  phase: "pr_open",
  attempts: 1,
  testFailures: [],
  pullRequestUrl: "https://github.com/owner/repo/pull/123"
};
const skipped: UpdateJob = {
  ...updated,
  id: "other-a1234567",
  packageName: "other",
  status: "skipped",
  phase: "tests_failed",
  testFailures: ["npm test failed"],
  error: "npm test failed"
};

test("batch pull request title represents several updates as one PR", () => {
  const second = { ...updated, id: "react-a1234567", packageName: "react", latest: "19.0.0" };
  assert.equal(batchPullRequestTitle([updated, second]), "chore(deps): update 2 dependencies");
});

test("morning report honestly lists successful PRs, failed packages, and human approval", () => {
  const root = mkdtempSync(join(tmpdir(), "dependency-night-watch-report-"));
  try {
    const state: ProgressState = {
      version: 1,
      targetRepoUrl: "https://github.com/owner/repo.git",
      jobs: [updated, skipped],
      cycle: 1,
      lastStep: "reporter.pr.open",
      updatedAt: "2026-01-01T00:00:00.000+00:00"
    };
    const first = writeMorningReport(root, state);
    const second = writeMorningReport(root, state);
    assert.equal(first, second);
    const body = readFileSync(first, "utf8");
    assert.match(body, /left-pad.*tests passed.*PR/);
    assert.match(body, /other.*npm test failed/);
    assert.match(body, /Human review and approval/);
    assert.doesNotMatch(body, /merged automatically/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
