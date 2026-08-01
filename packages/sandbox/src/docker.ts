import { spawn } from 'node:child_process'
import { BenchmarkError } from '@vue-bench/core'

/** Thin, typed wrapper over the `docker` CLI. No daemon socket is exposed. */

export interface DockerRunOptions {
  stdin?: string
  timeoutMs?: number
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void
  env?: Record<string, string>
}

export interface DockerResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Runs `docker` with the given argv. Never uses a shell on the host side. */
export function docker(
  args: string[],
  options: DockerRunOptions = {},
): Promise<DockerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let timer: NodeJS.Timeout | undefined

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, options.timeoutMs)
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      options.onOutput?.(chunk, 'stdout')
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
      options.onOutput?.(chunk, 'stderr')
    })

    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ exitCode: code, stdout, stderr, timedOut })
    })

    if (options.stdin !== undefined) child.stdin.end(options.stdin)
    else child.stdin.end()
  })
}

/** Runs `docker` and throws a `BenchmarkError` unless it exits zero. */
export async function dockerOrThrow(
  args: string[],
  context: string,
  options: DockerRunOptions = {},
): Promise<DockerResult> {
  const result = await docker(args, options)
  if (result.exitCode !== 0) {
    throw new BenchmarkError('sandbox_setup', `${context} failed`, {
      command: `docker ${args.join(' ')}`,
      exitCode: result.exitCode,
      stderr: result.stderr.trim().slice(-4000),
    })
  }
  return result
}

export interface DockerEnvironment {
  version: string
  serverVersion: string
}

/** Verifies Docker is installed and its daemon is reachable. */
export async function requireDocker(): Promise<DockerEnvironment> {
  let result: DockerResult
  try {
    result = await docker(
      ['version', '--format', '{{.Client.Version}}\n{{.Server.Version}}'],
      { timeoutMs: 30_000 },
    )
  } catch (cause) {
    throw new BenchmarkError(
      'sandbox_setup',
      'Docker CLI not found on PATH. Install Docker and try again.',
      {},
      { cause },
    )
  }
  if (result.exitCode !== 0) {
    throw new BenchmarkError(
      'sandbox_setup',
      'Docker daemon is not reachable. Is Docker running?',
      { stderr: result.stderr.trim().slice(-2000) },
    )
  }
  const [version = 'unknown', serverVersion = 'unknown'] = result.stdout
    .trim()
    .split('\n')
  return { version, serverVersion }
}

export async function imageExists(tag: string): Promise<boolean> {
  const result = await docker(['image', 'inspect', tag], { timeoutMs: 30_000 })
  return result.exitCode === 0
}

export async function networkExists(name: string): Promise<boolean> {
  const result = await docker(['network', 'inspect', name], {
    timeoutMs: 30_000,
  })
  return result.exitCode === 0
}

/**
 * Creates a Docker network, or reuses an existing one.
 *
 * `internal: true` produces a network with no route off the host — the
 * foundation of the attempt sandbox's isolation.
 */
export async function ensureNetwork(
  name: string,
  options: { internal: boolean },
): Promise<void> {
  if (await networkExists(name)) return
  const args = ['network', 'create']
  if (options.internal) args.push('--internal')
  args.push(name)
  const result = await docker(args, { timeoutMs: 60_000 })
  // A concurrent run may have created it between our check and our create.
  if (result.exitCode !== 0 && !(await networkExists(name))) {
    throw new BenchmarkError('sandbox_setup', `Cannot create network ${name}`, {
      stderr: result.stderr.trim().slice(-2000),
    })
  }
}

export async function removeNetwork(name: string): Promise<void> {
  await docker(['network', 'rm', name], { timeoutMs: 60_000 })
}

/** Force-removes a container and its anonymous volumes. Never throws. */
export async function removeContainer(nameOrId: string): Promise<void> {
  await docker(['rm', '--force', '--volumes', nameOrId], { timeoutMs: 120_000 })
}

/** Escapes a string for safe single-quoted embedding in a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}
