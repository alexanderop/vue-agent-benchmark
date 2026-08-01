import { readResults, summarizePass } from '@vue-bench/core'
import { resolvePaths } from '../paths.ts'
import {
  detail,
  failure,
  formatPercent,
  info,
  style,
  table,
  warn,
} from '../ui.ts'

export interface ReportOptions {
  k?: number[]
}

/**
 * Aggregates results by task and agent configuration.
 *
 * Malformed files are reported separately and never folded into a rate — a
 * broken file is missing evidence, not a failed attempt.
 */
export async function reportCommand(
  taskId?: string,
  options: ReportOptions = {},
): Promise<void> {
  const paths = resolvePaths()
  const snapshot = await readResults(paths.resultsDir)

  if (snapshot.records.length === 0) {
    info(`No results found under ${paths.resultsDir}`)
    return
  }

  const relevant = snapshot.valid.filter(
    (record) => !taskId || record.result.task.id === taskId,
  )

  const groups = new Map<
    string,
    { task: string; agent: string; model: string; statuses: string[] }
  >()
  for (const record of relevant) {
    const { task, agent, status } = record.result
    const key = `${task.id}|${agent.id}|${agent.model}`
    const group = groups.get(key) ?? {
      task: task.id,
      agent: agent.id,
      model: agent.model,
      statuses: [],
    }
    group.statuses.push(status)
    groups.set(key, group)
  }

  if (groups.size === 0) {
    info(taskId ? `No valid results for task "${taskId}"` : 'No valid results')
  } else {
    const rows = [...groups.values()]
      .sort(
        (a, b) =>
          a.task.localeCompare(b.task) || a.agent.localeCompare(b.agent),
      )
      .map((group) => {
        const summary = summarizePass(
          group.statuses as Parameters<typeof summarizePass>[0],
          options.k ?? [1, Math.max(1, group.statuses.length)],
        )
        return [
          style.cyan(group.task),
          group.agent,
          group.model,
          String(summary.totalAttempts),
          String(summary.passedAttempts),
          summary.infrastructureFailures > 0
            ? style.yellow(String(summary.infrastructureFailures))
            : '0',
          summary.estimates
            .map(
              (estimate) =>
                `pass@${estimate.k}=${formatPercent(estimate.value)}`,
            )
            .join('  '),
        ]
      })

    info(
      table(
        ['TASK', 'AGENT', 'MODEL', 'ATTEMPTS', 'PASSED', 'INFRA', 'ESTIMATES'],
        rows,
      ),
    )
  }

  if (snapshot.invalid.length > 0) {
    info('')
    warn(`${snapshot.invalid.length} result file(s) could not be read:`)
    for (const record of snapshot.invalid) {
      failure(record.file)
      detail(record.reason)
    }
    process.exitCode = 1
  }
}
