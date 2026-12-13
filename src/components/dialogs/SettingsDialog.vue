<script setup lang="ts">
import { computed, ref } from 'vue'
import { useSettingsStore } from '@/stores/settingsStore'
import { useDesktopStore } from '@/stores/desktopStore'
import { useI18n } from '@/composables/app/useI18n'
import { useNotification } from '@/composables/app/useNotification'
import type { Locale } from '@/composables/app/useI18n'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Settings, Keyboard, HardDrive } from 'lucide-vue-next'
import ShortcutSettings from './ShortcutSettings.vue'
import StorageSettings from './StorageSettings.vue'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
}>()

const isOpen = computed({
  get: () => props.open,
  set: (value) => emit('update:open', value),
})

const settingsStore = useSettingsStore()
const desktopStore = useDesktopStore()
const notification = useNotification()
const { t, locale, setLocale } = useI18n()
const buildInfo = __BUILD_INFO__
const buildTime = new Date(buildInfo.time).toLocaleString('sv-SE', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

// 桌面端外壳与网页分别发布，版本号互不相关，因此分组显示各自的时间与提交。
const desktopVersion = computed(() => desktopStore.status.version)
const desktopBuildTime = computed(() => {
  const committedAt = desktopVersion.value?.committedAt
  if (!committedAt) return ''
  const time = new Date(committedAt)
  if (Number.isNaN(time.getTime())) return ''
  return time.toLocaleString('sv-SE', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
})

// 当前选中的菜单项
const activeSection = ref<'general' | 'shortcuts' | 'storage'>('general')

// 菜单配置
const menuItems = computed(() => [
  { id: 'general' as const, label: t('settings.menu.general') },
  { id: 'shortcuts' as const, label: t('settings.menu.shortcuts') },
  { id: 'storage' as const, label: t('settings.menu.storage') },
])

const languageOptions = [
  { value: 'zh' as Locale, label: '中文' },
  { value: 'en' as Locale, label: 'English' },
]

function handleLanguageChange(newLocale: Locale) {
  setLocale(newLocale)
  // 同步到设置（可选）
  settingsStore.settings.language = newLocale
}

// 检查是否为私有版本
const isSecureMode = computed(() => {
  return import.meta.env.VITE_ENABLE_SECURE_MODE === 'true'
})

// 密码验证
const passwordInput = ref('')

async function handleVerify() {
  const success = await settingsStore.verifyPassword(passwordInput.value)
  if (success) {
    passwordInput.value = ''
  } else {
    notification.error(t('settings.experimental.invalidAccessCode'))
  }
}
</script>

<template>
  <Dialog v-model:open="isOpen">
    <DialogContent class="overflow-hidden p-0 md:max-w-2xl">
      <DialogTitle class="sr-only">{{ t('settings.title') }}</DialogTitle>
      <DialogDescription class="sr-only">{{ t('settings.title') }}</DialogDescription>
      <!-- PC端：左右布局；高度上限 520px，横屏时不超过视口以显示滚动条 -->
      <div class="flex h-[min(520px,calc(100vh-2rem))] min-h-0 flex-col md:flex-row">
        <nav class="flex gap-1 bg-panel py-2 pr-10 pl-3 md:hidden">
          <button
            v-for="item in menuItems"
            :key="item.id"
            class="rounded-md px-2.5 py-1.5 text-sm text-foreground transition-colors"
            :class="activeSection === item.id ? 'bg-primary/12 font-medium' : 'hover:bg-primary/6'"
            @click="activeSection = item.id"
          >
            {{ item.label }}
          </button>
        </nav>
        <!-- 左侧菜单栏 -->
        <nav class="hidden min-h-0 w-44 shrink-0 flex-col bg-panel md:flex">
          <!-- 标题区 -->
          <div class="px-5 pt-5 pb-2">
            <h2 class="text-xs font-medium text-foreground">{{ t('settings.title') }}</h2>
          </div>

          <ScrollArea class="min-h-0 flex-1">
            <ul class="space-y-1 px-2.5 py-1">
              <li v-for="item in menuItems" :key="item.id">
                <button
                  @click="activeSection = item.id"
                  :class="[
                    'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm text-foreground transition-colors',
                    activeSection === item.id ? 'bg-primary/12 font-medium' : 'hover:bg-primary/6',
                  ]"
                >
                  <Settings v-if="item.id === 'general'" class="h-4 w-4 shrink-0" />
                  <Keyboard v-if="item.id === 'shortcuts'" class="h-4 w-4 shrink-0" />
                  <HardDrive v-if="item.id === 'storage'" class="h-4 w-4 shrink-0" />
                  <span>{{ item.label }}</span>
                </button>
              </li>
            </ul>
          </ScrollArea>
          <div class="flex shrink-0 flex-col gap-0.5 px-5 pb-4 font-sans text-muted-foreground">
            <template v-if="desktopVersion">
              <p class="m-0 text-xs leading-4">
                {{ t('settings.desktopClient') }} {{ desktopVersion.commit }}
              </p>
              <time
                :datetime="desktopVersion.committedAt"
                class="block text-xs leading-4 whitespace-nowrap tabular-nums"
                >{{ desktopBuildTime }}</time
              >
              <p class="m-0 pt-1 text-xs leading-4">
                {{ t('settings.webClient') }} {{ buildInfo.commit }}
              </p>
              <time
                :datetime="buildInfo.time"
                class="block text-xs leading-4 whitespace-nowrap tabular-nums"
                >{{ buildTime }}</time
              >
            </template>
            <template v-else>
              <p class="m-0 text-xs leading-4">
                {{ t('settings.version') }} {{ buildInfo.commit }}
              </p>
              <time
                :datetime="buildInfo.time"
                class="block text-xs leading-4 whitespace-nowrap tabular-nums"
                >{{ buildTime }}</time
              >
            </template>
          </div>
        </nav>

        <!-- 右侧内容区 -->
        <ScrollArea class="min-h-0 min-w-0 flex-1 bg-background">
          <div class="px-5 py-5 md:px-6">
            <StorageSettings v-if="activeSection === 'storage'" />
            <!-- 通用设置 -->
            <div v-show="activeSection === 'general'" class="space-y-5">
              <h3 class="text-base text-foreground">
                {{ t('settings.menu.general') }}
              </h3>

              <!-- 外观与语言 -->
              <section class="space-y-2">
                <h4 class="text-xs font-medium text-muted-foreground">
                  {{ t('settings.generalGroups.appearance') }}
                </h4>
                <div class="space-y-2">
                  <!-- 语言选择 -->
                  <div
                    class="flex items-center justify-between gap-4 rounded-md bg-accent/55 px-3.5 py-3 dark:bg-secondary/50"
                  >
                    <div class="min-w-0 space-y-0.5">
                      <Label class="text-sm font-medium text-foreground">{{
                        t('settings.language')
                      }}</Label>
                      <p class="text-xs text-muted-foreground">{{ t('settings.languageHint') }}</p>
                    </div>
                    <Select :model-value="locale" @update:model-value="handleLanguageChange as any">
                      <SelectTrigger
                        size="sm"
                        class="w-36 shrink-0 border-none bg-background text-xs shadow-none dark:bg-background/75 dark:hover:bg-background"
                      >
                        <SelectValue :placeholder="t('settings.language')" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem
                          v-for="opt in languageOptions"
                          :key="opt.value"
                          :value="opt.value"
                          >{{ opt.label }}</SelectItem
                        >
                      </SelectContent>
                    </Select>
                  </div>

                  <!-- 主题选择 -->
                  <div
                    class="flex items-center justify-between gap-4 rounded-md bg-accent/55 px-3.5 py-3 dark:bg-secondary/50"
                  >
                    <div class="min-w-0 space-y-0.5">
                      <Label class="text-sm font-medium text-foreground">{{
                        t('settings.theme.label')
                      }}</Label>
                      <p class="text-xs text-muted-foreground">{{ t('settings.theme.hint') }}</p>
                    </div>
                    <Select v-model="settingsStore.settings.theme">
                      <SelectTrigger
                        size="sm"
                        class="w-36 shrink-0 border-none bg-background text-xs shadow-none dark:bg-background/75 dark:hover:bg-background"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="light">{{ t('settings.theme.light') }}</SelectItem>
                        <SelectItem value="dark">{{ t('settings.theme.dark') }}</SelectItem>
                        <SelectItem value="auto">{{ t('settings.theme.auto') }}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </section>

              <!-- 工作区与文件 -->
              <section class="space-y-2">
                <h4 class="text-xs font-medium text-muted-foreground">
                  {{ t('settings.generalGroups.workspace') }}
                </h4>
                <div class="space-y-2">
                  <!-- 工作台记忆开关 -->
                  <div
                    class="flex items-center justify-between gap-4 rounded-md bg-accent/55 px-3.5 py-3 dark:bg-secondary/50"
                  >
                    <div class="min-w-0 space-y-0.5">
                      <Label
                        for="settings-auto-save"
                        class="cursor-pointer text-sm font-medium text-foreground"
                        >{{ t('settings.autoSave.label') }}</Label
                      >
                      <p class="text-xs text-muted-foreground">
                        {{ t('settings.autoSave.hint') }}
                      </p>
                    </div>
                    <Switch
                      id="settings-auto-save"
                      v-model="settingsStore.settings.enableAutoSave"
                    />
                  </div>

                  <!-- 文件监控弹窗提示 -->
                  <div
                    class="flex items-center justify-between gap-4 rounded-md bg-accent/55 px-3.5 py-3 dark:bg-secondary/50"
                  >
                    <div class="min-w-0 space-y-0.5">
                      <Label
                        for="settings-watch-notification"
                        class="cursor-pointer text-sm font-medium text-foreground"
                        >{{ t('settings.watchNotification.label') }}</Label
                      >
                      <p class="text-xs text-muted-foreground">
                        {{ t('settings.watchNotification.hint') }}
                      </p>
                    </div>
                    <Switch
                      id="settings-watch-notification"
                      v-model="settingsStore.settings.enableWatchNotification"
                    />
                  </div>
                </div>
              </section>

              <!-- 实验性功能 -->
              <section v-if="isSecureMode" class="space-y-2">
                <h4 class="text-xs font-medium text-muted-foreground">
                  {{ t('settings.generalGroups.advanced') }}
                </h4>
                <div
                  class="flex items-center justify-between gap-4 rounded-md bg-accent/55 px-3.5 py-3 dark:bg-secondary/50"
                >
                  <div class="min-w-0 space-y-0.5">
                    <Label class="text-sm font-medium text-foreground">{{
                      t('settings.experimental.label')
                    }}</Label>
                    <p class="text-xs text-muted-foreground">
                      {{ t('settings.experimental.hint') }}
                    </p>
                  </div>
                  <div class="flex shrink-0 items-center gap-2">
                    <template v-if="!settingsStore.isAuthenticated">
                      <div class="flex gap-2">
                        <input
                          v-model="passwordInput"
                          type="text"
                          :placeholder="t('settings.experimental.accessCodePlaceholder')"
                          class="password-style h-8 w-28 rounded-md bg-background px-2.5 text-xs placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:bg-background/75"
                          @keyup.enter="handleVerify"
                        />
                        <button
                          @click="handleVerify"
                          :disabled="settingsStore.isVerifying || !passwordInput"
                          class="h-8 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
                        >
                          {{
                            settingsStore.isVerifying ? '...' : t('settings.experimental.enable')
                          }}
                        </button>
                      </div>
                    </template>
                    <button
                      v-else
                      disabled
                      class="h-8 cursor-not-allowed rounded-md bg-background/80 px-3 text-xs font-medium text-muted-foreground dark:bg-background/60"
                    >
                      {{ t('settings.experimental.enabled') }}
                    </button>
                  </div>
                </div>
              </section>
            </div>

            <ShortcutSettings v-if="activeSection === 'shortcuts'" />
          </div>
        </ScrollArea>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.password-style {
  -webkit-text-security: disc;
  text-security: disc;
}
</style>
