<script setup lang="ts">
import { useId } from 'vue'
import { ChevronRight } from 'lucide-vue-next'

const props = defineProps<{ contentId?: string; summary?: string }>()
const expanded = defineModel<boolean>('expanded', { default: true })
const fallbackId = useId()
</script>

<template>
  <section class="flex flex-col">
    <h3>
      <button
        type="button"
        class="flex h-7 w-full items-center justify-between gap-2 rounded-md px-1.5 text-left transition-colors hover:bg-sidebar-accent/60 focus-visible:bg-sidebar-accent/60 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset active:bg-sidebar-accent"
        :aria-expanded="expanded"
        :aria-controls="props.contentId ?? fallbackId"
        @click="expanded = !expanded"
      >
        <span class="flex items-center gap-1 text-xs font-semibold">
          <ChevronRight
            class="size-3.5 shrink-0 text-muted-foreground transition-transform"
            :class="{ 'rotate-90': expanded }"
          />
          <slot name="title" />
        </span>
        <slot name="badge">
          <span
            v-if="!expanded && summary"
            class="rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground"
          >
            {{ summary }}
          </span>
        </slot>
      </button>
    </h3>
    <div
      v-show="expanded"
      :id="props.contentId ?? fallbackId"
      class="flex flex-col gap-2.5 pt-2 pb-1"
    >
      <slot />
    </div>
  </section>
</template>
