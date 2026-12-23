import { agent, createOmega, createProviderFromModel } from "@future-agi/omega-core";
import { InMemoryMemoryStore } from "@future-agi/omega-memory";
import { defineHarness } from "@future-agi/omega-sdk";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig, OmegaRuntime, UpdateJob } from "./types.js";

export const ROLE_DESCRIPTIONS = {
  scout: "Inspect npm outdated results, rank risk patch before minor before major, and queue stable update jobs.",
  fixer: "Apply dependency updates on the shared batch branch, repair breakage, and trust the target repository test result.",
  reporter: "Report only verified outcomes, open review-only pull requests for passing work, and never merge."
} as const;

export async function startOmegaRuntime(config: AppConfig): Promise<OmegaRuntime> {
  const dataDir = join(config.projectRoot, ".dependency-night-watch");
  mkdirSync(dataDir, { recursive: true });
  const model = config.model;
  const roles = [
    agent({ id: "scout", name: "Scout", instructions: ROLE_DESCRIPTIONS.scout, model }),
    agent({ id: "fixer", name: "Fixer", instructions: ROLE_DESCRIPTIONS.fixer, model }),
    agent({ id: "reporter", name: "Reporter", instructions: ROLE_DESCRIPTIONS.reporter, model })
  ];
  const team = createOmega({
    agents: roles,
    defaultAgent: "scout",
    ...(model === "echo" ? {} : { providers: [createProviderFromModel(model)] })
  });
  void team;

  const harness = await defineHarness({
    name: "dependency-night-watch",
    rootDir: join(dataDir, "omega-harness"),
    sandbox: "local"
  }).start();
  const memory = new InMemoryMemoryStore({ lexical: true });

  return {
    stop: () => harness.stop(),
    async rememberSkip(job: UpdateJob): Promise<void> {
      await memory.put({
        scope: "user",
        ownerId: "dependency-night-watch",
        content: `${job.packageName}@${job.latest} skipped: ${job.error ?? job.testFailures.join("; ")}`,
        tags: ["dependency-update", "skipped", job.risk],
        importance: 0.7
      });
    }
  };
}
