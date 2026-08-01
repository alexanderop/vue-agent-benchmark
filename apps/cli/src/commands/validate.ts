import {
  assertIdMatchesDir,
  describeError,
  findTaskDirs,
  loadTask,
} from '@vue-bench/core'
import { resolvePaths } from '../paths.ts'
import { detail, failure, info, success } from '../ui.ts'

/**
 * Validates task definitions.
 *
 * Everything checked here fails before a container starts, which is the point:
 * a bad task should cost seconds, not a full agent run.
 */
export async function validateCommand(taskId?: string): Promise<void> {
  const paths = resolvePaths()
  const dirs = await findTaskDirs(paths.tasksDir)

  if (dirs.length === 0) {
    failure(`No tasks found under ${paths.tasksDir}`)
    process.exitCode = 1
    return
  }

  let failures = 0
  for (const dir of dirs) {
    try {
      const loaded = await loadTask(dir)
      if (taskId && loaded.task.id !== taskId) continue
      assertIdMatchesDir(loaded, paths.tasksDir)
      success(`${loaded.task.id}`)
      detail(`base ${loaded.task.source.baseSha}`)
      detail(
        `${loaded.task.grader.checks.length} check(s): ${loaded.task.grader.checks
          .map((check) => check.id)
          .join(', ')}`,
      )
      detail(`${loaded.task.grader.inject.length} withheld grader input(s)`)
    } catch (error) {
      failures += 1
      failure(dir)
      for (const line of describeError(error).split('\n')) detail(line)
    }
  }

  if (failures > 0) {
    process.exitCode = 1
    info('')
    failure(`${failures} task(s) failed validation`)
  }
}
