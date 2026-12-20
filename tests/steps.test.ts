import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StepJournal, timestampWithOffset } from "../src/steps.js";
import { withGitHubRateLimitRetry } from "../src/commands.js";

test("checkpoint state survives a fresh journal instance and logs an explicit offset", async () => {
  const root = mkdtempSync(join(tmpdir(), "dependency-night-watch-"));
  try {
    const journal = new StepJournal(root);
    const state = journal.load("https://github.com/owner/repo.git");
    state.cycle = 1;
    await journal.record(state, "test.checkpoint", { packageName: "example" });
    state.cycle = 2;
    await journal.record(state, "test.checkpoint.replaced", { packageName: "example" });
    const resumed = new StepJournal(root).load("https://github.com/owner/repo.git");
    assert.equal(resumed.lastStep, "test.checkpoint.replaced");
    assert.equal(resumed.cycle, 2);
    assert.throws(() => new StepJournal(root).load("https://github.com/other/repo.git"), /does not match/);
    const lines = readFileSync(journal.logFile, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    const event = JSON.parse(lines[1] ?? "{}") as { timestamp: string; step: string };
    assert.equal(event.step, "test.checkpoint.replaced");
    assert.match(event.timestamp, /[+-]\d{2}:\d{2}$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("offset timestamp uses ISO date and explicit numeric timezone", () => {
  assert.match(timestampWithOffset(new Date("2026-01-02T03:04:05.006Z")), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
});

test("GitHub rate-limit retry backs off and then returns the successful response", async () => {
  let calls = 0;
  const waits: number[] = [];
  const result = await withGitHubRateLimitRetry(async () => {
    calls += 1;
    if (calls === 1) throw new Error("API rate limit exceeded");
    return "ok";
  }, 2, async (_attempt, delayMs) => { waits.push(delayMs); });
  assert.equal(result, "ok");
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1_000]);
});
