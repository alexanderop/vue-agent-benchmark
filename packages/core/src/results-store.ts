import type { Dirent } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { z } from 'zod'
import {
  type AttemptResult,
  AttemptResultSchema,
  RESULT_SCHEMA_VERSION,
} from './result.ts'

/**
 * Filesystem store for attempt results.
 *
 * Reading is deliberately total: a directory of results always yields one
 * record per file, and unreadable files become `invalid` records carrying the
 * reason. Nothing is silently dropped, and nothing malformed is ever counted
 * as a pass or a fail.
 */

export interface ValidResultRecord {
  kind: 'ok'
  /** Path relative to the results root. */
  file: string
  result: AttemptResult
}

export interface InvalidResultRecord {
  kind: 'invalid'
  file: string
  reason: string
  /** Present when the file parsed as JSON and declared a version. */
  declaredSchemaVersion?: number
}

export type ResultRecord = ValidResultRecord | InvalidResultRecord

export interface ResultsSnapshot {
  resultsDir: string
  records: ResultRecord[]
  valid: ValidResultRecord[]
  invalid: InvalidResultRecord[]
}

/** Layout: `results/<taskId>/<runId>/attempt-<n>.json`. */
export function attemptResultPath(
  resultsDir: string,
  result: Pick<AttemptResult, 'task' | 'runId' | 'attemptNumber'>,
): string {
  return path.join(
    resultsDir,
    result.task.id,
    result.runId,
    `attempt-${result.attemptNumber}.json`,
  )
}

/**
 * Writes one attempt result.
 *
 * Written to a temporary file and renamed, so a reader (the dashboard, or a
 * concurrent run) never observes a half-written document.
 */
export async function writeAttemptResult(
  resultsDir: string,
  result: AttemptResult,
): Promise<string> {
  const parsed = AttemptResultSchema.parse(result)
  const target = attemptResultPath(resultsDir, parsed)
  await mkdir(path.dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
  await rename(temporary, target)
  return target
}

async function findJsonFiles(root: string): Promise<string[]> {
  const found: string[] = []

  async function walk(current: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        found.push(full)
      }
    }
  }

  await walk(root)
  return found.sort()
}

function parseRecord(file: string, raw: string): ResultRecord {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (cause) {
    return {
      kind: 'invalid',
      file,
      reason: `Not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    }
  }

  const declaredSchemaVersion =
    typeof json === 'object' &&
    json !== null &&
    typeof (json as { schemaVersion?: unknown }).schemaVersion === 'number'
      ? (json as { schemaVersion: number }).schemaVersion
      : undefined

  if (
    declaredSchemaVersion !== undefined &&
    declaredSchemaVersion !== RESULT_SCHEMA_VERSION
  ) {
    return {
      kind: 'invalid',
      file,
      declaredSchemaVersion,
      reason: `Unsupported schema version ${declaredSchemaVersion}; this build reads version ${RESULT_SCHEMA_VERSION}`,
    }
  }

  const parsed = AttemptResultSchema.safeParse(json)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map(
        (issue: z.core.$ZodIssue) =>
          `${issue.path.join('.') || '(root)'}: ${issue.message}`,
      )
      .join('; ')
    return {
      kind: 'invalid',
      file,
      declaredSchemaVersion,
      reason: `Incomplete or malformed result — ${issues}`,
    }
  }

  return { kind: 'ok', file, result: parsed.data }
}

/** Reads every result file under `resultsDir`, valid or not. */
export async function readResults(
  resultsDir: string,
): Promise<ResultsSnapshot> {
  const root = path.resolve(resultsDir)
  const files = await findJsonFiles(root)

  const records: ResultRecord[] = []
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/')
    try {
      records.push(parseRecord(relative, await readFile(file, 'utf8')))
    } catch (cause) {
      records.push({
        kind: 'invalid',
        file: relative,
        reason: `Unreadable file: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
    }
  }

  return {
    resultsDir: root,
    records,
    valid: records.filter((r): r is ValidResultRecord => r.kind === 'ok'),
    invalid: records.filter(
      (r): r is InvalidResultRecord => r.kind === 'invalid',
    ),
  }
}
