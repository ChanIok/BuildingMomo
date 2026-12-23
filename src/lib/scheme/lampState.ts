import type { AppItem } from '@/types/editor'

export const LOCAL_LIGHTING_TIERS = ['off', 'standard', 'high'] as const
export type LocalLightingTier = (typeof LOCAL_LIGHTING_TIERS)[number]

export function isLocalLightingTier(value: unknown): value is LocalLightingTier {
  return value === 'off' || value === 'standard' || value === 'high'
}

export const LAMP_STATE_OVERRIDE_MODES = ['saved', 'all-on', 'all-off'] as const
export type LampStateOverrideMode = (typeof LAMP_STATE_OVERRIDE_MODES)[number]

export function isLampStateOverrideMode(value: unknown): value is LampStateOverrideMode {
  return value === 'saved' || value === 'all-on' || value === 'all-off'
}

export interface FurnitureLampSpec {
  defaultState: number
  maxState: number // 1 (0=Off, 1=On) or 2 (0=Off, 1=On, 2=On+Anim)
  emissiveSlots?: number[]
  emissiveMeshes?: number[]
  emissiveOnly?: boolean
  emissivePos?: [number, number, number]
  lights?: unknown[]
}

export interface LampCapableFurnitureLayer {
  getLampSpec?(assetId: number): FurnitureLampSpec | null
  setInstanceState?(id: string, state: number | undefined): boolean
  setLampStateOverride?(mode: LampStateOverrideMode): void
  getLampStateOverride?(): LampStateOverrideMode
}

export interface LampSelectionEntry {
  readonly item: AppItem
  readonly spec: FurnitureLampSpec
  readonly effectiveState: number
}

export interface LampSelectionSummary {
  readonly lampCount: number
  readonly totalCount: number
  readonly maxState: number
  readonly currentState: number | 'mixed'
  readonly entries: readonly LampSelectionEntry[]
}

/**
 * Resolve persisted lamp state from item `extra`:
 * 1) finite `extra.state` -> `max(0, trunc(state))`
 * 2) else finite `extra.X6StateMachineID` -> `max(0, trunc(X6StateMachineID))`
 * 3) else `undefined` (renderer falls back to `lamp.defaultState`)
 */
export function resolveItemLampState(
  extra: Record<string, unknown> | undefined
): number | undefined {
  if (!extra) return undefined
  if (typeof extra.state === 'number' && Number.isFinite(extra.state)) {
    return Math.max(0, Math.trunc(extra.state))
  }
  if (typeof extra.X6StateMachineID === 'number' && Number.isFinite(extra.X6StateMachineID)) {
    return Math.max(0, Math.trunc(extra.X6StateMachineID))
  }
  return undefined
}

export function clampLampStateForSpec(state: number, spec: FurnitureLampSpec): number {
  const maxState = Math.max(0, Math.trunc(spec.maxState))
  if (!Number.isFinite(state)) return 0
  return Math.max(0, Math.min(maxState, Math.trunc(state)))
}

export function resolveEffectiveLampState(
  extra: Record<string, unknown> | undefined,
  spec: FurnitureLampSpec
): number {
  const raw = resolveItemLampState(extra) ?? spec.defaultState
  return clampLampStateForSpec(raw, spec)
}

export function buildLampExtraUpdate(
  extra: AppItem['extra'],
  targetState: number,
  spec: FurnitureLampSpec
): AppItem['extra'] {
  const clampedState = clampLampStateForSpec(targetState, spec)
  return {
    ...extra,
    state: clampedState,
    X6StateMachineID: clampedState > 0 ? 1 : 0,
  }
}

export function summarizeLampSelection(
  items: readonly AppItem[],
  getLampSpec: (assetId: number) => FurnitureLampSpec | null
): LampSelectionSummary | null {
  const entries: LampSelectionEntry[] = []
  let maxState = 0
  let currentState: number | 'mixed' | null = null

  for (const item of items) {
    const spec = getLampSpec(item.gameId)
    if (!spec) continue
    const effectiveState = resolveEffectiveLampState(item.extra, spec)
    entries.push({ item, spec, effectiveState })
    if (spec.maxState > maxState) maxState = spec.maxState
    if (currentState === null) {
      currentState = effectiveState
    } else if (currentState !== effectiveState) {
      currentState = 'mixed'
    }
  }

  if (entries.length === 0 || currentState === null) return null

  return {
    lampCount: entries.length,
    totalCount: items.length,
    maxState,
    currentState,
    entries,
  }
}
