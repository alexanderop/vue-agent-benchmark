import { spawn } from 'node:child_process'
import { mkdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { FixtureError, type TaskSource } from '@vue-bench/core'

/**
 * Fixture cache: a local checkout of the upstream repository pinned to the
 * task's base SHA.
 *
 * This is populated once by `prepare`, while network access is still allowed.
 * Attempts read from it and never reach the network themselves.
 */

interface GitResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

function git(
  args: string[],
  options: { cwd?: string; onOutput?: (line: string) => void } = {},
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // Never let a fixture fetch stall on an interactive credential prompt.
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: 'echo',
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
      options.onOutput?.(chunk.trimEnd())
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ exitCode: code, stdout, stderr }))
  })
}

export interface FixturePaths {
  /** Root of the cache entry for this fixture key. */
  root: string
  /** The checked-out repository. */
  repoDir: string
}

export function fixturePaths(
  cacheDir: string,
  source: TaskSource,
): FixturePaths {
  const root = path.join(
    path.resolve(cacheDir),
    'fixtures',
    source.fixtureCacheKey,
  )
  return { root, repoDir: path.join(root, 'repo') }
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

/** Returns the checked-out commit, or null when the path is not a checkout. */
export async function readHeadSha(repoDir: string): Promise<string | null> {
  if (!(await directoryExists(path.join(repoDir, '.git')))) return null
  const result = await git(['rev-parse', 'HEAD'], { cwd: repoDir })
  if (result.exitCode !== 0) return null
  return result.stdout.trim()
}

export interface PrepareFixtureOptions {
  cacheDir: string
  source: TaskSource
  /** Re-clone even when a matching checkout already exists. */
  force?: boolean
  onLog?: (line: string) => void
}

/**
 * Ensures the fixture checkout exists at exactly the pinned SHA.
 *
 * Fetches the single pinned commit where the host allows it, falling back to a
 * full clone. Either way the result is verified against `baseSha` before it is
 * considered usable.
 */
export async function prepareFixture(
  options: PrepareFixtureOptions,
): Promise<FixturePaths> {
  const { source, force = false, onLog = () => {} } = options
  const paths = fixturePaths(options.cacheDir, source)

  const existing = await readHeadSha(paths.repoDir)
  if (!force && existing === source.baseSha) {
    onLog(`Fixture cache hit: ${paths.repoDir} @ ${source.baseSha}`)
    return paths
  }
  if (existing !== null && existing !== source.baseSha) {
    onLog(`Fixture at ${existing} does not match pinned SHA; re-preparing.`)
  }

  await rm(paths.repoDir, { recursive: true, force: true })
  await mkdir(paths.repoDir, { recursive: true })

  onLog(`Cloning ${source.url} @ ${source.baseSha}`)
  const init = await git(['init', '--quiet'], { cwd: paths.repoDir })
  if (init.exitCode !== 0) {
    throw new FixtureError('fixture_preparation', 'git init failed', {
      stderr: init.stderr.trim().slice(-2000),
    })
  }
  await git(['remote', 'add', 'origin', source.url], { cwd: paths.repoDir })

  // Fast path: fetch only the pinned commit.
  let fetch = await git(
    ['fetch', '--depth', '1', '--quiet', 'origin', source.baseSha],
    { cwd: paths.repoDir, onOutput: onLog },
  )
  if (fetch.exitCode !== 0) {
    onLog(
      'Shallow fetch of the pinned commit failed; falling back to a full fetch.',
    )
    fetch = await git(['fetch', '--quiet', 'origin'], {
      cwd: paths.repoDir,
      onOutput: onLog,
    })
  }
  if (fetch.exitCode !== 0) {
    throw new FixtureError(
      'fixture_preparation',
      `Cannot fetch ${source.baseSha} from ${source.url}`,
      { stderr: fetch.stderr.trim().slice(-4000) },
    )
  }

  const checkout = await git(
    ['checkout', '--quiet', '--force', source.baseSha],
    { cwd: paths.repoDir },
  )
  if (checkout.exitCode !== 0) {
    throw new FixtureError(
      'fixture_preparation',
      `Cannot check out ${source.baseSha}`,
      { stderr: checkout.stderr.trim().slice(-2000) },
    )
  }

  await assertFixtureSha(paths.repoDir, source.baseSha)
  onLog(`Fixture ready at ${paths.repoDir}`)
  return paths
}

/**
 * Fails setup when the checkout is not exactly the pinned commit. An attempt
 * that starts from the wrong source is not a valid measurement.
 */
export async function assertFixtureSha(
  repoDir: string,
  expectedSha: string,
): Promise<void> {
  const actual = await readHeadSha(repoDir)
  if (actual === null) {
    throw new FixtureError(
      'sandbox_setup',
      `No git checkout found at ${repoDir}. Run "bench prepare" first.`,
      { repoDir },
    )
  }
  if (actual !== expectedSha) {
    throw new FixtureError(
      'sandbox_setup',
      'Source checkout does not match the pinned base SHA',
      { repoDir, expected: expectedSha, actual },
    )
  }
}
