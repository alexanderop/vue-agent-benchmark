import { describe, expect, it } from 'vitest'
import { normalizeTranscript } from './transcript.ts'

describe('normalizeTranscript', () => {
  it('classifies JSONL events and counts tool calls', () => {
    const stdout = [
      '{"type":"user_prompt","text":"fix the bug"}',
      '{"type":"tool_call","tool":"bash","arguments":{"command":"pnpm test"}}',
      '{"type":"tool_result","tool":"bash","text":"ok"}',
      '{"type":"tool_call","tool":"bash","arguments":{"command":"ls"}}',
      '{"type":"assistant_message","text":"Done."}',
    ].join('\n')

    const { events, toolCallCounts, truncated } = normalizeTranscript(stdout)

    expect(truncated).toBe(false)
    expect(events.map((event) => event.type)).toEqual([
      'user_prompt',
      'tool_call',
      'tool_result',
      'tool_call',
      'assistant_message',
    ])
    expect(toolCallCounts).toEqual({ bash: 2 })
    expect(events[0]!.summary).toBe('fix the bug')
  })

  it('keeps plain text output legible when the CLI is not emitting JSONL', () => {
    const { events } = normalizeTranscript('starting up\nall good\n')
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ type: 'other', summary: 'starting up' })
  })

  it('degrades gracefully on unknown event shapes instead of throwing', () => {
    const { events } = normalizeTranscript(
      '{"kind":"something-new","payload":42}',
    )
    expect(events).toHaveLength(1)
    expect(events[0]!.type).toBe('other')
    expect(events[0]!.summary).toContain('something-new')
  })

  it('normalizes timestamps when present and omits them when not', () => {
    const { events } = normalizeTranscript(
      [
        '{"type":"assistant_message","text":"a","timestamp":"2026-01-01T00:00:00.000Z"}',
        '{"type":"assistant_message","text":"b","timestamp":"not-a-date"}',
      ].join('\n'),
    )
    expect(events[0]!.timestamp).toBe('2026-01-01T00:00:00.000Z')
    expect(events[1]!.timestamp).toBeUndefined()
  })

  it('truncates very long transcripts but keeps the start and the end', () => {
    const lines = Array.from({ length: 1200 }, (_, index) =>
      JSON.stringify({ type: 'assistant_message', text: `line-${index}` }),
    ).join('\n')

    const { events, truncated } = normalizeTranscript(lines)
    expect(truncated).toBe(true)
    expect(events.length).toBeLessThanOrEqual(500)
    expect(events[0]!.summary).toBe('line-0')
    expect(events.at(-1)!.summary).toBe('line-1199')
  })

  it('collapses whitespace and caps individual summaries', () => {
    const long = 'x'.repeat(1000)
    const { events } = normalizeTranscript(
      JSON.stringify({ type: 'assistant_message', text: `a\n\n  b ${long}` }),
    )
    expect(events[0]!.summary.length).toBeLessThanOrEqual(400)
    expect(events[0]!.summary.startsWith('a b')).toBe(true)
  })

  it('ignores blank lines', () => {
    expect(normalizeTranscript('\n\n   \n').events).toEqual([])
  })
})
