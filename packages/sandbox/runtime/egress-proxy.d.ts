/** Types for the dependency-free proxy runtime, so tests stay type-checked. */
export function normalizeHost(authority: unknown): string
export function hostMatches(host: string, pattern: unknown): boolean
export function isHostAllowed(host: string, allowlist: unknown): boolean
export function credentialsMatch(presented: unknown, expected: unknown): boolean
export function parseBasicCredentials(header: unknown): string | null
export function createEgressProxy(options: {
  allowlist: string[]
  expectedCredentials: string
  allowedPorts?: number[]
  logPath?: string
  connectTimeoutMs?: number
}): { server: import('node:http').Server; log: (entry: unknown) => void }
