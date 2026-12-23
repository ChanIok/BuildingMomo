import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { TooltipProvider } from '@/components/ui/tooltip'
import SidebarSelection from '@/components/sidebar/SidebarSelection.vue'
import { useEditorStore } from '@/stores/editorStore'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import { parseGameDataContent, serializeBuildData } from '@/lib/scheme/gameDataFormat'
import {
  buildLampExtraUpdate,
  clampLampStateForSpec,
  resolveEffectiveLampState,
  resolveItemLampState,
  summarizeLampSelection,
  type FurnitureLampSpec,
} from '@/lib/scheme/lampState'
import type { AppItem } from '@/types/editor'

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'zh' } }),
}))

const LAMP_2_STATE: FurnitureLampSpec = { defaultState: 1, maxState: 1 }
const LAMP_3_STATE: FurnitureLampSpec = { defaultState: 1, maxState: 2 }

function makeItem(id: string, gameId: number, extra: Record<string, unknown> = {}): AppItem {
  return {
    internalId: id,
    gameId,
    instanceId: Number(id.replace(/\D/g, '')) || 1,
    x: 0,
    y: 0,
    z: 0,
    rotation: { x: 0, y: 0, z: 0 },
    groupId: 0,
    extra: {
      Scale: { X: 1, Y: 1, Z: 1 },
      AttachID: 0,
      ColorMap: { '0': 12 },
      ...extra,
    } as AppItem['extra'],
  }
}

describe('lampState pure helpers', () => {
  it('resolves extra.state before extra.X6StateMachineID and returns undefined when absent or non-finite', () => {
    expect(resolveItemLampState(undefined)).toBeUndefined()
    expect(resolveItemLampState({})).toBeUndefined()
    expect(resolveItemLampState({ state: Number.NaN, X6StateMachineID: 1 })).toBe(1)
    expect(resolveItemLampState({ state: Number.POSITIVE_INFINITY })).toBeUndefined()
    expect(resolveItemLampState({ state: 2, X6StateMachineID: 0 })).toBe(2)
    expect(resolveItemLampState({ state: 0, X6StateMachineID: 1 })).toBe(0)
    expect(resolveItemLampState({ state: -3 })).toBe(0)
    expect(resolveItemLampState({ state: 1.9 })).toBe(1)
    expect(resolveItemLampState({ X6StateMachineID: 1 })).toBe(1)
    expect(resolveItemLampState({ X6StateMachineID: 0 })).toBe(0)
    expect(resolveItemLampState({ X6StateMachineID: -2 })).toBe(0)
  })

  it('clamps states per lamp spec and writes lossless state + X6StateMachineID', () => {
    expect(clampLampStateForSpec(2, LAMP_2_STATE)).toBe(1)
    expect(clampLampStateForSpec(2, LAMP_3_STATE)).toBe(2)
    expect(clampLampStateForSpec(-1, LAMP_3_STATE)).toBe(0)

    const baseExtra = {
      Scale: { X: 1, Y: 1, Z: 1 },
      AttachID: 5,
      ColorMap: { '0': 21 },
      TempInfo: { note: 'keep' },
      customField: 'preserved',
    } as AppItem['extra']

    const off = buildLampExtraUpdate(baseExtra, 0, LAMP_3_STATE)
    expect(off).toMatchObject({
      AttachID: 5,
      ColorMap: { '0': 21 },
      TempInfo: { note: 'keep' },
      customField: 'preserved',
      state: 0,
      X6StateMachineID: 0,
    })

    const effectOn2State = buildLampExtraUpdate(baseExtra, 2, LAMP_2_STATE)
    expect(effectOn2State).toMatchObject({ state: 1, X6StateMachineID: 1 })

    const effectOn3State = buildLampExtraUpdate(baseExtra, 2, LAMP_3_STATE)
    expect(effectOn3State).toMatchObject({ state: 2, X6StateMachineID: 1 })
  })

  it('summarizes single, multi, and mixed lamp selections cleanly', () => {
    const getSpec = (id: number) => (id === 101 ? LAMP_2_STATE : id === 102 ? LAMP_3_STATE : null)

    expect(summarizeLampSelection([makeItem('n1', 999)], getSpec)).toBeNull()

    const single = summarizeLampSelection([makeItem('l1', 101)], getSpec)
    expect(single).toMatchObject({
      lampCount: 1,
      totalCount: 1,
      maxState: 1,
      currentState: 1,
    })
    expect(resolveEffectiveLampState(makeItem('l1', 101).extra, LAMP_2_STATE)).toBe(1)

    const mixed = summarizeLampSelection(
      [
        makeItem('l1', 101, { state: 0, X6StateMachineID: 0 }),
        makeItem('l2', 102, { state: 2, X6StateMachineID: 1 }),
        makeItem('n1', 999),
      ],
      getSpec
    )
    expect(mixed).toMatchObject({
      lampCount: 2,
      totalCount: 3,
      maxState: 2,
      currentState: 'mixed',
    })
  })
})

describe('lampState editorStore undo/redo, lossless serialization, and SidebarSelection UI', () => {
  beforeEach(() => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value)
      },
      removeItem: (key: string) => {
        storage.delete(key)
      },
    })
    setActivePinia(createPinia())
    furnitureRender.value = null
  })

  afterEach(() => {
    furnitureRender.value = null
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('updates lamp extra state with Undo/Redo and lossless BuildData round-trip', () => {
    const editorStore = useEditorStore()
    const history = useEditorHistory()

    const lamp2 = makeItem('i1', 101, { customTag: 'keep-me' })
    const lamp3 = makeItem('i2', 102, { state: 0, X6StateMachineID: 0 })
    editorStore.createScheme('Lamp Test')
    const scheme = editorStore.activeScheme!
    scheme.items.value = [lamp2, lamp3]
    editorStore.triggerSceneUpdate()

    // Apply effect (2) to mixed selection -> clamps 2-state lamp to 1, sets 3-state lamp to 2.
    history.recordTransaction('item.lamp_state.set', () => {
      const updates = new Map<string, number>([
        ['i1', clampLampStateForSpec(2, LAMP_2_STATE)],
        ['i2', clampLampStateForSpec(2, LAMP_3_STATE)],
      ])
      expect(editorStore.setItemsLampState(updates)).toBe(true)
    })

    const afterApply = scheme.items.value
    expect(afterApply[0]!.extra).toMatchObject({
      state: 1,
      X6StateMachineID: 1,
      ColorMap: { '0': 12 },
      customTag: 'keep-me',
    })
    expect(afterApply[1]!.extra).toMatchObject({ state: 2, X6StateMachineID: 1 })

    // Verify BuildData export/import round-trip preserves state and X6StateMachineID losslessly.
    const serialized = serializeBuildData(
      afterApply.map((it) => ({
        ...it.extra,
        ItemID: it.gameId,
        InstanceID: it.instanceId,
        GroupID: it.groupId,
        Location: { X: it.x, Y: it.y, Z: it.z },
        Rotation: { Roll: it.rotation.x, Pitch: it.rotation.y, Yaw: it.rotation.z },
      }))
    )
    const parsed = parseGameDataContent(serialized)
    expect(parsed.items[0]).toMatchObject({ state: 1, X6StateMachineID: 1, customTag: 'keep-me' })
    expect(parsed.items[1]).toMatchObject({ state: 2, X6StateMachineID: 1 })

    // Undo restores original extra fields cleanly.
    history.undo()
    expect(scheme.items.value[0]!.extra.state).toBeUndefined()
    expect(scheme.items.value[0]!.extra.X6StateMachineID).toBeUndefined()
    expect(scheme.items.value[1]!.extra).toMatchObject({ state: 0, X6StateMachineID: 0 })

    // Redo re-applies updated lamp states.
    history.redo()
    expect(scheme.items.value[0]!.extra).toMatchObject({ state: 1, X6StateMachineID: 1 })
    expect(scheme.items.value[1]!.extra).toMatchObject({ state: 2, X6StateMachineID: 1 })
  })

  it('omits lamp state controls from SidebarSelection now that lamp controls live in LightingPanel', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const editorStore = useEditorStore()
    editorStore.createScheme('Lamp UI')
    const scheme = editorStore.activeScheme!

    const specs = new Map<number, FurnitureLampSpec>([
      [101, LAMP_2_STATE],
      [102, LAMP_3_STATE],
    ])
    furnitureRender.value = {
      getLampSpec: (assetId: number) => specs.get(assetId) ?? null,
    } as any

    const renderSelection = async (items: AppItem[]) => {
      scheme.items.value = items
      scheme.selectedItemIds.value = new Set(items.map((it) => it.internalId))
      const app = createSSRApp({
        render: () => h(TooltipProvider, null, { default: () => h(SidebarSelection) }),
      })
      app.use(pinia)
      return renderToString(app)
    }

    const html2State = await renderSelection([makeItem('l1', 101)])
    expect(html2State).not.toContain('sidebar.lampState.label')

    const htmlMixed3State = await renderSelection([makeItem('l1', 101), makeItem('l2', 102)])
    expect(htmlMixed3State).not.toContain('sidebar.lampState.label')
  })
})
