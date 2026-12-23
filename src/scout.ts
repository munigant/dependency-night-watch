import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { npmCommand, runChecked, runRaw } from "./commands.js";
import type { AppConfig, OutdatedDependency, ProgressState, Risk, UpdateJob } from "./types.js";
import type { StepJournal } from "./steps.js";

const RISK_ORDER: Record<Risk, number> = { patch: 0, minor: 1, major: 2 };

function numericVersion(value: string | undefined): number[] | undefined {
  if (!value) return undefined;
  const match = /^[v=^~<>=\s]*?(\d+)\.(\d+)\.(\d+)/i.exec(value.trim());
  return match ? match.slice(1).map(Number) : undefined;
}

export function classifyRisk(current: string | undefined, latest: string | undefined): Risk {
  const from = numericVersion(current);
  const to = numericVersion(latest);
  if (!from || !to) return "major";
  if (from[0] !== to[0]) return "major";
  if (from[1] !== to[1]) return "minor";
  return "patch";
}

export interface RankedUpdate {
  packageName: string;
  current: string;
  wanted: string;
  latest: string;
  risk: Risk;
}

export function parseAndRankOutdated(raw: string): RankedUpdate[] {
  if (!raw.trim()) return [];
  const parsed = JSON.parse(raw) as Record<string, OutdatedDependency>;
  return Object.entries(parsed)
    .filter(([, item]) => item && typeof item === "object" && Boolean(item.latest))
    .map(([packageName, item]) => ({
      packageName,
      current: item.current ?? "not-installed",
      wanted: item.wanted ?? item.latest ?? "unknown",
      latest: item.latest ?? "unknown",
      risk: classifyRisk(item.current, item.latest)
    }))
    .sort((a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk] || a.packageName.localeCompare(b.packageName));
}

function normalizedRemote(url: string): string {
  return url.trim().replace(/^git@github\.com:/i, "https://github.com/").replace(/\.git$/i, "").replace(/\/$/, "").toLowerCase();
}

export async function ensureTargetClone(config: AppConfig): Promise<void> {
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GH_TOKEN: config.githubToken, GITHUB_TOKEN: config.githubToken };
  if (!existsSync(config.targetPath)) {
    mkdirSync(dirname(config.targetPath), { recursive: true });
    const cloneUrl = `https://github.com/${config.targetRepoSlug}.git`;
    await runChecked("git", ["clone", "--", cloneUrl, config.targetPath], { cwd: config.projectRoot, env: gitEnv });
  }
  const gitDir = await runRaw("git", ["rev-parse", "--git-dir"], { cwd: config.targetPath });
  if (gitDir.code !== 0) throw new Error(`TARGET_REPO_PATH exists but is not a Git repository: ${config.targetPath}`);
  const origin = await runChecked("git", ["remote", "get-url", "origin"], { cwd: config.targetPath });
  if (normalizedRemote(origin.stdout) !== normalizedRemote(config.targetRepoUrl)) {
    throw new Error("The target clone's origin does not match TARGET_REPO_URL; refusing to operate on it.");
  }
  const authenticatedUrl = `https://github.com/${config.targetRepoSlug}.git`;
  if (normalizedRemote(origin.stdout) !== normalizedRemote(authenticatedUrl)) {
    await runChecked("git", ["remote", "set-url", "origin", authenticatedUrl], { cwd: config.targetPath, env: gitEnv });
  }
}

export function createUpdateJob(update: RankedUpdate): UpdateJob {
  const digest = createHash("sha1").update(`${update.packageName}@${update.latest}`).digest("hex").slice(0, 8);
  const packageSlug = update.packageName.replace(/^@/, "").replace(/[/.@]+/g, "-").toLowerCase();
  const versionSlug = update.latest.replace(/[^a-zA-Z0-9.-]/g, "-");
  return {
    id: `${packageSlug}-${digest}`,
    packageName: update.packageName,
    current: update.current,
    wanted: update.wanted,
    latest: update.latest,
    risk: update.risk,
    branch: `chore/dependency-night-watch/${packageSlug}-${versionSlug}-${digest}`,
    status: "queued",
    phase: "queued",
    attempts: 0,
    testFailures: []
  };
}

export function assignBatchBranch(jobs: UpdateJob[]): string | undefined {
  if (jobs.length === 0) return undefined;
  const branchCounts = new Map<string, number>();
  for (const job of jobs) branchCounts.set(job.branch, (branchCounts.get(job.branch) ?? 0) + 1);
  const sharedBranch = [...branchCounts.entries()]
    .filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  const branch = sharedBranch ?? (branchCounts.size === 1
    ? jobs[0]?.branch
    : `chore/dependency-night-watch/batch-${createHash("sha1").update(jobs.map((job) => job.id).sort().join("\n")).digest("hex").slice(0, 8)}`);
  if (!branch) return undefined;
  for (const job of jobs) job.branch = branch;
  return branch;
}

export async function scout(
  config: AppConfig,
  state: ProgressState,
  journal: StepJournal
): Promise<UpdateJob[]> {
  await journal.record(state, "scout.clone.started");
  await ensureTargetClone(config);
  await journal.record(state, "scout.clone.completed", { target: config.targetRepoSlug });
  await journal.record(state, "scout.outdated.started");
  const result = await runRaw(npmCommand(), ["outdated", "--json"], { cwd: config.targetPath, timeoutMs: 5 * 60_000 });
  if (result.code !== 0 && result.code !== 1) {
    throw new Error(`npm outdated failed with exit ${result.code}: ${result.stderr || result.stdout}`);
  }
  const discovered = parseAndRankOutdated(result.stdout).map(createUpdateJob);
  const known = new Set(state.jobs.map((job) => job.id));
  const added = discovered.filter((job) => !known.has(job.id));
  state.jobs.push(...added);
  const activeJobs = state.jobs.filter((job) => job.status === "queued" || job.status === "retry_later" || job.status === "working" || job.status === "updated");
  const batchBranch = assignBatchBranch(activeJobs);
  await journal.record(state, "scout.queue.saved", {
    discovered: discovered.length,
    added: added.length,
    batchBranch,
    batchSize: activeJobs.length,
    riskOrder: discovered.map((job) => `${job.risk}:${job.packageName}`)
  });
  return activeJobs;
}
