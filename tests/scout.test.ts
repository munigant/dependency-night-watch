import assert from "node:assert/strict";
import { test } from "node:test";
import { assignBatchBranch, classifyRisk, createUpdateJob, parseAndRankOutdated } from "../src/scout.js";
import { repositorySlug } from "../src/config.js";

const sample = JSON.stringify({
  "@scope/major": { current: "1.8.0", wanted: "1.8.2", latest: "2.0.0" },
  "minor-lib": { current: "4.1.0", wanted: "4.5.0", latest: "4.5.0" },
  "patch-lib": { current: "3.2.1", wanted: "3.2.8", latest: "3.2.8" }
});

test("ranks patch before minor before major, with stable package-name ties", () => {
  assert.deepEqual(parseAndRankOutdated(sample).map(({ packageName, risk }) => [packageName, risk]), [
    ["patch-lib", "patch"],
    ["minor-lib", "minor"],
    ["@scope/major", "major"]
  ]);
});

test("classifies unparsable versions conservatively as major", () => {
  assert.equal(classifyRisk("1.2.3", "latest"), "major");
  assert.equal(classifyRisk("1.2.3", "1.2.4"), "patch");
  assert.equal(classifyRisk("1.2.3", "1.3.0"), "minor");
  assert.equal(classifyRisk("1.2.3", "2.0.0"), "major");
});

test("job identity and branch are stable for an update", () => {
  const update = parseAndRankOutdated(sample)[0];
  assert.ok(update);
  const first = createUpdateJob(update);
  const again = createUpdateJob(update);
  assert.equal(first.id, again.id);
  assert.equal(first.branch, again.branch);
  assert.match(first.branch, /^chore\/dependency-night-watch\//);
});

test("assigns pending dependency jobs to one stable batch branch", () => {
  const jobs = parseAndRankOutdated(sample).map(createUpdateJob);
  const firstBranch = assignBatchBranch(jobs);
  assert.ok(firstBranch);
  assert.ok(jobs.every((job) => job.branch === firstBranch));

  const later = createUpdateJob({ packageName: "later", current: "1.0.0", wanted: "1.0.1", latest: "2.0.0", risk: "major" });
  const nextBranch = assignBatchBranch([...jobs, later]);
  assert.equal(nextBranch, firstBranch);
  assert.ok([...jobs, later].every((job) => job.branch === firstBranch));
});

test("accepts HTTPS and SSH GitHub clone URLs only", () => {
  assert.equal(repositorySlug("https://github.com/FutureAGI/omega.git"), "FutureAGI/omega");
  assert.equal(repositorySlug("git@github.com:FutureAGI/omega.git"), "FutureAGI/omega");
  assert.throws(() => repositorySlug("https://example.com/owner/repo.git"), /github\.com/);
});
