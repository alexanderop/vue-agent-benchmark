import { summarizePass } from '@vue-bench/core/pass-at-k'
import type { AttemptResult, AttemptStatus } from '@vue-bench/core/result'
import type { ValidResultRecord } from './api.ts'

/**
 * Grouping and scoring for the dashboard.
 *
 * pass@k is only meaningful within one task *and* one agent configuration, so
 * attempts are grouped by both before anything is estimated.
 */

export interface AttemptEntry {
  file: string
  result: AttemptResult
}

export interface ConfigGroup {
  key: string
  agentId: string
  cliVersion: string
  model: string
  attempts: AttemptEntry[]
  summary: ReturnType<typeof summarizePass>
}

export interface TaskGroup {
  taskId: string
  title: string
  issueUrl: string
  repo: string
  baseSha: string
  attempts: AttemptEntry[]
  configs: ConfigGroup[]
  summary: ReturnType<typeof summarizePass>
}

function byNewestFirst(a: AttemptEntry, b: AttemptEntry): number {
  return (
    Date.parse(b.result.timing.startedAt) -
      Date.parse(a.result.timing.startedAt) ||
    b.result.attemptNumber - a.result.attemptNumber
  )
}

/** Estimates at k = 1 plus the sample sizes actually available. */
function kValuesFor(count: number): number[] {
  const candidates = [1, 3, 5, 10].filter((k) => k <= count)
  if (count > 0 && !candidates.includes(count)) candidates.push(count)
  return candidates.length > 0 ? candidates : [1]
}

export function groupResults(records: ValidResultRecord[]): TaskGroup[] {
  const tasks = new Map<string, TaskGroup>()

  for (const record of records) {
    const { result } = record
    const entry: AttemptEntry = { file: record.file, result }

    const task = tasks.get(result.task.id) ?? {
      taskId: result.task.id,
      title: result.task.title,
      issueUrl: result.task.issueUrl,
      repo: result.task.repo,
      baseSha: result.task.baseSha,
      attempts: [],
      configs: [],
      summary: summarizePass([], [1]),
    }
    task.attempts.push(entry)
    tasks.set(result.task.id, task)
  }

  for (const task of tasks.values()) {
    task.attempts.sort(byNewestFirst)

    const configs = new Map<string, ConfigGroup>()
    for (const entry of task.attempts) {
      const { agent } = entry.result
      const key = `${agent.id}|${agent.model}|${agent.cliVersion}`
      const group = configs.get(key) ?? {
        key,
        agentId: agent.id,
        cliVersion: agent.cliVersion,
        model: agent.model,
        attempts: [],
        summary: summarizePass([], [1]),
      }
      group.attempts.push(entry)
      configs.set(key, group)
    }

    for (const group of configs.values()) {
      const statuses = group.attempts.map(
        (entry) => entry.result.status as AttemptStatus,
      )
      group.summary = summarizePass(statuses, kValuesFor(statuses.length))
    }

    task.configs = [...configs.values()].sort((a, b) =>
      a.key.localeCompare(b.key),
    )
    const allStatuses = task.attempts.map(
      (entry) => entry.result.status as AttemptStatus,
    )
    task.summary = summarizePass(allStatuses, kValuesFor(allStatuses.length))
  }

  return [...tasks.values()].sort((a, b) => a.taskId.localeCompare(b.taskId))
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, '0')}s`
}

export function formatPercent(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(0)}%`
}

export function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}
