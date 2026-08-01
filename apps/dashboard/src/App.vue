<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  fetchReferenceFixes,
  fetchResults,
  type ReferenceFixes,
  type ResultsSnapshot,
} from './api.ts'
import AttemptDetail from './components/AttemptDetail.vue'
import StatusBadge from './components/StatusBadge.vue'
import {
  type AttemptEntry,
  formatDuration,
  formatPercent,
  formatTimestamp,
  groupResults,
  type TaskGroup,
} from './grouping.ts'

const snapshot = ref<ResultsSnapshot | null>(null)
const loadError = ref<string | null>(null)
const loading = ref(true)
const referenceFixes = ref<ReferenceFixes>({})
const selectedTaskId = ref<string | null>(null)
const selectedAttemptId = ref<string | null>(null)

const tasks = computed<TaskGroup[]>(() =>
  snapshot.value ? groupResults(snapshot.value.valid) : [],
)

const selectedTask = computed(
  () =>
    tasks.value.find((task) => task.taskId === selectedTaskId.value) ??
    tasks.value[0] ??
    null,
)

const selectedAttempt = computed<AttemptEntry | null>(() => {
  const task = selectedTask.value
  if (!task) return null
  return (
    task.attempts.find(
      (entry) => entry.result.attemptId === selectedAttemptId.value,
    ) ??
    task.attempts[0] ??
    null
  )
})

/** Result files the CLI wrote for this task but that could not be read. */
const invalidForTask = computed(() => {
  const task = selectedTask.value
  if (!snapshot.value) return []
  if (!task) return []
  return snapshot.value.invalid.filter((record) =>
    record.file.startsWith(`${task.taskId}/`),
  )
})

/**
 * Unreadable files that belong to no visible task. Shown at the top so they
 * cannot be missed, while per-task ones are reported alongside their task.
 */
const invalidElsewhere = computed(() => {
  if (!snapshot.value) return []
  const attributed = new Set(invalidForTask.value.map((record) => record.file))
  return snapshot.value.invalid.filter((record) => !attributed.has(record.file))
})

async function load(): Promise<void> {
  loading.value = true
  loadError.value = null
  try {
    // Loaded together so the reference tab is present the moment a result
    // is; a failure to read the patches never blocks the results themselves.
    const [results, fixes] = await Promise.all([
      fetchResults(),
      fetchReferenceFixes().catch(() => ({}) as ReferenceFixes),
    ])
    snapshot.value = results
    referenceFixes.value = fixes
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : String(error)
  } finally {
    loading.value = false
  }
}

// Keep the selected attempt inside the selected task.
watch(selectedTask, (task) => {
  if (
    task &&
    !task.attempts.some((e) => e.result.attemptId === selectedAttemptId.value)
  ) {
    selectedAttemptId.value = task.attempts[0]?.result.attemptId ?? null
  }
})

onMounted(load)
</script>

<template>
  <div class="app">
    <aside class="sidebar">
      <div class="brand">
        <h1>Vue Agent Benchmark</h1>
      </div>
      <p class="muted small" style="margin-top: 0">
        Local results
        <button
          style="background: none; border: 0; text-decoration: underline; padding: 0"
          @click="load"
        >
          reload
        </button>
      </p>

      <p v-if="loading" class="muted small">Loading…</p>

      <template v-else>
        <button
          v-for="task in tasks"
          :key="task.taskId"
          class="task-button"
          :class="{ 'is-active': task.taskId === selectedTask?.taskId }"
          @click="selectedTaskId = task.taskId"
        >
          <span class="task-id">{{ task.taskId }}</span>
          <span class="muted small">
            {{ task.summary.passedAttempts }}/{{ task.summary.validAttempts }} passed
            <template v-if="task.summary.infrastructureFailures">
              · {{ task.summary.infrastructureFailures }} infra
            </template>
          </span>
        </button>

        <p v-if="!tasks.length" class="muted small">
          No results yet. Run
          <code>pnpm bench run &lt;task&gt;</code> to create some.
        </p>
      </template>
    </aside>

    <main class="main">
      <div v-if="loadError" class="banner error">
        <h4>Could not load results</h4>
        <p style="margin: 0">{{ loadError }}</p>
      </div>

      <div v-if="invalidElsewhere.length" class="banner warn">
        <h4>{{ invalidElsewhere.length }} result file(s) could not be read</h4>
        <p class="small" style="margin: 0 0 6px">
          These are neither passes nor failures — the evidence is missing or
          unreadable, and they are excluded from every rate below.
        </p>
        <ul class="small">
          <li v-for="record in invalidElsewhere" :key="record.file">
            <code>{{ record.file }}</code> — {{ record.reason }}
          </li>
        </ul>
      </div>

      <div v-if="!loading && !selectedTask" class="empty">
        <p>No readable results yet.</p>
        <p class="small">
          Run <code>pnpm bench prepare vuejs-core/15174-recursive-type-cache</code>
          then <code>pnpm bench run vuejs-core/15174-recursive-type-cache -n 3</code>.
        </p>
      </div>

      <template v-else-if="selectedTask">
        <header style="margin-bottom: 18px">
          <h2 style="margin: 0 0 4px; font-size: 18px">{{ selectedTask.title }}</h2>
          <p class="muted small mono" style="margin: 0">
            {{ selectedTask.repo }} @ {{ selectedTask.baseSha.slice(0, 12) }} ·
            <a :href="selectedTask.issueUrl" target="_blank" rel="noreferrer">
              {{ selectedTask.issueUrl }}
            </a>
          </p>
        </header>

        <section
          v-for="config in selectedTask.configs"
          :key="config.key"
          class="panel"
        >
          <h3>
            {{ config.agentId }} {{ config.cliVersion }} · model
            {{ config.model }}
          </h3>
          <div class="stat-row">
            <div
              v-for="estimate in config.summary.estimates"
              :key="estimate.k"
              class="stat"
            >
              <span class="label">pass@{{ estimate.k }}</span>
              <span class="value">{{ formatPercent(estimate.value) }}</span>
            </div>
            <div class="stat">
              <span class="label">Attempts</span>
              <span class="value">{{ config.summary.totalAttempts }}</span>
            </div>
            <div v-if="config.summary.infrastructureFailures" class="stat">
              <span class="label">Excluded (infra)</span>
              <span class="value">{{ config.summary.infrastructureFailures }}</span>
            </div>
          </div>
          <p
            v-if="config.summary.validAttempts === 0"
            class="muted small"
            style="margin-bottom: 0"
          >
            Every attempt in this configuration failed for infrastructure
            reasons, so no rate can be estimated.
          </p>
        </section>

        <section class="panel">
          <h3>Attempts</h3>
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>#</th>
                <th>Started</th>
                <th>Model</th>
                <th>Duration</th>
                <th>Checks</th>
                <th>Run</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="entry in selectedTask.attempts"
                :key="entry.result.attemptId"
                :class="{
                  'is-selected':
                    entry.result.attemptId === selectedAttempt?.result.attemptId,
                }"
                @click="selectedAttemptId = entry.result.attemptId"
              >
                <td><StatusBadge :status="entry.result.status" /></td>
                <td>{{ entry.result.attemptNumber }}</td>
                <td class="small">{{ formatTimestamp(entry.result.timing.startedAt) }}</td>
                <td class="small mono">{{ entry.result.agent.model }}</td>
                <td class="small">{{ formatDuration(entry.result.timing.durationMs) }}</td>
                <td class="small">
                  {{
                    entry.result.grading.checks.filter(c => c.status === 'passed')
                      .length
                  }}/{{ entry.result.grading.checks.length }}
                </td>
                <td class="small mono">{{ entry.result.runId }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <div v-if="invalidForTask.length" class="banner warn">
          <h4>Incomplete results for this task</h4>
          <ul class="small">
            <li v-for="record in invalidForTask" :key="record.file">
              <code>{{ record.file }}</code> — {{ record.reason }}
            </li>
          </ul>
        </div>

        <AttemptDetail
          v-if="selectedAttempt"
          :key="selectedAttempt.result.attemptId"
          :result="selectedAttempt.result"
          :file="selectedAttempt.file"
          :reference-fix="referenceFixes[selectedAttempt.result.task.id]"
        />
      </template>
    </main>
  </div>
</template>
