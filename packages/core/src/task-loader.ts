import type { Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { z } from 'zod'
import { TaskValidationError } from './errors.ts'
import { findDuplicateCheckIds, type LoadedTask, TaskSchema } from './task.ts'

export const TASK_FILENAME = 'task.yaml'

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const location = issue.path.length ? issue.path.join('.') : '(root)'
      return `  - ${location}: ${issue.message}`
    })
    .join('\n')
}

/**
 * Loads and fully validates a task directory.
 *
 * Every failure here happens before a container starts, and names the exact
 * file and field at fault.
 */
export async function loadTask(taskDir: string): Promise<LoadedTask> {
  const dir = path.resolve(taskDir)
  const taskFile = path.join(dir, TASK_FILENAME)

  let raw: string
  try {
    raw = await readFile(taskFile, 'utf8')
  } catch (cause) {
    throw new TaskValidationError(`Cannot read ${TASK_FILENAME}`, {
      taskFile,
      cause: String(cause),
    })
  }

  let parsed: unknown
  try {
    parsed = parseYaml(raw)
  } catch (cause) {
    throw new TaskValidationError(`${TASK_FILENAME} is not valid YAML`, {
      taskFile,
      cause: String(cause),
    })
  }

  const result = TaskSchema.safeParse(parsed)
  if (!result.success) {
    throw new TaskValidationError(
      `${TASK_FILENAME} failed schema validation:\n${formatZodIssues(result.error)}`,
      { taskFile },
    )
  }
  const task = result.data

  const duplicates = findDuplicateCheckIds(task.grader.checks)
  if (duplicates.length > 0) {
    throw new TaskValidationError(
      `Duplicate grader check ids: ${duplicates.join(', ')}`,
      { taskFile },
    )
  }

  // Referenced files must exist now, not when the grader is already running.
  const promptFile = path.join(dir, task.agent.promptFile)
  if (!(await pathExists(promptFile))) {
    throw new TaskValidationError(
      `Prompt file "${task.agent.promptFile}" does not exist`,
      { taskFile, promptFile },
    )
  }

  for (const file of task.grader.inject) {
    const source = path.join(dir, file.source)
    if (!(await pathExists(source))) {
      throw new TaskValidationError(
        `Grader file "${file.source}" does not exist`,
        { taskFile, source },
      )
    }
  }

  return { task, dir }
}

/** Recursively finds every directory under `tasksRoot` holding a `task.yaml`. */
export async function findTaskDirs(tasksRoot: string): Promise<string[]> {
  const root = path.resolve(tasksRoot)
  const found: string[] = []

  async function walk(current: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    if (
      entries.some((entry) => entry.isFile() && entry.name === TASK_FILENAME)
    ) {
      found.push(current)
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) await walk(path.join(current, entry.name))
    }
  }

  await walk(root)
  return found.sort()
}

/** Loads every task under `tasksRoot`, failing on the first invalid one. */
export async function loadAllTasks(tasksRoot: string): Promise<LoadedTask[]> {
  const dirs = await findTaskDirs(tasksRoot)
  return Promise.all(dirs.map((dir) => loadTask(dir)))
}

/**
 * Resolves a task by id.
 *
 * Accepts the full id (`vuejs-core/15174-recursive-type-cache`) or any
 * unambiguous suffix (`15174-recursive-type-cache`, or just `15174`).
 */
export async function loadTaskById(
  tasksRoot: string,
  id: string,
): Promise<LoadedTask> {
  const tasks = await loadAllTasks(tasksRoot)
  if (tasks.length === 0) {
    throw new TaskValidationError(`No tasks found under ${tasksRoot}`, {
      tasksRoot,
    })
  }

  const exact = tasks.find((loaded) => loaded.task.id === id)
  if (exact) return exact

  const partial = tasks.filter(
    (loaded) =>
      loaded.task.id.endsWith(`/${id}`) || loaded.task.id.includes(`${id}`),
  )
  if (partial.length === 1) return partial[0]!
  if (partial.length > 1) {
    throw new TaskValidationError(
      `Task id "${id}" is ambiguous. Matches: ${partial
        .map((loaded) => loaded.task.id)
        .join(', ')}`,
      { tasksRoot },
    )
  }

  throw new TaskValidationError(
    `Unknown task "${id}". Available: ${tasks.map((loaded) => loaded.task.id).join(', ')}`,
    { tasksRoot },
  )
}

/**
 * Checks that a task's declared id matches its location on disk, so results
 * cannot be attributed to the wrong directory.
 */
export function assertIdMatchesDir(
  loaded: LoadedTask,
  tasksRoot: string,
): void {
  const relative = path
    .relative(path.resolve(tasksRoot), loaded.dir)
    .split(path.sep)
    .join('/')
  if (relative !== loaded.task.id) {
    throw new TaskValidationError(
      `Task id "${loaded.task.id}" does not match its directory "${relative}"`,
      { dir: loaded.dir },
    )
  }
}
