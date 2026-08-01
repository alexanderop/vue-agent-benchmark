import { describe, expect, it } from 'vitest'
import { passAtK, summarizePass } from './pass-at-k.ts'

describe('passAtK', () => {
  it('reduces to c/n when k is 1', () => {
    expect(passAtK(3, 1, 1)).toBeCloseTo(1 / 3)
    expect(passAtK(4, 3, 1)).toBeCloseTo(0.75)
    expect(passAtK(5, 0, 1)).toBe(0)
  })

  it('is 1 when fewer than k attempts failed', () => {
    // Two failures out of three: any sample of three contains the success.
    expect(passAtK(3, 1, 3)).toBe(1)
    expect(passAtK(5, 5, 2)).toBe(1)
  })

  it('matches the closed form C(n-c,k)/C(n,k)', () => {
    // n=5, c=2, k=2 -> 1 - C(3,2)/C(5,2) = 1 - 3/10
    expect(passAtK(5, 2, 2)).toBeCloseTo(0.7)
    // n=10, c=3, k=5 -> 1 - C(7,5)/C(10,5) = 1 - 21/252
    expect(passAtK(10, 3, 5)).toBeCloseTo(1 - 21 / 252)
  })

  it('increases monotonically with k', () => {
    const values = [1, 2, 3, 4, 5].map((k) => passAtK(5, 1, k))
    for (let i = 1; i < values.length; i++) {
      expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!)
    }
  })

  it('rejects arguments outside the valid domain', () => {
    expect(() => passAtK(0, 0, 1)).toThrow(RangeError)
    expect(() => passAtK(3, 4, 1)).toThrow(RangeError)
    expect(() => passAtK(3, 1, 4)).toThrow(RangeError)
    expect(() => passAtK(3.5, 1, 1)).toThrow(TypeError)
  })
})

describe('summarizePass', () => {
  it('excludes infrastructure failures from the denominator', () => {
    const summary = summarizePass(
      ['passed', 'failed', 'infrastructure_failure'],
      [1],
    )
    expect(summary.totalAttempts).toBe(3)
    expect(summary.validAttempts).toBe(2)
    expect(summary.infrastructureFailures).toBe(1)
    // 1 of 2 *valid* attempts passed, not 1 of 3.
    expect(summary.estimates[0]).toEqual({ k: 1, value: 0.5 })
  })

  it('returns null rather than guessing when k exceeds the sample', () => {
    const summary = summarizePass(['passed', 'failed'], [1, 5])
    expect(summary.estimates).toEqual([
      { k: 1, value: 0.5 },
      { k: 5, value: null },
    ])
  })

  it('reports no estimate when every attempt was an infrastructure failure', () => {
    const summary = summarizePass(
      ['infrastructure_failure', 'infrastructure_failure'],
      [1],
    )
    expect(summary.validAttempts).toBe(0)
    expect(summary.estimates[0]!.value).toBeNull()
  })
})
