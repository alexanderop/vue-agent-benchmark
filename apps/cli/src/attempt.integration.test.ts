import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { AgentDescriptor, LoadedTask, Task } from '@vue-bench/core'
import { deriveStatus, TaskSchema } from '@vue-bench/core'
import {
  type AttemptSandbox,
  buildPreparedImage,
  createAttemptSandbox,
  requireDocker,
} from '@vue-bench/sandbox'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { captureWorkspaceDiff } from './diff.ts'
import { gradeAttempt } from './grader.ts'

/**
 * Post-agent pipeline integration test.
 *
 * Simulates an agent by editing the workspace directly, then runs the real
 * diff capture and the real grader against a throwaway repository. Verifies
 * the ordering guarantee the benchmark depends on: the diff is the agent's
 * work alone, and the withheld inputs arrive only afterwards.
 *
 * Requires a running Docker daemon. Skipped unless BENCH_INTEGRATION=1.
 */

const run = promisify(execFile)
const enabled = process.env.BENCH_INTEGRATION === '1'
const runtimeDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../packages/sandbox/runtime',
)

const agent: AgentDescriptor = {
  id: 'fake-agent',
  displayName: 'Fake Agent',
  requiredEgressHosts: ['example.com'],
  requiredHostEnv: [],
  installCommands: [],
}

async function makeFixture(root: string): Promise<string> {
  const repoDir = path.join(root, 'repo')
  await mkdir(repoDir, { recursive: true })
  const git = (...args: string[]) => run('git', ['-C', repoDir, ...args])

  await git('init', '--quiet', '--initial-branch=main')
  await git('config', 'user.email', 'bench@example.com')
  await git('config', 'user.name', 'Bench')
  await mkdir(path.join(repoDir, '__tests__'), { recursive: true })
  await writeFile(path.join(repoDir, 'index.js'), 'export const answer = 41\n')
  await writeFile(
    path.join(repoDir, '__tests__', 'existing.test.js'),
    '// pre-existing test\n',
  )
  await git('add', '--all')
  await git('commit', '--quiet', '--message', 'base')

  const { stdout } = await git('rev-parse', 'HEAD')
  return stdout.trim()
}

function makeTask(baseSha: string, cacheKey: string): Task {
  return TaskSchema.parse({
    id: 'integration/attempt-smoke',
    title: 'Attempt pipeline smoke test',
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
        { source: 'answer.txt', target: '/workspace/grader/answer.txt' },
        {
          source: 'verify.sh',
          target: '/workspace/grader/verify.sh',
          mode: '0755',
        },
      ],
      checks: [
        {
          id: 'tests-not-weakened',
          description: 'pre-existing tests were not rewritten',
          command: `test -z "$(git diff --diff-filter=MD --name-only ${baseSha} -- '__tests__/**')"`,
          timeoutSeconds: 60,
        },
        {
          id: 'withheld-applied',
          description: 'withheld input landed',
          command: '/workspace/grader/verify.sh',
          blocking: true,
          timeoutSeconds: 60,
        },
        {
          id: 'behaviour-fixed',
          description: 'the agent produced the expected value',
          command:
            'test "$(node -e \'import("./index.js").then(m => console.log(m.answer))\')" = "$(cat /workspace/grader/answer.txt)"',
          timeoutSeconds: 60,
        },
      ],
    },
    limits: { agentTimeoutSeconds: 60, graderTimeoutSeconds: 120 },
  })
}

describe.skipIf(!enabled)('attempt pipeline integration', () => {
  let cacheRoot: string
  let taskDir: string
  let sandbox: AttemptSandbox
  let loaded: LoadedTask
  let baseSha: string

  beforeAll(async () => {
    await requireDocker()
    cacheRoot = await mkdtemp(path.join(tmpdir(), 'vue-bench-it-cli-'))

    const cacheKey = 'integration-attempt'
    baseSha = await makeFixture(path.join(cacheRoot, 'fixtures', cacheKey))
    const task = makeTask(baseSha, cacheKey)

    // The withheld inputs live in the task directory, never in the workspace.
    taskDir = path.join(cacheRoot, 'task')
    await mkdir(taskDir, { recursive: true })
    await writeFile(path.join(taskDir, 'answer.txt'), '42')
    await writeFile(
      path.join(taskDir, 'verify.sh'),
      '#!/usr/bin/env bash\ntest -f /workspace/grader/answer.txt\n',
    )
    loaded = { task, dir: taskDir }

    const plan = await buildPreparedImage({ task, agent, cacheDir: cacheRoot })
    sandbox = await createAttemptSandbox({
      task,
      imageTag: plan.tag,
      attemptSlug: 'integration-attempt',
      egressAllowlist: ['example.com'],
      runtimeDir,
      logDir: path.join(cacheRoot, 'egress-logs'),
    })
  }, 900_000)

  afterAll(async () => {
    await sandbox?.destroy()
    if (cacheRoot) await rm(cacheRoot, { recursive: true, force: true })
  }, 300_000)

  it('captures only the agent-authored changes in the diff', async () => {
    // Stand in for the agent: fix the source, add a file, leave tests alone.
    await sandbox.container.writeFile(
      '/workspace/repo/index.js',
      'export const answer = 42\n',
    )
    await sandbox.container.writeFile('/workspace/repo/NOTES.md', 'notes\n')
    // The prompt file the runner adds must not pollute the diff.
    await sandbox.container.writeFile('/workspace/repo/TASK.md', '# task\n')

    const diff = await captureWorkspaceDiff(
      sandbox.container,
      '/workspace/repo',
      baseSha,
      ['TASK.md'],
    )

    expect(diff.changedFiles).toEqual(['NOTES.md', 'index.js'])
    expect(diff.changedFiles).not.toContain('TASK.md')
    expect(diff.diff).toContain('export const answer = 42')
    expect(diff.diffStats.filesChanged).toBe(2)
  })

  it('injects withheld inputs only after the diff, then reports every check', async () => {
    // Before grading, the withheld inputs are absent from the container.
    expect(
      await sandbox.container.fileExists('/workspace/grader/answer.txt'),
    ).toBe(false)

    const outcome = await gradeAttempt({ container: sandbox.container, loaded })

    expect(outcome.checks.map((check) => check.id)).toEqual([
      'tests-not-weakened',
      'withheld-applied',
      'behaviour-fixed',
    ])
    expect(outcome.checks.map((check) => check.status)).toEqual([
      'passed',
      'passed',
      'passed',
    ])
    expect(deriveStatus(outcome.checks, false)).toBe('passed')
  })

  it('skips checks behind a failed blocking check instead of running them', async () => {
    const brokenTask: Task = {
      ...loaded.task,
      grader: {
        inject: [],
        checks: [
          {
            id: 'gate',
            description: 'a blocking check that fails',
            command: 'exit 1',
            blocking: true,
            timeoutSeconds: 30,
          },
          {
            id: 'downstream',
            description: 'never reached',
            command: 'true',
            blocking: false,
            timeoutSeconds: 30,
          },
        ],
      },
    }

    const outcome = await gradeAttempt({
      container: sandbox.container,
      loaded: { task: brokenTask, dir: taskDir },
    })

    expect(outcome.checks[0]).toMatchObject({ id: 'gate', status: 'failed' })
    expect(outcome.checks[1]).toMatchObject({
      id: 'downstream',
      status: 'skipped',
    })
    expect(outcome.checks[1]!.note).toContain('gate')
    // A skipped check is an unknown, and an unknown is never a pass.
    expect(deriveStatus(outcome.checks, false)).toBe('failed')
  })

  it('runs every non-blocking check even when an earlier one fails', async () => {
    const mixedTask: Task = {
      ...loaded.task,
      grader: {
        inject: [],
        checks: [
          {
            id: 'first-fails',
            description: 'fails but does not block',
            command: 'exit 2',
            blocking: false,
            timeoutSeconds: 30,
          },
          {
            id: 'second-runs',
            description: 'still runs',
            command: 'echo ran',
            blocking: false,
            timeoutSeconds: 30,
          },
        ],
      },
    }

    const outcome = await gradeAttempt({
      container: sandbox.container,
      loaded: { task: mixedTask, dir: taskDir },
    })

    expect(outcome.checks[0]!.status).toBe('failed')
    expect(outcome.checks[0]!.exitCode).toBe(2)
    expect(outcome.checks[1]!.status).toBe('passed')
    expect(outcome.checks[1]!.output).toContain('ran')
  })

  it('refuses a task whose withheld inputs would land inside the workspace', async () => {
    const leakyTask: Task = {
      ...loaded.task,
      grader: {
        ...loaded.task.grader,
        inject: [
          {
            source: 'answer.txt',
            target: '/workspace/repo/answer.txt',
            mode: '0644',
          },
        ],
      },
    }

    await expect(
      gradeAttempt({
        container: sandbox.container,
        loaded: { task: leakyTask, dir: taskDir },
      }),
    ).rejects.toThrow(/must land outside it/)
  })
})
