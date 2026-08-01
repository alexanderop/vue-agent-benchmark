import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TaskValidationError } from './errors.ts'
import {
  assertIdMatchesDir,
  findTaskDirs,
  loadAllTasks,
  loadTask,
  loadTaskById,
} from './task-loader.ts'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
)
const tasksRoot = path.join(repoRoot, 'tasks')

const MINIMAL_TASK = `
id: demo/example
title: Example
reference:
  issueUrl: https://example.com/issues/1
source:
  repo: owner/name
  url: https://example.com/repo.git
  baseSha: 0123456789abcdef0123456789abcdef01234567
  fixtureCacheKey: demo-key
workspace:
  baseImage: node:24-bookworm-slim
grader:
  checks:
    - id: only-check
      description: Does something
      command: 'true'
`

describe('shipped tasks', () => {
  it('all validate', async () => {
    const tasks = await loadAllTasks(tasksRoot)
    expect(tasks.length).toBeGreaterThan(0)
    for (const loaded of tasks) {
      expect(() => assertIdMatchesDir(loaded, tasksRoot)).not.toThrow()
    }
  })

  it('includes the proof-of-concept task pinned to the pre-fix commit', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    expect(loaded.task.id).toBe('vuejs-core/15174-recursive-type-cache')
    expect(loaded.task.source.repo).toBe('vuejs/core')
    expect(loaded.task.source.baseSha).toBe(
      '4616c021f60db9c8ec9f72a59cb9804458cf6ab7',
    )
  })

  it('keeps every withheld grader input outside the agent workspace', async () => {
    for (const { task } of await loadAllTasks(tasksRoot)) {
      for (const file of task.grader.inject) {
        expect(file.target.startsWith(`${task.workspace.repoPath}/`)).toBe(
          false,
        )
      }
    }
  })
})

describe('loadTask', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'vue-bench-task-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function write(yaml: string): Promise<void> {
    await writeFile(path.join(dir, 'task.yaml'), yaml, 'utf8')
    await writeFile(path.join(dir, 'TASK.md'), '# Example issue\n', 'utf8')
  }

  it('loads a minimal valid task and applies defaults', async () => {
    await write(MINIMAL_TASK)
    const { task } = await loadTask(dir)
    expect(task.workspace.repoPath).toBe('/workspace/repo')
    expect(task.limits.agentTimeoutSeconds).toBe(1800)
    expect(task.agent.promptFile).toBe('TASK.md')
  })

  it('rejects a base SHA that is not a full commit hash', async () => {
    await write(MINIMAL_TASK.replace(/baseSha: .*/, 'baseSha: abc123'))
    await expect(loadTask(dir)).rejects.toThrow(TaskValidationError)
  })

  it('rejects a task with no grader checks', async () => {
    await write(MINIMAL_TASK.replace(/ {2}checks:[\s\S]*$/, '  checks: []\n'))
    await expect(loadTask(dir)).rejects.toThrow(/at least one check/)
  })

  it('rejects duplicate check ids', async () => {
    await write(
      `${MINIMAL_TASK}    - id: only-check\n      description: Duplicate\n      command: 'true'\n`,
    )
    await expect(loadTask(dir)).rejects.toThrow(/Duplicate grader check ids/)
  })

  it('rejects a missing prompt file before anything else runs', async () => {
    await writeFile(path.join(dir, 'task.yaml'), MINIMAL_TASK, 'utf8')
    await expect(loadTask(dir)).rejects.toThrow(/Prompt file .* does not exist/)
  })

  it('rejects a grader input that does not exist on disk', async () => {
    await write(
      `${MINIMAL_TASK}\ngrader_placeholder: ignored\n`.replace(
        'grader:\n  checks:',
        'grader:\n  inject:\n    - source: grader/missing.patch\n      target: /workspace/grader/missing.patch\n  checks:',
      ),
    )
    await expect(loadTask(dir)).rejects.toThrow(/does not exist/)
  })

  it('reports invalid YAML precisely', async () => {
    await write('id: [unclosed\n')
    await expect(loadTask(dir)).rejects.toThrow(
      /not valid YAML|schema validation/,
    )
  })

  it('fails when the id does not match the directory', async () => {
    await write(MINIMAL_TASK)
    const loaded = await loadTask(dir)
    expect(() => assertIdMatchesDir(loaded, path.dirname(dir))).toThrow(
      /does not match its directory/,
    )
  })
})

describe('findTaskDirs', () => {
  it('finds nested task directories', async () => {
    const dirs = await findTaskDirs(tasksRoot)
    expect(dirs.some((dir) => dir.includes('15174-recursive-type-cache'))).toBe(
      true,
    )
  })

  it('returns nothing for a directory with no tasks', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'vue-bench-empty-'))
    await mkdir(path.join(empty, 'nested'), { recursive: true })
    expect(await findTaskDirs(empty)).toEqual([])
    await rm(empty, { recursive: true, force: true })
  })
})

describe('loadTaskById', () => {
  it('reports the available ids when the id is unknown', async () => {
    await expect(loadTaskById(tasksRoot, 'nope-not-here')).rejects.toThrow(
      /Unknown task/,
    )
  })
})
