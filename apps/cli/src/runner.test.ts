import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadTaskById } from '@vue-bench/core'
import { describe, expect, it } from 'vitest'
import { buildPrompt } from './runner.ts'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
)
const tasksRoot = path.join(repoRoot, 'tasks')

describe('buildPrompt', () => {
  it('keeps the task statement intact and states the sandbox constraints', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    const statement = '# Some issue\n\nSomething is broken.'
    const prompt = buildPrompt(statement, loaded, 'TASK.md')

    expect(prompt).toContain('Something is broken.')
    expect(prompt).toContain(loaded.task.source.baseSha)
    expect(prompt).toContain('/workspace/repo')
    expect(prompt).toContain('no internet access')
    expect(prompt).toContain('Do not run an install command')
    // The agent should know its work is graded by unseen tests, so it does not
    // "fix" the problem by rewriting the suite.
    expect(prompt).toContain('tests you cannot see')
  })

  it('never mentions the withheld check commands or the upstream fix', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    const prompt = buildPrompt('# Issue\n', loaded, 'TASK.md')

    for (const check of loaded.task.grader.checks) {
      expect(prompt).not.toContain(check.command.trim())
    }
    expect(prompt).not.toContain(loaded.task.reference.fixCommit!)
    expect(prompt).not.toContain(loaded.task.reference.fixPullRequestUrl!)
  })
})
