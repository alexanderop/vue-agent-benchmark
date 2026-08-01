import type { StopReason, TranscriptEvent } from './result.ts'

/**
 * Agent adapter contract.
 *
 * The runner knows nothing about any specific CLI. Adding an agent means
 * implementing this interface and registering it; the orchestration, sandbox,
 * grading, and result code stay untouched.
 */

export interface AgentDescriptor {
  /** Stable id recorded in results, e.g. `copilot-cli`. */
  id: string
  displayName: string
  /**
   * Hostnames this agent must reach to talk to its model service. The egress
   * proxy allows exactly these (plus any task additions) and nothing else.
   */
  requiredEgressHosts: string[]
  /**
   * Hosts this agent is expected to try and be refused — telemetry and the
   * like. Their appearance in the blocked list is the policy working, so the
   * runner does not treat them as a sign that the agent was crippled.
   */
  expectedBlockedHosts?: string[]
  /**
   * Host environment variables that must be set for the adapter to run, e.g.
   * a short-lived benchmark token. Checked during preflight, before any
   * container starts.
   */
  requiredHostEnv: string[]
  /**
   * Shell commands that install this CLI into the prepared image. Run at image
   * build time, when network access is still available.
   */
  installCommands: string[]
}

export interface ExecOptions {
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
  /** Called with incremental stdout/stderr chunks as they arrive. */
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void
}

export interface ExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** The subset of container control an agent adapter is allowed to use. */
export interface ContainerHandle {
  readonly id: string
  exec(command: string[], options?: ExecOptions): Promise<ExecResult>
  writeFile(
    containerPath: string,
    content: string,
    mode?: string,
  ): Promise<void>
  readFile(containerPath: string): Promise<string>
  fileExists(containerPath: string): Promise<boolean>
}

export interface AgentPreflight {
  /** Human-readable notes about what preflight verified. */
  notes: string[]
  /**
   * Environment injected into the agent process inside the container. This is
   * where a short-lived credential is passed; no host credential file is ever
   * mounted.
   */
  containerEnv: Record<string, string>
}

export interface AgentRunContext {
  container: ContainerHandle
  /** Absolute path of the repository checkout inside the container. */
  repoPath: string
  /** Absolute path of the task statement inside the container. */
  promptPath: string
  /** The task statement text, for agents that take a prompt inline. */
  prompt: string
  timeoutSeconds: number
  /** Proxy URL the agent must route all traffic through. */
  proxyUrl: string
  /** Hosts that bypass the proxy (loopback only). */
  noProxy: string
  model: string
  maxAiCredits?: number
  containerEnv: Record<string, string>
  /** Streams progress to the operator's terminal. */
  onLog: (line: string) => void
}

export interface AgentRunOutcome {
  stopReason: StopReason
  exitCode: number | null
  transcript: TranscriptEvent[]
  transcriptTruncated: boolean
  toolCallCounts: Record<string, number>
  /** Version of the agent CLI as installed in the container. */
  cliVersion: string
  /** Model actually used, which may differ from the requested one. */
  model: string
  /** Reproducibility-relevant settings, recorded verbatim in the result. */
  config: Record<string, unknown>
}

export interface AgentAdapter {
  readonly descriptor: AgentDescriptor
  /**
   * Host-side validation before any container starts. Throws
   * `AgentInfrastructureError` when credentials or the CLI are unusable, so
   * the attempt is never miscounted as an agent failure.
   */
  preflight(): Promise<AgentPreflight>
  run(context: AgentRunContext): Promise<AgentRunOutcome>
}
