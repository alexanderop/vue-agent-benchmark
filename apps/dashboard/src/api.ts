import type { AttemptResult } from '@vue-bench/core/result'

/** Mirrors `ResultsSnapshot` from `@vue-bench/core`, as sent over the wire. */
export interface ValidResultRecord {
  kind: 'ok'
  file: string
  result: AttemptResult
}

export interface InvalidResultRecord {
  kind: 'invalid'
  file: string
  reason: string
  declaredSchemaVersion?: number
}

export type ResultRecord = ValidResultRecord | InvalidResultRecord

export interface ResultsSnapshot {
  resultsDir: string
  records: ResultRecord[]
  valid: ValidResultRecord[]
  invalid: InvalidResultRecord[]
}

/** The upstream fix for a task, for comparison against the agent's diff. */
export interface ReferenceFix {
  patch: string
  fixCommit?: string
  fixUrl?: string
}

export type ReferenceFixes = Record<string, ReferenceFix>

export async function fetchReferenceFixes(): Promise<ReferenceFixes> {
  const response = await fetch('/api/reference-fixes')
  // A missing reference fix is not worth breaking the page over; the tab is
  // simply not offered.
  if (!response.ok) return {}
  return (await response.json()) as ReferenceFixes
}

export async function fetchResults(): Promise<ResultsSnapshot> {
  const response = await fetch('/api/results')
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null)
    const message =
      body && typeof body === 'object' && 'error' in body
        ? String((body as { error: unknown }).error)
        : `${response.status} ${response.statusText}`
    throw new Error(`Could not load results: ${message}`)
  }
  return (await response.json()) as ResultsSnapshot
}
