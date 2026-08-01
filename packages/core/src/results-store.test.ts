import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type AttemptResult,
  deriveStatus,
  RESULT_SCHEMA_VERSION,
} from './result.ts'
import {
  attemptResultPath,
  readResults,
  writeAttemptResult,
} from './results-store.ts'

function makeResult(overrides: Partial<AttemptResult> = {}): AttemptResult {
  const now = new Date().toISOString()
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    attemptId: 'demo__run1__attempt-1',
    runId: 'run1',
    attemptNumber: 1,
    status: 'passed',
    task: {
      id: 'demo/example',
      title: 'Example',
      issueUrl: 'https://example.com/issues/1',
      repo: 'owner/name',
      baseSha: '0123456789abcdef0123456789abcdef01234567',
      tags: [],
    },
    agent: {
      id: 'copilot-cli',
      cliVersion: '1.0.0',
      model: 'test',
      config: {},
    },
    timing: {
      startedAt: now,
      finishedAt: now,
      durationMs: 1000,
      agentDurationMs: 800,
      graderDurationMs: 200,
    },
    agentRun: {
      stopReason: 'completed',
      exitCode: 0,
      transcript: [],
      transcriptTruncated: false,
      toolCallCounts: {},
    },
    workspace: {
      diff: '',
      diffTruncated: false,
      diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
      changedFiles: [],
    },
    grading: { checks: [], notes: [] },
    egress: { allowlist: [], allowed: [], blocked: [] },
    ...overrides,
  }
}

describe('results store', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'vue-bench-results-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('gives every attempt its own file so repeats never overwrite evidence', async () => {
    for (const attemptNumber of [1, 2, 3]) {
      await writeAttemptResult(
        dir,
        makeResult({
          attemptNumber,
          attemptId: `demo__run1__attempt-${attemptNumber}`,
        }),
      )
    }

    const snapshot = await readResults(dir)
    expect(snapshot.valid).toHaveLength(3)
    expect(new Set(snapshot.valid.map((r) => r.file)).size).toBe(3)
    expect(snapshot.valid.map((r) => r.result.attemptNumber).sort()).toEqual([
      1, 2, 3,
    ])
  })

  it('separates attempts from different runs', async () => {
    await writeAttemptResult(dir, makeResult({ runId: 'runA' }))
    await writeAttemptResult(dir, makeResult({ runId: 'runB' }))
    const snapshot = await readResults(dir)
    expect(snapshot.valid).toHaveLength(2)
  })

  it('places results under task/run/attempt', () => {
    const result = makeResult()
    expect(attemptResultPath('/results', result)).toBe(
      '/results/demo/example/run1/attempt-1.json',
    )
  })

  it('reports malformed JSON instead of scoring it', async () => {
    await mkdir(path.join(dir, 'demo'), { recursive: true })
    await writeFile(path.join(dir, 'demo', 'broken.json'), '{ not json', 'utf8')

    const snapshot = await readResults(dir)
    expect(snapshot.valid).toHaveLength(0)
    expect(snapshot.invalid).toHaveLength(1)
    expect(snapshot.invalid[0]!.reason).toMatch(/Not valid JSON/)
  })

  it('reports an incomplete document rather than filling in defaults', async () => {
    await writeFile(
      path.join(dir, 'partial.json'),
      JSON.stringify({ schemaVersion: RESULT_SCHEMA_VERSION, runId: 'x' }),
      'utf8',
    )
    const snapshot = await readResults(dir)
    expect(snapshot.valid).toHaveLength(0)
    expect(snapshot.invalid[0]!.reason).toMatch(/Incomplete or malformed/)
  })

  it('refuses to read a result written by a future schema version', async () => {
    await writeFile(
      path.join(dir, 'future.json'),
      JSON.stringify({ ...makeResult(), schemaVersion: 99 }),
      'utf8',
    )
    const snapshot = await readResults(dir)
    expect(snapshot.invalid[0]!.declaredSchemaVersion).toBe(99)
    expect(snapshot.invalid[0]!.reason).toMatch(/Unsupported schema version 99/)
  })

  it('returns an empty snapshot for a directory that does not exist', async () => {
    const snapshot = await readResults(path.join(dir, 'missing'))
    expect(snapshot.records).toEqual([])
  })
})

describe('deriveStatus', () => {
  const check = (status: 'passed' | 'failed' | 'skipped' | 'errored') => ({
    id: 'c',
    description: 'd',
    status,
    command: 'true',
    exitCode: 0,
    durationMs: 1,
    note: '',
    output: '',
    outputTruncated: false,
  })

  it('passes only when every check passed', () => {
    expect(deriveStatus([check('passed'), check('passed')], false)).toBe(
      'passed',
    )
    expect(deriveStatus([check('passed'), check('failed')], false)).toBe(
      'failed',
    )
  })

  it('never treats an unknown result as a pass', () => {
    expect(deriveStatus([check('passed'), check('skipped')], false)).toBe(
      'failed',
    )
    expect(deriveStatus([check('passed'), check('errored')], false)).toBe(
      'failed',
    )
  })

  it('does not pass when there are no checks at all', () => {
    expect(deriveStatus([], false)).toBe('failed')
  })

  it('reports infrastructure failure regardless of checks', () => {
    expect(deriveStatus([check('passed')], true)).toBe('infrastructure_failure')
  })
})
