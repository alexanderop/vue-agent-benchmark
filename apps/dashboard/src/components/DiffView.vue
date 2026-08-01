<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  diff: string
  truncated: boolean
}>()

/** Classifies each line so the patch reads like a diff, without a highlighter. */
const lines = computed(() =>
  props.diff.split('\n').map((text, index) => {
    let kind = ''
    if (text.startsWith('+++') || text.startsWith('---')) kind = 'meta'
    else if (text.startsWith('+')) kind = 'add'
    else if (text.startsWith('-')) kind = 'del'
    else if (
      text.startsWith('@@') ||
      text.startsWith('diff ') ||
      text.startsWith('index ')
    )
      kind = 'meta'
    return { key: index, text, kind }
  }),
)
</script>

<template>
  <p v-if="!diff.trim()" class="muted small">
    The agent left the workspace unchanged — no diff was produced.
  </p>
  <template v-else>
    <pre class="output"><code><span
      v-for="line in lines"
      :key="line.key"
      class="diff-line"
      :class="line.kind"
    >{{ line.text || ' ' }}</span></code></pre>
    <p v-if="truncated" class="muted small">
      This diff was truncated when the result was written.
    </p>
  </template>
</template>
