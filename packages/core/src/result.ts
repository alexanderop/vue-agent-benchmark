import { z } from 'zod'

/**
 * Attempt result schema.
 *
 * One JSON document per attempt, written to `results/`. Files are versioned so
 * the dashboard can refuse to guess at documents it does not understand rather
 * than silently scoring them.
 */

export const RESULT_SCHEMA_VERSION = 1

/**
 * Overall verdict.
 *
 * `infrastructure_failure` is deliberately distinct from `failed`: a proxy
 * outage, an auth problem, or a crashed grader says nothing about the agent's
 * ability to solve the task, and must not be counted as a miss in pass@k.
 */
export const AttemptStatusSchema = z.enum([
  'passed',
  'failed',
  'infrastructure_failure',
])
export type AttemptStatus = z.infer<typeof AttemptStatusSchema>

export const StopReasonSchema = z.enum([
  /** The agent CLI exited on its own. */
  'completed',
  /** The agent hit the task's wall-clock budget and was killed. */
  'timeout',
  /** The agent CLI exited non-zero. */
  'error',
  /** The harness aborted the attempt (e.g. operator interrupt). */
  'aborted',
])
export type StopReason = z.infer<typeof StopReasonSchema>

export const CheckStatusSchema = z.enum([
  'passed',
  'failed',
  /** Not run, because a blocking check ahead of it failed. */
  'skipped',
  /** The check could not be executed; its verdict is unknown, not negative. */
  'errored',
])
export type CheckStatus = z.infer<typeof CheckStatusSchema>

export const CheckResultSchema = z.object({
  id: z.string(),
  description: z.string(),
  status: CheckStatusSchema,
  command: z.string(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative(),
  /** Reason a check was skipped or errored. Empty for run checks. */
  note: z.string().default(''),
  /** Trimmed combined output, capped to keep result files readable. */
  output: z.string().default(''),
  outputTruncated: z.boolean().default(false),
})
export type CheckResult = z.infer<typeof CheckResultSchema>

export const TranscriptEventSchema = z.object({
  index: z.number().int().nonnegative(),
  type: z.enum([
    'user_prompt',
    'assistant_message',
    'reasoning',
    'tool_call',
    'tool_result',
    'error',
    'summary',
    'other',
  ]),
  /** Tool name for `tool_call` / `tool_result` events. */
  tool: z.string().optional(),
  /** Short normalized description; never the full payload. */
  summary: z.string(),
  timestamp: z.iso.datetime().optional(),
})
export type TranscriptEvent = z.infer<typeof TranscriptEventSchema>

export const DiffStatsSchema = z.object({
  filesChanged: z.number().int().nonnegative(),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
})
export type DiffStats = z.infer<typeof DiffStatsSchema>

export const EgressHostSchema = z.object({
  host: z.string(),
  requests: z.number().int().nonnegative(),
})

/**
 * Evidence that the sandbox held. `blocked` being non-empty is not an error —
 * it is the proxy doing its job — but a non-empty list is worth surfacing.
 */
export const EgressSummarySchema = z.object({
  allowlist: z.array(z.string()),
  allowed: z.array(EgressHostSchema),
  blocked: z.array(EgressHostSchema),
})
export type EgressSummary = z.infer<typeof EgressSummarySchema>

export const FailureSchema = z.object({
  stage: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).default({}),
})

export const AttemptResultSchema = z.object({
  schemaVersion: z.literal(RESULT_SCHEMA_VERSION),
  /** Unique across all attempts; also the result filename stem. */
  attemptId: z.string().min(1),
  /** Groups the attempts produced by a single CLI invocation. */
  runId: z.string().min(1),
  attemptNumber: z.number().int().positive(),
  status: AttemptStatusSchema,

  task: z.object({
    id: z.string(),
    title: z.string(),
    issueUrl: z.url(),
    repo: z.string(),
    baseSha: z.string(),
    tags: z.array(z.string()).default([]),
  }),

  agent: z.object({
    id: z.string(),
    cliVersion: z.string(),
    model: z.string(),
    /** Flags and settings that affect reproducibility. */
    config: z.record(z.string(), z.unknown()).default({}),
  }),

  timing: z.object({
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime(),
    durationMs: z.number().nonnegative(),
    agentDurationMs: z.number().nonnegative(),
    graderDurationMs: z.number().nonnegative(),
  }),

  agentRun: z.object({
    stopReason: StopReasonSchema,
    exitCode: z.number().int().nullable(),
    transcript: z.array(TranscriptEventSchema).default([]),
    transcriptTruncated: z.boolean().default(false),
    toolCallCounts: z.record(z.string(), z.number().int()).default({}),
  }),

  workspace: z.object({
    /** `git diff` against the pinned base commit, capped in size. */
    diff: z.string().default(''),
    diffTruncated: z.boolean().default(false),
    diffStats: DiffStatsSchema,
    changedFiles: z.array(z.string()).default([]),
  }),

  grading: z.object({
    checks: z.array(CheckResultSchema).default([]),
    notes: z.array(z.string()).default([]),
  }),

  egress: EgressSummarySchema,

  /** Present only for `infrastructure_failure`. */
  failure: FailureSchema.optional(),
})
export type AttemptResult = z.infer<typeof AttemptResultSchema>

/**
 * An attempt passes only when every check passed. A `skipped` or `errored`
 * check means we do not know the answer, and an unknown is never a pass.
 */
export function deriveStatus(
  checks: CheckResult[],
  hasInfrastructureFailure: boolean,
): AttemptStatus {
  if (hasInfrastructureFailure) return 'infrastructure_failure'
  if (checks.length === 0) return 'failed'
  return checks.every((check) => check.status === 'passed')
    ? 'passed'
    : 'failed'
}
