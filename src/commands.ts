import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { AppConfig } from "./types.js";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class CommandError extends Error {
  constructor(readonly command: string, readonly result: CommandResult) {
    const output = `${result.stderr}\n${result.stdout}`.trim().slice(-8_000);
    super(`${command} exited ${result.code}${output ? `: ${output}` : ""}`);
    this.name = "CommandError";
  }
}

export function runRaw(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; shell?: boolean }
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const environment = options.env ?? process.env;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: command === "git" ? gitEnvironment(environment) : environment,
      shell: options.shell ?? (process.platform === "win32"),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timeout = options.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs);
    child.once("error", (error) => {
      if (timeout) clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      if (timeout) clearTimeout(timeout);
      const result = { code: timedOut ? 124 : (code ?? 1), stdout, stderr: timedOut ? `${stderr}\nCommand timed out.` : stderr };
      resolve(result);
    });
  });
}

export async function runChecked(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; shell?: boolean }
): Promise<CommandResult> {
  const result = await runRaw(command, args, options);
  if (result.code !== 0) throw new CommandError(command, result);
  return result;
}

export const npmCommand = (): string => process.platform === "win32" ? "npm.cmd" : "npm";

function gitOnPath(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return { ...environment };
  const pathKey = Object.keys(environment).find((key) => key.toLowerCase() === "path") ?? "Path";
  const currentPath = environment[pathKey] ?? "";
  const currentEntries = currentPath.split(delimiter).filter(Boolean);
  const candidates = [
    join(environment.ProgramFiles ?? "C:\\Program Files", "Git", "cmd"),
    join(environment["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "cmd")
  ];
  const installed = [...new Set(candidates)].filter((directory) => existsSync(join(directory, "git.exe")));
  const additions = installed.filter((directory) => !currentEntries.some((entry) => entry.toLowerCase() === directory.toLowerCase()));
  if (additions.length === 0) return { ...environment };
  return { ...environment, [pathKey]: [...additions, ...currentEntries].join(delimiter) };
}

export function gitEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const token = environment.GITHUB_TOKEN ?? environment.GH_TOKEN;
  const withGit = gitOnPath(environment);
  if (!token) return withGit;
  const authorization = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    ...withGit,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${authorization}`
  };
}

export async function withGitHubRateLimitRetry<T>(
  operation: () => Promise<T>,
  maxRetries: number,
  onWait: (attempt: number, delayMs: number) => Promise<void>
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const limited = /rate.?limit|secondary rate|abuse detection|HTTP 429/i.test(message);
      if (!limited || attempt >= maxRetries) throw error;
      const delayMs = Math.min(1_000 * (2 ** attempt), 60_000);
      await onWait(attempt + 1, delayMs);
    }
  }
}
