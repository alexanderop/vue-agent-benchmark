import { AgentInfrastructureError } from '@vue-bench/core'
import { describe, expect, it } from 'vitest'
import {
  COPILOT_EGRESS_HOSTS,
  COPILOT_INTENTIONALLY_BLOCKED,
  CopilotCliAdapter,
  copilotDescriptor,
} from './copilot.ts'

/** Reaches the private classifier without exposing it on the public surface. */
function classify(exitCode: number | null, output: string): void {
  const adapter = new CopilotCliAdapter() as unknown as {
    assertNotAuthFailure(exitCode: number | null, output: string): void
  }
  adapter.assertNotAuthFailure(exitCode, output)
}

describe('copilot egress allowlist', () => {
  it('covers every Copilot plan tier', () => {
    // A live run failed because only the enterprise host was listed while the
    // account resolved to the individual one.
    for (const tier of ['individual', 'business', 'enterprise']) {
      expect(COPILOT_EGRESS_HOSTS).toContain(`api.${tier}.githubcopilot.com`)
    }
    expect(COPILOT_EGRESS_HOSTS).toContain('api.githubcopilot.com')
  })

  it('does not allow telemetry', () => {
    for (const host of COPILOT_INTENTIONALLY_BLOCKED) {
      expect(COPILOT_EGRESS_HOSTS).not.toContain(host)
    }
    expect(
      COPILOT_EGRESS_HOSTS.some((host) => host.startsWith('telemetry.')),
    ).toBe(false)
  })

  it('declares telemetry as expected-blocked so it never implies a broken run', () => {
    expect(copilotDescriptor.expectedBlockedHosts).toEqual(
      COPILOT_INTENTIONALLY_BLOCKED,
    )
  })

  it('never contains a bare wildcard', () => {
    expect(COPILOT_EGRESS_HOSTS).not.toContain('*')
  })
})

describe('infrastructure-failure classification', () => {
  it('treats a proxy tunnel failure as infrastructure, not an agent failure', () => {
    // Verbatim from the live run that exposed the misclassification.
    const output = [
      'Error: Failed to load models',
      'Error: error sending request for url (https://api.individual.githubcopilot.com/models): client error (Connect): tunnel error: unsuccessful',
      'Copilot could not retrieve the list of available models.',
    ].join('\n')

    expect(() => classify(1, output)).toThrow(AgentInfrastructureError)
  })

  it('recognises credential failures', () => {
    for (const output of [
      'authentication failed',
      'HTTP 401 Unauthorized',
      'Bad credentials',
      'Proxy Authentication Required',
    ]) {
      expect(() => classify(1, output)).toThrow(AgentInfrastructureError)
    }
  })

  it('recognises a refusal from the benchmark proxy itself', () => {
    expect(() =>
      classify(1, 'Blocked by benchmark egress policy: host_not_allowlisted'),
    ).toThrow(AgentInfrastructureError)
  })

  it('leaves a genuine agent failure alone', () => {
    // The agent ran, worked, and gave up. That is a real result, not infra.
    expect(() =>
      classify(1, 'I was unable to determine the correct fix; stopping.'),
    ).not.toThrow()
  })

  it('never flags a successful run', () => {
    expect(() => classify(0, 'Failed to load models')).not.toThrow()
  })
})
