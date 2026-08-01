# PRD: Vue Agent Benchmark

## Goal

Build a local benchmark that measures how well coding agents resolve real
open-source Vue issues. The MVP runs one reproducible Vue core issue with
Copilot CLI, grades the solution with hidden deterministic tests, writes
structured JSON results, and displays them in a Vite + Vue dashboard.

The architecture must support future agents and Git repositories without
including those task packs or runtimes in the MVP.

## Users and context

A developer runs benchmarks locally from the CLI and uses a local dashboard to
inspect attempts and compare repeated runs. This is not a hosted service: it
has no accounts, remote workers, or shared result storage.

## Technology stack

Keep the reusable Supabase Evals approach, but remove all Supabase platform
simulation, MCP services, database tooling, and Supabase-specific scorers.

| Area | Technology |
| --- | --- |
| Runtime | Node.js 22+, TypeScript, pnpm workspaces |
| Agent runtime | Copilot CLI for the MVP, behind a typed adapter interface |
| Execution | Fresh Docker container per attempt |
| Task source | Git checkout at an immutable commit SHA |
| Grading | TypeScript scorers, Vitest, project-focused test commands |
| Result storage | Versioned JSON files on the local filesystem |
| Dashboard | Vue 3 and Vite |
| Quality checks | TypeScript, Vitest, Biome |

## Architecture

```text
tasks/              task definitions and hidden grader inputs
packages/core/      schemas, agent contracts, result contracts
packages/sandbox/   container lifecycle, workspace setup, cleanup
apps/cli/           benchmark orchestration
apps/dashboard/     Vite + Vue result viewer
results/            generated local JSON output
```

```text
task + source SHA
        |
        v
fresh isolated container
        |
        +-- Copilot CLI
        +-- Vue at the pre-fix commit
        +-- task prompt and permitted tools
        +-- model-only egress proxy
        |
        v
agent-produced workspace
        |
        +-- inject hidden grader inputs
        +-- run deterministic checks
        v
result JSON --> Vue dashboard
```

## Happy path

1. The developer runs a CLI command selecting a task, agent configuration, and
   number of attempts.
2. The runner reads task metadata and obtains the source repository at its
   pinned base SHA from a local fixture cache.
3. The runner creates a fresh container and copies the source checkout and
   agent-visible task prompt into its workspace.
4. Copilot CLI receives the issue prompt and works only in that workspace.
5. The agent investigates, edits source files, and runs permitted commands.
6. When it stops or reaches its budget, the runner exports the workspace and
   records its diff, transcript, duration, model configuration, and exit state.
7. The runner injects withheld regression tests and invokes the task grader.
8. The grader emits named checks and an overall pass/fail result.
9. The runner writes one JSON result file per attempt.
10. The local dashboard reads the JSON and displays task metadata, attempts,
    checks, timing, and pass/fail state.

## Task format

Adding a task must not require runner changes.

```text
tasks/vuejs-core/15174-recursive-type-cache/
  TASK.md
  task.yaml
  grader/
    regression.patch
    verify.sh
```

`task.yaml` defines the upstream repository, pinned base SHA, task and source
URLs, tags, fixture-cache key, deterministic grader commands, and run limits.

`TASK.md` contains a normalized version of the original issue text. It must not
contain the fix PR description, future commits, expected implementation, or
hidden assertions.

`grader/` is withheld until the agent completes. It may contain a regression
test patch and verification script, but never the upstream production fix.

## Initial proof-of-concept task

The first task is [vuejs/core#15174](https://github.com/vuejs/core/issues/15174).

| Field | Value |
| --- | --- |
| Upstream repository | `vuejs/core` |
| Base commit | `4616c021f60db9c8ec9f72a59cb9804458cf6ab7` |
| Reference fix PR | [#15175](https://github.com/vuejs/core/pull/15175) |
| Reference fix commit | `c9389cc65e44b6cd60e56e2a7db1c4d2721501d5` |
| Affected package | `packages/compiler-sfc` |
| Hidden test source | Regression test from PR #15175, without the production change |
| Focused verification | `pnpm test-unit --run packages/compiler-sfc/__tests__/compileScript.spec.ts -t "should not walk cached recursive type references"` |

The pre-fix checkout must fail the hidden regression test. A valid agent
solution must make it pass without importing the reference fix.

## Isolation and security

Every attempt uses a disposable container with a unique writable workspace.

- No Docker socket, host mounts, host credentials, or general internet access.
- Source and dependency caches are prepared before the attempt; the agent
  cannot fetch packages, issue comments, PRs, source, or documentation.
- Copilot CLI communicates only through an authenticated proxy that permits
  the Copilot model service and blocks every other destination.
- The agent uses a short-lived benchmark credential or proxy session, never a
  host credential file.
- The runner destroys the container and writable volumes after scoring.
- Hidden grader files never exist in the agent-visible workspace before exit.

## Results

Each attempt writes one JSON document containing:

- Task ID, issue URL, source repository, and base SHA.
- Agent ID, CLI version, model, and run configuration.
- Attempt number, timestamps, duration, and stop reason.
- Git diff and normalized transcript/tool-call summary.
- Named grader checks, failure notes, and overall pass/fail status.

Individual attempts remain separate so pass@1 and pass@k can be calculated
without overwriting evidence.

## Dashboard

The local Vue dashboard must:

1. Load JSON created by the CLI.
2. List tasks and attempts with status, duration, and model configuration.
3. Show named checks, failure notes, diff, and transcript summary.
4. Calculate pass@1 and pass@k for a selected task and agent configuration.
5. Clearly show missing, malformed, or incomplete result files rather than
   silently treating them as failed or passed.

## Validation and error states

- Invalid task schema, missing pinned SHA, or missing grader command fails
  before the agent container starts, with a precise error.
- A source checkout that does not match the pinned SHA fails setup.
- A dependency-cache miss fails setup; unrestricted internet is never a
  fallback.
- Copilot proxy or authentication failure is an infrastructure failure, not an
  agent-solution failure.
- Timeout, container failure, or malformed grader response writes a result with
  `infrastructure_failure` and diagnostic output.
- The grader reports all safely runnable checks even if an earlier check fails.

## Out of scope

- Cloud hosting, accounts, authentication UI, remote execution, and shared
  result storage.
- Non-Vue task packs.
- Agent runtimes other than Copilot CLI.
- General web access during attempts.
- Supabase platform emulation, CLI, MCP servers, databases, or scoring.
- LLM-as-a-judge scoring.

## Acceptance criteria

1. A developer can run task #15174 with one local CLI command.
2. The attempt starts from Vue commit
   `4616c021f60db9c8ec9f72a59cb9804458cf6ab7`.
3. The agent workspace contains neither the hidden regression test nor the
   upstream fix.
4. The container has no Docker socket, host credentials, host source mounts,
   or general internet access.
5. Copilot CLI reaches only the required model-service egress proxy.
6. The grader injects the withheld test after completion and runs the focused
   verification command.
7. Passing and failing attempts both create complete JSON results.
8. The Vite + Vue dashboard displays result checks, duration, model
   configuration, diff, and transcript summary.
9. Three attempts for one task do not overwrite result files.
10. A second Vue task can be added with only a new task directory.

## Open questions

None.
