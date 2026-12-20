import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProgressState } from "./types.js";

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

export function timestampWithOffset(date = new Date()): string {
  const minutesEast = -date.getTimezoneOffset();
  const sign = minutesEast >= 0 ? "+" : "-";
  const offset = Math.abs(minutesEast);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(offset / 60))}:${pad(offset % 60)}`;
}

export class StepJournal {
  readonly stateFile: string;
  readonly logFile: string;

  constructor(private readonly root: string) {
    const runs = join(root, "runs");
    mkdirSync(runs, { recursive: true });
    mkdirSync(join(root, ".dependency-night-watch"), { recursive: true });
    this.stateFile = join(root, ".dependency-night-watch", "state.json");
    const safeTime = new Date().toISOString().replace(/[:.]/g, "-");
    this.logFile = join(runs, `run-${safeTime}-${process.pid}.jsonl`);
  }

  load(targetRepoUrl: string): ProgressState {
    try {
      const saved = JSON.parse(readFileSync(this.stateFile, "utf8")) as ProgressState;
      if (saved.version !== 1 || saved.targetRepoUrl !== targetRepoUrl || !Array.isArray(saved.jobs)) {
        throw new Error("Saved state does not match this project or target repository");
      }
      return saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, targetRepoUrl, jobs: [], cycle: 0, lastStep: "created", updatedAt: timestampWithOffset() };
      }
      throw error;
    }
  }

  async record(state: ProgressState, step: string, details: Record<string, unknown> = {}): Promise<void> {
    state.lastStep = step;
    state.updatedAt = timestampWithOffset();
    const temporary = `${this.stateFile}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, this.stateFile);
    appendFileSync(this.logFile, `${JSON.stringify({ timestamp: state.updatedAt, step, ...details })}\n`, "utf8");
  }
}
