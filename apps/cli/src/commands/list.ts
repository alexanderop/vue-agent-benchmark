import { loadAllTasks } from '@vue-bench/core'
import { resolvePaths } from '../paths.ts'
import { info, style, table } from '../ui.ts'

export async function listCommand(): Promise<void> {
  const paths = resolvePaths()
  const tasks = await loadAllTasks(paths.tasksDir)

  if (tasks.length === 0) {
    info(`No tasks found under ${paths.tasksDir}`)
    return
  }

  info(
    table(
      ['TASK', 'TITLE', 'BASE SHA', 'TAGS'],
      tasks.map(({ task }) => [
        style.cyan(task.id),
        task.title.length > 60 ? `${task.title.slice(0, 59)}…` : task.title,
        task.source.baseSha.slice(0, 10),
        task.tags.join(', '),
      ]),
    ),
  )
}
