import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { declaredTarget, tirionArguments } from "../src/fixer.js";

test("Tirion receives workspace access and the prompt as one argument", () => {
  const prompt = "Change only this dependency and update its lockfile.";
  assert.deepEqual(tirionArguments(prompt), ["--access", "workspace", "--allow-network=registry.npmjs.org", "--prompt", prompt]);
});

test("declaredTarget checks the manifest, not whether node_modules is installed", () => {
  const root = mkdtempSync(join(tmpdir(), "dependency-night-watch-fixer-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { express: "^4.17.3" } }), "utf8");
    assert.equal(declaredTarget(root, "express", "4.17.3"), true);
    assert.equal(declaredTarget(root, "express", "5.3.0"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
