import type { AttemptStatus } from './result.ts'

/**
 * pass@k estimation.
 *
 * Uses the standard unbiased estimator from the Codex paper:
 *
 *     pass@k = 1 - C(n - c, k) / C(n, k)
 *
 * evaluated as a running product so it stays exact for small n and never
 * overflows on large ones.
 */
export function passAtK(n: number, c: number, k: number): number {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k)) {
    throw new TypeError('passAtK requires integer arguments')
  }
  if (n <= 0) throw new RangeError('n must be at least 1')
  if (c < 0 || c > n) throw new RangeError('c must be within [0, n]')
  if (k < 1 || k > n) throw new RangeError('k must be within [1, n]')

  // Fewer than k failures means every k-sample contains a success.
  if (n - c < k) return 1

  let failureProbability = 1
  for (let i = n - c + 1; i <= n; i++) {
    failureProbability *= 1 - k / i
  }
  return 1 - failureProbability
}

export interface PassAtKEstimate {
  k: number
  /** `null` when k exceeds the number of valid attempts. */
  value: number | null
}

export interface PassSummary {
  /** Every attempt recorded, including infrastructure failures. */
  totalAttempts: number
  /**
   * Attempts that actually tested the agent. Infrastructure failures are
   * excluded — a proxy outage is not evidence the agent could not solve it.
   */
  validAttempts: number
  passedAttempts: number
  failedAttempts: number
  infrastructureFailures: number
  estimates: PassAtKEstimate[]
}

/**
 * Summarizes a set of attempt statuses into pass@k estimates.
 *
 * @param ks - values of k to estimate; defaults to 1, 3 and 5.
 */
export function summarizePass(
  statuses: AttemptStatus[],
  ks: number[] = [1, 3, 5],
): PassSummary {
  const infrastructureFailures = statuses.filter(
    (status) => status === 'infrastructure_failure',
  ).length
  const passedAttempts = statuses.filter((status) => status === 'passed').length
  const failedAttempts = statuses.filter((status) => status === 'failed').length
  const validAttempts = passedAttempts + failedAttempts

  const estimates = [...new Set(ks)]
    .sort((a, b) => a - b)
    .map<PassAtKEstimate>((k) => ({
      k,
      value:
        validAttempts > 0 && k <= validAttempts
          ? passAtK(validAttempts, passedAttempts, k)
          : null,
    }))

  return {
    totalAttempts: statuses.length,
    validAttempts,
    passedAttempts,
    failedAttempts,
    infrastructureFailures,
    estimates,
  }
}
