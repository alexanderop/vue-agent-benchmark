# compiler-sfc: recursive type + indexed access makes `compileScript` walk a cyclic AST (RangeError: Maximum call stack size exceeded)

> Normalized from vuejs/core issue #15174. The reporter's suggested
> implementation has been removed; the diagnosis and evidence they gathered are
> kept as written.

### Vue version

```
3.6.0-rc.2
```

### Steps to reproduce

The reproduction has four files. `App.vue` reads a recursive type through an
indexed access type (`TreeNode['parent']`), and `Second.vue` / `Third.vue` are
identical components whose props type resolves to that same recursive type.

What matters is the sequence of three `compileScript` calls in a single process:

1. the component using `TreeNode['parent']` (the indexed access)
2. a component whose props type resolves to `TreeNode`
3. a second component whose props type resolves to `TreeNode` — this one throws

The files:

```ts
// types.ts
export type TreeNode = {
  parent?: TreeNode;
};

export type ItemProps = {
  node?: TreeNode;
};
```

```vue
<!-- App.vue -->
<script setup lang="ts">
import { type TreeNode } from './types.ts';
import Second from './Second.vue';
import Third from './Third.vue';

defineProps<{ parentNode?: TreeNode['parent'] }>();
</script>

<template>
  <Second />
  <Third />
</template>
```

```vue
<!-- Second.vue and Third.vue, identical -->
<script setup lang="ts">
import { type ItemProps } from './types.ts';

defineProps<ItemProps>();
</script>

<template>
  <div />
</template>
```

Reproduces in plain Node against `@vue/compiler-sfc@3.6.0-rc.2` by calling
`compileScript` on the three files in that order. It also reproduces with the
`esm-browser` build, with and without `registerTS`, and with both a real
filesystem and an in-memory `fs` option.

### What is expected?

All three components compile, as they do on 3.5.40.

### What is actually happening?

`compileScript` throws:

```
RangeError: Maximum call stack size exceeded
    at SyncWalker.visit (@vue/compiler-sfc@3.6.0-rc.2/dist/compiler-sfc.esm-browser.js)
    at SyncWalker.visit (…)
    at SyncWalker.visit (…)
    … ~5400 frames
```

**Cause.** `resolveTypeReference` caches the resolved declaration on the
reference node itself:

```js
return canCache ? (node._resolvedReference = resolved) : resolved
```

`_resolvedReference` holds an AST node, so it has a `.type` string.
`compileScript` then walks each top-level `<script setup>` statement with
`estree-walker`, whose `visit` iterates **every enumerable own key** and recurses
into any value with a `.type` string. It therefore follows `_resolvedReference`
as if it were an AST child. Once a recursive type has had its recursive member
resolved, the reference graph contains a back-edge, and the walk never
terminates.

Instrumenting the walker on the real-world case gives the closed loop (the last
node is already an ancestor):

```
(root):VariableDeclaration
  -> declarations[0]:VariableDeclarator "props"
  -> init:CallExpression                          // defineProps<Props>()
  -> typeParameters:TSTypeParameterInstantiation
  -> params[0]:TSTypeReference "Props"
  -> _resolvedReference:TSIntersectionType
  -> types[0]:TSTypeReference "Omit"
  -> typeParameters:TSTypeParameterInstantiation
  -> params[0]:TSTypeReference "BudgetCreateStepsControlsProps"
  -> _resolvedReference:TSTypeLiteral {11 members}
  -> members[1]:TSPropertySignature "budget"
  -> typeAnnotation:TSTypeAnnotation
  -> typeAnnotation:TSTypeReference "Budget"
  -> _resolvedReference:TSTypeLiteral {63 members}
  -> members[45]:TSPropertySignature "parent"     // parent?: Budget & { … }
  -> typeAnnotation:TSTypeAnnotation
  -> typeAnnotation:TSIntersectionType
  -> types[0]:TSTypeReference "Budget"            // back to the ancestor above
```

The `_resolvedReference` caching line is identical in 3.5.40 and 3.6.0-rc.2, so
the caching is not itself new. What changed is that on 3.6 the back-edge is
reachable from the statement AST that `compileScript` walks. On 3.5.40 the same
file set produces no reachable back-edge.

**Verification.** Skipping that single key in the walk clears it. Patching the
walker to ignore `_resolvedReference` let all 3896 SFCs in our application
compile on 3.6.0-rc.2, where the unpatched compiler crashes. Ignoring every
`_`-prefixed key works too.

### System Info

```shell
  System:
    OS: macOS 26.6
    CPU: (10) arm64 Apple M4
  Binaries:
    Node: 24.18.0
    pnpm: 11.15.1
  npmPackages:
    vue: 3.6.0-rc.2 => 3.6.0-rc.2
```

### Any additional comments?

Found while upgrading a Vue 3 application (about 3900 SFCs, Vite 8.1.5,
`@vitejs/plugin-vue` 6.0.8) from 3.5.40 to 3.6.0-rc.2. The only change was the
`vue` version.

In a real project the failure looks non-deterministic, which made it confusing
to diagnose:

- The production build failed on one component, the dev server on a different
  one. Which file crashes depends on the order in which the shared
  type-resolution cache gets warmed, not on anything about the file itself.
- Every crashing component compiles fine on its own. It only fails once other
  components have been compiled in the same process.
- In dev, the resulting Vite error overlay then blocks unrelated interactions,
  so the visible symptom appears in features that have nothing to do with the
  types involved.
