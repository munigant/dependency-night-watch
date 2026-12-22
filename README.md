# dependency-night-watch

A TypeScript/Node.js Omega team that checks one configured npm repository, applies updates on isolated branches, runs that repository's tests, and opens review-only pull requests. It never merges or enables auto-merge.

## Requirements

- Node.js 22.18 or later and npm.
- Git installed and available on `PATH`.
- The configured GitHub token must be able to clone/read the target, push branches, and create pull requests. GitHub REST API calls and HTTPS Git authentication use that token; the token is not passed to Tirion or target npm lifecycle scripts.
- Tirion CLI (`tirion`) installed and available on `PATH`; it must accept `tirion --prompt "..."`.
- A GitHub token with repository contents/write and pull-request permissions.
- A checked-out copy or clone of this project.

## Setup

```sh
npm install
copy .env.example .env
```

On macOS/Linux, use `cp .env.example .env` instead of `copy`. Edit `.env`:

- `TARGET_REPO_PATH`: local directory to clone the target into. It must either not exist or be a Git repository whose `origin` exactly matches `TARGET_REPO_URL`.
- `TARGET_REPO_URL`: GitHub HTTPS or SSH clone URL.
- `GITHUB_TOKEN`: a token permitted to push branches and open pull requests. The token is supplied to `gh` through its environment, never logged.
- `TARGET_BASE_BRANCH`: optional override; blank uses the remote's default branch.
- `OMEGA_MODEL`: model id attached to the registered Omega role specs (defaults to `echo`). A provider model such as `openai:gpt-4o-mini` can be configured; set provider credentials such as `OPENAI_API_KEY` in `.env` as appropriate. Package discovery, test gates, and PR decisions remain deterministic; Tirion is the coding agent.
- `MAX_TEST_RETRIES`, `WAIT_BETWEEN_JOBS_MS`, `CYCLE_WAIT_MS`, `GITHUB_API_RETRIES`, `TEST_TIMEOUT_MS`: tune retries and scheduling. Optional `MAX_CYCLES` bounds a continuous process.

Run one scan and drain the current queue:

```sh
npm run dev -- --once
```

Build and run continuously:

```sh
npm run build
npm start
```

Set `MAX_CYCLES` in the environment to bound a process for a fixed number of cycles. Stop with Ctrl+C; the next start resumes saved work. Test and build with `npm test` and `npm run build`.

## Agent flow

1. **Scout** validates/clones the configured target, runs `npm outdated --json`, classifies versions by semver risk, and queues patch updates before minor and major updates.
2. **Fixer** handles one queued package at a time. It creates/reuses a deterministic branch, invokes Tirion to make the requested dependency change and repair breakage, and runs `npm test`. Failed tests trigger the configured retries; exhausted jobs are skipped with their evidence preserved.
3. **Reporter** commits and pushes only test-passing updates, reuses an existing open PR when present, otherwise opens a PR, and writes `runs/morning-report-YYYY-MM-DD.md` with updated packages, skips/failures, and human approval still needed.

A reviewer must approve every PR before any merge. There is no merge, auto-merge, or merge-queue command in the worker.

## Recovery and logs

- `.dependency-night-watch/state.json` is the atomically replaced durable checkpoint. Job identity and phase are persisted before and after effects; branch, pushed-ref, and PR existence are checked when resuming.
- `runs/` contains JSONL step logs. Every entry includes a local timestamp with explicit UTC offset. Reports use the same folder.
- Omega `InMemoryMemoryStore` holds skip notes during the process. Durable skip reasons and every workflow phase are in the atomic JSON checkpoint; recovery does not depend on in-memory model memory.
- Job waits and cycle waits are configurable. GitHub API calls retry rate-limit responses with exponential backoff.

## SonarQube

`sonar-project.properties` scopes analysis to `src/` and the TypeScript tests. Run the repository's SonarQube scanner in an environment with its server URL/token configured. Local validation is `npm test`; this project does not claim a server-side Sonar quality-gate result unless that scanner runs successfully.
