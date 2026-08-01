<script setup lang="ts">
const props = defineProps<{ status: string }>()

const LABELS: Record<string, string> = {
  passed: 'passed',
  failed: 'failed',
  infrastructure_failure: 'infra failure',
  skipped: 'skipped',
  errored: 'errored',
}

const ICONS: Record<string, string> = {
  passed: '✓',
  failed: '✗',
  infrastructure_failure: '⚠',
  skipped: '–',
  errored: '⚠',
}

const label = () => LABELS[props.status] ?? props.status
const icon = () => ICONS[props.status] ?? '•'
</script>

<template>
  <span class="badge" :class="status">
    <span aria-hidden="true">{{ icon() }}</span>{{ label() }}
  </span>
</template>
