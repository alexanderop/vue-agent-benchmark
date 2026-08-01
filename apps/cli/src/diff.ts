import type { DiffStats } from '@vue-bench/core'
import type { DockerContainer } from '@vue-bench/sandbox'
import { shellQuote } from '@vue-bench/sandbox'

/** Cap on the stored patch, so one runaway attempt cannot bloat every result. */
const MAX_DIFF_CHARS = 400_000

export interface WorkspaceDiff {
  diff: string
  diffTruncated: boolean
  diffStats: DiffStats
  changedFiles: string[]
}

function parseNumstat(output: string): {
  stats: DiffStats
  files: string[]
} {
  let insertions = 0
  let deletions = 0
  const files: string[] = []

  for (const line of output.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const [added, removed, ...pathParts] = trimmed.split('\t')
    const file = pathParts.join('\t')
    if (!file) continue
    files.push(file)
    // Binary files report '-' rather than a count.
    if (added !== '-') insertions += Number(added) || 0
    if (removed !== '-') deletions += Number(removed) || 0
  }

  return {
    stats: { filesChanged: files.length, insertions, deletions },
    files: files.sort(),
  }
}

/**
 * Captures what the agent changed, as a patch against the pinned base commit.
 *
 * Run *before* any grader file is injected, so the recorded diff is the
 * agent's work and nothing else. Untracked files are staged with `--intent-to-add`
 * so newly created files show up; `.gitignore` still applies, which keeps
 * `node_modules` out.
 */
export async function captureWorkspaceDiff(
  container: DockerContainer,
  repoPath: string,
  baseSha: string,
  /** Repo-relative paths kept out of the diff, e.g. the injected prompt file. */
  excludePaths: string[] = [],
): Promise<WorkspaceDiff> {
  const git = `git -C ${shellQuote(repoPath)}`
  const pathspec = ['.', ...excludePaths.map((entry) => `:(exclude)${entry}`)]
    .map(shellQuote)
    .join(' ')

  await container.execShell(`${git} add --all --intent-to-add -- . || true`, {
    containerTimeoutSeconds: 120,
  })

  const numstat = await container.execShell(
    `${git} diff --numstat ${shellQuote(baseSha)} -- ${pathspec}`,
    { containerTimeoutSeconds: 120 },
  )
  const { stats, files } = parseNumstat(numstat.stdout)

  const patch = await container.execShell(
    `${git} diff --no-color ${shellQuote(baseSha)} -- ${pathspec}`,
    { containerTimeoutSeconds: 180 },
  )

  // Clear the intent-to-add entries again. Leaving them would make the
  // grader's `git apply --3way` operate against a dirty index.
  await container.execShell(`${git} reset --quiet || true`, {
    containerTimeoutSeconds: 120,
  })

  const diffTruncated = patch.stdout.length > MAX_DIFF_CHARS
  const diff = diffTruncated
    ? `${patch.stdout.slice(0, MAX_DIFF_CHARS)}\n… diff truncated at ${MAX_DIFF_CHARS} characters …\n`
    : patch.stdout

  return { diff, diffTruncated, diffStats: stats, changedFiles: files }
}
