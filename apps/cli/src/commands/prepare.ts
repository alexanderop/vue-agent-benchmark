import { loadTaskById } from '@vue-bench/core'
import {
  buildPreparedImage,
  prepareFixture,
  requireDocker,
} from '@vue-bench/sandbox'
import { createAgent, DEFAULT_AGENT_ID } from '../agents/registry.ts'
import { resolvePaths } from '../paths.ts'
import { detail, step, success } from '../ui.ts'

export interface PrepareOptions {
  agent: string
  force?: boolean
}

/**
 * Populates the source and dependency caches for a task.
 *
 * This is the one step that uses the network. Once it has run, attempts are
 * fully offline — a cache miss then becomes a hard setup failure rather than a
 * quiet download.
 */
export async function prepareCommand(
  taskId: string,
  options: PrepareOptions = { agent: DEFAULT_AGENT_ID },
): Promise<{ imageTag: string }> {
  const paths = resolvePaths()
  const loaded = await loadTaskById(paths.tasksDir, taskId)
  const adapter = createAgent(options.agent)

  const docker = await requireDocker()
  detail(`Docker client ${docker.version}, server ${docker.serverVersion}`)

  step(`Preparing source for ${loaded.task.id}`)
  await prepareFixture({
    cacheDir: paths.cacheDir,
    source: loaded.task.source,
    force: options.force ?? false,
    onLog: detail,
  })
  success(`Source pinned at ${loaded.task.source.baseSha}`)

  step('Building the prepared image (agent CLI + project dependencies)')
  const plan = await buildPreparedImage({
    task: loaded.task,
    agent: adapter.descriptor,
    cacheDir: paths.cacheDir,
    force: options.force ?? false,
    onLog: (line) => {
      // Docker's BuildKit output is noisy; surface only meaningful lines.
      if (/^#\d+ \d|error|ERROR|warning/.test(line)) detail(line)
    },
  })
  success(`Prepared image: ${plan.tag}`)

  return { imageTag: plan.tag }
}
