#!/usr/bin/env node
import { describeError } from '@vue-bench/core'
import { Command, InvalidArgumentError } from 'commander'
import { DEFAULT_AGENT_ID, listAgentIds } from './agents/registry.ts'
import { doctorCommand } from './commands/doctor.ts'
import { listCommand } from './commands/list.ts'
import { prepareCommand } from './commands/prepare.ts'
import { reportCommand } from './commands/report.ts'
import { runCommand } from './commands/run.ts'
import { validateCommand } from './commands/validate.ts'
import { verifyBaselineCommand } from './commands/verify-baseline.ts'
import { failure } from './ui.ts'

const DEFAULT_MODEL = 'claude-sonnet-4.5'

function parsePositiveInt(value: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new InvalidArgumentError('must be a positive integer')
  }
  return parsed
}

const program = new Command()

program
  .name('bench')
  .description('Local benchmark for coding agents on real Vue issues')
  .version('0.1.0')

program.command('list').description('List available tasks').action(listCommand)

program
  .command('validate')
  .argument('[task]', 'task id; validates every task when omitted')
  .description('Validate task definitions without starting a container')
  .action(validateCommand)

program
  .command('doctor')
  .option(
    '--agent <id>',
    `agent to check (${listAgentIds().join(', ')})`,
    DEFAULT_AGENT_ID,
  )
  .description('Check that this machine can run a benchmark')
  .action((options) => doctorCommand(options.agent))

program
  .command('prepare')
  .argument('<task>', 'task id')
  .option(
    '--agent <id>',
    `agent runtime (${listAgentIds().join(', ')})`,
    DEFAULT_AGENT_ID,
  )
  .option(
    '--force',
    'rebuild the source checkout and image from scratch',
    false,
  )
  .description('Fetch the pinned source and build the offline dependency cache')
  .action(async (task, options) => {
    await prepareCommand(task, { agent: options.agent, force: options.force })
  })

program
  .command('verify-baseline')
  .argument('<task>', 'task id')
  .option(
    '--agent <id>',
    `agent runtime whose image to use (${listAgentIds().join(', ')})`,
    DEFAULT_AGENT_ID,
  )
  .description(
    'Grade the pinned checkout with no agent, to confirm the task reproduces the issue',
  )
  .action(async (task, options) => {
    await verifyBaselineCommand(task, { agent: options.agent })
  })

program
  .command('run')
  .argument('<task>', 'task id')
  .option('-n, --attempts <count>', 'number of attempts', parsePositiveInt, 1)
  .option(
    '--agent <id>',
    `agent runtime (${listAgentIds().join(', ')})`,
    DEFAULT_AGENT_ID,
  )
  .option('--model <model>', 'model passed to the agent CLI', DEFAULT_MODEL)
  .description('Run a task and write one JSON result per attempt')
  .action(async (task, options) => {
    await runCommand(task, {
      attempts: options.attempts,
      agent: options.agent,
      model: options.model,
    })
  })

program
  .command('report')
  .argument('[task]', 'task id; reports every task when omitted')
  .description('Summarize recorded results, including pass@k')
  .action(async (task) => {
    await reportCommand(task)
  })

try {
  await program.parseAsync(process.argv)
} catch (error) {
  failure(describeError(error))
  process.exitCode = 1
}
