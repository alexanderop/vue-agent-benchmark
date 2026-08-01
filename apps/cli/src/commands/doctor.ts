import { describeError, findTaskDirs, loadTask } from '@vue-bench/core'
import {
  fixturePaths,
  imageExists,
  planImage,
  readHeadSha,
  requireDocker,
} from '@vue-bench/sandbox'
import {
  createAgent,
  DEFAULT_AGENT_ID,
  listAgentIds,
} from '../agents/registry.ts'
import { resolvePaths } from '../paths.ts'
import { detail, failure, info, style, success, warn } from '../ui.ts'

/** Reports whether the local machine can run a benchmark, and what is missing. */
export async function doctorCommand(agentId = DEFAULT_AGENT_ID): Promise<void> {
  const paths = resolvePaths()
  let problems = 0

  info(style.bold('Environment'))
  try {
    const docker = await requireDocker()
    success(`Docker ${docker.version} (server ${docker.serverVersion})`)
  } catch (error) {
    problems += 1
    failure(describeError(error))
  }
  detail(`Node ${process.version}`)

  info('')
  info(style.bold('Agents'))
  detail(`registered: ${listAgentIds().join(', ')}`)
  let adapter: ReturnType<typeof createAgent> | undefined
  try {
    adapter = createAgent(agentId)
    const preflight = await adapter.preflight()
    for (const note of preflight.notes) success(note)
  } catch (error) {
    problems += 1
    failure(describeError(error))
  }

  info('')
  info(style.bold('Tasks'))
  const dirs = await findTaskDirs(paths.tasksDir)
  if (dirs.length === 0) {
    problems += 1
    failure(`No tasks under ${paths.tasksDir}`)
  }

  for (const dir of dirs) {
    try {
      const loaded = await loadTask(dir)
      success(loaded.task.id)

      const fixture = fixturePaths(paths.cacheDir, loaded.task.source)
      const head = await readHeadSha(fixture.repoDir)
      if (head === loaded.task.source.baseSha) {
        detail(`source ready at ${loaded.task.source.baseSha.slice(0, 10)}`)
      } else if (head === null) {
        warn(
          `  source not prepared — run: pnpm bench prepare ${loaded.task.id}`,
        )
      } else {
        problems += 1
        failure(
          `  source is at ${head}, expected ${loaded.task.source.baseSha}`,
        )
      }

      if (adapter) {
        const plan = planImage(loaded.task, adapter.descriptor, paths.cacheDir)
        if (await imageExists(plan.tag)) {
          detail(`image ready: ${plan.tag}`)
        } else {
          warn(`  image not built — run: pnpm bench prepare ${loaded.task.id}`)
        }
      }
    } catch (error) {
      problems += 1
      failure(dir)
      detail(describeError(error))
    }
  }

  info('')
  if (problems === 0) {
    success('Ready to run.')
  } else {
    failure(`${problems} problem(s) found.`)
    process.exitCode = 1
  }
}
