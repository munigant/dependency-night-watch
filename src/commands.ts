import { spawn } from "node:child_process";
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
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: process.platform === "win32",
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
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }
): Promise<CommandResult> {
  const result = await runRaw(command, args, options);
  if (result.code !== 0) throw new CommandError(command, result);
  return result;
}

export const npmCommand = (): string => process.platform === "win32" ? "npm.cmd" : "npm";

export function ghEnvironment(config: AppConfig): NodeJS.ProcessEnv {
  return { ...process.env, GH_TOKEN: config.githubToken, GITHUB_TOKEN: config.githubToken };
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
      const limited = /rate.?limit|secondary rate|abuse detection|HTTP 429|HTTP 403/i.test(message);
      if (!limited || attempt >= maxRetries) throw error;
      const delayMs = Math.min(1_000 * (2 ** attempt), 60_000);
      await onWait(attempt + 1, delayMs);
    }
  }
}
