import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { CheckResult, LoadedTask } from '@vue-bench/core'
import { GraderError } from '@vue-bench/core'
import type { DockerContainer } from '@vue-bench/sandbox'

/**
 * Grading.
 *
 * Hidden inputs are injected only after the agent process has exited, then the
 * task's named checks run in order. A failing check never stops the rest: the
 * runner reports every check it can safely run, and marks the others `skipped`
 * with the reason, so a result is always a complete picture.
 */

const MAX_CHECK_OUTPUT_CHARS = 20_000

export interface GradingOutcome {
  checks: CheckResult[]
  notes: string[]
}

export interface GradeOptions {
  container: DockerContainer
  loaded: LoadedTask
  onLog?: (line: string) => void
}

function clampOutput(raw: string): { output: string; truncated: boolean } {
  const text = raw.trimEnd()
  if (text.length <= MAX_CHECK_OUTPUT_CHARS) {
    return { output: text, truncated: false }
  }
  // Keep the tail: test runners put the failure summary at the end.
  return {
    output: `… output truncated …\n${text.slice(-MAX_CHECK_OUTPUT_CHARS)}`,
    truncated: true,
  }
}

/**
 * Copies the withheld grader inputs into the container.
 *
 * These files do not exist anywhere in the agent-visible workspace until this
 * runs, which is strictly after the agent has stopped.
 */
export async function injectGraderFiles(
  options: GradeOptions,
): Promise<string[]> {
  const { container, loaded, onLog = () => {} } = options
  const injected: string[] = []

  for (const file of loaded.task.grader.inject) {
    const source = path.join(loaded.dir, file.source)
    let content: string
    try {
      content = await readFile(source, 'utf8')
    } catch (cause) {
      throw new GraderError(
        `Cannot read grader input "${file.source}"`,
        { source },
        { cause },
      )
    }
    await container.writeFile(file.target, content, file.mode)
    injected.push(file.target)
    onLog(`Injected ${file.source} -> ${file.target}`)
  }

  return injected
}

/**
 * Confirms the agent never saw the hidden inputs.
 *
 * A cheap invariant check that would catch a task authored so that its grader
 * files land inside the repository checkout.
 */
export function assertGraderFilesHidden(loaded: LoadedTask): void {
  const repoPath = loaded.task.workspace.repoPath.replace(/\/+$/, '')
  const leaked = loaded.task.grader.inject.filter((file) =>
    file.target.startsWith(`${repoPath}/`),
  )
  if (leaked.length > 0) {
    throw new GraderError(
      'Grader inputs would be written inside the agent workspace; they must land outside it',
      { targets: leaked.map((file) => file.target), repoPath },
    )
  }
}

/** Injects hidden inputs, then runs every named check. */
export async function gradeAttempt(
  options: GradeOptions,
): Promise<GradingOutcome> {
  const { container, loaded, onLog = () => {} } = options
  const { task } = loaded
  const notes: string[] = []

  assertGraderFilesHidden(loaded)
  const injected = await injectGraderFiles(options)
  if (injected.length > 0) {
    notes.push(
      `Injected ${injected.length} withheld grader input(s) after the agent exited.`,
    )
  }

  const checks: CheckResult[] = []
  let blockedBy: string | null = null

  for (const check of task.grader.checks) {
    if (blockedBy !== null) {
      checks.push({
        id: check.id,
        description: check.description,
        status: 'skipped',
        command: check.command,
        exitCode: null,
        durationMs: 0,
        note: `Skipped because the blocking check "${blockedBy}" did not pass.`,
        output: '',
        outputTruncated: false,
      })
      continue
    }

    onLog(`Check: ${check.id}`)
    const startedAt = Date.now()
    let result: CheckResult

    try {
      const execution = await container.execShell(
        `set -o pipefail\ncd ${JSON.stringify(check.cwd ?? task.workspace.repoPath)}\n${check.command}`,
        { containerTimeoutSeconds: check.timeoutSeconds },
      )
      const { output, truncated } = clampOutput(
        `${execution.stdout}\n${execution.stderr}`,
      )
      const passed = !execution.timedOut && execution.exitCode === 0

      result = {
        id: check.id,
        description: check.description,
        status: passed ? 'passed' : 'failed',
        command: check.command,
        exitCode: execution.exitCode,
        durationMs: Date.now() - startedAt,
        note: execution.timedOut
          ? `Timed out after ${check.timeoutSeconds}s.`
          : '',
        output,
        outputTruncated: truncated,
      }
    } catch (cause) {
      // The check could not be executed at all. That is an unknown, not a
      // failure of the agent's solution — record it as `errored`.
      result = {
        id: check.id,
        description: check.description,
        status: 'errored',
        command: check.command,
        exitCode: null,
        durationMs: Date.now() - startedAt,
        note: `Check could not be executed: ${cause instanceof Error ? cause.message : String(cause)}`,
        output: '',
        outputTruncated: false,
      }
    }

    checks.push(result)
    onLog(`  ${check.id}: ${result.status}`)

    if (check.blocking && result.status !== 'passed') {
      blockedBy = check.id
      notes.push(
        `Blocking check "${check.id}" did not pass; later checks were skipped because their result would not be trustworthy.`,
      )
    }
  }

  return { checks, notes }
}
