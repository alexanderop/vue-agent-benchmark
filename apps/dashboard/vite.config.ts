import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { loadAllTasks, readResults } from '@vue-bench/core'
import { defineConfig, type Plugin } from 'vite'

const here = path.dirname(fileURLToPath(import.meta.url))
const resultsDir = path.resolve(here, '../../results')
const tasksDir = path.resolve(here, '../../tasks')

/**
 * Collects the upstream fix for every task that records one, so a reviewer can
 * read it beside the agent's diff.
 *
 * Read from the task directory on the host. These patches are never copied
 * into an image or a container — see `task-integrity.test.ts`.
 */
async function readReferenceFixes(): Promise<
  Record<string, { patch: string; fixCommit?: string; fixUrl?: string }>
> {
  const fixes: Record<
    string,
    { patch: string; fixCommit?: string; fixUrl?: string }
  > = {}
  const tasks = await loadAllTasks(tasksDir)
  if (tasks.length === 0) {
    console.warn(`[vue-bench] no tasks found under ${tasksDir}`)
  }
  for (const loaded of tasks) {
    const { fixPatchFile, fixCommit, fixPullRequestUrl } = loaded.task.reference
    if (!fixPatchFile) {
      console.warn(
        `[vue-bench] ${loaded.task.id}: no reference.fixPatchFile declared`,
      )
      continue
    }
    try {
      fixes[loaded.task.id] = {
        patch: await readFile(path.join(loaded.dir, fixPatchFile), 'utf8'),
        ...(fixCommit === undefined ? {} : { fixCommit }),
        ...(fixPullRequestUrl === undefined
          ? {}
          : { fixUrl: fixPullRequestUrl }),
      }
    } catch (error) {
      // A task that names a patch it does not ship is a task-definition
      // problem, not a reason to fail the whole dashboard — but it must not
      // fail silently either, or the tab just quietly never appears.
      console.warn(
        `[vue-bench] ${loaded.task.id}: could not read reference fix ` +
          `${fixPatchFile}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return fixes
}

/**
 * Serves the CLI's result files to the dashboard.
 *
 * Reading happens in Node, using the same loader the CLI uses, so the browser
 * and the terminal agree on exactly which files are valid — including which
 * ones are malformed and why.
 */
function resultsApi(): Plugin {
  const handler = async (
    request: { url?: string },
    response: {
      setHeader(name: string, value: string): void
      end(body: string): void
      statusCode: number
    },
    next: () => void,
  ) => {
    const isResults = request.url?.startsWith('/api/results')
    const isReference = request.url?.startsWith('/api/reference-fixes')
    if (!isResults && !isReference) return next()
    try {
      const body = isReference
        ? await readReferenceFixes()
        : await readResults(resultsDir)
      response.setHeader('content-type', 'application/json')
      response.setHeader('cache-control', 'no-store')
      response.end(JSON.stringify(body))
    } catch (error) {
      response.statusCode = 500
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }

  return {
    name: 'vue-bench-results-api',
    configureServer(server) {
      server.middlewares.use(handler)
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler)
    },
  }
}

export default defineConfig({
  plugins: [vue(), resultsApi()],
  server: {
    port: 5174,
    strictPort: false,
  },
})
