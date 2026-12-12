<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { Check, X } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/composables/app/useI18n'

const props = defineProps<{ name?: string }>()
const emit = defineEmits<{ confirm: [name: string]; cancel: [] }>()
const { t } = useI18n()
const draft = ref(props.name ?? '')
const form = ref<HTMLFormElement>()
onMounted(() => {
  const input = form.value?.querySelector('input')
  input?.focus()
  input?.select()
})
</script>

<template>
  <form
    ref="form"
    class="flex min-w-0 items-center gap-0.5 py-1"
    @submit.prevent="emit('confirm', draft)"
    @keydown.esc.stop.prevent="emit('cancel')"
  >
    <Input
      v-model="draft"
      size="sm"
      class="mr-0.5 bg-background px-2 text-xs"
      :aria-label="name ? t('common.rename') : t('archive.newGroup')"
      :placeholder="name || t('archive.groupNamePlaceholder')"
    />
    <Button type="submit" size="icon" class="size-6" :aria-label="t('common.confirm')">
      <Check class="size-3.5" />
    </Button>
    <Button
      type="button"
      variant="ghost"
      size="icon"
      class="size-6"
      :aria-label="t('common.cancel')"
      @click="emit('cancel')"
    >
      <X class="size-3.5" />
    </Button>
  </form>
</template>
