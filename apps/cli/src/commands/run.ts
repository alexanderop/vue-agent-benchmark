import { randomBytes } from 'node:crypto'
import path from 'node:path'
import {
  type AttemptResult,
  describeError,
  loadTaskById,
  summarizePass,
  writeAttemptResult,
} from '@vue-bench/core'
import {
  assertFixtureSha,
  fixturePaths,
  imageExists,
  planImage,
  requireDocker,
} from '@vue-bench/sandbox'
import { createAgent } from '../agents/registry.ts'
import { resolvePaths } from '../paths.ts'
import { runAttempt } from '../runner.ts'
import {
  detail,
  failure,
  formatDuration,
  formatPercent,
  info,
  statusLabel,
  step,
  style,
  success,
  warn,
} from '../ui.ts'

export interface RunOptions {
  attempts: number
  agent: string
  model: string
}

/** Short, sortable, collision-resistant id for one CLI invocation. */
function newRunId(): string {
  const stamp = new Date().toISOString().replaceAll(/[-:]/g, '').slice(0, 15)
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

export async function runCommand(
  taskId: string,
  options: RunOptions,
): Promise<void> {
  const paths = resolvePaths()
  const loaded = await loadTaskById(paths.tasksDir, taskId)
  const adapter = createAgent(options.agent)

  const docker = await requireDocker()
  detail(`Docker client ${docker.version}, server ${docker.serverVersion}`)

  // Fail before any container starts: credentials, source, and image must all
  // be in place, and each failure names exactly what is missing.
  const preflight = await adapter.preflight()
  for (const note of preflight.notes) detail(note)

  const fixture = fixturePaths(paths.cacheDir, loaded.task.source)
  await assertFixtureSha(fixture.repoDir, loaded.task.source.baseSha)

  const plan = planImage(loaded.task, adapter.descriptor, paths.cacheDir)
  if (!(await imageExists(plan.tag))) {
    failure(
      `Prepared image ${plan.tag} is missing. Run: pnpm bench prepare ${loaded.task.id}`,
    )
    process.exitCode = 1
    return
  }

  const runId = newRunId()
  info('')
  info(
    `${style.bold(loaded.task.id)}  ${style.dim(`(${loaded.task.reference.issueUrl})`)}`,
  )
  detail(`agent: ${adapter.descriptor.displayName}  model: ${options.model}`)
  detail(`base: ${loaded.task.source.baseSha}`)
  detail(`run id: ${runId}  attempts: ${options.attempts}`)
  info('')

  const results: AttemptResult[] = []

  for (
    let attemptNumber = 1;
    attemptNumber <= options.attempts;
    attemptNumber++
  ) {
    step(`Attempt ${attemptNumber} of ${options.attempts}`)

    let result: AttemptResult
    try {
      result = await runAttempt({
        loaded,
        adapter,
        preflight,
        imageTag: plan.tag,
        runId,
        attemptNumber,
        model: options.model,
        paths,
        onLog: detail,
      })
    } catch (error) {
      // runAttempt handles its own failures; reaching here means something
      // truly unexpected, and the run should stop rather than pretend.
      failure(
        `Attempt ${attemptNumber} could not be recorded: ${describeError(error)}`,
      )
      process.exitCode = 1
      return
    }

    // Every attempt writes its own file, so repeated attempts accumulate
    // evidence instead of overwriting it.
    const file = await writeAttemptResult(paths.resultsDir, result)
    results.push(result)

    info('')
    info(
      `  ${statusLabel(result.status)}  ${style.dim(`${formatDuration(result.timing.durationMs)} · ${path.relative(paths.root, file)}`)}`,
    )
    for (const check of result.grading.checks) {
      info(
        `    ${statusLabel(check.status)}  ${check.id} — ${check.description}`,
      )
      if (check.note) detail(`    ${check.note}`)
    }
    if (result.failure) {
      warn(`  ${result.failure.stage}: ${result.failure.message}`)
    }
    if (result.egress.blocked.length > 0) {
      detail(
        `  egress blocked: ${result.egress.blocked.map((entry) => `${entry.host} (${entry.requests})`).join(', ')}`,
      )
    }
    info('')
  }

  const summary = summarizePass(
    results.map((result) => result.status),
    [1, options.attempts],
  )
  info(style.bold('Summary'))
  detail(
    `${summary.passedAttempts}/${summary.validAttempts} valid attempts passed` +
      (summary.infrastructureFailures > 0
        ? `, ${summary.infrastructureFailures} infrastructure failure(s) excluded`
        : ''),
  )
  for (const estimate of summary.estimates) {
    detail(`pass@${estimate.k}: ${formatPercent(estimate.value)}`)
  }
  info('')
  success(
    `Results written under ${path.relative(paths.root, paths.resultsDir)}/${loaded.task.id}/${runId}`,
  )
  detail('View them with: pnpm dashboard')

  if (summary.infrastructureFailures === results.length && results.length > 0) {
    process.exitCode = 1
  }
}
