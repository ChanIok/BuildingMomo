import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { useI18n } from '@/composables/app/useI18n'
import {
  MAX_USER_IMAGES,
  MAX_USER_IMAGE_MIB,
  USER_IMAGE_TYPES,
  prepareUserImage,
} from '@/lib/ai/userImages'
import type { ImageReference, UserImageInput } from '@/lib/ai/types'

type Attachment = UserImageInput & ImageReference

export function useAiAttachments() {
  const { t } = useI18n()
  const attachments = shallowRef<Attachment[]>([])
  const dragging = ref(false)
  const error = ref('')
  const pending = ref(0)
  let generation = 0
  let queue = Promise.resolve()

  function clear() {
    generation++
    attachments.value = []
    pending.value = 0
    dragging.value = false
    error.value = ''
  }
  onScopeDispose(clear)

  function remove(id: string) {
    attachments.value = attachments.value.filter((item) => item.id !== id)
    error.value = ''
  }

  function add(files: File[]) {
    if (!files.length) return
    error.value = ''
    const mine = generation
    for (const file of files) {
      if (attachments.value.length + pending.value >= MAX_USER_IMAGES) {
        error.value = t('ai.imageCountLimit', { count: MAX_USER_IMAGES })
        break
      }
      if (!USER_IMAGE_TYPES.includes(file.type)) {
        error.value = t('ai.imageFormat')
        continue
      }
      if (file.size > MAX_USER_IMAGE_MIB * 1024 * 1024) {
        error.value = t('ai.imageSizeLimit', { size: MAX_USER_IMAGE_MIB })
        continue
      }
      // Decode one bitmap at a time, including across successive pastes.
      pending.value++
      queue = queue.then(async () => {
        if (mine !== generation) return
        try {
          const image = await prepareUserImage(file)
          if (mine !== generation) return
          attachments.value = [
            ...attachments.value,
            {
              ...image,
              id: crypto.randomUUID(),
              bytes: image.blob.size,
              mediaType: image.blob.type,
            },
          ]
        } catch {
          if (mine === generation) error.value = t('ai.imageDecodeFailed')
        } finally {
          if (mine === generation) pending.value--
        }
      })
    }
  }

  function paste(event: ClipboardEvent) {
    const files = Array.from(event.clipboardData?.files ?? []).filter((file) =>
      file.type.startsWith('image/')
    )
    if (!files.length) return
    event.preventDefault()
    add(files)
  }

  function pick(event: Event) {
    const input = event.currentTarget as HTMLInputElement
    add(Array.from(input.files ?? []))
    input.value = ''
  }

  function drag(event: DragEvent) {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    dragging.value = event.type !== 'drop'
    if (!dragging.value) add(Array.from(event.dataTransfer.files))
  }

  return {
    attachments,
    dragging,
    error,
    processing: computed(() => pending.value > 0),
    remove,
    clear,
    paste,
    pick,
    drag,
    load: async (id: string) => attachments.value.find((item) => item.id === id)?.blob,
  }
}
