import { loadConfig } from "./config.js";
import { fixJob } from "./fixer.js";
import { startOmegaRuntime } from "./omega-runtime.js";
import { reportJobs, writeMorningReport } from "./reporter.js";
import { scout } from "./scout.js";
import { StepJournal } from "./steps.js";
import type { AppConfig, ProgressState, UpdateJob } from "./types.js";

function pendingJobs(state: ProgressState): UpdateJob[] {
  return state.jobs.filter((job) => job.status === "queued" || job.status === "retry_later" || job.status === "working" || job.status === "updated");
}

async function runCycle(
  config: AppConfig,
  state: ProgressState,
  journal: StepJournal,
  runtime: Awaited<ReturnType<typeof startOmegaRuntime>>
): Promise<boolean> {
  state.cycle += 1;
  await journal.record(state, "cycle.started", { cycle: state.cycle });
  let failed = false;
  let jobs: UpdateJob[];
  try {
    jobs = await scout(config, state, journal);
  } catch (error) {
    failed = true;
    jobs = pendingJobs(state);
    await journal.record(state, "scout.failed", { message: error instanceof Error ? error.message : String(error) });
  }

  for (let index = 0; index < jobs.length; index += 1) {
    const job = jobs[index];
    if (!job) continue;
    try {
      await fixJob(config, state, job, journal, runtime);
      if (job.status === "retry_later") failed = true;
    } catch (error) {
      failed = true;
      job.status = "retry_later";
      job.error = error instanceof Error ? error.message : String(error);
      await journal.record(state, "team.job.retry_later", { jobId: job.id, packageName: job.packageName, phase: job.phase, reason: job.error });
    }
    if (index < jobs.length - 1 && config.waitBetweenJobsMs > 0) {
      await journal.record(state, "cycle.job_wait", { delayMs: config.waitBetweenJobsMs });
      await new Promise((resolve) => setTimeout(resolve, config.waitBetweenJobsMs));
    }
  }

  const batchBranch = jobs[0]?.branch;
  if (batchBranch && jobs.every((job) => job.branch === batchBranch)) {
    const batchJobs = state.jobs.filter((job) => job.branch === batchBranch && job.status !== "pr_open");
    const readyJobs = batchJobs.filter((job) => job.status === "updated");
    const batchReady = batchJobs.length > 0 && batchJobs.every((job) => job.status === "updated");
    if (batchReady && readyJobs.length > 0) {
      try {
        await reportJobs(config, state, readyJobs, journal);
      } catch (error) {
        failed = true;
        const reason = error instanceof Error ? error.message : String(error);
        for (const job of readyJobs) {
          job.status = "retry_later";
          job.error = reason;
        }
        await journal.record(state, "team.batch.retry_later", { branch: batchBranch, jobIds: readyJobs.map((job) => job.id), reason });
      }
    }
  }

  const reportPath = writeMorningReport(config.projectRoot, state);
  await journal.record(state, "reporter.morning_report.written", { path: reportPath, cycle: state.cycle });
  await journal.record(state, "cycle.completed", { cycle: state.cycle, failed, pending: pendingJobs(state).length });
  console.info(`Cycle ${state.cycle} complete. Morning report: ${reportPath}`);
  return !failed;
}

function cycleLimit(): number {
  const raw = process.env.MAX_CYCLES?.trim();
  if (!raw) return Number.POSITIVE_INFINITY;
  const count = Number(raw);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("MAX_CYCLES must be a positive whole number");
  return count;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const journal = new StepJournal(config.projectRoot);
  const state = journal.load(config.targetRepoUrl);
  const runtime = await startOmegaRuntime(config);
  const once = process.argv.includes("--once");
  const maxCycles = once ? 1 : cycleLimit();
  try {
    let cycles = 0;
    while (cycles < maxCycles) {
      const successful = await runCycle(config, state, journal, runtime);
      cycles += 1;
      if (once) {
        if (!successful) process.exitCode = 1;
        break;
      }
      if (cycles < maxCycles) {
        await journal.record(state, "cycle.wait", { delayMs: config.cycleWaitMs });
        await new Promise((resolve) => setTimeout(resolve, config.cycleWaitMs));
      }
    }
  } finally {
    await runtime.stop();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
