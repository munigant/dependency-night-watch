import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CommandError, gitEnvironment, npmCommand, runChecked, runRaw } from "./commands.js";
import type { AppConfig, ProgressState, UpdateJob } from "./types.js";
import type { StepJournal } from "./steps.js";
import type { OmegaRuntime } from "./types.js";

export function declaredTarget(repoPath: string, packageName: string, target: string): boolean {
  const path = join(repoPath, "package.json");
  if (!existsSync(path)) return false;
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, string>>;
  const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  return sections.some((section) => {
    const range = manifest[section]?.[packageName];
    const found = range?.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1];
    return found === target;
  });
}

async function baseBranch(config: AppConfig): Promise<string> {
  if (config.baseBranch) return config.baseBranch;
  const result = await runRaw("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], { cwd: config.targetPath });
  return result.code === 0 ? result.stdout.trim().split("/").at(-1) ?? "main" : "main";
}

async function ensureBranch(config: AppConfig, job: UpdateJob): Promise<void> {
  await runChecked("git", ["fetch", "origin"], { cwd: config.targetPath });
  const local = await runRaw("git", ["show-ref", "--verify", `refs/heads/${job.branch}`], { cwd: config.targetPath });
  if (local.code === 0) {
    await runChecked("git", ["switch", job.branch], { cwd: config.targetPath });
    return;
  }
  const remote = await runRaw("git", ["ls-remote", "--exit-code", "--heads", "origin", job.branch], { cwd: config.targetPath });
  if (remote.code === 0) {
    await runChecked("git", ["switch", "--track", "-c", job.branch, `origin/${job.branch}`], { cwd: config.targetPath });
    return;
  }
  const base = await baseBranch(config);
  const baseLocal = await runRaw("git", ["show-ref", "--verify", `refs/heads/${base}`], { cwd: config.targetPath });
  if (baseLocal.code === 0) {
    await runChecked("git", ["switch", base], { cwd: config.targetPath });
    await runChecked("git", ["pull", "--ff-only", "origin", base], { cwd: config.targetPath });
  } else {
    await runChecked("git", ["switch", "--track", "-c", base, `origin/${base}`], { cwd: config.targetPath });
  }
  await runChecked("git", ["switch", "-c", job.branch], { cwd: config.targetPath });
}

function promptFor(job: UpdateJob, targetPath: string, previousFailure?: string): string {
  return [
    `In ${targetPath}, change the declared ${job.packageName} dependency from ${job.wanted} (installed version reported as ${job.current}) to ${job.latest}.`,
    `This is a ${job.risk} update. Use the repository's package manager and lockfile conventions (npm install ${job.packageName}@${job.latest} --registry=https://registry.npmjs.org), and fix any breakage caused by this update.`,
    `Before finishing, verify package.json declares ${job.packageName} at ${job.latest} and the lockfile is updated. Do not report success if those files still declare another version.`,
    previousFailure ? `The prior attempt failed: ${previousFailure}. Diagnose and fix that failure before returning.` : "",
    "Keep changes scoped to this dependency and necessary fixes. Do not create, push, or merge a pull request; do not enable auto-merge. The orchestrator runs the tests and handles review-only PR creation."
  ].filter(Boolean).join("\n");
}

function safeChildEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key)) delete env[key];
  }
  return env;
}

function tirionEnvironment(): NodeJS.ProcessEnv {
  return gitEnvironment(safeChildEnvironment());
}

export function tirionArguments(prompt: string): string[] {
  return ["--access", "workspace", "--allow-network=registry.npmjs.org", "--prompt", prompt];
}

async function retryLater(job: UpdateJob, state: ProgressState, journal: StepJournal, stage: string, error: unknown): Promise<void> {
  job.status = "retry_later";
  job.error = error instanceof Error ? error.message : String(error);
  await journal.record(state, "fixer.job.retry_later", { jobId: job.id, packageName: job.packageName, stage, reason: job.error });
}

async function skip(job: UpdateJob, state: ProgressState, journal: StepJournal, runtime: OmegaRuntime): Promise<void> {
  job.status = "skipped";
  job.error ??= job.testFailures.at(-1) ?? "Tests did not pass within the configured retry limit.";
  await journal.record(state, "fixer.job.skipped", { jobId: job.id, packageName: job.packageName, reason: job.error });
  try {
    await runtime.rememberSkip(job);
  } catch (error) {
    await journal.record(state, "fixer.memory.warning", { jobId: job.id, message: error instanceof Error ? error.message : String(error) });
  }
}

export async function fixJob(
  config: AppConfig,
  state: ProgressState,
  job: UpdateJob,
  journal: StepJournal,
  runtime: OmegaRuntime
): Promise<void> {
  if (job.status === "updated" || job.status === "pr_open" || job.status === "skipped") return;
  job.status = "working";
  if (job.phase === "queued" || job.phase === "branching") {
    job.phase = "branching";
    await journal.record(state, "fixer.branch.started", { jobId: job.id, branch: job.branch });
    await ensureBranch(config, job);
    job.phase = "branch_ready";
    await journal.record(state, "fixer.branch.ready", { jobId: job.id, branch: job.branch });
  } else {
    await ensureBranch(config, job);
  }

  if (job.phase === "tests_passed" && !declaredTarget(config.targetPath, job.packageName, job.latest)) {
    job.phase = "branch_ready";
    await journal.record(state, "fixer.update.recovery_required", { jobId: job.id, packageName: job.packageName, expected: job.latest });
  }
  if (job.phase === "tests_passed" || ["committing", "committed", "pushing", "pushed", "opening_pr", "pr_open"].includes(job.phase)) {
    job.status = "updated";
    return;
  }
  while (job.testFailures.length <= config.maxTestRetries) {
    if (job.phase === "applying" && declaredTarget(config.targetPath, job.packageName, job.latest)) {
      job.phase = "applied";
      await journal.record(state, "fixer.update.recovered", { jobId: job.id, packageName: job.packageName });
    }
    if (job.phase !== "applied" && job.phase !== "testing") {
      job.attempts += 1;
      job.phase = "applying";
      await journal.record(state, "fixer.tirion.started", { jobId: job.id, packageName: job.packageName, attempt: job.attempts });
      try {
        const prompt = promptFor(job, config.targetPath, job.testFailures.at(-1) ?? job.error);
        const executable = process.platform === "win32" ? "tirion.exe" : "tirion";
        const args = tirionArguments(prompt);
        await journal.record(state, "fixer.tirion.invocation", { jobId: job.id, executable, args, access: "workspace", networkHost: "registry.npmjs.org", shell: false });
        await runChecked(executable, args, { cwd: config.targetPath, env: tirionEnvironment(), timeoutMs: 30 * 60_000, shell: false });
        if (!declaredTarget(config.targetPath, job.packageName, job.latest)) {
          job.phase = "branch_ready";
          await retryLater(job, state, journal, "tirion verification", new Error(`Tirion completed without setting ${job.packageName} to ${job.latest} in package.json`));
          return;
        }
        job.phase = "applied";
        delete job.error;
        await journal.record(state, "fixer.tirion.completed", { jobId: job.id, attempt: job.attempts });
      } catch (error) {
        job.phase = "branch_ready";
        await retryLater(job, state, journal, "tirion", error);
        return;
      }
    }

    job.phase = "testing";
    await journal.record(state, "fixer.tests.started", { jobId: job.id, attempt: job.attempts });
    try {
      await runChecked(npmCommand(), ["ci"], { cwd: config.targetPath, env: safeChildEnvironment(), timeoutMs: config.testTimeoutMs });
    } catch (error) {
      job.phase = "applied";
      await retryLater(job, state, journal, "npm ci", error);
      return;
    }
    try {
      await runChecked(npmCommand(), ["test"], { cwd: config.targetPath, env: safeChildEnvironment(), timeoutMs: config.testTimeoutMs });
      job.phase = "tests_passed";
      job.status = "updated";
      delete job.error;
      await journal.record(state, "fixer.tests.passed", { jobId: job.id, packageName: job.packageName });
      return;
    } catch (error) {
      if (!(error instanceof CommandError)) {
        job.phase = "applied";
        await retryLater(job, state, journal, "npm test launch", error);
        return;
      }
      const message = error.message;
      job.testFailures.push(`Attempt ${job.attempts}: ${message}`);
      job.error = message;
      job.phase = "tests_failed";
      await journal.record(state, "fixer.tests.failed", { jobId: job.id, attempt: job.attempts, reason: message });
      if (job.testFailures.length > config.maxTestRetries) break;
    }
  }
  await skip(job, state, journal, runtime);
}
