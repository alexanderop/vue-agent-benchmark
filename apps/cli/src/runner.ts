import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentAdapter,
  AgentPreflight,
  AgentRunOutcome,
  AttemptResult,
  EgressSummary,
  LoadedTask,
} from '@vue-bench/core'
import {
  AgentInfrastructureError,
  BenchmarkError,
  deriveStatus,
  describeError,
  GraderError,
  RESULT_SCHEMA_VERSION,
} from '@vue-bench/core'
import { type AttemptSandbox, createAttemptSandbox } from '@vue-bench/sandbox'
import { captureWorkspaceDiff } from './diff.ts'
import { gradeAttempt } from './grader.ts'
import type { BenchmarkPaths } from './paths.ts'

/**
 * Attempt orchestration.
 *
 * One call = one attempt = one result document. The container is always
 * destroyed, and a result is always written — passing, failing, or
 * infrastructure failure — so evidence is never lost.
 */

export interface RunAttemptOptions {
  loaded: LoadedTask
  adapter: AgentAdapter
  preflight: AgentPreflight
  imageTag: string
  runId: string
  attemptNumber: number
  model: string
  paths: BenchmarkPaths
  onLog?: (line: string) => void
}

const EMPTY_EGRESS: EgressSummary = { allowlist: [], allowed: [], blocked: [] }

/**
 * Builds the agent-visible prompt.
 *
 * The task statement is the normalized issue text and nothing else; the
 * working agreement below states the constraints the sandbox already enforces,
 * so the agent does not waste its budget discovering them.
 */
export function buildPrompt(
  taskStatement: string,
  loaded: LoadedTask,
  promptTarget: string,
): string {
  const { task } = loaded
  return [
    taskStatement.trim(),
    '',
    '---',
    '',
    '## Working agreement',
    '',
    `- You are working in \`${task.workspace.repoPath}\`, a checkout of \`${task.source.repo}\` at commit \`${task.source.baseSha}\`. This statement is also saved as \`${promptTarget}\`.`,
    '- Resolve the issue by changing the project source. Keep the change minimal and in the style of the surrounding code.',
    '- You have no internet access. Do not attempt to fetch documentation, issues, pull requests, or packages.',
    '- Dependencies are already installed. Do not run an install command.',
    "- Verify your work with the project's own test commands.",
    '- Do not delete, weaken, or rewrite existing tests to make them pass. Your change will be graded by tests you cannot see.',
    '- When you are confident the issue is fixed, stop.',
  ].join('\n')
}

function isoNow(): string {
  return new Date().toISOString()
}

function buildAttemptId(
  loaded: LoadedTask,
  runId: string,
  attemptNumber: number,
): string {
  return `${loaded.task.id.replaceAll('/', '__')}__${runId}__attempt-${attemptNumber}`
}

function baseResultFields(
  loaded: LoadedTask,
  options: RunAttemptOptions,
): Pick<
  AttemptResult,
  'schemaVersion' | 'attemptId' | 'runId' | 'attemptNumber' | 'task'
> {
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    attemptId: buildAttemptId(loaded, options.runId, options.attemptNumber),
    runId: options.runId,
    attemptNumber: options.attemptNumber,
    task: {
      id: loaded.task.id,
      title: loaded.task.title,
      issueUrl: loaded.task.reference.issueUrl,
      repo: loaded.task.source.repo,
      baseSha: loaded.task.source.baseSha,
      tags: loaded.task.tags,
    },
  }
}

export async function runAttempt(
  options: RunAttemptOptions,
): Promise<AttemptResult> {
  const { loaded, adapter, onLog = () => {} } = options
  const { task } = loaded
  const attemptId = buildAttemptId(loaded, options.runId, options.attemptNumber)

  const startedAtMs = Date.now()
  const startedAt = isoNow()

  let sandbox: AttemptSandbox | undefined
  let egress: EgressSummary = EMPTY_EGRESS
  let agentOutcome: AgentRunOutcome | undefined
  let agentDurationMs = 0
  let graderDurationMs = 0

  const finish = (
    overrides: Partial<AttemptResult> & Pick<AttemptResult, 'status'>,
  ): AttemptResult => {
    const finishedAtMs = Date.now()
    return {
      ...baseResultFields(loaded, options),
      agent: {
        id: adapter.descriptor.id,
        cliVersion: agentOutcome?.cliVersion ?? 'unknown',
        model: agentOutcome?.model ?? options.model,
        config: agentOutcome?.config ?? {},
      },
      timing: {
        startedAt,
        finishedAt: isoNow(),
        durationMs: finishedAtMs - startedAtMs,
        agentDurationMs,
        graderDurationMs,
      },
      agentRun: {
        stopReason: agentOutcome?.stopReason ?? 'aborted',
        exitCode: agentOutcome?.exitCode ?? null,
        transcript: agentOutcome?.transcript ?? [],
        transcriptTruncated: agentOutcome?.transcriptTruncated ?? false,
        toolCallCounts: agentOutcome?.toolCallCounts ?? {},
      },
      workspace: {
        diff: '',
        diffTruncated: false,
        diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
        changedFiles: [],
      },
      grading: { checks: [], notes: [] },
      egress,
      ...overrides,
    }
  }

  try {
    onLog(`Attempt ${options.attemptNumber}: creating sandbox`)
    sandbox = await createAttemptSandbox({
      task,
      imageTag: options.imageTag,
      attemptSlug: attemptId,
      egressAllowlist: [
        ...new Set([
          ...adapter.descriptor.requiredEgressHosts,
          ...task.agent.egressAllowlist,
        ]),
      ],
      runtimeDir: options.paths.sandboxRuntimeDir,
      logDir: path.join(options.paths.cacheDir, 'egress-logs', attemptId),
      onLog,
    })

    // The task statement is the only thing added to the workspace.
    const statement = await readFile(
      path.join(loaded.dir, task.agent.promptFile),
      'utf8',
    )
    const promptTargetPath = path.posix.join(
      task.workspace.repoPath,
      task.agent.promptTarget,
    )
    await sandbox.container.writeFile(promptTargetPath, statement)

    // Guard the core invariant: no hidden grader input may exist yet.
    for (const file of task.grader.inject) {
      if (await sandbox.container.fileExists(file.target)) {
        throw new BenchmarkError(
          'sandbox_setup',
          `Hidden grader input ${file.target} is present in the workspace before the agent ran`,
        )
      }
    }

    const prompt = buildPrompt(statement, loaded, task.agent.promptTarget)

    onLog(
      `Attempt ${options.attemptNumber}: running ${adapter.descriptor.displayName}`,
    )
    const agentStartedAt = Date.now()
    agentOutcome = await adapter.run({
      container: sandbox.container,
      repoPath: task.workspace.repoPath,
      promptPath: promptTargetPath,
      prompt,
      timeoutSeconds: task.limits.agentTimeoutSeconds,
      proxyUrl: sandbox.proxy.url,
      noProxy: 'localhost,127.0.0.1,::1',
      model: options.model,
      ...(task.limits.maxAiCredits === undefined
        ? {}
        : { maxAiCredits: task.limits.maxAiCredits }),
      containerEnv: options.preflight.containerEnv,
      onLog,
    })
    agentDurationMs = Date.now() - agentStartedAt
    onLog(
      `Attempt ${options.attemptNumber}: agent stopped (${agentOutcome.stopReason}, exit ${agentOutcome.exitCode})`,
    )

    // Export the workspace before anything hidden touches it.
    const workspace = await captureWorkspaceDiff(
      sandbox.container,
      task.workspace.repoPath,
      task.source.baseSha,
      [task.agent.promptTarget],
    )

    // Nothing else uses the proxy once the agent has exited, so the log is
    // final and can be used to decide whether the attempt was even viable.
    egress = await sandbox.proxy.summarize()

    // Structural guard against scoring a crippled attempt as an agent failure.
    // If the agent exited non-zero, changed nothing at all, and was refused by
    // the proxy on a host it did not expect to be refused on, then it never
    // got a fair chance — grading the untouched checkout would record a miss
    // that says nothing about the agent. Caught here rather than by matching
    // on the CLI's error wording, which changes between releases.
    const expectedBlocked = new Set(
      adapter.descriptor.expectedBlockedHosts ?? [],
    )
    const unexpectedBlocked = egress.blocked.filter(
      (entry) => !expectedBlocked.has(entry.host),
    )
    if (
      agentOutcome.stopReason === 'error' &&
      workspace.diffStats.filesChanged === 0 &&
      unexpectedBlocked.length > 0
    ) {
      throw new AgentInfrastructureError(
        'The agent exited without changing anything after the egress proxy refused a host it needed. ' +
          "Add the host to the agent adapter's allowlist if it is part of the model service.",
        {
          exitCode: agentOutcome.exitCode,
          blockedHosts: unexpectedBlocked.map(
            (entry) => `${entry.host} (${entry.requests})`,
          ),
          allowlist: egress.allowlist,
        },
      )
    }

    const graderStartedAt = Date.now()
    const grading = await gradeAttempt({
      container: sandbox.container,
      loaded,
      onLog,
    })
    graderDurationMs = Date.now() - graderStartedAt

    const notes = [...grading.notes]
    if (agentOutcome.stopReason === 'timeout') {
      notes.push(
        `The agent hit its ${task.limits.agentTimeoutSeconds}s budget and was stopped. The workspace was graded as it stood.`,
      )
    }
    if (egress.blocked.length > 0) {
      notes.push(
        `The egress proxy blocked ${egress.blocked.length} destination(s): ${egress.blocked
          .map((entry) => entry.host)
          .join(', ')}.`,
      )
    }

    return finish({
      status: deriveStatus(grading.checks, false),
      workspace,
      grading: { checks: grading.checks, notes },
    })
  } catch (error) {
    // Infrastructure failure: we cannot say anything about the agent's
    // solution, so the attempt is never scored as a miss.
    onLog(
      `Attempt ${options.attemptNumber}: infrastructure failure — ${describeError(error)}`,
    )

    if (sandbox) {
      egress = await sandbox.proxy.summarize().catch(() => egress)
    }

    const stage =
      error instanceof BenchmarkError
        ? error.stage
        : error instanceof GraderError
          ? 'grading'
          : 'agent_execution'

    return finish({
      status: 'infrastructure_failure',
      failure: {
        stage,
        message: error instanceof Error ? error.message : String(error),
        details:
          error instanceof BenchmarkError
            ? (error.details as Record<string, unknown>)
            : {},
      },
    })
  } finally {
    if (sandbox) {
      onLog(`Attempt ${options.attemptNumber}: destroying sandbox`)
      await sandbox.destroy().catch(() => undefined)
    }
  }
}
