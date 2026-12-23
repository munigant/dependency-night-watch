import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { gitEnvironment, runChecked } from "../src/commands.js";

const prompt = 'Update only "example package" and keep the request in one argument.';

test("git child processes locate the installed Windows Git when it is absent from PATH", async () => {
  if (process.platform !== "win32") return;
  const candidates = [
    join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd"),
    join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "cmd")
  ];
  const gitDirectory = candidates.find((directory) => existsSync(join(directory, "git.exe")));
  if (!gitDirectory) return;
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "Path";
  const inheritedPath = process.env[pathKey] ?? "";
  const withoutGit = inheritedPath.split(delimiter).filter((entry) => entry.toLowerCase() !== gitDirectory.toLowerCase()).join(delimiter);
  const environment = { ...process.env, [pathKey]: withoutGit };
  const prepared = gitEnvironment(environment);
  assert.ok(prepared[pathKey]?.split(delimiter).some((entry) => entry.toLowerCase() === gitDirectory.toLowerCase()));
  const result = await runChecked("git", ["--version"], { cwd: process.cwd(), env: environment });
  assert.match(result.stdout, /git version/i);
});

test("runChecked preserves a prompt as one argument without a shell", async () => {
  const result = await runChecked(process.execPath, [
    "-e",
    "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
    prompt
  ], { cwd: process.cwd(), shell: false });

  assert.deepEqual(JSON.parse(result.stdout), [prompt]);
});
