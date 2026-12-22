import assert from "node:assert/strict";
import { test } from "node:test";
import { runChecked } from "../src/commands.js";

const prompt = 'Update only "example package" and keep the request in one argument.';

test("runChecked preserves a prompt as one argument without a shell", async () => {
  const result = await runChecked(process.execPath, [
    "-e",
    "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
    prompt
  ], { cwd: process.cwd(), shell: false });

  assert.deepEqual(JSON.parse(result.stdout), [prompt]);
});
