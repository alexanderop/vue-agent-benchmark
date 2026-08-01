import { deriveStatus, loadTaskById } from '@vue-bench/core'
import {
  assertFixtureSha,
  createAttemptSandbox,
  fixturePaths,
  imageExists,
  planImage,
  requireDocker,
} from '@vue-bench/sandbox'
import { createAgent, DEFAULT_AGENT_ID } from '../agents/registry.ts'
import { gradeAttempt } from '../grader.ts'
import { resolvePaths } from '../paths.ts'
import {
  detail,
  failure,
  formatDuration,
  info,
  statusLabel,
  step,
  style,
  success,
  warn,
} from '../ui.ts'

export interface VerifyBaselineOptions {
  agent: string
}

/**
 * Baseline verification.
 *
 * Grades the pinned checkout with no agent involved, which answers the two
 * questions that decide whether the task is worth running at all:
 *
 * 1. Is every grader command actually runnable? An `errored` check means the
 *    command is broken, not that the code is.
 * 2. Does the unfixed code actually fail? If the base commit already passes,
 *    a later "pass" proves nothing.
 *
 * Needs no agent credential — it never starts an agent.
 */
export async function verifyBaselineCommand(
  taskId: string,
  options: VerifyBaselineOptions = { agent: DEFAULT_AGENT_ID },
): Promise<void> {
  const paths = resolvePaths()
  const loaded = await loadTaskById(paths.tasksDir, taskId)
  const adapter = createAgent(options.agent)

  const docker = await requireDocker()
  detail(`Docker client ${docker.version}, server ${docker.serverVersion}`)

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

  info('')
  info(`${style.bold(loaded.task.id)} ${style.dim('— baseline verification')}`)
  detail(`base: ${loaded.task.source.baseSha}`)
  detail('no agent runs; the checkout is graded exactly as the pinned commit')
  info('')

  step('Creating sandbox')
  const sandbox = await createAttemptSandbox({
    task: loaded.task,
    imageTag: plan.tag,
    attemptSlug: `baseline-${loaded.task.id}`,
    egressAllowlist: adapter.descriptor.requiredEgressHosts,
    runtimeDir: paths.sandboxRuntimeDir,
    logDir: `${paths.cacheDir}/egress-logs/baseline`,
    onLog: detail,
  })

  try {
    step('Grading the untouched checkout')
    const outcome = await gradeAttempt({
      container: sandbox.container,
      loaded,
      onLog: detail,
    })

    info('')
    for (const check of outcome.checks) {
      info(`  ${statusLabel(check.status)}  ${check.id} — ${check.description}`)
      detail(
        `  ${formatDuration(check.durationMs)}, exit ${check.exitCode ?? 'n/a'}`,
      )
      if (check.note) detail(`  ${check.note}`)
      if (check.status === 'errored' || check.status === 'failed') {
        for (const line of check.output.split('\n').slice(-12)) {
          if (line.trim()) detail(`    ${line}`)
        }
      }
    }
    info('')

    const errored = outcome.checks.filter((check) => check.status === 'errored')
    const status = deriveStatus(outcome.checks, false)
    const problems: string[] = []

    if (errored.length > 0) {
      problems.push(
        `${errored.length} check(s) could not be executed: ${errored
          .map((check) => check.id)
          .join(', ')}. Fix the command in task.yaml — an unrunnable check ` +
          'produces no signal either way.',
      )
    }
    if (status === 'passed') {
      problems.push(
        'The pinned checkout already passes every check. The task does not ' +
          'reproduce the issue, so a passing attempt would prove nothing.',
      )
    }

    // A blocking check is setup, not the thing under test: it injects the
    // withheld test and proves it landed. On an untouched checkout it must
    // pass. When it fails here the grader itself is broken, and every check
    // behind it is skipped — which would otherwise read as the task
    // "failing as expected" while nothing was actually verified.
    const blockingIds = new Set(
      loaded.task.grader.checks
        .filter((check) => check.blocking)
        .map((check) => check.id),
    )
    const blockingFailures = outcome.checks.filter(
      (check) => blockingIds.has(check.id) && check.status === 'failed',
    )
    if (blockingFailures.length > 0) {
      problems.push(
        `${blockingFailures.length} blocking check(s) failed on the untouched ` +
          `checkout: ${blockingFailures.map((check) => check.id).join(', ')}. ` +
          'Blocking checks set grading up rather than test the code, so this ' +
          'is a broken grader, not a task that reproduces.',
      )
    }

    const failed = outcome.checks.filter(
      (check) => check.status === 'failed' && !blockingIds.has(check.id),
    )
    if (problems.length === 0) {
      success('Baseline is sound.')
      detail(
        `Every grader command ran, and the unfixed checkout fails as expected (${failed
          .map((check) => check.id)
          .join(', ')}).`,
      )
      detail('A passing attempt on this task is therefore meaningful.')
    } else {
      for (const problem of problems) failure(problem)
      process.exitCode = 1
    }

    const skipped = outcome.checks.filter((check) => check.status === 'skipped')
    if (skipped.length > 0) {
      warn(
        `${skipped.length} check(s) were skipped behind a blocking failure and were not verified: ${skipped
          .map((check) => check.id)
          .join(', ')}`,
      )
    }
  } finally {
    step('Destroying sandbox')
    await sandbox.destroy().catch(() => undefined)
  }
}
