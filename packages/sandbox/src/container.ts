import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ContainerHandle, ExecOptions, ExecResult } from '@vue-bench/core'
import { BenchmarkError } from '@vue-bench/core'
import { docker, dockerOrThrow, shellQuote } from './docker.ts'

/** `timeout` exit codes: 124 on TERM, 128+9 when the KILL fallback fires. */
const TIMEOUT_EXIT_CODES = new Set([124, 137])

export interface ShellExecOptions extends ExecOptions {
  /**
   * Wall-clock budget enforced *inside* the container with `timeout`, so the
   * process actually dies rather than being orphaned when the host-side
   * `docker exec` client is killed.
   */
  containerTimeoutSeconds?: number
}

export class DockerContainer implements ContainerHandle {
  constructor(
    readonly id: string,
    private readonly defaultCwd: string,
  ) {}

  /**
   * Environment is passed via a mode-0600 temp file rather than argv, so
   * credentials never appear in the host's process list.
   */
  private async withEnvFile<T>(
    env: Record<string, string> | undefined,
    body: (args: string[]) => Promise<T>,
  ): Promise<T> {
    if (!env || Object.keys(env).length === 0) return body([])

    const invalid = Object.entries(env).find(([, value]) =>
      /[\r\n]/.test(value),
    )
    if (invalid) {
      throw new BenchmarkError(
        'sandbox_setup',
        `Environment value for ${invalid[0]} contains a newline`,
      )
    }

    const dir = await mkdtemp(path.join(tmpdir(), 'vue-bench-env-'))
    const file = path.join(dir, 'env')
    try {
      const body_ = Object.entries(env)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')
      await writeFile(file, `${body_}\n`, { encoding: 'utf8', mode: 0o600 })
      return await body(['--env-file', file])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  async exec(
    command: string[],
    options: ExecOptions = {},
  ): Promise<ExecResult> {
    return this.withEnvFile(options.env, async (envArgs) => {
      const args = ['exec', '--workdir', options.cwd ?? this.defaultCwd]
      args.push(...envArgs, this.id, ...command)
      const result = await docker(args, {
        timeoutMs: options.timeoutMs,
        onOutput: options.onOutput,
      })
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
      }
    })
  }

  /**
   * Runs a shell script inside the container.
   *
   * The script is staged as a file instead of being interpolated into an
   * argument, which keeps quoting sane and lets `timeout` wrap it cleanly.
   */
  async execShell(
    script: string,
    options: ShellExecOptions = {},
  ): Promise<ExecResult> {
    const scriptPath = `/tmp/bench-exec-${randomUUID()}.sh`
    await this.writeFile(scriptPath, script, '0700')

    const command =
      options.containerTimeoutSeconds !== undefined
        ? [
            'timeout',
            '--signal=TERM',
            '--kill-after=15s',
            `${options.containerTimeoutSeconds}s`,
            'bash',
            scriptPath,
          ]
        : ['bash', scriptPath]

    // A host-side ceiling well above the in-container budget, so a wedged
    // docker client cannot hang the run forever.
    const hostTimeoutMs =
      options.timeoutMs ??
      (options.containerTimeoutSeconds !== undefined
        ? (options.containerTimeoutSeconds + 120) * 1000
        : undefined)

    const result = await this.exec(command, {
      ...options,
      timeoutMs: hostTimeoutMs,
    })
    await this.exec(['rm', '-f', scriptPath]).catch(() => undefined)

    const timedOut =
      result.timedOut ||
      (options.containerTimeoutSeconds !== undefined &&
        result.exitCode !== null &&
        TIMEOUT_EXIT_CODES.has(result.exitCode))

    return { ...result, timedOut }
  }

  async writeFile(
    containerPath: string,
    content: string,
    mode = '0644',
  ): Promise<void> {
    await dockerOrThrow(
      [
        'exec',
        '-i',
        this.id,
        'sh',
        '-c',
        `mkdir -p "$(dirname ${shellQuote(containerPath)})" && cat > ${shellQuote(containerPath)} && chmod ${mode} ${shellQuote(containerPath)}`,
      ],
      `Writing ${containerPath}`,
      { stdin: content, timeoutMs: 120_000 },
    )
  }

  async readFile(containerPath: string): Promise<string> {
    const result = await docker(['exec', this.id, 'cat', containerPath], {
      timeoutMs: 120_000,
    })
    if (result.exitCode !== 0) {
      throw new BenchmarkError(
        'sandbox_setup',
        `Cannot read ${containerPath} from container`,
        { stderr: result.stderr.trim().slice(-2000) },
      )
    }
    return result.stdout
  }

  async fileExists(containerPath: string): Promise<boolean> {
    const result = await docker(
      ['exec', this.id, 'test', '-e', containerPath],
      { timeoutMs: 60_000 },
    )
    return result.exitCode === 0
  }

  /** Copies a host file or directory into the container. */
  async copyIn(hostPath: string, containerPath: string): Promise<void> {
    await dockerOrThrow(
      ['cp', hostPath, `${this.id}:${containerPath}`],
      `Copying ${hostPath} into container`,
      { timeoutMs: 600_000 },
    )
  }

  /** Copies a path out of the container onto the host. */
  async copyOut(containerPath: string, hostPath: string): Promise<void> {
    await dockerOrThrow(
      ['cp', `${this.id}:${containerPath}`, hostPath],
      `Copying ${containerPath} out of container`,
      { timeoutMs: 600_000 },
    )
  }
}
