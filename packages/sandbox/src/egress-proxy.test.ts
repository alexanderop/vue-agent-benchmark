import { describe, expect, it } from 'vitest'
import {
  credentialsMatch,
  hostMatches,
  isHostAllowed,
  normalizeHost,
  parseBasicCredentials,
} from '../runtime/egress-proxy.mjs'
import { summarizeEgressLog } from './egress.ts'

describe('normalizeHost', () => {
  it('strips ports and lowercases', () => {
    expect(normalizeHost('API.GitHubCopilot.com:443')).toBe(
      'api.githubcopilot.com',
    )
    expect(normalizeHost('example.com')).toBe('example.com')
  })

  it('handles bracketed IPv6 literals', () => {
    expect(normalizeHost('[::1]:443')).toBe('::1')
  })

  it('returns empty for unusable input', () => {
    expect(normalizeHost('')).toBe('')
    expect(normalizeHost(undefined)).toBe('')
    expect(normalizeHost('[unterminated')).toBe('')
  })
})

describe('hostMatches', () => {
  it('matches exact hostnames only', () => {
    expect(hostMatches('api.github.com', 'api.github.com')).toBe(true)
    expect(hostMatches('evil.api.github.com', 'api.github.com')).toBe(false)
    expect(hostMatches('api.github.com.evil.test', 'api.github.com')).toBe(
      false,
    )
  })

  it('supports wildcard and leading-dot domain patterns', () => {
    expect(hostMatches('api.githubcopilot.com', '*.githubcopilot.com')).toBe(
      true,
    )
    expect(hostMatches('githubcopilot.com', '*.githubcopilot.com')).toBe(true)
    expect(hostMatches('api.githubcopilot.com', '.githubcopilot.com')).toBe(
      true,
    )
    expect(hostMatches('notgithubcopilot.com', '.githubcopilot.com')).toBe(
      false,
    )
  })

  it('never treats a bare wildcard as a match', () => {
    // An allowlist of "*" is a misconfiguration, not a policy.
    expect(hostMatches('anything.test', '*')).toBe(false)
    expect(hostMatches('anything.test', '')).toBe(false)
  })
})

describe('isHostAllowed', () => {
  const allowlist = ['api.githubcopilot.com', 'api.github.com']

  it('allows the model service and the token endpoint', () => {
    expect(isHostAllowed('api.githubcopilot.com', allowlist)).toBe(true)
    expect(isHostAllowed('api.github.com', allowlist)).toBe(true)
  })

  it('blocks everything else, including plausible neighbours', () => {
    for (const host of [
      'github.com',
      'raw.githubusercontent.com',
      'registry.npmjs.org',
      'objects.githubusercontent.com',
      '1.1.1.1',
    ]) {
      expect(isHostAllowed(host, allowlist)).toBe(false)
    }
  })

  it('denies everything when the allowlist is empty', () => {
    expect(isHostAllowed('api.githubcopilot.com', [])).toBe(false)
    expect(isHostAllowed('api.githubcopilot.com', undefined)).toBe(false)
  })
})

describe('proxy credentials', () => {
  it('parses Basic credentials case-insensitively', () => {
    const encoded = Buffer.from('bench:secret').toString('base64')
    expect(parseBasicCredentials(`Basic ${encoded}`)).toBe('bench:secret')
    expect(parseBasicCredentials(`basic ${encoded}`)).toBe('bench:secret')
  })

  it('returns null for a missing or unsupported scheme', () => {
    expect(parseBasicCredentials(undefined)).toBeNull()
    expect(parseBasicCredentials('Bearer abc')).toBeNull()
  })

  it('compares credentials without leaking length', () => {
    expect(credentialsMatch('bench:secret', 'bench:secret')).toBe(true)
    expect(credentialsMatch('bench:secret', 'bench:other')).toBe(false)
    expect(credentialsMatch('short', 'a-much-longer-credential')).toBe(false)
  })
})

describe('summarizeEgressLog', () => {
  it('counts allowed and blocked hosts', () => {
    const log = [
      '{"event":"start","port":8080}',
      '{"event":"allow","host":"api.githubcopilot.com"}',
      '{"event":"allow","host":"api.githubcopilot.com"}',
      '{"event":"deny","host":"registry.npmjs.org","reason":"host_not_allowlisted"}',
    ].join('\n')

    const summary = summarizeEgressLog(log, ['api.githubcopilot.com'])
    expect(summary.allowed).toEqual([
      { host: 'api.githubcopilot.com', requests: 2 },
    ])
    expect(summary.blocked).toEqual([
      { host: 'registry.npmjs.org', requests: 1 },
    ])
  })

  it('ignores a truncated trailing line rather than losing the whole log', () => {
    const log = '{"event":"allow","host":"a.test"}\n{"event":"allo'
    expect(summarizeEgressLog(log, []).allowed).toEqual([
      { host: 'a.test', requests: 1 },
    ])
  })

  it('handles an empty log', () => {
    expect(summarizeEgressLog('', ['x'])).toEqual({
      allowlist: ['x'],
      allowed: [],
      blocked: [],
    })
  })
})
