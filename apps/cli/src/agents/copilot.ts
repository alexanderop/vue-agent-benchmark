import type {
  AgentAdapter,
  AgentDescriptor,
  AgentPreflight,
  AgentRunContext,
  AgentRunOutcome,
  StopReason,
} from '@vue-bench/core'
import { AgentInfrastructureError } from '@vue-bench/core'
import type { DockerContainer } from '@vue-bench/sandbox'
import { shellQuote } from '@vue-bench/sandbox'
import { normalizeTranscript } from './transcript.ts'

/**
 * GitHub Copilot CLI adapter.
 *
 * Everything specific to Copilot lives here. The runner only sees the
 * `AgentAdapter` interface, so a second agent is a second file in this folder.
 */

/** Pinned so an upstream release cannot silently change what is measured. */
export const COPILOT_CLI_VERSION = '1.0.77'

/**
 * Hosts Copilot CLI needs: the model service, and the GitHub token-exchange
 * endpoint it trades a GitHub token for a short-lived Copilot token at.
 *
 * `api.github.com` is unavoidable for authentication, which is exactly why the
 * proxy credential is withheld from the agent's shell (see `secretEnvVars`
 * below) — the CLI can authenticate, but a shell command the model runs cannot
 * reach GitHub to look up the issue or its fix.
 */
export const COPILOT_EGRESS_HOSTS = [
  // Copilot routes to a different API host per plan tier, and the CLI picks
  // one based on the account behind the token. All three are the same model
  // service, so all three are allowed.
  'api.githubcopilot.com',
  'api.individual.githubcopilot.com',
  'api.business.githubcopilot.com',
  'api.enterprise.githubcopilot.com',
  'copilot-proxy.githubusercontent.com',
  'api.github.com',
]

/**
 * Hosts deliberately left off the allowlist.
 *
 * Telemetry is not the model service, so the proxy blocks it and the result
 * records the refusal. Copilot degrades gracefully without it — this is the
 * policy working, not a misconfiguration, and `bench run` will show these in
 * the blocked list on every attempt.
 */
export const COPILOT_INTENTIONALLY_BLOCKED = [
  'telemetry.individual.githubcopilot.com',
  'telemetry.business.githubcopilot.com',
  'telemetry.enterprise.githubcopilot.com',
]

/**
 * Host environment variables holding the benchmark credential, in precedence
 * order. A dedicated variable is checked first so a run never silently picks
 * up the developer's everyday `GITHUB_TOKEN`.
 */
const TOKEN_ENV_CANDIDATES = [
  'BENCHMARK_COPILOT_TOKEN',
  'COPILOT_GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
]

/**
 * Variables whose values Copilot CLI strips from the environment of any shell
 * command or MCP server it launches.
 *
 * This is the control that keeps the agent's own commands off the network: the
 * proxy demands credentials, and the model's shell never sees them.
 */
const SECRET_ENV_VARS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'https_proxy',
  'http_proxy',
  'COPILOT_GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
]

export const copilotDescriptor: AgentDescriptor = {
  id: 'copilot-cli',
  displayName: 'GitHub Copilot CLI',
  requiredEgressHosts: COPILOT_EGRESS_HOSTS,
  expectedBlockedHosts: COPILOT_INTENTIONALLY_BLOCKED,
  requiredHostEnv: TOKEN_ENV_CANDIDATES,
  installCommands: [
    `npm install -g @github/copilot@${COPILOT_CLI_VERSION}`,
    'mkdir -p /home/node/.copilot && chown -R node:node /home/node/.copilot',
  ],
}

function resolveToken(): { name: string; value: string } {
  for (const name of TOKEN_ENV_CANDIDATES) {
    const value = process.env[name]
    if (value?.trim()) return { name, value: value.trim() }
  }
  throw new AgentInfrastructureError(
    `No Copilot credential found. Set one of: ${TOKEN_ENV_CANDIDATES.join(', ')}. ` +
      'Use a short-lived benchmark token — the host credential file is never mounted.',
    { checked: TOKEN_ENV_CANDIDATES },
  )
}

export class CopilotCliAdapter implements AgentAdapter {
  readonly descriptor = copilotDescriptor

  async preflight(): Promise<AgentPreflight> {
    const token = resolveToken()
    return {
      notes: [`Using Copilot credential from ${token.name}`],
      containerEnv: {
        COPILOT_GITHUB_TOKEN: token.value,
        COPILOT_HOME: '/home/node/.copilot',
        COPILOT_AUTO_UPDATE: 'false',
        // Suppress the CLI's own colour and update chatter in captured output.
        NO_COLOR: '1',
        CI: 'true',
      },
    }
  }

  async run(context: AgentRunContext): Promise<AgentRunOutcome> {
    const container = context.container as DockerContainer

    const proxyEnv = {
      ...context.containerEnv,
      HTTPS_PROXY: context.proxyUrl,
      HTTP_PROXY: context.proxyUrl,
      https_proxy: context.proxyUrl,
      http_proxy: context.proxyUrl,
      NO_PROXY: context.noProxy,
      no_proxy: context.noProxy,
    }

    const cliVersion = await this.readCliVersion(container, proxyEnv)

    const flags = [
      '--prompt',
      context.prompt,
      // Non-interactive mode requires blanket tool approval; scope comes from
      // the sandbox and the path allowlist, not from per-tool prompts.
      '--allow-all-tools',
      '--no-ask-user',
      // No GitHub MCP server: the agent gets no tool for reading the upstream
      // issue, its comments, or the fix PR.
      '--disable-builtin-mcps',
      // Confine file access to the checkout. `--allow-all-paths` is never set.
      '--add-dir',
      context.repoPath,
      '--disallow-temp-dir',
      // URL access is left un-allowlisted, so web fetches are refused.
      '--no-color',
      '--no-auto-update',
      '--no-remote',
      '--no-remote-export',
      '--output-format',
      'json',
      '--model',
      context.model,
      '--log-level',
      'error',
      '--log-dir',
      '/tmp/copilot-logs',
      `--secret-env-vars=${SECRET_ENV_VARS.join(',')}`,
    ]
    if (context.maxAiCredits !== undefined) {
      flags.push('--max-ai-credits', String(context.maxAiCredits))
    }

    const script = [
      'set -o pipefail',
      `cd ${shellQuote(context.repoPath)}`,
      `copilot ${flags.map(shellQuote).join(' ')}`,
    ].join('\n')

    context.onLog(`Running Copilot CLI (model: ${context.model})`)

    const result = await container.execShell(script, {
      cwd: context.repoPath,
      env: proxyEnv,
      containerTimeoutSeconds: context.timeoutSeconds,
      onOutput: (chunk, stream) => {
        if (stream === 'stderr') {
          for (const line of chunk.split('\n')) {
            if (line.trim()) context.onLog(`  copilot: ${line.trimEnd()}`)
          }
        }
      },
    })

    this.assertNotAuthFailure(result.exitCode, result.stdout + result.stderr)

    const transcript = normalizeTranscript(result.stdout)
    const stopReason: StopReason = result.timedOut
      ? 'timeout'
      : result.exitCode === 0
        ? 'completed'
        : 'error'

    return {
      stopReason,
      exitCode: result.exitCode,
      transcript: transcript.events,
      transcriptTruncated: transcript.truncated,
      toolCallCounts: transcript.toolCallCounts,
      cliVersion,
      model: context.model,
      config: {
        flags: flags.filter((flag) => flag !== context.prompt),
        secretEnvVars: SECRET_ENV_VARS,
        egressAllowlist: context.proxyUrl.includes('@')
          ? this.descriptor.requiredEgressHosts
          : [],
        timeoutSeconds: context.timeoutSeconds,
        ...(context.maxAiCredits === undefined
          ? {}
          : { maxAiCredits: context.maxAiCredits }),
      },
    }
  }

  private async readCliVersion(
    container: DockerContainer,
    env: Record<string, string>,
  ): Promise<string> {
    const result = await container.exec(['copilot', '--version'], {
      env,
      timeoutMs: 120_000,
    })
    if (result.exitCode !== 0) {
      throw new AgentInfrastructureError(
        'Copilot CLI is not runnable inside the prepared image',
        { stderr: result.stderr.trim().slice(-2000) },
      )
    }
    const match = /(\d+\.\d+\.\d+)/.exec(result.stdout)
    return match?.[1] ?? result.stdout.trim().split('\n')[0] ?? 'unknown'
  }

  /**
   * Distinguishes an auth or proxy problem from a genuine agent failure. The
   * former is an infrastructure failure and must never be scored as the agent
   * failing to solve the task.
   */
  private assertNotAuthFailure(exitCode: number | null, output: string): void {
    if (exitCode === 0) return
    const haystack = output.toLowerCase()
    const authSignals = [
      // Credential problems.
      'authentication failed',
      'unauthorized',
      '401',
      'invalid token',
      'bad credentials',
      'not authenticated',
      'please log in',
      // Proxy and connectivity problems.
      'proxy authentication required',
      '407',
      'econnrefused',
      'enotfound',
      'blocked by benchmark egress policy',
      // The CLI's own wording when it cannot reach its model service through
      // the proxy. Observed when a required host is missing from the
      // allowlist — the agent never gets to start work at all.
      'tunnel error',
      'failed to load models',
      'could not retrieve the list of available models',
      'error sending request for url',
    ]
    const matched = authSignals.filter((signal) => haystack.includes(signal))
    if (matched.length > 0) {
      throw new AgentInfrastructureError(
        'Copilot authentication or egress-proxy failure; the attempt never reached the model service',
        { exitCode, signals: matched, output: output.trim().slice(-4000) },
      )
    }
  }
}
