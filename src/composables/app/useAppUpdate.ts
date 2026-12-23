import { onMounted, onUnmounted } from 'vue'
import { useNotification } from './useNotification'
import { useI18n } from './useI18n'

const UPDATE_CHECK_COOLDOWN_MS = 30_000
const UPDATE_TOAST_ID = 'bm-app-update'

const META_NAME_FIRST_RE =
  /<meta\b[^>]*\bname=["']bm-build["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i
const META_CONTENT_FIRST_RE =
  /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']bm-build["'][^>]*>/i

export function extractBuildIdFromHtml(html: string): string | null {
  const match = META_NAME_FIRST_RE.exec(html) ?? META_CONTENT_FIRST_RE.exec(html)
  const value = match?.[1]?.trim()
  return value ? value : null
}

export interface SwContainerLike {
  readonly controller: ServiceWorker | null
  register: (scriptURL: string, options?: RegistrationOptions) => Promise<ServiceWorkerRegistration>
  addEventListener: (type: 'controllerchange', listener: () => void) => void
  removeEventListener: (type: 'controllerchange', listener: () => void) => void
}

export interface AppUpdateMonitorOptions {
  currentBuildId: string
  baseUrl?: string
  enabled?: boolean
  cooldownMs?: number
  now?: () => number
  isDocumentVisible?: () => boolean
  getEntryUrl?: () => string
  fetchHtml?: (url: string) => Promise<string | null>
  getServiceWorkerContainer?: () => SwContainerLike | undefined
  notifyUpdate: (onReload: () => void) => void
  reload?: () => void
}

export function createAppUpdateMonitor(options: AppUpdateMonitorOptions) {
  const {
    currentBuildId,
    baseUrl = import.meta.env.BASE_URL || '/',
    enabled = true,
    cooldownMs = UPDATE_CHECK_COOLDOWN_MS,
    now = () => Date.now(),
    isDocumentVisible = () =>
      typeof document === 'undefined' ? true : document.visibilityState === 'visible',
    getEntryUrl = () => new URL('./', window.location.origin + window.location.pathname).href,
    fetchHtml = async (url: string) => {
      const response = await fetch(url, {
        cache: 'no-cache',
        credentials: 'same-origin',
        headers: { Accept: 'text/html' },
      })
      if (!response.ok) return null
      return response.text()
    },
    getServiceWorkerContainer = () =>
      typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? navigator.serviceWorker
        : undefined,
    notifyUpdate,
    reload = () => window.location.reload(),
  } = options

  let disposed = false
  let registration: ServiceWorkerRegistration | undefined
  let swContainer: SwContainerLike | undefined
  let hadController = false
  let lastUpdateCheckAt = -Infinity
  let notifiedBuildId: string | null = null
  let hasNotified = false

  function showUpdateToast(remoteBuildId: string | null) {
    if (disposed) return
    if (hasNotified && (!remoteBuildId || remoteBuildId === notifiedBuildId)) return

    hasNotified = true
    if (remoteBuildId) notifiedBuildId = remoteBuildId
    notifyUpdate(reload)
  }

  async function verifyAndNotifyUpdate(fallbackNotifyOnUnknown: boolean): Promise<void> {
    if (disposed) return
    try {
      const html = await fetchHtml(getEntryUrl())
      if (disposed) return

      const remoteBuildId = html ? extractBuildIdFromHtml(html) : null
      if (remoteBuildId) {
        if (remoteBuildId !== currentBuildId) {
          showUpdateToast(remoteBuildId)
        }
        return
      }

      if (fallbackNotifyOnUnknown) {
        showUpdateToast(null)
      }
    } catch {
      if (!disposed && fallbackNotifyOnUnknown) {
        showUpdateToast(null)
      }
    }
  }

  function handleControllerChange() {
    if (disposed) return
    if (!hadController) {
      // 首次安装激活接管页面：发一次受控请求将入口 HTML 写入 html-pages 缓存以支持离线打开
      hadController = true
      void fetchHtml(getEntryUrl()).catch(() => {})
      return
    }
    // 新 SW 接管：若用户此前尚未提前刷新到新版 index.html，则提示刷新
    void verifyAndNotifyUpdate(true)
  }

  function handleUpdateFound() {
    if (disposed || !swContainer?.controller) return
    // 浏览器发现新 sw.js 开始安装时立即拉取最新 index.html 并提示，无需等后台全部分包预缓存完成
    void verifyAndNotifyUpdate(false)
  }

  function handleVisibilityChange() {
    if (!isDocumentVisible() || !registration) return
    const timestamp = now()
    if (timestamp - lastUpdateCheckAt < cooldownMs) return
    lastUpdateCheckAt = timestamp
    void registration.update().catch(() => {})
  }

  function start() {
    if (!enabled || disposed) return

    swContainer = getServiceWorkerContainer()
    if (!swContainer) return

    hadController = Boolean(swContainer.controller)
    swContainer.addEventListener('controllerchange', handleControllerChange)

    const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
    void swContainer
      .register(`${normalizedBase}sw.js`, { scope: normalizedBase })
      .then((reg) => {
        if (disposed) return
        registration = reg
        lastUpdateCheckAt = now()
        reg.addEventListener('updatefound', handleUpdateFound)
      })
      .catch((error) => {
        console.warn('[PWA] Service Worker registration failed:', error)
      })

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }
  }

  function stop() {
    if (disposed) return
    disposed = true

    swContainer?.removeEventListener('controllerchange', handleControllerChange)
    registration?.removeEventListener('updatefound', handleUpdateFound)

    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }

  return {
    start,
    stop,
  }
}

export function useAppUpdate() {
  const notification = useNotification()
  const { t } = useI18n()

  const monitor = createAppUpdateMonitor({
    currentBuildId: `${__BUILD_INFO__.commit}:${__BUILD_INFO__.time}`,
    enabled: !import.meta.env.DEV,
    notifyUpdate(onReload) {
      notification.info(t('notification.appUpdate.message'), {
        id: UPDATE_TOAST_ID,
        duration: Infinity,
        action: {
          label: t('notification.appUpdate.reload'),
          onClick: onReload,
        },
      })
    },
  })

  onMounted(() => {
    monitor.start()
  })

  onUnmounted(() => {
    monitor.stop()
  })

  return monitor
}
