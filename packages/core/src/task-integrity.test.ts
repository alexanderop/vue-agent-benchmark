import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadAllTasks, loadTaskById } from './task-loader.ts'

/**
 * Task integrity.
 *
 * These guard the property the whole benchmark rests on: the agent must not be
 * able to read the answer. A leak here would quietly turn every result into a
 * measurement of copy-paste rather than of problem solving.
 */

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
)
const tasksRoot = path.join(repoRoot, 'tasks')

describe('withheld grader inputs', () => {
  it('contain the regression test but never the production fix', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    const patch = await readFile(
      path.join(loaded.dir, 'grader', 'regression.patch'),
      'utf8',
    )

    // The test that must go in.
    expect(patch).toContain('should not walk cached recursive type references')
    expect(patch).toContain(
      'packages/compiler-sfc/__tests__/compileScript.spec.ts',
    )

    // The upstream fix that must stay out.
    expect(patch).not.toContain(
      'packages/compiler-sfc/src/script/resolveType.ts',
    )
    expect(patch).not.toContain('Object.defineProperty')
    expect(patch).not.toContain('enumerable: false')
  })

  it('only touch test files', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    const patch = await readFile(
      path.join(loaded.dir, 'grader', 'regression.patch'),
      'utf8',
    )
    const touched = [...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]!)

    expect(touched.length).toBeGreaterThan(0)
    for (const file of touched) {
      expect(file).toMatch(/__tests__|\.spec\.|\.test\./)
    }
  })
})

describe('agent-visible task statement', () => {
  it('does not hand the agent the upstream implementation', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    const statement = await readFile(
      path.join(loaded.dir, loaded.task.agent.promptFile),
      'utf8',
    )

    // The issue reporter proposed the exact upstream fix; a normalized
    // statement must not carry it.
    expect(statement).not.toContain('Object.defineProperty(node')
    expect(statement).not.toContain('enumerable: false')
  })

  it('does not reveal the hidden assertions or the fix PR', async () => {
    for (const loaded of await loadAllTasks(tasksRoot)) {
      const statement = await readFile(
        path.join(loaded.dir, loaded.task.agent.promptFile),
        'utf8',
      )

      for (const check of loaded.task.grader.checks) {
        // A check's shell command would tell the agent exactly what is run.
        expect(statement).not.toContain(check.command.trim())
      }
      if (loaded.task.reference.fixPullRequestUrl) {
        expect(statement).not.toContain(loaded.task.reference.fixPullRequestUrl)
      }
      if (loaded.task.reference.fixCommit) {
        expect(statement).not.toContain(loaded.task.reference.fixCommit)
      }
    }
  })

  it('still describes the problem well enough to be solvable', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    const statement = await readFile(
      path.join(loaded.dir, loaded.task.agent.promptFile),
      'utf8',
    )
    expect(statement.length).toBeGreaterThan(500)
    expect(statement).toContain('Maximum call stack size exceeded')
    expect(statement).toContain('compileScript')
  })
})

describe('grader checks', () => {
  it('run the focused verification named in the task definition', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    const commands = loaded.task.grader.checks.map((check) =>
      check.command.replaceAll(/\s+/g, ' ').trim(),
    )

    expect(
      commands.some(
        (command) =>
          command.includes('compileScript.spec.ts') &&
          command.includes('should not walk cached recursive type references'),
      ),
    ).toBe(true)
  })

  it('gate later checks on the withheld test actually landing', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    const blocking = loaded.task.grader.checks.filter((check) => check.blocking)
    expect(blocking.map((check) => check.id)).toContain(
      'regression-test-applied',
    )

    // The injection gate must come before the test it enables.
    const ids = loaded.task.grader.checks.map((check) => check.id)
    expect(ids.indexOf('regression-test-applied')).toBeLessThan(
      ids.indexOf('regression-test'),
    )
    // Tamper detection must run before the suite is modified by injection.
    expect(ids.indexOf('tests-not-weakened')).toBeLessThan(
      ids.indexOf('regression-test-applied'),
    )
  })
})

describe('reference fix', () => {
  it('is stored for review but never reachable from a container', async () => {
    const loaded = await loadTaskById(tasksRoot, '15174')
    const { fixPatchFile } = loaded.task.reference
    expect(fixPatchFile).toBeDefined()

    const patch = await readFile(
      path.join(loaded.dir, fixPatchFile as string),
      'utf8',
    )
    // It really is the upstream fix, not a stub.
    expect(patch).toContain('packages/compiler-sfc/src/script/resolveType.ts')
    expect(patch).toContain(loaded.task.reference.fixCommit as string)

    // Only two things ever enter a container: the task statement written into
    // the workspace, and the files listed under `grader.inject`. The reference
    // patch must be in neither, or the agent could read the answer.
    const injected = loaded.task.grader.inject.map((file) => file.source)
    expect(injected).not.toContain(fixPatchFile)
    expect(loaded.task.agent.promptFile).not.toBe(fixPatchFile)

    // Nothing injected may live under the reference directory either, which
    // would smuggle it in under a different name.
    const referenceDir = path.posix.dirname(fixPatchFile as string)
    for (const source of injected) {
      expect(source.startsWith(`${referenceDir}/`)).toBe(false)
    }
  })

  it('is not leaked by the agent-visible task statement', async () => {
    for (const loaded of await loadAllTasks(tasksRoot)) {
      const statement = await readFile(
        path.join(loaded.dir, loaded.task.agent.promptFile),
        'utf8',
      )
      const { fixPatchFile, fixCommit } = loaded.task.reference
      if (fixPatchFile) expect(statement).not.toContain(fixPatchFile)
      if (fixCommit) expect(statement).not.toContain(fixCommit)
    }
  })
})
