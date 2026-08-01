import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { EgressSummary } from '@vue-bench/core'
import { BenchmarkError } from '@vue-bench/core'
import { docker, dockerOrThrow, removeContainer } from './docker.ts'

/**
 * Egress proxy container.
 *
 * Sits between the attempt's internal (no-internet) network and the outside
 * world. It authenticates the agent, allows only the model service, and
 * records every decision so the result can show what the agent actually
 * reached.
 */

/** Stock image; the proxy itself is a bind-mounted dependency-free script. */
const PROXY_IMAGE = 'node:22-alpine'
const PROXY_PORT = 8080
const CONTAINER_LOG_PATH = '/var/log/egress/egress.jsonl'

export interface EgressProxyOptions {
  /** Internal network the attempt container lives on. */
  internalNetwork: string
  /** Bridge network that gives the proxy — and only the proxy — internet. */
  externalNetwork: string
  allowlist: string[]
  /** Host directory holding `egress-proxy.mjs`, mounted read-only. */
  runtimeDir: string
  /** Host directory the JSONL decision log is written to. */
  logDir: string
  containerName: string
  onLog?: (line: string) => void
}

export interface EgressProxyHandle {
  containerId: string
  /** Proxy URL with credentials, handed to the agent as HTTPS_PROXY. */
  url: string
  allowlist: string[]
  hostLogPath: string
  summarize(): Promise<EgressSummary>
  stop(): Promise<void>
}

interface EgressLogEntry {
  event?: string
  host?: string
  reason?: string
}

/**
 * Aggregates the proxy's JSONL decision log into a result summary.
 *
 * Unparsable lines are ignored rather than throwing: a truncated final line
 * must not cost us the whole record of what happened.
 */
export function summarizeEgressLog(
  logText: string,
  allowlist: string[],
): EgressSummary {
  const allowed = new Map<string, number>()
  const blocked = new Map<string, number>()

  for (const line of logText.split('\n')) {
    if (!line.trim()) continue
    let entry: EgressLogEntry
    try {
      entry = JSON.parse(line) as EgressLogEntry
    } catch {
      continue
    }
    const host = entry.host
    if (!host) continue
    if (entry.event === 'allow') {
      allowed.set(host, (allowed.get(host) ?? 0) + 1)
    } else if (entry.event === 'deny') {
      blocked.set(host, (blocked.get(host) ?? 0) + 1)
    }
  }

  const toList = (counts: Map<string, number>) =>
    [...counts.entries()]
      .map(([host, requests]) => ({ host, requests }))
      .sort((a, b) => b.requests - a.requests || a.host.localeCompare(b.host))

  return {
    allowlist: [...allowlist],
    allowed: toList(allowed),
    blocked: toList(blocked),
  }
}

async function waitForProxyStart(
  containerId: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const logs = await docker(['logs', containerId], { timeoutMs: 15_000 })
    if (logs.stdout.includes('"event":"start"')) return

    const inspect = await docker(
      ['inspect', '--format', '{{.State.Running}}', containerId],
      { timeoutMs: 15_000 },
    )
    if (inspect.stdout.trim() === 'false') {
      throw new BenchmarkError(
        'sandbox_setup',
        'Egress proxy container exited during startup',
        { logs: logs.stdout.trim().slice(-2000) },
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new BenchmarkError(
    'sandbox_setup',
    'Egress proxy did not become ready in time',
    { containerId },
  )
}

/** Starts the proxy and returns a handle the runner uses to wire up the agent. */
export async function startEgressProxy(
  options: EgressProxyOptions,
): Promise<EgressProxyHandle> {
  const { onLog = () => {} } = options

  if (options.allowlist.length === 0) {
    throw new BenchmarkError(
      'sandbox_setup',
      'Refusing to start an egress proxy with an empty allowlist',
    )
  }
  if (options.allowlist.includes('*')) {
    throw new BenchmarkError(
      'sandbox_setup',
      'Egress allowlist contains "*", which would permit general internet access',
    )
  }

  // A fresh credential per attempt; nothing from the host is reused.
  const credentials = `bench:${randomBytes(24).toString('hex')}`

  await mkdir(options.logDir, { recursive: true })
  const hostLogPath = path.join(options.logDir, 'egress.jsonl')
  await writeFile(hostLogPath, '', 'utf8')

  const run = await dockerOrThrow(
    [
      'run',
      '--detach',
      '--name',
      options.containerName,
      '--network',
      options.internalNetwork,
      '--read-only',
      '--tmpfs',
      '/tmp',
      '--volume',
      `${path.resolve(options.runtimeDir)}:/runtime:ro`,
      '--volume',
      `${path.resolve(options.logDir)}:/var/log/egress`,
      '--env',
      `EGRESS_ALLOWLIST=${options.allowlist.join(',')}`,
      '--env',
      `EGRESS_CREDENTIALS=${credentials}`,
      '--env',
      `EGRESS_PORT=${PROXY_PORT}`,
      '--env',
      `EGRESS_LOG=${CONTAINER_LOG_PATH}`,
      PROXY_IMAGE,
      'node',
      '/runtime/egress-proxy.mjs',
    ],
    'Starting the egress proxy',
    { timeoutMs: 300_000 },
  )
  const containerId = run.stdout.trim()

  // Only now does the proxy get a route to the internet. The attempt container
  // never joins this network.
  await dockerOrThrow(
    ['network', 'connect', options.externalNetwork, containerId],
    'Connecting the egress proxy to the outbound network',
    { timeoutMs: 60_000 },
  )

  await waitForProxyStart(containerId, 30_000)
  onLog(`Egress proxy ready; allowlist: ${options.allowlist.join(', ')}`)

  return {
    containerId,
    url: `http://${credentials}@${options.containerName}:${PROXY_PORT}`,
    allowlist: options.allowlist,
    hostLogPath,
    async summarize() {
      let text = ''
      try {
        text = await readFile(hostLogPath, 'utf8')
      } catch {
        // Fall back to the container's stdout copy of the same lines.
        const logs = await docker(['logs', containerId], { timeoutMs: 30_000 })
        text = logs.stdout
      }
      return summarizeEgressLog(text, options.allowlist)
    },
    async stop() {
      await removeContainer(containerId)
    },
  }
}
