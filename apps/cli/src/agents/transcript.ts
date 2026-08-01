import type { TranscriptEvent } from '@vue-bench/core'

/**
 * Transcript normalization.
 *
 * Agent CLIs emit their own JSONL shapes and those shapes change between
 * releases. This normalizer is deliberately tolerant: it recognises the fields
 * it knows and degrades to an `other` event with a truncated summary rather
 * than dropping information or throwing. Results stay readable even when the
 * upstream format drifts.
 */

const MAX_SUMMARY_CHARS = 400
const MAX_EVENTS = 500

function truncate(value: string, limit = MAX_SUMMARY_CHARS): string {
  const collapsed = value.replaceAll(/\s+/g, ' ').trim()
  return collapsed.length > limit
    ? `${collapsed.slice(0, limit - 1)}…`
    : collapsed
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join(' ')
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['text', 'content', 'message', 'summary', 'value']) {
      if (key in record) return textOf(record[key])
    }
    return ''
  }
  return ''
}

function classify(record: Record<string, unknown>): TranscriptEvent['type'] {
  const raw = String(
    record.type ?? record.event ?? record.role ?? '',
  ).toLowerCase()
  if (raw.includes('tool') && raw.includes('result')) return 'tool_result'
  if (raw.includes('tool')) return 'tool_call'
  if (raw.includes('reason') || raw.includes('thinking')) return 'reasoning'
  if (raw.includes('error')) return 'error'
  if (raw.includes('user') || raw.includes('prompt')) return 'user_prompt'
  if (raw.includes('assistant') || raw.includes('message'))
    return 'assistant_message'
  if (
    raw.includes('result') ||
    raw.includes('summary') ||
    raw.includes('done')
  ) {
    return 'summary'
  }
  return 'other'
}

function toolNameOf(record: Record<string, unknown>): string | undefined {
  for (const key of ['tool', 'tool_name', 'toolName', 'name', 'function']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

export interface NormalizedTranscript {
  events: TranscriptEvent[]
  truncated: boolean
  toolCallCounts: Record<string, number>
}

/** Parses agent stdout (JSONL, or plain text as a fallback) into events. */
export function normalizeTranscript(stdout: string): NormalizedTranscript {
  const events: TranscriptEvent[] = []
  const toolCallCounts: Record<string, number> = {}
  let index = 0
  let plainTextLines = 0

  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue

    let record: Record<string, unknown> | null = null
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') {
          record = parsed as Record<string, unknown>
        }
      } catch {
        record = null
      }
    }

    if (record === null) {
      // Not JSONL — keep a bounded plain-text tail so the run is still legible.
      plainTextLines += 1
      if (plainTextLines <= MAX_EVENTS) {
        events.push({
          index: index++,
          type: 'other',
          summary: truncate(trimmed),
        })
      }
      continue
    }

    const type = classify(record)
    const tool = toolNameOf(record)
    if (type === 'tool_call' && tool) {
      toolCallCounts[tool] = (toolCallCounts[tool] ?? 0) + 1
    }

    const timestampRaw = record.timestamp ?? record.time ?? record.ts
    const timestamp =
      typeof timestampRaw === 'string' &&
      !Number.isNaN(Date.parse(timestampRaw))
        ? new Date(timestampRaw).toISOString()
        : undefined

    const summary =
      truncate(textOf(record.text ?? record.content ?? record.message ?? '')) ||
      truncate(
        tool
          ? `${tool}(${truncate(JSON.stringify(record.arguments ?? record.input ?? {}), 160)})`
          : JSON.stringify(record),
      )

    events.push({
      index: index++,
      type,
      ...(tool ? { tool } : {}),
      summary,
      ...(timestamp ? { timestamp } : {}),
    })
  }

  // Keep the head and tail: the opening moves and the outcome are what matter.
  if (events.length <= MAX_EVENTS) {
    return { events, truncated: false, toolCallCounts }
  }
  const head = events.slice(0, Math.floor(MAX_EVENTS / 2))
  const tail = events.slice(-Math.ceil(MAX_EVENTS / 2))
  return {
    events: [...head, ...tail],
    truncated: true,
    toolCallCounts,
  }
}
