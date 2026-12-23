import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runChecked, runRaw, withGitHubRateLimitRetry } from "./commands.js";
import { timestampWithOffset, type StepJournal } from "./steps.js";
import type { AppConfig, ProgressState, UpdateJob } from "./types.js";

async function resolvedBase(config: AppConfig): Promise<string> {
  if (config.baseBranch) return config.baseBranch;
  const result = await runRaw("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], { cwd: config.targetPath });
  return result.code === 0 ? result.stdout.trim().split("/").at(-1) ?? "main" : "main";
}

async function withRateLimit<T>(
  config: AppConfig,
  state: ProgressState,
  journal: StepJournal,
  label: string,
  fn: () => Promise<T>
): Promise<T> {
  return withGitHubRateLimitRetry(fn, config.githubApiRetries, async (attempt, delayMs) => {
    await journal.record(state, "reporter.github.rate_limit_wait", { label, attempt, delayMs });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  });
}

async function githubRequest<T>(
  config: AppConfig,
  state: ProgressState,
  journal: StepJournal,
  label: string,
  path: string,
  method: "GET" | "POST" = "GET",
  body?: Record<string, string>
): Promise<T> {
  return withRateLimit(config, state, journal, label, async () => {
    const response = await fetch(`https://api.github.com/repos/${config.targetRepoSlug}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${config.githubToken}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const responseBody = await response.text();
    const rateLimited = response.status === 429 ||
      (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || /rate limit|abuse detection/i.test(responseBody)));
    if (!response.ok) {
      const kind = rateLimited ? "rate limit" : "request";
      throw new Error(`GitHub API ${kind} HTTP ${response.status}: ${responseBody}`);
    }
    return (responseBody ? JSON.parse(responseBody) : undefined) as T;
  });
}

export function batchPullRequestTitle(jobs: UpdateJob[]): string {
  const primary = jobs[0];
  if (!primary) throw new Error("Cannot build a pull request for an empty dependency batch");
  return jobs.length === 1
    ? `chore(deps): update ${primary.packageName} to ${primary.latest}`
    : `chore(deps): update ${jobs.length} dependencies`;
}

async function openPullRequest(config: AppConfig, jobs: UpdateJob[], state: ProgressState, journal: StepJournal): Promise<string> {
  const primary = jobs[0];
  if (!primary) throw new Error("Cannot open a pull request for an empty dependency batch");
  const [owner] = config.targetRepoSlug.split("/");
  const query = new URLSearchParams({ state: "open", head: `${owner}:${primary.branch}`, per_page: "100" });
  const existing = await githubRequest<Array<{ html_url: string }>>(
    config, state, journal, "pr-list", `/pulls?${query.toString()}`
  );
  if (existing[0]?.html_url) return existing[0].html_url;

  const base = await resolvedBase(config);
  const title = batchPullRequestTitle(jobs);
  const body = [
    "## Dependency updates",
    ...jobs.map((job) => `- **${job.packageName}**: \`${job.current}\` → \`${job.latest}\` (${job.risk})`),
    "",
    "- Validation: `npm ci` and `npm test` passed for the complete batch.",
    "",
    "This pull request was opened by dependency-night-watch for human review. It will not be merged automatically."
  ].join("\n");
  const created = await githubRequest<{ html_url: string }>(
    config, state, journal, "pr-create", "/pulls", "POST", { title, head: primary.branch, base, body }
  );
  return created.html_url;
}

async function commitAndPush(
  config: AppConfig,
  jobs: UpdateJob[],
  state: ProgressState,
  journal: StepJournal
): Promise<void> {
  const primary = jobs[0];
  if (!primary) throw new Error("Cannot commit an empty dependency batch");
  if (jobs.some((job) => job.branch !== primary.branch)) throw new Error("Dependency batch jobs must share one branch");
  const jobIds = jobs.map((job) => job.id);
  const packages = jobs.map((job) => job.packageName);
  const base = await resolvedBase(config);
  await runChecked("git", ["fetch", "origin", base], { cwd: config.targetPath });
  const status = await runChecked("git", ["status", "--porcelain"], { cwd: config.targetPath });
  const commits = await runChecked("git", ["rev-list", "--count", `origin/${base}..HEAD`], { cwd: config.targetPath });
  if (status.stdout.trim()) {
    for (const job of jobs) job.phase = "committing";
    await journal.record(state, "reporter.commit.started", { jobIds, packages, branch: primary.branch });
    await runChecked("git", ["add", "-A"], { cwd: config.targetPath });
    const staged = await runChecked("git", ["diff", "--cached", "--quiet"], { cwd: config.targetPath }).catch(async (error: unknown) => {
      if (error instanceof Error && /exited 1/.test(error.message)) return { stdout: "changes", stderr: "", code: 1 };
      throw error;
    });
    if (staged.code === 0) throw new Error(`No changes to commit for dependency batch: ${packages.join(", ")}`);
    await runChecked("git", ["commit", "-m", `chore(deps): update ${jobs.length} dependencies`], { cwd: config.targetPath });
    for (const job of jobs) job.phase = "committed";
    await journal.record(state, "reporter.commit.completed", { jobIds, packages, branch: primary.branch });
  } else if (Number(commits.stdout.trim()) > 0) {
    for (const job of jobs) job.phase = "committed";
    await journal.record(state, "reporter.commit.recovered", { jobIds, packages, branch: primary.branch });
  } else {
    throw new Error(`No update changes are available to commit for dependency batch: ${packages.join(", ")}`);
  }

  const localHead = (await runChecked("git", ["rev-parse", "HEAD"], { cwd: config.targetPath })).stdout.trim();
  const remote = await runRaw("git", ["ls-remote", "--heads", "origin", primary.branch], { cwd: config.targetPath });
  const remoteHead = remote.code === 0 ? remote.stdout.trim().split(/\s+/)[0] : undefined;
  if (remoteHead !== localHead) {
    for (const job of jobs) job.phase = "pushing";
    await journal.record(state, "reporter.push.started", { jobIds, packages, branch: primary.branch });
    await runChecked("git", ["push", "--set-upstream", "origin", primary.branch], { cwd: config.targetPath });
  }
  for (const job of jobs) job.phase = "pushed";
  await journal.record(state, "reporter.push.completed", { jobIds, packages, branch: primary.branch });
}

export async function reportJobs(
  config: AppConfig,
  state: ProgressState,
  jobs: UpdateJob[],
  journal: StepJournal
): Promise<void> {
  if (jobs.length === 0) return;
  const primary = jobs[0];
  if (!primary) return;
  if (jobs.some((job) => job.branch !== primary.branch)) throw new Error("Cannot report dependency jobs from different branches together");
  const reportablePhases = new Set(["tests_passed", "committing", "committed", "pushing", "pushed", "opening_pr", "pr_open"]);
  const invalid = jobs.find((job) => !reportablePhases.has(job.phase));
  if (invalid) throw new Error(`Refusing to open a PR for ${invalid.packageName}: passing tests are not checkpointed.`);
  const jobIds = jobs.map((job) => job.id);
  const packages = jobs.map((job) => job.packageName);
  try {
    if (jobs.some((job) => ["tests_passed", "committing", "committed", "pushing"].includes(job.phase))) {
      await commitAndPush(config, jobs, state, journal);
    }
    for (const job of jobs) job.phase = "opening_pr";
    await journal.record(state, "reporter.pr.lookup.started", { jobIds, packages, branch: primary.branch });
    const url = await openPullRequest(config, jobs, state, journal);
    for (const job of jobs) {
      job.pullRequestUrl = url;
      job.phase = "pr_open";
      job.status = "pr_open";
      delete job.error;
    }
    await journal.record(state, "reporter.pr.open", { jobIds, packages, branch: primary.branch, pullRequestUrl: url });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const job of jobs) job.error = reason;
    await journal.record(state, "reporter.pr.failed", { jobIds, packages, branch: primary.branch, reason });
    throw error;
  }
}

function reportText(state: ProgressState, date: string): string {
  const opened = state.jobs.filter((job) => job.status === "pr_open");
  const skipped = state.jobs.filter((job) => job.status === "skipped");
  const queued = state.jobs.filter((job) => job.status === "queued" || job.status === "retry_later" || job.status === "working" || job.status === "updated");
  const lines = [
    `# dependency-night-watch morning report — ${date}`,
    "",
    `Generated: ${timestampWithOffset()}`,
    "",
    "## Updated and opened for review",
    ...(opened.length ? opened.map((job) => `- **${job.packageName}** ${job.current} → ${job.latest} (${job.risk}); tests passed; [PR](${job.pullRequestUrl}).`) : ["- None."]),
    "",
    "## Failed or skipped",
    ...(skipped.length ? skipped.map((job) => `- **${job.packageName}** → ${job.latest}: ${job.error ?? job.testFailures.at(-1) ?? "skipped; reason unavailable"}`) : ["- None."]),
    "",
    "## Still in progress",
    ...(queued.length ? queued.map((job) => `- **${job.packageName}** → ${job.latest}: ${job.phase} (not yet reported as complete).`) : ["- None."]),
    "",
    "## Approval needed",
    ...(opened.length ? ["- Human review and approval are required on each listed PR. No merge was attempted."] : []),
    ...(skipped.length ? ["- Investigate the skipped jobs and their failing test/agent evidence before deciding whether to retry or update manually."] : []),
    ...(!opened.length && !skipped.length && !queued.length ? ["- None; no outstanding update or pull request needs approval."] : []),
    ""
  ];
  return `${lines.join("\n")}\n`;
}

export function writeMorningReport(projectRoot: string, state: ProgressState): string {
  const runs = join(projectRoot, "runs");
  mkdirSync(runs, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const path = join(runs, `morning-report-${date}.md`);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, reportText(state, date), { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  appendFileSync(join(runs, "reports.jsonl"), `${JSON.stringify({ timestamp: timestampWithOffset(), report: path })}\n`);
  return path;
}
