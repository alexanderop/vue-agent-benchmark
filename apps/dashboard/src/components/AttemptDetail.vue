<script setup lang="ts">
import type { AttemptResult } from '@vue-bench/core/result'
import { computed, ref } from 'vue'
import type { ReferenceFix } from '../api.ts'
import { formatDuration, formatTimestamp } from '../grouping.ts'
import DiffView from './DiffView.vue'
import StatusBadge from './StatusBadge.vue'

const props = defineProps<{
  result: AttemptResult
  file: string
  referenceFix?: ReferenceFix
}>()

type Tab = 'checks' | 'diff' | 'reference' | 'transcript' | 'config'
const tab = ref<Tab>('checks')

// The reference tab only appears for tasks that ship an upstream patch, so a
// task without one shows no empty tab.
const TABS = computed<Array<{ id: Tab; label: string }>>(() => [
  { id: 'checks', label: 'Checks' },
  { id: 'diff', label: 'Diff' },
  ...(props.referenceFix
    ? [{ id: 'reference' as Tab, label: 'Reference fix' }]
    : []),
  { id: 'transcript', label: 'Transcript' },
  { id: 'config', label: 'Configuration' },
])

const toolCalls = computed(() =>
  Object.entries(props.result.agentRun.toolCallCounts).sort(
    (a, b) => b[1] - a[1],
  ),
)

const configEntries = computed(() =>
  Object.entries(props.result.agent.config).map(([key, value]) => ({
    key,
    value: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  })),
)
</script>

<template>
  <section class="panel">
    <div class="stat-row" style="justify-content: space-between">
      <div>
        <h3 style="margin-bottom: 6px">Attempt {{ result.attemptNumber }}</h3>
        <div class="muted small mono">{{ result.attemptId }}</div>
      </div>
      <StatusBadge :status="result.status" />
    </div>

    <div class="stat-row" style="margin-top: 16px">
      <div class="stat">
        <span class="label">Total</span>
        <span class="value">{{ formatDuration(result.timing.durationMs) }}</span>
      </div>
      <div class="stat">
        <span class="label">Agent</span>
        <span class="value">{{ formatDuration(result.timing.agentDurationMs) }}</span>
      </div>
      <div class="stat">
        <span class="label">Grading</span>
        <span class="value">{{ formatDuration(result.timing.graderDurationMs) }}</span>
      </div>
      <div class="stat">
        <span class="label">Stop reason</span>
        <span class="value">{{ result.agentRun.stopReason }}</span>
      </div>
      <div class="stat">
        <span class="label">Files changed</span>
        <span class="value">{{ result.workspace.diffStats.filesChanged }}</span>
      </div>
    </div>

    <dl class="kv" style="margin-top: 16px">
      <dt>Started</dt>
      <dd>{{ formatTimestamp(result.timing.startedAt) }}</dd>
      <dt>Agent</dt>
      <dd>{{ result.agent.id }} {{ result.agent.cliVersion }}</dd>
      <dt>Model</dt>
      <dd>{{ result.agent.model }}</dd>
      <dt>Base commit</dt>
      <dd>{{ result.task.baseSha }}</dd>
      <dt>Result file</dt>
      <dd>{{ file }}</dd>
    </dl>
  </section>

  <div v-if="result.failure" class="banner warn">
    <h4>Infrastructure failure during “{{ result.failure.stage }}”</h4>
    <p style="margin: 0 0 6px">{{ result.failure.message }}</p>
    <p class="small" style="margin: 0">
      This attempt is excluded from pass@k: it says nothing about whether the
      agent could solve the task.
    </p>
    <pre
      v-if="Object.keys(result.failure.details).length"
      class="output"
      style="margin-top: 10px"
    ><code>{{ JSON.stringify(result.failure.details, null, 2) }}</code></pre>
  </div>

  <section class="panel">
    <div class="tabs">
      <button
        v-for="entry in TABS"
        :key="entry.id"
        :class="{ 'is-active': tab === entry.id }"
        @click="tab = entry.id"
      >
        {{ entry.label }}
      </button>
    </div>

    <template v-if="tab === 'checks'">
      <p v-if="!result.grading.checks.length" class="muted small">
        No grader checks were recorded for this attempt.
      </p>
      <details
        v-for="check in result.grading.checks"
        :key="check.id"
        class="check"
        :open="check.status !== 'passed'"
      >
        <summary>
          <StatusBadge :status="check.status" />
          <strong class="mono">{{ check.id }}</strong>
          <span class="muted small">{{ check.description }}</span>
          <span class="muted small" style="margin-left: auto">
            {{ formatDuration(check.durationMs) }}
          </span>
        </summary>
        <div class="check-body">
          <p v-if="check.note" class="small" style="margin-top: 0">
            {{ check.note }}
          </p>
          <dl class="kv" style="margin-bottom: 10px">
            <dt>Command</dt>
            <dd>{{ check.command }}</dd>
            <dt>Exit code</dt>
            <dd>{{ check.exitCode === null ? 'not run' : check.exitCode }}</dd>
          </dl>
          <pre v-if="check.output" class="output"><code>{{ check.output }}</code></pre>
          <p v-else class="muted small" style="margin: 0">No output captured.</p>
        </div>
      </details>

      <div v-if="result.grading.notes.length" class="banner warn" style="margin-top: 12px">
        <h4>Grader notes</h4>
        <ul>
          <li v-for="(note, index) in result.grading.notes" :key="index">
            {{ note }}
          </li>
        </ul>
      </div>
    </template>

    <template v-else-if="tab === 'diff'">
      <p class="muted small" style="margin-top: 0">
        {{ result.workspace.diffStats.filesChanged }} file(s),
        +{{ result.workspace.diffStats.insertions }} /
        −{{ result.workspace.diffStats.deletions }}
      </p>
      <DiffView
        :diff="result.workspace.diff"
        :truncated="result.workspace.diffTruncated"
      />
    </template>

    <template v-else-if="tab === 'reference' && referenceFix">
      <p class="muted small" style="margin-top: 0">
        The upstream fix for this issue, for comparison. The agent never saw
        it: it is not in the image, the workspace, or anything the grader
        injects.
        <a
          v-if="referenceFix.fixUrl"
          :href="referenceFix.fixUrl"
          target="_blank"
          rel="noreferrer"
          >{{ referenceFix.fixUrl }}</a
        >
        <template v-else-if="referenceFix.fixCommit">
          Commit {{ referenceFix.fixCommit.slice(0, 12) }}
        </template>
      </p>
      <DiffView :diff="referenceFix.patch" :truncated="false" />
    </template>

    <template v-else-if="tab === 'transcript'">
      <div v-if="toolCalls.length" style="margin-bottom: 14px">
        <h3>Tool calls</h3>
        <span v-for="[tool, count] in toolCalls" :key="tool" class="badge skipped" style="margin-right: 6px">
          {{ tool }} × {{ count }}
        </span>
      </div>
      <p v-if="!result.agentRun.transcript.length" class="muted small">
        No transcript events were captured for this attempt.
      </p>
      <div
        v-for="event in result.agentRun.transcript"
        :key="event.index"
        class="transcript-event"
      >
        <span class="muted small mono">{{ event.index }}</span>
        <span class="type">{{ event.tool ? `${event.type}:${event.tool}` : event.type }}</span>
        <span>{{ event.summary }}</span>
      </div>
      <p v-if="result.agentRun.transcriptTruncated" class="muted small">
        The transcript was truncated; the opening and closing events are shown.
      </p>
    </template>

    <template v-else>
      <h3>Egress</h3>
      <dl class="kv" style="margin-bottom: 16px">
        <dt>Allowlist</dt>
        <dd>{{ result.egress.allowlist.join(', ') || '—' }}</dd>
        <dt>Reached</dt>
        <dd>
          {{
            result.egress.allowed.map(e => `${e.host} (${e.requests})`).join(', ') ||
            '—'
          }}
        </dd>
        <dt>Blocked</dt>
        <dd>
          {{
            result.egress.blocked.map(e => `${e.host} (${e.requests})`).join(', ') ||
            'none'
          }}
        </dd>
      </dl>

      <h3>Run configuration</h3>
      <dl class="kv">
        <template v-for="entry in configEntries" :key="entry.key">
          <dt>{{ entry.key }}</dt>
          <dd style="white-space: pre-wrap">{{ entry.value }}</dd>
        </template>
      </dl>
      <p v-if="!configEntries.length" class="muted small">
        No agent configuration was recorded.
      </p>
    </template>
  </section>
</template>
