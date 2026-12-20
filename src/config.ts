import "dotenv/config";
import { resolve } from "node:path";
import type { AppConfig } from "./types.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required .env setting: ${name}`);
  return value;
}

function numberSetting(name: string, fallback: number, minimum = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be a whole number greater than or equal to ${minimum}`);
  }
  return parsed;
}

export function repositorySlug(url: string): string {
  const normalized = url.trim().replace(/^git@github\.com:/i, "https://github.com/");
  const match = /^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(normalized);
  if (!match?.[1]) throw new Error("TARGET_REPO_URL must point to owner/repository on github.com");
  return match[1].replace(/\.git$/i, "");
}

export function loadConfig(projectRoot = process.cwd()): AppConfig {
  const targetRepoUrl = required("TARGET_REPO_URL");
  const targetRepoSlug = repositorySlug(targetRepoUrl);
  const token = (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "").trim();
  if (!token || token === "replace-me") throw new Error("Set GITHUB_TOKEN in .env");
  return {
    projectRoot,
    targetPath: resolve(projectRoot, required("TARGET_REPO_PATH")),
    targetRepoUrl,
    targetRepoSlug,
    githubToken: token,
    baseBranch: process.env.TARGET_BASE_BRANCH?.trim() || undefined,
    model: process.env.OMEGA_MODEL?.trim() || "echo",
    maxTestRetries: numberSetting("MAX_TEST_RETRIES", 2),
    waitBetweenJobsMs: numberSetting("WAIT_BETWEEN_JOBS_MS", 30_000),
    cycleWaitMs: numberSetting("CYCLE_WAIT_MS", 3_600_000),
    githubApiRetries: numberSetting("GITHUB_API_RETRIES", 5),
    testTimeoutMs: numberSetting("TEST_TIMEOUT_MS", 20 * 60_000, 1)
  };
}
