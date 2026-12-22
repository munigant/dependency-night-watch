export type Risk = "patch" | "minor" | "major";
export type JobStatus = "queued" | "working" | "retry_later" | "updated" | "skipped" | "pr_open";
export type JobPhase =
  | "queued"
  | "branching"
  | "branch_ready"
  | "applying"
  | "applied"
  | "testing"
  | "tests_failed"
  | "tests_passed"
  | "committing"
  | "committed"
  | "pushing"
  | "pushed"
  | "opening_pr"
  | "pr_open";

export interface UpdateJob {
  id: string;
  packageName: string;
  current: string;
  wanted: string;
  latest: string;
  risk: Risk;
  branch: string;
  status: JobStatus;
  phase: JobPhase;
  attempts: number;
  testFailures: string[];
  error?: string;
  pullRequestUrl?: string;
}

export interface ProgressState {
  version: 1;
  targetRepoUrl: string;
  jobs: UpdateJob[];
  cycle: number;
  lastStep: string;
  updatedAt: string;
}

export interface AppConfig {
  projectRoot: string;
  targetPath: string;
  targetRepoUrl: string;
  targetRepoSlug: string;
  githubToken: string;
  baseBranch: string | undefined;
  model: string;
  maxTestRetries: number;
  waitBetweenJobsMs: number;
  cycleWaitMs: number;
  githubApiRetries: number;
  testTimeoutMs: number;
}

export interface OutdatedDependency {
  current?: string;
  wanted?: string;
  latest?: string;
  dependent?: string;
  location?: string;
  [key: string]: unknown;
}

export interface OmegaRuntime {
  stop(): Promise<void>;
  rememberSkip(job: UpdateJob): Promise<void>;
}
