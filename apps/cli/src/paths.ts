import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Standard directory layout, resolved from the workspace root. */
export interface BenchmarkPaths {
  root: string
  tasksDir: string
  resultsDir: string
  cacheDir: string
  /** Holds `egress-proxy.mjs`, bind-mounted into the proxy container. */
  sandboxRuntimeDir: string
}

/** Walks up from this file to the directory holding `pnpm-workspace.yaml`. */
export function findWorkspaceRoot(
  from = fileURLToPath(import.meta.url),
): string {
  let current = path.dirname(from)
  while (true) {
    if (existsSync(path.join(current, 'pnpm-workspace.yaml'))) return current
    const parent = path.dirname(current)
    if (parent === current) {
      throw new Error('Cannot locate the workspace root (pnpm-workspace.yaml)')
    }
    current = parent
  }
}

export function resolvePaths(root = findWorkspaceRoot()): BenchmarkPaths {
  return {
    root,
    tasksDir: path.join(root, 'tasks'),
    resultsDir: path.join(root, 'results'),
    cacheDir: path.join(root, '.cache'),
    sandboxRuntimeDir: path.join(root, 'packages', 'sandbox', 'runtime'),
  }
}
