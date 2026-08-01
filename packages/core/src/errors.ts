/**
 * Error taxonomy for the benchmark.
 *
 * The distinction that matters most: a `BenchmarkError` means the harness
 * could not produce a trustworthy verdict, so the attempt is recorded as an
 * `infrastructure_failure` rather than as an agent failure. Anything that goes
 * wrong *inside* the agent's own work is not an error here — it is a failing
 * grader check.
 */

/** Stage of the run where a failure occurred. Used for diagnostics. */
export type FailureStage =
  | 'task_validation'
  | 'fixture_preparation'
  | 'sandbox_setup'
  | 'agent_auth'
  | 'agent_execution'
  | 'grading'
  | 'result_write'

export class BenchmarkError extends Error {
  readonly stage: FailureStage
  readonly details: Record<string, unknown>

  constructor(
    stage: FailureStage,
    message: string,
    details: Record<string, unknown> = {},
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = new.target.name
    this.stage = stage
    this.details = details
  }
}

/** A task directory is missing, unreadable, or fails schema validation. */
export class TaskValidationError extends BenchmarkError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('task_validation', message, details)
  }
}

/**
 * The prepared fixture is absent or does not match the pinned SHA.
 *
 * Raised with either `fixture_preparation` (populating the cache) or
 * `sandbox_setup` (validating it at attempt time).
 */
export class FixtureError extends BenchmarkError {}

/**
 * Agent authentication or egress-proxy failure. Explicitly *not* an agent
 * solution failure — the agent never got a fair chance to solve the task.
 */
export class AgentInfrastructureError extends BenchmarkError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: unknown },
  ) {
    super('agent_auth', message, details, options)
  }
}

/** The grader could not be run, or returned output the harness cannot parse. */
export class GraderError extends BenchmarkError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: unknown },
  ) {
    super('grading', message, details, options)
  }
}

/** Formats an unknown thrown value into a stable, loggable string. */
export function describeError(error: unknown): string {
  if (error instanceof BenchmarkError) {
    const detail = Object.keys(error.details).length
      ? ` ${JSON.stringify(error.details)}`
      : ''
    return `[${error.stage}] ${error.message}${detail}`
  }
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}
