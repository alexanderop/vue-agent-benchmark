import type { AgentAdapter } from '@vue-bench/core'
import { BenchmarkError } from '@vue-bench/core'
import { CopilotCliAdapter } from './copilot.ts'

/**
 * Agent registry.
 *
 * Adding an agent means implementing `AgentAdapter` and adding one entry here.
 * Nothing else in the runner knows an agent by name.
 */
const factories: Record<string, () => AgentAdapter> = {
  'copilot-cli': () => new CopilotCliAdapter(),
}

export const DEFAULT_AGENT_ID = 'copilot-cli'

export function listAgentIds(): string[] {
  return Object.keys(factories).sort()
}

export function createAgent(id: string): AgentAdapter {
  const factory = factories[id]
  if (!factory) {
    throw new BenchmarkError(
      'task_validation',
      `Unknown agent "${id}". Available: ${listAgentIds().join(', ')}`,
    )
  }
  return factory()
}
