# Implementation plan

## Deliverables

1. Create a standalone TypeScript/Node.js project named `dependency-night-watch` and install only the explicitly requested Future AGI Omega packages (never an `@omega/*` package).
2. Implement a Scout → Fixer → Reporter cycle for the target npm repository, with risk order patch, minor, major.
3. Persist each workflow transition atomically; on restart, resume unfinished work and check existing branches, commits, pushes, and pull requests before repeating effects.
4. Keep pull requests review-only: never merge, enable auto-merge, or request it.
5. Add offset-stamped step logs under `runs/`, configurable delays/retries, a candid morning report, `.env.example`, setup instructions, and SonarQube settings.
6. Add focused tests for update parsing/ranking and durable state transitions, then run build/tests and available quality checks.

## Build sequence

- Establish project metadata and configuration first.
- Implement durable storage and logging, then the Omega team roster and the three role workers.
- Add the continuous-cycle entry point, tests, docs, and SonarQube configuration.
- Install the named npm dependencies, compile, test, inspect the final diff, and correct any issues.

## Safety and recovery boundaries

- The target is a separate clone, validated against the configured GitHub URL.
- Each job has a stable identity and branch name. Persist intent before commands and completion immediately after; verify state in Git/GitHub before retrying.
- Failed updates are skipped with their test/agent error recorded. Only green jobs can reach the PR step.
- Secrets are not written to state or logs. GitHub access is delegated to `gh` using the configured token.
- The worker may create commits and pull requests, but the implementation contains no merge or auto-merge operation.
