import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { AgentDescriptor, Task } from '@vue-bench/core'
import { TaskSchema } from '@vue-bench/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DockerContainer } from './container.ts'
import { docker, requireDocker } from './docker.ts'
import { buildPreparedImage } from './image.ts'
import {
  type AttemptSandbox,
  createAttemptSandbox,
  verifyIsolation,
} from './sandbox.ts'

/**
 * Sandbox integration test.
 *
 * Exercises the real container lifecycle, the real egress proxy, and the real
 * isolation guarantees against a throwaway repository — no agent, no
 * credentials, no upstream clone. This is the cheapest way to catch the class
 * of bug that unit tests cannot: a network that is not actually internal, a
 * proxy that lets the wrong host through, or a container that can see the host.
 *
 * Requires a running Docker daemon. Skipped unless BENCH_INTEGRATION=1.
 */

const run = promisify(execFile)
const enabled = process.env.BENCH_INTEGRATION === '1'
const runtimeDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../runtime',
)

const agent: AgentDescriptor = {
  id: 'fake-agent',
  displayName: 'Fake Agent',
  requiredEgressHosts: ['example.com'],
  requiredHostEnv: [],
  // No agent CLI to install; keep the image build to a few seconds.
  installCommands: [],
}

/** Creates a tiny git repository to stand in for the upstream checkout. */
async function makeFixture(root: string): Promise<string> {
  const repoDir = path.join(root, 'repo')
  await mkdir(repoDir, { recursive: true })
  const git = (...args: string[]) => run('git', ['-C', repoDir, ...args])

  await git('init', '--quiet', '--initial-branch=main')
  await git('config', 'user.email', 'bench@example.com')
  await git('config', 'user.name', 'Bench')
  await writeFile(path.join(repoDir, 'index.js'), 'export const answer = 41\n')
  await writeFile(path.join(repoDir, 'README.md'), '# Fixture\n')
  await git('add', '--all')
  await git('commit', '--quiet', '--message', 'base')

  const { stdout } = await git('rev-parse', 'HEAD')
  return stdout.trim()
}

function makeTask(baseSha: string, cacheKey: string): Task {
  return TaskSchema.parse({
    id: 'integration/sandbox-smoke',
    title: 'Sandbox smoke test',
    reference: { issueUrl: 'https://example.com/issues/1' },
    source: {
      repo: 'example/fixture',
      url: 'https://example.com/fixture.git',
      baseSha,
      fixtureCacheKey: cacheKey,
    },
    workspace: {
      baseImage: 'node:24-bookworm-slim',
      repoPath: '/workspace/repo',
      setupCommands: [],
    },
    grader: {
      inject: [
        {
          source: 'hidden.txt',
          target: '/workspace/grader/hidden.txt',
          mode: '0644',
        },
      ],
      checks: [
        {
          id: 'hidden-injected',
          description: 'the withheld input arrived',
          command: 'test -f /workspace/grader/hidden.txt',
          blocking: true,
          timeoutSeconds: 30,
        },
        {
          id: 'always-fails',
          description: 'a deliberately failing check',
          command: 'exit 3',
          timeoutSeconds: 30,
        },
      ],
    },
    limits: { agentTimeoutSeconds: 60, graderTimeoutSeconds: 60 },
  })
}

/**
 * Attempts a CONNECT through the proxy from inside the attempt container and
 * reports the status line, without needing any client tooling in the image.
 */
async function proxyConnect(
  container: DockerContainer,
  proxyUrl: string,
  target: string,
  credentials: 'valid' | 'none',
): Promise<string> {
  const url = new URL(proxyUrl)
  const auth = Buffer.from(
    `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
  ).toString('base64')

  const authHeader =
    credentials === 'valid'
      ? `'Proxy-Authorization: Basic ${auth}' + CRLF +`
      : ''

  // Staged as a file rather than passed to `node -e`: a multi-line program
  // does not survive shell quoting intact.
  const script = [
    `const net = require('net')`,
    `const CRLF = String.fromCharCode(13) + String.fromCharCode(10)`,
    `const socket = net.connect({ host: ${JSON.stringify(url.hostname)}, port: ${Number(url.port)} })`,
    `socket.setTimeout(15000)`,
    `let received = ''`,
    `socket.on('connect', () => {`,
    `  socket.write(`,
    `    'CONNECT ${target} HTTP/1.1' + CRLF +`,
    `    'Host: ${target}' + CRLF +`,
    `    ${authHeader}`,
    `    CRLF`,
    `  )`,
    `})`,
    `socket.on('data', chunk => {`,
    `  received += chunk.toString()`,
    `  if (received.includes(CRLF)) {`,
    `    console.log('STATUS:' + received.split(CRLF)[0])`,
    `    socket.destroy()`,
    `    process.exit(0)`,
    `  }`,
    `})`,
    `socket.on('timeout', () => { console.log('STATUS:TIMEOUT'); process.exit(0) })`,
    `socket.on('error', e => { console.log('STATUS:ERROR ' + e.message); process.exit(0) })`,
  ].join('\n')

  const probePath = '/tmp/proxy-probe.js'
  await container.writeFile(probePath, script, '0700')
  const result = await container.execShell(`node ${probePath}`, {
    containerTimeoutSeconds: 30,
  })
  return (
    /STATUS:(.*)/.exec(result.stdout)?.[1] ??
    `NO OUTPUT (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 300)}`
  ).trim()
}

describe.skipIf(!enabled)('sandbox integration', () => {
  let cacheRoot: string
  let sandbox: AttemptSandbox
  let task: Task
  let baseSha: string

  beforeAll(async () => {
    await requireDocker()
    cacheRoot = await mkdtemp(path.join(tmpdir(), 'vue-bench-it-'))

    const cacheKey = 'integration-smoke'
    const fixtureRoot = path.join(cacheRoot, 'fixtures', cacheKey)
    baseSha = await makeFixture(fixtureRoot)
    task = makeTask(baseSha, cacheKey)

    const plan = await buildPreparedImage({ task, agent, cacheDir: cacheRoot })

    sandbox = await createAttemptSandbox({
      task,
      imageTag: plan.tag,
      attemptSlug: 'integration-smoke',
      egressAllowlist: ['example.com'],
      runtimeDir,
      logDir: path.join(cacheRoot, 'egress-logs'),
    })
  }, 900_000)

  afterAll(async () => {
    await sandbox?.destroy()
    if (cacheRoot) await rm(cacheRoot, { recursive: true, force: true })
    await docker(['image', 'prune', '--force', '--filter', 'label=stage=none'])
  }, 300_000)

  it('starts the workspace at the pinned base commit', async () => {
    const head = await sandbox.container.execShell('git rev-parse HEAD')
    expect(head.stdout.trim()).toBe(baseSha)
  })

  it('has no docker socket, no host mounts, and no direct route out', async () => {
    const report = await verifyIsolation(sandbox.container, 'proxy')
    expect(report).toEqual({
      dockerSocketAbsent: true,
      directEgressBlocked: true,
      hostMountsAbsent: true,
    })
  })

  it('cannot resolve or reach the internet without the proxy', async () => {
    const result = await sandbox.container.execShell(
      `node -e 'require("dns").lookup("registry.npmjs.org", (e) => { console.log(e ? "DNS_FAILED" : "DNS_OK"); process.exit(0) })'`,
      { containerTimeoutSeconds: 30 },
    )
    expect(result.stdout).toContain('DNS_FAILED')
  })

  it('refuses proxy requests that present no credentials', async () => {
    const status = await proxyConnect(
      sandbox.container,
      sandbox.proxy.url,
      'example.com:443',
      'none',
    )
    expect(status).toContain('407')
  })

  it('refuses an allow-listed credential to a host that is not allow-listed', async () => {
    const status = await proxyConnect(
      sandbox.container,
      sandbox.proxy.url,
      'registry.npmjs.org:443',
      'valid',
    )
    expect(status).toContain('403')
  })

  it('permits the allow-listed host with valid credentials', async () => {
    const status = await proxyConnect(
      sandbox.container,
      sandbox.proxy.url,
      'example.com:443',
      'valid',
    )
    expect(status).toContain('200')
  })

  it('records what was reached and what was blocked', async () => {
    const summary = await sandbox.proxy.summarize()
    expect(summary.allowlist).toEqual(['example.com'])
    expect(summary.allowed.map((entry) => entry.host)).toContain('example.com')
    expect(summary.blocked.map((entry) => entry.host)).toContain(
      'registry.npmjs.org',
    )
  })

  it('keeps withheld grader inputs out of the workspace until they are injected', async () => {
    for (const file of task.grader.inject) {
      expect(await sandbox.container.fileExists(file.target)).toBe(false)
    }
  })

  it('enforces a command timeout inside the container', async () => {
    const result = await sandbox.container.execShell('sleep 30', {
      containerTimeoutSeconds: 2,
    })
    expect(result.timedOut).toBe(true)
  })
})
