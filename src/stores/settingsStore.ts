import { defineStore } from 'pinia'
import { useLocalStorage } from '@vueuse/core'
import { computed, ref, watchEffect } from 'vue'
import { DEFAULT_AI_PREFERENCES, DEFAULT_AI_SETTINGS, type AiSettings } from '@/lib/ai/connection'
import type { MaterialAssetProfile, ModelAssetProfile } from '@nuan5-pro/render/furniture'
import {
  RENDER_QUALITY_OPTIONS,
  isRenderQuality,
  type RenderQuality,
} from '@/lib/viewport/renderQuality'

import type { Locale } from '@/composables/app/useI18n'
import { readOverrides } from '@/lib/input/conflicts'
import type { Overrides } from '@/lib/input/bindings'
import {
  LOCAL_LIGHTING_TIERS,
  isLocalLightingTier,
  type LocalLightingTier,
} from '@/lib/scheme/lampState'

export { LOCAL_LIGHTING_TIERS, isLocalLightingTier, type LocalLightingTier }
export { RENDER_QUALITY_OPTIONS, isRenderQuality, type RenderQuality }

export const MATERIAL_ASSET_PROFILES = [
  'low',
  'lite',
  'full',
] as const satisfies readonly MaterialAssetProfile[]
export type { MaterialAssetProfile }

export function isMaterialAssetProfile(value: unknown): value is MaterialAssetProfile {
  return value === 'low' || value === 'lite' || value === 'full'
}

export const RENDER_BACKENDS = ['auto', 'webgpu', 'webgl2'] as const
export type RenderBackendPreference = (typeof RENDER_BACKENDS)[number]
export type ActiveRenderBackend = 'webgpu' | 'webgl2'

export function isRenderBackendPreference(value: unknown): value is RenderBackendPreference {
  return value === 'auto' || value === 'webgpu' || value === 'webgl2'
}

export const ANTI_ALIASING_MODES = ['off', 'fxaa', 'taa'] as const
export type AntiAliasingPreference = (typeof ANTI_ALIASING_MODES)[number]

export function isAntiAliasingPreference(value: unknown): value is AntiAliasingPreference {
  return value === 'off' || value === 'fxaa' || value === 'taa'
}

export const AI_OFFSCREEN_POOL_LIMIT_MIN = 0
export const AI_OFFSCREEN_POOL_LIMIT_MAX = 6
export const DEFAULT_AI_OFFSCREEN_POOL_LIMIT = 2

export function normalizeAiOffscreenPoolLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_AI_OFFSCREEN_POOL_LIMIT
  }
  return Math.min(
    AI_OFFSCREEN_POOL_LIMIT_MAX,
    Math.max(AI_OFFSCREEN_POOL_LIMIT_MIN, Math.round(value))
  )
}

export const SHADOW_DISTANCE_TIERS = ['standard', 'far', 'ultra'] as const
export type ShadowDistancePreference = (typeof SHADOW_DISTANCE_TIERS)[number]

export const SHADOW_QUALITY_MODES = ['off', ...SHADOW_DISTANCE_TIERS] as const
export type ShadowQualityMode = (typeof SHADOW_QUALITY_MODES)[number]

export function isShadowDistancePreference(value: unknown): value is ShadowDistancePreference {
  return value === 'standard' || value === 'far' || value === 'ultra'
}

export function isShadowQualityMode(value: unknown): value is ShadowQualityMode {
  return value === 'off' || isShadowDistancePreference(value)
}

export const HOME_GRASS_DISTANCES = ['off', 'standard', 'far', 'ultra'] as const
export type HomeGrassDistancePreference = (typeof HOME_GRASS_DISTANCES)[number]

export function isHomeGrassDistancePreference(
  value: unknown
): value is HomeGrassDistancePreference {
  return value === 'off' || value === 'standard' || value === 'far' || value === 'ultra'
}

export interface RenderQualityPresetValues {
  readonly antiAliasing: AntiAliasingPreference
  readonly shadowsEnabled: boolean
  readonly shadowDistance: ShadowDistancePreference
  readonly furnitureLighting: LocalLightingTier
  readonly renderResolution: number
  readonly homeGrassDistance: HomeGrassDistancePreference
}

/** 画质预设：仅在用户点击画质档位时显式写入对应子开关，启动恢复本地设置时绝不自动覆盖用户微调。 */
export const RENDER_QUALITY_PRESETS: Record<RenderQuality, RenderQualityPresetValues> = {
  economy: {
    antiAliasing: 'off',
    shadowsEnabled: true,
    shadowDistance: 'standard',
    furnitureLighting: 'off',
    renderResolution: 75,
    homeGrassDistance: 'off',
  },
  performance: {
    antiAliasing: 'fxaa',
    shadowsEnabled: true,
    shadowDistance: 'far',
    furnitureLighting: 'standard',
    renderResolution: 100,
    homeGrassDistance: 'far',
  },
  original: {
    antiAliasing: 'taa',
    shadowsEnabled: true,
    shadowDistance: 'ultra',
    furnitureLighting: 'high',
    renderResolution: 100,
    homeGrassDistance: 'ultra',
  },
}

export function isWebGpuSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu)
  )
}

export const HOME_DOCK_THEMES = ['default', 'journey', 'prismatic'] as const
export type HomeDockTheme = (typeof HOME_DOCK_THEMES)[number]

export type HomeDockZoneId = 'arch' | 'gift' | 'deck' | 'signpost' | 'like' | 'ground'
export type HomeDockSettingKey =
  | 'homeDockArch'
  | 'homeDockGift'
  | 'homeDockDeck'
  | 'homeDockSignpost'
  | 'homeDockLike'
  | 'homeDockGround'

export type HomeDockGroupName =
  'group-1' | 'group-2' | 'group-3' | 'group-4' | 'group-5' | 'group-6'

export interface HomeDockZoneSpec {
  readonly id: HomeDockZoneId
  readonly settingKey: HomeDockSettingKey
  readonly groupName: HomeDockGroupName
  readonly showOrder: number
}

// Ordered by in-game TbHomeDockTabUIConfig ShowOrder (0..5).
export const HOME_DOCK_ZONES: readonly HomeDockZoneSpec[] = [
  { id: 'arch', settingKey: 'homeDockArch', groupName: 'group-5', showOrder: 0 },
  { id: 'gift', settingKey: 'homeDockGift', groupName: 'group-3', showOrder: 1 },
  { id: 'deck', settingKey: 'homeDockDeck', groupName: 'group-4', showOrder: 2 },
  { id: 'signpost', settingKey: 'homeDockSignpost', groupName: 'group-1', showOrder: 3 },
  { id: 'like', settingKey: 'homeDockLike', groupName: 'group-6', showOrder: 4 },
  { id: 'ground', settingKey: 'homeDockGround', groupName: 'group-2', showOrder: 5 },
] as const

export type HomeDockSelection = Record<HomeDockZoneId, HomeDockTheme>

export function isHomeDockTheme(value: unknown): value is HomeDockTheme {
  return value === 'default' || value === 'journey' || value === 'prismatic'
}

// 应用设置接口
export interface AppSettings {
  // 显示设置
  theme: 'light' | 'dark' | 'auto'
  showFurnitureTooltip: boolean
  showBackground: boolean
  sidebarWidth: string
  groupPanelWidth: number

  // 数据设置
  autoUpdateFurniture: boolean

  // 编辑辅助
  showRecentFurniture: boolean
  continuousNumericInput: boolean
  enableDuplicateDetection: boolean
  enableLimitDetection: boolean
  enableAutoSave: boolean
  mirrorWithRotation: boolean // 镜像时同时旋转
  enableWatchNotification: boolean // 文件监控弹窗提示
  autoInheritGroupMetadata: boolean
  lastSavedToGameSchemeId: string | null

  // 3D 视图设置
  threeDisplayMode: 'box' | 'icon' | 'simple-box' | 'model' // 3D 显示模式：立方体、图标、简化方块或模型
  modelAssetProfile: ModelAssetProfile // Geometry quality; unavailable assets are never aliased.
  materialAssetProfile: MaterialAssetProfile
  renderBackend: RenderBackendPreference
  antiAliasing: AntiAliasingPreference
  renderQuality: RenderQuality
  renderResolution: number // Integer percentage, 50–100.
  lightingMode: 'studio' | 'home'
  todMinute: number // Fixed game time, minutes since midnight.
  homeTerrainEnabled: boolean
  homeGrassDistance: HomeGrassDistancePreference
  homeDockArch: HomeDockTheme
  homeDockGift: HomeDockTheme
  homeDockDeck: HomeDockTheme
  homeDockSignpost: HomeDockTheme
  homeDockLike: HomeDockTheme
  homeDockGround: HomeDockTheme
  showGrid: boolean // 地面网格线
  shadowsEnabled: boolean
  shadowDistance: ShadowDistancePreference
  furnitureLighting: LocalLightingTier
  modelGroupColorTint: boolean // 模型模式下用组合配色标记同组家具（关闭时保持贴图原色）
  threeSymbolScale: number // 图标/方块缩放比例 (1.0 = 100%)
  onDemandRendering: boolean
  fpsLimit: 0 | 30 | 60 | 120 | 240
  aiOffscreenPoolLimit: number // 离屏 AI 渲染保留方案数上限 (0-6；0 表示拍完即释放)

  // 相机设置
  cameraFov: number // 透视相机视场角 (30-90)
  cameraBaseSpeed: number // WASD 移动基础速度
  cameraShiftMultiplier: number // Shift 加速倍率
  cameraMouseSensitivity: number // 飞行模式视角灵敏度
  cameraOrbitRotateSpeed: number // 轨道模式旋转速度
  cameraZoomSpeed: number // 鼠标滚轮缩放速度
  perspectiveControlMode: 'orbit' | 'flight' // 透视视图下的控制模式偏好
  cameraLockHorizontalMovement: boolean // 锁定水平移动（WASD仅在水平面移动）

  // 坐标系设置
  gizmoSpace: 'world' | 'local' // Gizmo 空间模式（全局/局部坐标系）

  // 变换步进设置
  translationSnap: number // 平移步进值（0 表示禁用）
  rotationSnap: number // 旋转步进值，单位：弧度（0 表示禁用）
  enableSurfaceSnap: boolean // 启用表面碰撞吸附
  allowEdgeSnap: boolean // 允许仅边缘或角点接触的吸附
  surfaceSnapThreshold: number // 表面吸附距离（单位）

  // 调试
  showFpsMonitor: boolean

  // 语言设置
  language: Locale

  // 输入绑定设置
  inputBindings: Overrides
}

// 默认设置
const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  showFurnitureTooltip: true,
  showBackground: true,
  sidebarWidth: '256px',
  groupPanelWidth: 280,
  autoUpdateFurniture: true,
  showRecentFurniture: false,
  continuousNumericInput: false,
  enableDuplicateDetection: true,
  enableLimitDetection: true,
  enableAutoSave: true,
  mirrorWithRotation: true,
  enableWatchNotification: true,
  autoInheritGroupMetadata: true,
  lastSavedToGameSchemeId: null,
  threeDisplayMode: 'simple-box',
  modelAssetProfile: 'lite',
  materialAssetProfile: 'lite',
  renderBackend: 'auto',
  renderQuality: 'performance',
  ...RENDER_QUALITY_PRESETS.performance,
  lightingMode: 'home',
  todMinute: 12 * 60,
  homeTerrainEnabled: false,
  homeDockArch: 'default',
  homeDockGift: 'default',
  homeDockDeck: 'default',
  homeDockSignpost: 'default',
  homeDockLike: 'default',
  homeDockGround: 'default',
  showGrid: true,
  modelGroupColorTint: false,
  threeSymbolScale: 1.0,
  onDemandRendering: true,
  fpsLimit: 0,
  aiOffscreenPoolLimit: DEFAULT_AI_OFFSCREEN_POOL_LIMIT,
  cameraFov: 50,
  cameraBaseSpeed: 1000,
  cameraShiftMultiplier: 4,
  cameraMouseSensitivity: 0.0025,
  cameraOrbitRotateSpeed: 1,
  cameraZoomSpeed: 2.5,
  perspectiveControlMode: 'orbit',
  cameraLockHorizontalMovement: false,
  gizmoSpace: 'world',
  translationSnap: 0,
  rotationSnap: 0,
  enableSurfaceSnap: false,
  allowEdgeSnap: true,
  surfaceSnapThreshold: 20,
  showFpsMonitor: false,
  language: 'zh',
  inputBindings: {},
}

const STORAGE_KEY = 'buildingmomo_settings'
const PASSWORD_STORAGE_KEY = 'momo_lab_password'
const AI_STORAGE_KEY = 'buildingmomo_ai_settings'

export const useSettingsStore = defineStore('settings', () => {
  // 使用 VueUse 的 useLocalStorage，自动持久化
  const settings = useLocalStorage<AppSettings>(STORAGE_KEY, structuredClone(DEFAULT_SETTINGS), {
    mergeDefaults: true, // 自动合并默认值
  })
  settings.value.inputBindings = readOverrides(settings.value.inputBindings)

  // 当前运行中的渲染后端（非持久化状态，由 3D 视口同步）
  const activeRenderBackend = ref<ActiveRenderBackend>('webgl2')
  const hasResolvedBackend = ref(false)

  function setActiveRenderBackend(backend: ActiveRenderBackend): void {
    activeRenderBackend.value = backend
    hasResolvedBackend.value = true
  }

  // AI 配置由统一 Store 持有，集中保存在单个持久化对象中
  const ai = useLocalStorage<AiSettings>(AI_STORAGE_KEY, structuredClone(DEFAULT_AI_SETTINGS), {
    mergeDefaults: true,
  })

  // 先沿用本地口令，启动时静默验证。
  const isAuthenticated = ref<boolean>(localStorage.getItem(PASSWORD_STORAGE_KEY) !== null)
  const isVerifying = ref<boolean>(false)
  const canUseExperimentalFeatures = computed(
    () => import.meta.env.VITE_ENABLE_SECURE_MODE === 'true' && isAuthenticated.value
  )

  // 规范化设置项，并在无权限时关闭受限能力。
  watchEffect(
    () => {
      const s = settings.value
      if (!isRenderQuality(s.renderQuality)) {
        s.renderQuality = DEFAULT_SETTINGS.renderQuality
      }
      if (!isMaterialAssetProfile(s.materialAssetProfile)) {
        s.materialAssetProfile = DEFAULT_SETTINGS.materialAssetProfile
      }
      if (!isRenderBackendPreference(s.renderBackend)) {
        s.renderBackend = DEFAULT_SETTINGS.renderBackend
      }
      if (!isAntiAliasingPreference(s.antiAliasing)) {
        s.antiAliasing = RENDER_QUALITY_PRESETS[s.renderQuality].antiAliasing
      }
      if (!isShadowDistancePreference(s.shadowDistance)) {
        s.shadowDistance = DEFAULT_SETTINGS.shadowDistance
      }
      if (!isLocalLightingTier(s.furnitureLighting)) {
        s.furnitureLighting = DEFAULT_SETTINGS.furnitureLighting
      }
      if (!isHomeGrassDistancePreference(s.homeGrassDistance)) {
        s.homeGrassDistance = DEFAULT_SETTINGS.homeGrassDistance
      }
      if (!Number.isFinite(s.renderResolution)) {
        s.renderResolution = DEFAULT_SETTINGS.renderResolution
      } else {
        const clampedRes = Math.min(100, Math.max(50, Math.round(s.renderResolution)))
        if (s.renderResolution !== clampedRes) s.renderResolution = clampedRes
      }
      const normalizedPoolLimit = normalizeAiOffscreenPoolLimit(s.aiOffscreenPoolLimit)
      if (s.aiOffscreenPoolLimit !== normalizedPoolLimit) {
        s.aiOffscreenPoolLimit = normalizedPoolLimit
      }

      if (canUseExperimentalFeatures.value) return
      if (s.threeDisplayMode === 'model') s.threeDisplayMode = 'simple-box'
      if (s.lightingMode === 'home') s.lightingMode = 'studio'
      if (s.homeTerrainEnabled) s.homeTerrainEnabled = false
      for (const { settingKey } of HOME_DOCK_ZONES) {
        if (s[settingKey] !== 'default') s[settingKey] = 'default'
      }
    },
    { flush: 'sync' }
  )

  // 重置为默认设置
  function resetSettings(): void {
    settings.value = structuredClone(DEFAULT_SETTINGS)
    // 恢复偏好，不清除连接、凭据、外部端口与模式，以及已保存的模型参数。
    Object.assign(ai.value, DEFAULT_AI_PREFERENCES)
    console.log('[SettingsStore] Settings reset to default')
  }

  /**
   * 验证密码
   * @param password 访问密码
   * @param persistPassword 是否持久化到本地设备（默认 true）
   * @returns 验证是否成功
   */
  async function verifyPassword(
    password: string,
    persistPassword: boolean = true
  ): Promise<boolean> {
    isVerifying.value = true

    // 开发环境 + Secure 模式：跳过密码校验逻辑，但仍请求 /api/login 以写入 HttpOnly Cookie（云方案等接口依赖）
    if (import.meta.env.DEV && import.meta.env.VITE_ENABLE_SECURE_MODE === 'true') {
      isAuthenticated.value = true
      if (persistPassword) {
        localStorage.setItem(PASSWORD_STORAGE_KEY, password)
      }
      void fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
        credentials: 'include',
      }).catch(() => {})
      isVerifying.value = false
      console.log(
        '[SettingsStore] Dev mode: API verification skipped (login fetch best-effort for cookies)'
      )
      return true
    }

    // 生产环境：真实 API 验证
    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
        credentials: 'include', // 允许发送和接收 Cookie
      })

      // 登录接口使用 401 明确表示口令错误；这个结果不能使用本地口令兜底。
      if (response.status === 401) {
        isAuthenticated.value = false
        if (!persistPassword) {
          localStorage.removeItem(PASSWORD_STORAGE_KEY)
        }
        return false
      }

      let data: { success?: boolean } | null = null
      try {
        data = await response.json()
      } catch {
        // 非 401 的无效响应视为服务不可用，交由本地口令兜底。
      }

      if (response.ok && data?.success) {
        isAuthenticated.value = true
        if (persistPassword) {
          localStorage.setItem(PASSWORD_STORAGE_KEY, password)
        }
        return true
      }

      // 只有静默验证才允许使用已保存口令兜底；手动输入仍需服务器明确验证成功。
      if (!persistPassword && localStorage.getItem(PASSWORD_STORAGE_KEY) !== null) {
        isAuthenticated.value = true
        return true
      }
      return false
    } catch {
      // 网络断开、DNS 失败或 Cloudflare 不可达：已有本地口令时视为已验证。
      if (!persistPassword && localStorage.getItem(PASSWORD_STORAGE_KEY) !== null) {
        isAuthenticated.value = true
        return true
      }
      return false
    } finally {
      isVerifying.value = false
    }
  }

  /**
   * 应用启动时静默验证已保存的口令。
   * 网络不可用时保留本地授权；服务器返回 401 时撤销本地授权。
   */
  async function initializeAuth(): Promise<void> {
    const savedPassword = localStorage.getItem(PASSWORD_STORAGE_KEY)
    if (savedPassword) {
      await verifyPassword(savedPassword, false)
    }
  }

  /** 用户显式点击画质档位时应用对应画质预设（再次点击当前带 * 档位也会恢复该档默认子开关）。 */
  function applyRenderQualityPreset(quality: RenderQuality): void {
    const preset = RENDER_QUALITY_PRESETS[quality]
    if (!preset) return
    Object.assign(settings.value, { renderQuality: quality }, preset)
  }

  /** 当前可见子开关是否偏离了所选画质档位的预设值（偏离时在当前档位显示 `*`）。 */
  const isRenderQualityCustomized = computed<boolean>(() => {
    const s = settings.value
    const preset = RENDER_QUALITY_PRESETS[s.renderQuality]
    if (!preset) return false
    const includeWebGpuFields = !hasResolvedBackend.value || activeRenderBackend.value === 'webgpu'
    if (includeWebGpuFields && s.antiAliasing !== preset.antiAliasing) return true
    if (s.shadowsEnabled !== preset.shadowsEnabled) return true
    if (includeWebGpuFields && s.shadowsEnabled && s.shadowDistance !== preset.shadowDistance) {
      return true
    }
    if (s.lightingMode === 'home' && s.furnitureLighting !== preset.furnitureLighting) return true
    if (s.renderResolution !== preset.renderResolution) return true
    if (
      includeWebGpuFields &&
      s.showBackground &&
      s.homeTerrainEnabled &&
      s.homeGrassDistance !== preset.homeGrassDistance
    ) {
      return true
    }
    return false
  })

  return {
    settings,
    ai,
    activeRenderBackend,
    setActiveRenderBackend,
    applyRenderQualityPreset,
    isRenderQualityCustomized,
    resetSettings,
    // 认证相关
    isAuthenticated,
    canUseExperimentalFeatures,
    isVerifying,
    verifyPassword,
    initializeAuth,
  }
})
