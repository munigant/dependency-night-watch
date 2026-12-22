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

async function openPullRequest(config: AppConfig, job: UpdateJob, state: ProgressState, journal: StepJournal): Promise<string> {
  const [owner] = config.targetRepoSlug.split("/");
  const query = new URLSearchParams({ state: "open", head: `${owner}:${job.branch}`, per_page: "100" });
  const existing = await githubRequest<Array<{ html_url: string }>>(
    config, state, journal, "pr-list", `/pulls?${query.toString()}`
  );
  if (existing[0]?.html_url) return existing[0].html_url;

  const base = await resolvedBase(config);
  const title = `chore(deps): update ${job.packageName} to ${job.latest}`;
  const body = [
    `## Dependency update`,
    `- Package: \`${job.packageName}\``,
    `- From: \`${job.current}\``,
    `- To: \`${job.latest}\``,
    `- Risk: **${job.risk}**`,
    `- Validation: \`npm ci\` and \`npm test\` passed on this branch.`,
    "",
    "This pull request was opened by dependency-night-watch for human review. It will not be merged automatically."
  ].join("\n");
  const created = await githubRequest<{ html_url: string }>(
    config, state, journal, "pr-create", "/pulls", "POST", { title, head: job.branch, base, body }
  );
  return created.html_url;
}

async function commitAndPush(
  config: AppConfig,
  job: UpdateJob,
  state: ProgressState,
  journal: StepJournal
): Promise<void> {
  const base = await resolvedBase(config);
  await runChecked("git", ["fetch", "origin", base], { cwd: config.targetPath });
  const status = await runChecked("git", ["status", "--porcelain"], { cwd: config.targetPath });
  const commits = await runChecked("git", ["rev-list", "--count", `origin/${base}..HEAD`], { cwd: config.targetPath });
  if (status.stdout.trim()) {
    job.phase = "committing";
    await journal.record(state, "reporter.commit.started", { jobId: job.id, branch: job.branch });
    await runChecked("git", ["add", "-A"], { cwd: config.targetPath });
    const staged = await runChecked("git", ["diff", "--cached", "--quiet"], { cwd: config.targetPath }).catch(async (error: unknown) => {
      if (error instanceof Error && /exited 1/.test(error.message)) return { stdout: "changes", stderr: "", code: 1 };
      throw error;
    });
    if (staged.code === 0) throw new Error(`No changes to commit for ${job.packageName}@${job.latest}`);
    await runChecked("git", ["commit", "-m", `chore(deps): update ${job.packageName} to ${job.latest}`], { cwd: config.targetPath });
    job.phase = "committed";
    await journal.record(state, "reporter.commit.completed", { jobId: job.id });
  } else if (Number(commits.stdout.trim()) > 0) {
    job.phase = "committed";
    await journal.record(state, "reporter.commit.recovered", { jobId: job.id });
  } else {
    throw new Error(`No update changes are available to commit for ${job.packageName}@${job.latest}`);
  }

  const localHead = (await runChecked("git", ["rev-parse", "HEAD"], { cwd: config.targetPath })).stdout.trim();
  const remote = await runRaw("git", ["ls-remote", "--heads", "origin", job.branch], { cwd: config.targetPath });
  const remoteHead = remote.code === 0 ? remote.stdout.trim().split(/\s+/)[0] : undefined;
  if (remoteHead !== localHead) {
    job.phase = "pushing";
    await journal.record(state, "reporter.push.started", { jobId: job.id, branch: job.branch });
    await runChecked("git", ["push", "--set-upstream", "origin", job.branch], { cwd: config.targetPath });
  }
  job.phase = "pushed";
  await journal.record(state, "reporter.push.completed", { jobId: job.id, branch: job.branch });
}

export async function reportJob(
  config: AppConfig,
  state: ProgressState,
  job: UpdateJob,
  journal: StepJournal
): Promise<void> {
  if (job.status === "pr_open" || job.status === "skipped") return;
  if (job.phase !== "tests_passed" && job.phase !== "committing" && job.phase !== "committed" && job.phase !== "pushing" && job.phase !== "pushed" && job.phase !== "opening_pr") {
    throw new Error(`Refusing to open a PR for ${job.packageName}: passing tests are not checkpointed.`);
  }
  const existingPhase = job.phase;
  try {
    if (existingPhase === "tests_passed" || existingPhase === "committing" || existingPhase === "committed" || existingPhase === "pushing") {
      await commitAndPush(config, job, state, journal);
    }
    job.phase = "opening_pr";
    await journal.record(state, "reporter.pr.lookup.started", { jobId: job.id, branch: job.branch });
    const url = await openPullRequest(config, job, state, journal);
    job.pullRequestUrl = url;
    job.phase = "pr_open";
    job.status = "pr_open";
    await journal.record(state, "reporter.pr.open", { jobId: job.id, packageName: job.packageName, pullRequestUrl: url });
  } catch (error) {
    job.error = error instanceof Error ? error.message : String(error);
    await journal.record(state, "reporter.pr.failed", { jobId: job.id, reason: job.error });
    throw error;
  }
}

function reportText(state: ProgressState, date: string): string {
  const opened = state.jobs.filter((job) => job.status === "pr_open");
  const skipped = state.jobs.filter((job) => job.status === "skipped");
  const queued = state.jobs.filter((job) => job.status === "queued" || job.status === "working" || job.status === "updated");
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
