import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadTaskById } from '@vue-bench/core'
import { describe, expect, it } from 'vitest'
import { planImage, renderDockerfile } from './image.ts'
import { toDockerName } from './sandbox.ts'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
)
const tasksRoot = path.join(repoRoot, 'tasks')

const agent = {
  id: 'test-agent',
  displayName: 'Test Agent',
  requiredEgressHosts: ['api.example.com'],
  requiredHostEnv: ['TEST_TOKEN'],
  installCommands: ['npm install -g example-cli@1.2.3'],
}

describe('renderDockerfile', () => {
  it('installs the agent CLI and the project dependencies at build time', async () => {
    const { task } = await loadTaskById(tasksRoot, '15174')
    const dockerfile = renderDockerfile(task, agent)

    expect(dockerfile).toContain('FROM node:24-bookworm-slim')
    expect(dockerfile).toContain('RUN npm install -g example-cli@1.2.3')
    expect(dockerfile).toContain('RUN pnpm install --frozen-lockfile')
    // Dependencies must be baked in: the attempt itself runs with no network.
    expect(dockerfile).toContain('COPY --chown=node:node repo /workspace/repo')
    expect(dockerfile).toContain('CMD ["sleep", "infinity"]')
  })

  it('never bakes the base SHA checkout step into a network fetch', async () => {
    const { task } = await loadTaskById(tasksRoot, '15174')
    const dockerfile = renderDockerfile(task, agent)
    expect(dockerfile).not.toMatch(/git clone/)
    expect(dockerfile).not.toMatch(/git fetch/)
  })

  it('applies task environment so setup, agent and grader match', async () => {
    const { task } = await loadTaskById(tasksRoot, '15174')
    const dockerfile = renderDockerfile(task, agent)
    expect(dockerfile).toContain('ENV PUPPETEER_SKIP_DOWNLOAD="true"')
    expect(dockerfile).toContain('ENV BENCH_REPO_PATH="/workspace/repo"')
  })

  it('is deterministic for the same inputs', async () => {
    const { task } = await loadTaskById(tasksRoot, '15174')
    expect(renderDockerfile(task, agent)).toBe(renderDockerfile(task, agent))
  })
})

describe('planImage', () => {
  it('changes the tag when the recipe changes, and only then', async () => {
    const { task } = await loadTaskById(tasksRoot, '15174')
    const first = planImage(task, agent, '/tmp/cache')
    const same = planImage(task, agent, '/tmp/cache')
    const changed = planImage(
      task,
      { ...agent, installCommands: ['other'] },
      '/tmp/cache',
    )

    expect(first.tag).toBe(same.tag)
    expect(first.tag).not.toBe(changed.tag)
    expect(first.tag).toContain('vue-bench/vuejs-core-4616c021')
  })
})

describe('toDockerName', () => {
  it('produces a legal docker object name from an attempt id', () => {
    const name = toDockerName(
      'vuejs-core__15174-recursive-type-cache__run__attempt-1',
    )
    expect(name).toMatch(/^[a-z0-9][a-z0-9_.-]*$/)
    expect(name.length).toBeLessThanOrEqual(48)
  })

  it('never returns an empty name', () => {
    expect(toDockerName('///')).toBe('attempt')
  })
})
