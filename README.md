# Vue Agent Benchmark

A local benchmark that measures how well coding agents resolve real open-source
Vue issues.

An attempt runs a coding agent against a Vue repository checked out at the
commit immediately before an upstream fix, inside a disposable container with no
internet access. When the agent stops, the harness injects a regression test the
agent never saw, runs deterministic checks, and writes one JSON result per
attempt. A local Vue dashboard reads those results.

## Quick start

```bash
pnpm install

# Check the machine is ready (Docker, credentials, task definitions).
pnpm bench doctor

# Fetch the pinned source and build the offline dependency cache. This is the
# only step that uses the network — expect it to take a while the first time.
pnpm bench prepare vuejs-core/15174-recursive-type-cache

# Confirm the task actually reproduces the issue before spending agent budget.
# Needs no credential — it never starts an agent.
pnpm bench verify-baseline vuejs-core/15174-recursive-type-cache

# Run the task. Each attempt writes its own result file.
pnpm bench run vuejs-core/15174-recursive-type-cache --attempts 3

# Inspect results.
pnpm bench report
pnpm dashboard          # http://localhost:5174
```

### Credentials

The Copilot adapter needs a GitHub token with Copilot access, supplied through
the environment. It is checked in this order:

```
BENCHMARK_COPILOT_TOKEN   COPILOT_GITHUB_TOKEN   GH_TOKEN   GITHUB_TOKEN
```

`BENCHMARK_COPILOT_TOKEN` is listed first deliberately, so a run never silently
picks up the token you use for everyday work. The host's `~/.copilot` directory
is never mounted into the container.

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm bench list` | List available tasks |
| `pnpm bench validate [task]` | Validate task definitions without starting a container |
| `pnpm bench doctor` | Check Docker, credentials, prepared caches, and tasks |
| `pnpm bench prepare <task>` | Fetch the pinned source and build the prepared image |
| `pnpm bench verify-baseline <task>` | Grade the pinned checkout with no agent, to prove the task reproduces the issue |
| `pnpm bench run <task> [-n N] [--model M]` | Run attempts and write results |
| `pnpm bench report [task]` | Summarize results, including pass@k |
| `pnpm dashboard` | Serve the Vue result viewer |
| `pnpm check` | Lint, typecheck, and test |

## Layout

```text
tasks/              task definitions and withheld grader inputs
packages/core/      schemas, agent contract, result contract, pass@k
packages/sandbox/   container lifecycle, image build, egress proxy
apps/cli/           orchestration and the Copilot adapter
apps/dashboard/     Vite + Vue result viewer
results/            generated JSON output (one file per attempt)
.cache/             prepared checkouts and proxy logs (git-ignored)
```

## How an attempt works

```text
task.yaml + pinned SHA
        |
        v
prepared image  ──  agent CLI + repo at base SHA + installed dependencies
        |
        v
fresh container on an internal network (no route to the internet)
        |
        +── agent runs, sees only TASK.md and the checkout
        +── all model traffic goes through an authenticated allowlist proxy
        |
        v
agent exits ── capture git diff against the base SHA
        |
        +── inject withheld regression test and verify.sh
        +── run named checks, in order
        v
one JSON result ──> dashboard
```

### Isolation

Every attempt gets its own container, networks, and proxy credential, all
destroyed afterwards.

- **No host mounts.** The workspace is the container's own writable layer. The
  Docker socket is not mounted, and no host credential file is.
- **No route to the internet.** The attempt container sits on a Docker
  `--internal` network. Only the proxy container is attached to a second,
  outbound network.
- **Authenticated, allowlisted egress.** The proxy demands per-attempt Basic
  credentials and permits only the hosts the agent adapter declares. A bare `*`
  in an allowlist is rejected rather than honoured. Copilot resolves to a
  different model host per plan tier (`api.individual.`, `api.business.`,
  `api.enterprise.githubcopilot.com`), so all of them are listed; the matching
  `telemetry.*` hosts are deliberately left off, and their appearance in a
  result's blocked list is the policy working, not a misconfiguration.
- **The agent's own shell cannot reach the network.** Copilot CLI is launched
  with `--secret-env-vars`, which strips the proxy URL and the token from the
  environment of every shell command and MCP server it spawns. The CLI can talk
  to its model service; a `curl` the model decides to run cannot. This is what
  stops the agent looking up the upstream issue or its fix PR, and it is why
  `api.github.com` can be on the allowlist at all — Copilot needs it for token
  exchange.
- **No GitHub MCP server.** `--disable-builtin-mcps` removes the tool that would
  otherwise read issues and pull requests directly.
- **Verified at runtime.** Before the agent starts, every attempt asserts that
  the Docker socket is absent, that no bind mounts exist, and that a direct TCP
  connection to a public address fails. A violation aborts the attempt rather
  than producing a result that looks valid.

The proxy writes a JSONL decision log, and every result carries an `egress`
summary of which hosts were reached and which were blocked. That is the evidence
the sandbox held, not just a claim that it did.

### Grading

Grader inputs live in `tasks/<id>/grader/` and are copied into the container
**only after the agent process has exited**, to a path outside the checkout. The
runner asserts they are absent from the workspace before the agent starts.

Checks run in order and each is reported independently, so one failure never
hides the rest. A check marked `blocking` is different: if it fails, later checks
are recorded as `skipped` with a reason, because their verdict would not be
trustworthy. An attempt passes only when every check passed — a `skipped` or
`errored` check is an unknown, and an unknown is never a pass.

For the proof-of-concept task the checks are:

1. `tests-not-weakened` — the agent did not delete a test file or remove lines
   from one. Runs first, while the checkout still holds only the agent's own
   work. Purely additive edits pass: appending a regression test to an existing
   spec file is good practice, not tampering.
2. `regression-test-applied` *(blocking)* — the test suite is rewound to the
   base commit and the withheld patch lands on it. Rewinding makes the patch
   apply against a known tree rather than whatever the agent left behind, and
   means the graded suite is the project's tests, not the agent's — an agent
   whose own new test is wrong would otherwise fail a check that says nothing
   about its fix. Its edits are already recorded in the result diff and judged
   by check 1 before this runs.
3. `regression-test` — the focused test from issue #15174 passes.
4. `compiler-sfc-suite` — the full `compiler-sfc` unit suite still passes.

### Results

One JSON document per attempt at `results/<task>/<run>/attempt-<n>.json`,
written atomically and versioned. Attempts are never overwritten, so pass@1 and
pass@k can be recomputed from the evidence at any time.

`infrastructure_failure` is a first-class status, distinct from `failed`. A proxy
outage, an auth problem, or a crashed grader says nothing about the agent's
ability, so those attempts are excluded from the pass@k denominator rather than
counted as misses.

Classification does not rely on matching the CLI's error wording alone, which
changes between releases. The runner also applies a structural test: if the agent
exited with an error, changed nothing at all, and the proxy refused a host the
adapter did not declare as expected-blocked, the attempt never got a fair chance
and is recorded as `infrastructure_failure`. This was added after a live run in
which a missing allowlist entry left the agent unable to load its model list, and
the untouched checkout was graded — producing a `failed` that said nothing about
the agent.

Result files that are missing, malformed, or written by an
unknown schema version are surfaced as such in both `bench report` and the
dashboard — never silently scored.

pass@k uses the standard unbiased estimator, `1 - C(n-c,k)/C(n,k)`.

## Adding a task

Add a directory; the runner does not change.

```text
tasks/<org-repo>/<issue>-<slug>/
  TASK.md                 normalized issue text, agent-visible
  task.yaml               everything the runner needs
  grader/
    regression.patch      withheld
    verify.sh             withheld
```

`task.yaml` declares the upstream repository, the pinned base SHA, the fixture
cache key, the base image and setup commands, the egress allowlist, the withheld
inputs, the named checks, and the run limits. See the shipped task for a
commented example.

`TASK.md` is the only thing besides the checkout that the agent sees. It must not
contain the fix PR, the expected implementation, or the hidden assertions;
`packages/core/src/task-integrity.test.ts` enforces this for every task in the
repository.

Then run `pnpm bench verify-baseline <task>`. It fails the task if any grader
command cannot execute, or if the pinned checkout already passes.

### Two traps worth knowing when writing a grader

Both were found by running this task for real, and both fail *silently* in the
direction that fabricates a pass.

- **`git apply --3way` needs a refreshed index.** The checkout is baked into the
  image with `COPY`, which resets every mtime, so git reports
  `does not match index` on a pristine tree. Run
  `git update-index --refresh` first, prefer a plain `git apply`, and keep
  `--3way` as the fallback for when the agent edited the same file.
- **A test-name filter that matches nothing exits 0.** `vp test -t <pattern>`
  reports the file as "skipped" and succeeds. A focused check is therefore not
  self-verifying: pair it with a `blocking` check that asserts the injected test
  is actually present, or a patch that silently failed to land will look green
  while running zero tests.

## Proof-of-concept task

[vuejs/core#15174](https://github.com/vuejs/core/issues/15174) — a recursive type
read through an indexed access makes `compileScript` walk a cyclic AST.

| Field | Value |
| --- | --- |
| Repository | `vuejs/core` |
| Base commit | `4616c021f60db9c8ec9f72a59cb9804458cf6ab7` |
| Reference fix | [#15175](https://github.com/vuejs/core/pull/15175) (`c9389cc6`) |
| Affected package | `packages/compiler-sfc` |
| Withheld test | The regression test from #15175, without the production change |

The regression patch was generated from the upstream repository and touches only
`compileScript.spec.ts`. A test asserts it contains neither
`src/script/resolveType.ts` nor the shape of the upstream fix.

The task is validated in both directions against the real repository:

| Workspace state | `tests-not-weakened` | `regression-test-applied` | `regression-test` | `compiler-sfc-suite` |
| --- | --- | --- | --- | --- |
| Pinned checkout, unmodified | pass | pass | **fail** | **fail** |
| Test file appended to, or a new spec added | pass | pass | — | — |
| Test lines removed, `.skip` added, or a spec deleted | **fail** | — | — | — |
| With the upstream fix applied | pass | pass | pass (1 test) | pass (507 tests) |

The first row is what `bench verify-baseline` asserts. The second was confirmed
by hand with the upstream fix, which is never stored in this repository.

## Interpretation notes

Two places where the spec left room, and the choice made:

- **Agent timeout.** The spec lists timeout under `infrastructure_failure`, but
  the happy path says the runner exports and grades the workspace when the agent
  "stops or reaches its budget". These are treated as different events: an agent
  exhausting its own budget is graded normally with `stopReason: "timeout"` and a
  note on the result, because the partial work is a real measurement. A container
  failure, a wedged `docker exec`, or a grader that cannot run is an
  `infrastructure_failure`.

- **TASK.md normalization.** The reporter of #15174 included the exact fix that
  was later merged (`Object.defineProperty(..., enumerable: false)`). Since the
  spec requires the task statement to exclude the expected implementation, that
  paragraph is removed. The reporter's diagnosis and evidence are kept verbatim —
  removing those would make the task a materially different problem from the one
  the maintainers solved.

## Requirements

- Node.js 22+ (developed on 24)
- pnpm 10+
- Docker with a running daemon
- A GitHub account with Copilot access
