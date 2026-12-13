<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { RotateCcw, X } from 'lucide-vue-next'
import { useI18n } from '@/composables/app/useI18n'
import { useInputStore } from '@/stores/inputStore'
import {
  choices,
  commands,
  commandIds,
  controlIds,
  defaults,
  editable,
  isCommand,
  isElevation,
  type BindingId,
  type Section,
} from '@/lib/input/bindings'
import { assign, type BindingChange } from '@/lib/input/conflicts'
import { browserShortcut } from '@/lib/input/keyboard'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import ShortcutRecorder from './ShortcutRecorder.vue'

const input = useInputStore()
const { t } = useI18n()
const sections = ['commands', 'controls'] as const
const section = ref<Section>('commands')
const keys = computed(() => input.bindings)
const msg = (key: string) => t('settings.inputBindings.' + key)
const label = (id: BindingId) => (isCommand(id) ? t('command.' + id) : msg(id))
const changed = (id: BindingId) => keys.value[id] !== defaults[id]

function display(value: string, id: BindingId) {
  if (id === 'camera.enableAltLeftClick') return msg(value ? 'enabled' : 'keys.disabled')
  if (value === 'middle' || value === 'right') return msg('keys.' + value)
  return value || msg(isCommand(id) ? 'unbound' : 'keys.disabled')
}

const groups = computed(() => {
  const byGroup = new Map<string, BindingId[]>()
  for (const id of section.value === 'commands' ? commandIds : controlIds) {
    if (!editable(id)) continue
    const group = isCommand(id) ? commands[id].group : id.split('.')[0]!
    if (!byGroup.has(group)) byGroup.set(group, [])
    byGroup.get(group)!.push(id)
  }
  return Array.from(byGroup, ([name, rows]) => ({ name, rows }))
})

const error = ref<{ id: BindingId; message: string }>()
const pending = shallowRef<{
  change: BindingChange
  description: string
  action: string
  warning?: string
}>()

watch([section, keys], () => {
  error.value = undefined
  pending.value = undefined
})

function update(id: BindingId, value: string) {
  error.value = undefined
  if (keys.value[id] === value) return
  const change = assign(keys.value, id, value)
  if (!('next' in change)) {
    const names = change.affected.map(label).join(' / ')
    const reason =
      change.kind === 'occupied' ? 'occupied' : isElevation(id) ? 'invalidMove' : 'invalid'
    error.value = { id, message: t('settings.inputBindings.' + reason, { key: value, names }) }
    return
  }
  const warning =
    isCommand(id) && browserShortcut(value) && value !== defaults[id]
      ? t('settings.inputBindings.browser', { key: value })
      : undefined
  if (change.kind === 'apply' && !warning) {
    input.apply(change.next)
    return
  }
  pending.value = {
    change,
    description: t('settings.inputBindings.assign', { name: label(id), key: value }),
    action: msg(change.kind),
    warning,
  }
}

function confirm() {
  if (pending.value) input.apply(pending.value.change.next)
  pending.value = undefined
}
</script>

<template>
  <div class="space-y-5">
    <div class="space-y-3">
      <h3 class="text-base text-foreground">{{ t('settings.menu.shortcuts') }}</h3>

      <div class="inline-flex rounded-md bg-accent/65 p-0.5 dark:bg-secondary/60">
        <button
          v-for="tab in sections"
          :key="tab"
          type="button"
          :aria-pressed="section === tab"
          class="rounded-sm px-3 py-1 text-xs font-medium transition-colors"
          :class="
            section === tab
              ? 'bg-background text-foreground'
              : 'text-muted-foreground hover:text-foreground'
          "
          @click="section = tab"
        >
          {{ msg(tab) }}
        </button>
      </div>
    </div>

    <section v-for="group in groups" :key="group.name" class="space-y-2">
      <h4 class="text-xs font-medium text-muted-foreground">{{ msg(group.name + '.label') }}</h4>
      <div class="rounded-md bg-accent/55 p-1.5 dark:bg-secondary/50">
        <div
          v-for="id in group.rows"
          :key="id"
          class="group rounded-sm px-2 transition-colors hover:bg-accent/80 dark:hover:bg-secondary/80"
        >
          <div class="flex min-h-9 items-center justify-between gap-3 py-1">
            <div class="min-w-0 text-sm text-foreground">
              {{ label(id) }}
              <p
                v-if="id === 'selection.toggleIndividual' || id === 'camera.enableAltLeftClick'"
                class="text-xs text-muted-foreground"
              >
                {{ msg(id + 'Hint') }}
              </p>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <Button
                v-if="changed(id)"
                size="icon-sm"
                variant="ghost"
                class="size-6 text-muted-foreground"
                :title="msg('reset') + ' · ' + display(defaults[id], id)"
                :aria-label="msg('reset') + ' · ' + label(id)"
                @click="update(id, defaults[id])"
                ><RotateCcw
              /></Button>
              <Button
                v-if="isCommand(id) && keys[id]"
                size="icon-sm"
                variant="ghost"
                class="size-6 text-muted-foreground group-focus-within:opacity-100 group-hover:opacity-100 pointer-fine:opacity-0"
                :title="msg('clear')"
                :aria-label="msg('clear') + ' · ' + label(id)"
                @click="update(id, '')"
                ><X
              /></Button>
              <ShortcutRecorder
                v-if="isCommand(id) || isElevation(id)"
                :label="label(id)"
                :value="keys[id]"
                @record="update(id, $event)"
              />
              <Switch
                v-else-if="id === 'camera.enableAltLeftClick'"
                :aria-label="label(id)"
                :model-value="!!keys[id]"
                @update:model-value="update(id, $event ? 'Alt' : '')"
              />
              <Select
                v-else
                :model-value="keys[id] || 'none'"
                @update:model-value="
                  (value) => typeof value === 'string' && update(id, value === 'none' ? '' : value)
                "
              >
                <SelectTrigger
                  size="sm"
                  class="h-7 w-32 border-none bg-background text-xs shadow-none dark:bg-background/75 dark:hover:bg-background"
                  :aria-label="label(id)"
                  ><SelectValue
                /></SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="choice in choices(id)" :key="choice" :value="choice || 'none'">
                    {{ display(choice, id) }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <p v-if="error?.id === id" role="alert" class="pb-1.5 text-xs text-destructive">
            {{ error.message }}
          </p>
        </div>
      </div>
    </section>

    <Dialog
      :open="!!pending"
      @update:open="
        (open) => {
          if (!open) pending = undefined
        }
      "
    >
      <DialogContent v-if="pending" class="sm:max-w-sm">
        <DialogTitle>{{ pending.action }}</DialogTitle>
        <DialogDescription>{{ pending.description }}</DialogDescription>
        <p v-if="pending.warning" class="text-sm">{{ pending.warning }}</p>
        <div
          v-if="pending.change.affected.length"
          class="space-y-2 rounded-md bg-accent/55 p-3 text-sm dark:bg-secondary/50"
        >
          <p class="text-xs text-muted-foreground">{{ msg('affected') }}</p>
          <div v-for="id in pending.change.affected" :key="id" class="flex justify-between gap-2">
            <span>{{ label(id) }}</span>
            <span>{{ display(keys[id], id) }} → {{ display(pending.change.next[id], id) }}</span>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" @click="pending = undefined">{{ t('common.cancel') }}</Button>
          <Button @click="confirm">{{ pending.action }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
