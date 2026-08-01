import path from 'node:path'
import type { Task } from '@vue-bench/core'
import { BenchmarkError } from '@vue-bench/core'
import { DockerContainer } from './container.ts'
import {
  docker,
  dockerOrThrow,
  ensureNetwork,
  removeContainer,
  removeNetwork,
} from './docker.ts'
import { type EgressProxyHandle, startEgressProxy } from './egress.ts'

/**
 * Per-attempt sandbox.
 *
 * Each attempt gets its own container, its own writable workspace (the
 * container's own layer — no host mount), its own networks, and its own proxy
 * credential. Everything is destroyed after scoring.
 */

/** Docker object names allow a narrow character set; ids do not. */
export function toDockerName(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replaceAll(/[^a-z0-9_.-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
  return cleaned.slice(0, 48) || 'attempt'
}

export interface SandboxOptions {
  task: Task
  imageTag: string
  /** Unique per attempt; used to name the container and networks. */
  attemptSlug: string
  /** Hostnames the proxy will allow, already merged from agent and task. */
  egressAllowlist: string[]
  /** Directory containing `egress-proxy.mjs`. */
  runtimeDir: string
  /** Host directory for this attempt's proxy log. */
  logDir: string
  memoryLimit?: string
  cpuLimit?: string
  onLog?: (line: string) => void
}

export interface AttemptSandbox {
  container: DockerContainer
  proxy: EgressProxyHandle
  repoPath: string
  destroy(): Promise<void>
}

export interface IsolationReport {
  dockerSocketAbsent: boolean
  directEgressBlocked: boolean
  hostMountsAbsent: boolean
}

/**
 * Confirms at runtime that the guarantees the runner claims actually hold.
 *
 * Cheap to run and worth running every attempt: a misconfigured network or a
 * stray mount would otherwise silently invalidate every result produced.
 */
export async function verifyIsolation(
  container: DockerContainer,
  expectedProxyHost: string,
): Promise<IsolationReport> {
  const socket = await container.exec([
    'sh',
    '-c',
    'test -S /var/run/docker.sock && echo present || echo absent',
  ])

  // A TCP connection straight to a public address must fail: the attempt
  // container is on an internal network with no route off the host.
  const direct = await container.execShell(
    `node -e '
      const net = require("net")
      const socket = net.connect({ host: "1.1.1.1", port: 443 })
      socket.setTimeout(4000)
      socket.on("connect", () => { console.log("REACHABLE"); process.exit(0) })
      socket.on("timeout", () => { console.log("BLOCKED"); process.exit(0) })
      socket.on("error", () => { console.log("BLOCKED"); process.exit(0) })
    '`,
    { containerTimeoutSeconds: 20 },
  )

  // Only the container's own layers and tmpfs may be writable; no bind mounts.
  const mounts = await docker(
    [
      'inspect',
      '--format',
      '{{range .Mounts}}{{.Type}}:{{.Source}} {{end}}',
      container.id,
    ],
    { timeoutMs: 30_000 },
  )

  void expectedProxyHost
  return {
    dockerSocketAbsent: socket.stdout.includes('absent'),
    directEgressBlocked: direct.stdout.includes('BLOCKED'),
    hostMountsAbsent: mounts.stdout.trim() === '',
  }
}

export async function createAttemptSandbox(
  options: SandboxOptions,
): Promise<AttemptSandbox> {
  const { onLog = () => {} } = options
  const slug = toDockerName(options.attemptSlug)
  const internalNetwork = `vbench-int-${slug}`
  const externalNetwork = `vbench-out-${slug}`
  const proxyName = `vbench-proxy-${slug}`
  const containerName = `vbench-agent-${slug}`

  const created: Array<() => Promise<void>> = []
  const destroy = async () => {
    for (const cleanup of created.reverse()) {
      await cleanup().catch(() => undefined)
    }
    created.length = 0
  }

  try {
    await ensureNetwork(internalNetwork, { internal: true })
    created.push(() => removeNetwork(internalNetwork))
    await ensureNetwork(externalNetwork, { internal: false })
    created.push(() => removeNetwork(externalNetwork))

    const proxy = await startEgressProxy({
      internalNetwork,
      externalNetwork,
      allowlist: options.egressAllowlist,
      runtimeDir: path.resolve(options.runtimeDir),
      logDir: path.resolve(options.logDir),
      containerName: proxyName,
      onLog,
    })
    created.push(() => proxy.stop())

    const runArgs = [
      'run',
      '--detach',
      '--name',
      containerName,
      '--network',
      internalNetwork,
      // No Docker socket, no host mounts, no host credentials — the workspace
      // is the container's own writable layer and nothing else.
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '2048',
    ]
    if (options.memoryLimit) runArgs.push('--memory', options.memoryLimit)
    if (options.cpuLimit) runArgs.push('--cpus', options.cpuLimit)
    runArgs.push(options.imageTag, 'sleep', 'infinity')

    const run = await dockerOrThrow(runArgs, 'Starting the attempt container', {
      timeoutMs: 300_000,
    })
    const containerId = run.stdout.trim()
    created.push(() => removeContainer(containerId))

    const container = new DockerContainer(
      containerId,
      options.task.workspace.repoPath,
    )

    const isolation = await verifyIsolation(container, proxyName)
    const violations = Object.entries(isolation)
      .filter(([, ok]) => !ok)
      .map(([name]) => name)
    if (violations.length > 0) {
      throw new BenchmarkError(
        'sandbox_setup',
        `Sandbox isolation check failed: ${violations.join(', ')}`,
        { containerId, isolation },
      )
    }
    onLog(
      'Sandbox isolation verified (no docker socket, no host mounts, no direct egress)',
    )

    return {
      container,
      proxy,
      repoPath: options.task.workspace.repoPath,
      destroy,
    }
  } catch (error) {
    await destroy()
    throw error
  }
}
