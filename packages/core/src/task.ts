import { z } from 'zod'

/**
 * Task definition schema.
 *
 * Everything the runner needs to execute a task lives in `task.yaml`, so a new
 * task is a new directory and nothing else. The runner never special-cases a
 * task id.
 */

const Sha40 = z
  .string()
  .regex(/^[0-9a-f]{40}$/, 'must be a full 40-character lowercase commit SHA')

/** Slug-ish identifier used in file paths and result filenames. */
const Slug = z
  .string()
  .min(1)
  .regex(
    /^[a-z0-9][a-z0-9._/-]*$/,
    'must be lowercase alphanumeric with -, _, . or / separators',
  )

export const TaskSourceSchema = z.object({
  /** Upstream repository in `owner/name` form, for display and provenance. */
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  /** Clone URL used once, during `prepare`, to populate the fixture cache. */
  url: z.url(),
  /** Immutable commit the attempt starts from. */
  baseSha: Sha40,
  /**
   * Cache key for the prepared checkout and dependency image. Two tasks that
   * pin the same commit and install the same way may share a key.
   */
  fixtureCacheKey: Slug,
})
export type TaskSource = z.infer<typeof TaskSourceSchema>

/**
 * Provenance for humans reading the task. None of this is ever copied into the
 * agent workspace — it exists so a maintainer can find the upstream fix.
 */
export const TaskReferenceSchema = z.object({
  issueUrl: z.url(),
  fixPullRequestUrl: z.url().optional(),
  fixCommit: Sha40.optional(),
  affectedPackage: z.string().optional(),
  /**
   * Task-directory-relative path to the upstream fix as a patch, shown in the
   * dashboard so a reviewer can compare it against what the agent wrote.
   *
   * Safe to store because the task directory is not part of the image build
   * context and is never injected: only `grader.inject` entries and the task
   * statement ever enter a container. `task-integrity.test.ts` enforces that.
   */
  fixPatchFile: z.string().optional(),
})
export type TaskReference = z.infer<typeof TaskReferenceSchema>

export const WorkspaceSchema = z.object({
  /** Container image the prepared environment is built on. */
  baseImage: z.string().min(1),
  /**
   * Commands run at image-build time, with network access, to populate the
   * dependency cache. At attempt time there is no network, so anything the
   * task needs must be installed here.
   */
  setupCommands: z.array(z.string().min(1)).default([]),
  /** Absolute path of the repository checkout inside the container. */
  repoPath: z
    .string()
    .startsWith('/', 'must be an absolute container path')
    .default('/workspace/repo'),
  /** Extra apt packages installed into the image before setup commands run. */
  aptPackages: z.array(z.string().min(1)).default([]),
  /**
   * Environment baked into the image. Applies to setup commands, the agent,
   * and the grader alike, so all three see an identical environment.
   */
  env: z.record(z.string(), z.string()).default({}),
})
export type Workspace = z.infer<typeof WorkspaceSchema>

export const AgentTaskConfigSchema = z.object({
  /** Task statement copied into the workspace, relative to the task dir. */
  promptFile: z.string().default('TASK.md'),
  /** Filename the prompt is written to inside the workspace. */
  promptTarget: z.string().default('TASK.md'),
  /**
   * Hostnames the egress proxy will allow for this task. Anything not listed
   * is refused and logged. Kept per-task so a task can tighten, never widen,
   * beyond what the agent adapter itself requires.
   */
  egressAllowlist: z.array(z.string().min(1)).default([]),
})
export type AgentTaskConfig = z.infer<typeof AgentTaskConfigSchema>

export const GraderFileSchema = z.object({
  /** Path relative to the task directory. Withheld until the agent exits. */
  source: z.string().min(1),
  /** Absolute destination inside the container. */
  target: z.string().startsWith('/', 'must be an absolute container path'),
  /** Octal file mode, e.g. "0755" for scripts. */
  mode: z
    .string()
    .regex(/^0[0-7]{3}$/)
    .default('0644'),
})
export type GraderFile = z.infer<typeof GraderFileSchema>

export const GraderCheckSchema = z.object({
  /** Stable machine name, unique within the task. */
  id: Slug,
  /** Human-readable description shown in the dashboard. */
  description: z.string().min(1),
  /** Shell command executed inside the container. */
  command: z.string().min(1),
  /** Working directory; defaults to the repository checkout. */
  cwd: z.string().optional(),
  timeoutSeconds: z.number().int().positive().max(7200).default(900),
  /**
   * When a blocking check fails, later checks are reported as `skipped` with a
   * reason instead of being run — they would not produce a trustworthy signal.
   * Non-blocking checks always run, so one failure never hides the rest.
   */
  blocking: z.boolean().default(false),
})
export type GraderCheck = z.infer<typeof GraderCheckSchema>

export const GraderSchema = z.object({
  /** Hidden files injected into the container only after the agent exits. */
  inject: z.array(GraderFileSchema).default([]),
  checks: z.array(GraderCheckSchema).min(1, 'a task needs at least one check'),
})
export type Grader = z.infer<typeof GraderSchema>

export const LimitsSchema = z.object({
  agentTimeoutSeconds: z.number().int().positive().max(21600).default(1800),
  graderTimeoutSeconds: z.number().int().positive().max(21600).default(1800),
  /** Optional spend ceiling handed to the agent CLI, when it supports one. */
  maxAiCredits: z.number().positive().optional(),
})
export type Limits = z.infer<typeof LimitsSchema>

export const TaskSchema = z.object({
  /** Must match the task's directory path under `tasks/`. */
  id: Slug,
  title: z.string().min(1),
  tags: z.array(z.string().min(1)).default([]),
  reference: TaskReferenceSchema,
  source: TaskSourceSchema,
  workspace: WorkspaceSchema,
  // `prefault` (not `default`) so an omitted block is parsed as `{}` and the
  // inner field defaults actually apply.
  agent: AgentTaskConfigSchema.prefault({}),
  grader: GraderSchema,
  limits: LimitsSchema.prefault({}),
})
export type Task = z.infer<typeof TaskSchema>

/** A validated task plus the absolute directory it was loaded from. */
export interface LoadedTask {
  task: Task
  /** Absolute path to the task directory containing `task.yaml`. */
  dir: string
}

/** Duplicate check ids would make results ambiguous, so reject them early. */
export function findDuplicateCheckIds(checks: GraderCheck[]): string[] {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const check of checks) {
    if (seen.has(check.id)) duplicates.add(check.id)
    seen.add(check.id)
  }
  return [...duplicates]
}
