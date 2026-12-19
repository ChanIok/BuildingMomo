import { markRaw, shallowRef } from 'vue'
import {
  BoxGeometry,
  Color,
  DynamicDrawUsage,
  Euler,
  InstancedMesh,
  Matrix4,
  Quaternion,
  Vector3,
} from 'three'
import { resolveCustomData } from '@nuan5-pro/render/furniture'
import type { FurnitureInstance } from '@nuan5-pro/render'
import type { AppItem } from '@/types/editor'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useLoadingStore } from '@/stores/loadingStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { readyFurnitureRender } from '@/composables/renderer/useFurnitureRender'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import { decodeColorMapToGroupMap } from '@/lib/scheme/colorMap'
import { resolvePositiveScaleAxis } from '@/lib/transform/matrixTransform'
import {
  applyScaleRenderCompensationToPositionInPlace,
  resolveDisplayGeometryInfo,
} from '@/lib/transform/scaleRenderCompensation'
import { resolveFurnitureSize } from '@/lib/geometry/slidePath'
import { invalidateScene } from '@/composables/viewport/useSceneInvalidate'
import { createBoxMaterial } from '@nuan5-pro/render'
import { nextInstancedPoolCapacity } from '@/lib/viewport/renderInstanceBudget'
import { diffRenderItems, selectRenderItems } from '@/composables/renderer/shared/renderItems'
import { retainInstances } from '@/composables/renderer/shared/retainInstances'

export const MODEL_FALLBACK_MESH_KEY = '-1'

export function useModelMode() {
  const editorStore = useEditorStore()
  const gameDataStore = useGameDataStore()
  const loadingStore = useLoadingStore()
  const settingsStore = useSettingsStore()
  const meshMap = shallowRef(new Map<string, InstancedMesh>())
  const indexToIdMap = shallowRef(new Map<number, string>())
  const idToIndexMap = shallowRef(new Map<string, number>())
  const meshToLocalIndexMap = shallowRef(new Map<InstancedMesh, Map<number, string>>())
  const internalIdToMeshInfo = shallowRef(
    new Map<string, { meshKey: string; localIndex: number }>()
  )
  const fallbackMesh = shallowRef<InstancedMesh | null>(null)
  const fallbackGeometry = new BoxGeometry(1, 1, 1).translate(0, 0, 0.5)
  const position = new Vector3()
  const scale = new Vector3()
  const rotation = new Euler()
  const quaternion = new Quaternion()
  let controller = new AbortController()
  let loadingSession: number | undefined
  let scheme: typeof editorStore.activeScheme = null
  let profile = ''
  let previous = new Map<string, AppItem>()
  let renderVersion = -1
  let renderScope: ReadonlySet<string> | null | undefined
  let renderWasCapped = false
  let structureChanged = true
  let projectionDirty = false
  let changedItems: AppItem[] = []
  const failedAssets = new Set<number>()

  function matrixFor(item: AppItem, model: boolean): Matrix4 {
    position.set(item.x, item.y, item.z)
    rotation.set(
      (-item.rotation.x * Math.PI) / 180,
      (-item.rotation.y * Math.PI) / 180,
      (item.rotation.z * Math.PI) / 180,
      'ZYX'
    )
    quaternion.setFromEuler(rotation)
    const size = resolveFurnitureSize(
      item.gameId,
      gameDataStore.getFurnitureSize(item.gameId) ?? [100, 100, 150]
    )
    const display = model
      ? resolveDisplayGeometryInfo(item, {
          currentMode: 'model',
          getFurnitureSize: () => size,
          getModelConfig: (id) => gameDataStore.getFurnitureModelConfig(id),
          getModelBoundingBox: (id) => furnitureRender.value?.getModelBounds(id) ?? null,
        })
      : { sizeX: size[0], sizeY: size[1] }
    applyScaleRenderCompensationToPositionInPlace(position, item, quaternion, display)
    scale.set(
      resolvePositiveScaleAxis(item.extra.Scale.Y),
      resolvePositiveScaleAxis(item.extra.Scale.X),
      resolvePositiveScaleAxis(item.extra.Scale.Z)
    )
    if (!model) scale.multiply(new Vector3(...size))
    return new Matrix4().compose(position, quaternion, scale)
  }

  function rebuildFallback(fallback: readonly AppItem[]) {
    const capacity = nextInstancedPoolCapacity(
      fallback.length,
      fallbackMesh.value?.instanceMatrix.count ?? 0
    )
    if (!fallbackMesh.value || capacity > fallbackMesh.value.instanceMatrix.count) {
      const old = fallbackMesh.value
      if (old) {
        old.dispose()
        ;(old.material as any).dispose()
      }
      const mesh = new InstancedMesh(
        fallbackGeometry,
        createBoxMaterial(0.9),
        Math.max(32, capacity)
      )
      mesh.instanceMatrix.setUsage(DynamicDrawUsage)
      mesh.matrixAutoUpdate = false
      mesh.visible = false
      fallbackMesh.value = markRaw(mesh)
    }
    fallbackMesh.value.count = fallback.length
    fallbackMesh.value.visible = fallback.length > 0
    fallback.forEach((item, index) => {
      fallbackMesh.value!.setMatrixAt(index, matrixFor(item, false))
      fallbackMesh.value!.setColorAt(index, new Color(1, 1, 1))
    })
    fallbackMesh.value.instanceMatrix.needsUpdate = true
    if (fallbackMesh.value.instanceColor) fallbackMesh.value.instanceColor.needsUpdate = true
    fallbackMesh.value.computeBoundingSphere()
  }

  function syncMappings(items: readonly AppItem[], fallback: readonly AppItem[]) {
    const layer = furnitureRender.value!
    meshMap.value = new Map([...layer.batches].map(([id, mesh]) => [String(id), markRaw(mesh)]))
    const local = new Map<InstancedMesh, Map<number, string>>()
    const info = new Map<string, { meshKey: string; localIndex: number }>()
    const ids = new Map<number, string>(),
      indexes = new Map<string, number>()
    fallback.forEach((item, index) => {
      info.set(item.internalId, { meshKey: MODEL_FALLBACK_MESH_KEY, localIndex: index })
    })
    for (const item of items) {
      const instance = layer.getInstance(item.internalId)
      const fallbackInfo = info.get(item.internalId)
      const mesh = instance?.mesh ?? (fallbackInfo ? fallbackMesh.value : null)
      const index = instance?.index ?? fallbackInfo?.localIndex
      if (!mesh || index === undefined) continue
      if (instance) info.set(item.internalId, { meshKey: String(item.gameId), localIndex: index })
      let map = local.get(mesh)
      if (!map) {
        map = new Map()
        local.set(mesh, map)
      }
      map.set(index, item.internalId)
      indexes.set(item.internalId, ids.size)
      ids.set(ids.size, item.internalId)
    }
    indexToIdMap.value = ids
    idToIndexMap.value = indexes
    meshToLocalIndexMap.value = local
    internalIdToMeshInfo.value = info
  }

  function syncChangedModels(changes: Map<string, AppItem | null>) {
    const layer = furnitureRender.value!
    const affected = new Set<number>()
    for (const [id, item] of changes) {
      const old = previous.get(id)
      if (old) affected.add(old.gameId)
      if (item) affected.add(item.gameId)
      const index = idToIndexMap.value.get(id)
      if (!item && index !== undefined) {
        const last = indexToIdMap.value.size - 1
        const moved = indexToIdMap.value.get(last)!
        if (index !== last) {
          indexToIdMap.value.set(index, moved)
          idToIndexMap.value.set(moved, index)
        }
        indexToIdMap.value.delete(last)
        idToIndexMap.value.delete(id)
        internalIdToMeshInfo.value.delete(id)
      } else if (item && index === undefined) {
        const next = indexToIdMap.value.size
        indexToIdMap.value.set(next, id)
        idToIndexMap.value.set(id, next)
      }
      if (item) previous.set(id, item)
      else previous.delete(id)
    }
    for (const id of affected) {
      const key = String(id)
      const old = meshMap.value.get(key)
      if (old) {
        meshToLocalIndexMap.value.delete(old)
      }
      const ids = layer.getBatchInstances(id)
      if (!ids.length) {
        meshMap.value.delete(key)
        continue
      }
      const mesh = markRaw(layer.getInstance(ids[0]!)!.mesh)
      const local = new Map<number, string>()
      ids.forEach((instanceId, index) => {
        local.set(index, instanceId)
        internalIdToMeshInfo.value.set(instanceId, { meshKey: key, localIndex: index })
      })
      meshMap.value.set(key, mesh)
      meshToLocalIndexMap.value.set(mesh, local)
    }
  }

  // Remove only obsolete instances before asynchronous preparation. Existing batches stay visible.
  function retainItems(items: readonly AppItem[]) {
    cancelPending()
    const layer = furnitureRender.value
    if (!layer || editorStore.activeScheme !== scheme) {
      hideInstances()
      return
    }
    const desired = new Set(items.map((item) => item.internalId))
    const removed: string[] = []
    for (const assetId of layer.batches.keys()) {
      for (const id of layer.getBatchInstances(assetId)) if (!desired.has(id)) removed.push(id)
    }
    projectionDirty = true
    const removesFallback = [...internalIdToMeshInfo.value].some(
      ([id, info]) =>
        info.meshKey === MODEL_FALLBACK_MESH_KEY && (!desired.has(id) || !!layer.getInstance(id))
    )
    // Pure expansion needs no matrix rewrite or remapping of the retained projection.
    if (!removed.length && !removesFallback) return
    layer.remove(removed)
    const fallbackIndices = new Map<number, string>()
    const desiredFallback = new Set<string>()
    for (const [id, info] of internalIdToMeshInfo.value) {
      if (info.meshKey !== MODEL_FALLBACK_MESH_KEY) continue
      fallbackIndices.set(info.localIndex, id)
      if (desired.has(id) && !layer.getInstance(id)) desiredFallback.add(id)
    }
    const fallback = fallbackMesh.value
      ? [...retainInstances(fallbackMesh.value, fallbackIndices, desiredFallback).values()].map(
          (id) => previous.get(id)!
        )
      : []
    if (fallbackMesh.value) fallbackMesh.value.visible = fallbackMesh.value.count > 0
    const retained = items.filter(
      (item) => layer.getInstance(item.internalId) || desiredFallback.has(item.internalId)
    )
    syncMappings(retained, fallback)
    const visible = new Set(retained.map((item) => item.internalId))
    previous = new Map([...previous].filter(([id]) => visible.has(id)))
    invalidateScene({ shadows: true })
  }

  async function rebuild(options?: {
    items?: readonly AppItem[]
    isStale?: () => boolean
  }): Promise<boolean> {
    const current = editorStore.activeScheme
    const scope = editorStore.renderItemIds ?? null
    const items = options?.items ?? selectRenderItems(current?.items.value ?? [], scope)
    const isCapped = scope === null && (current?.items.value.length ?? 0) > items.length
    const scopeOrCapChanged = scope !== renderScope || isCapped !== renderWasCapped

    if (current !== scheme) {
      hideInstances()
    } else if (scopeOrCapChanged) {
      retainItems(items)
    } else {
      cancelPending()
    }

    controller = new AbortController()
    const signal = controller.signal
    const version = editorStore.sceneVersion
    const selection = {
      model: settingsStore.settings.modelAssetProfile,
      material: settingsStore.settings.materialAssetProfile,
    }
    const key = `${selection.model}:${selection.material}:${gameDataStore.furnitureDBRevision}`
    const stale = () =>
      signal.aborted ||
      options?.isStale?.() ||
      editorStore.activeScheme !== current ||
      (editorStore.renderItemIds ?? null) !== scope ||
      editorStore.sceneVersion !== version

    let session = furnitureRender.value
      ? undefined
      : loadingStore.startLoading('model', 2, 'parallel')
    loadingSession = session
    try {
      const layer = await readyFurnitureRender()
      if (stale()) return false
      const resuming = !layer.root.visible
      const needsVisibilityDiff =
        projectionDirty || scope !== null || scope !== renderScope || isCapped || renderWasCapped
      const changes =
        current === scheme && key === profile && current
          ? needsVisibilityDiff
            ? diffRenderItems(previous, items)
            : editorStore.getRenderChanges(current.id, renderVersion)
          : null

      if (
        !resuming &&
        changes &&
        [...changes].every(
          ([id, item]) => item && previous.get(id)?.gameId === item.gameId && layer.getInstance(id)
        )
      ) {
        const matrices = []
        const dyes = []
        changedItems = []
        for (const [id, item] of changes) {
          if (!item) continue
          changedItems.push(item)
          matrices.push({ id, matrix: matrixFor(item, true) })
          dyes.push({
            id,
            values: resolveCustomData(
              layer.getConfig(item.gameId)!,
              decodeColorMapToGroupMap(item.extra.ColorMap)
            ),
          })
          previous.set(id, item)
        }
        layer.updateMatrices(matrices)
        layer.updateDyes(dyes)
        renderVersion = version
        renderScope = scope
        renderWasCapped = isCapped
        structureChanged = projectionDirty
        projectionDirty = false
        return true
      }
      // Structural model edits rebuild only the affected batches' slot maps. The
      // scene-wide snapshot path remains for imports, tier changes and fallbacks.
      if (
        !resuming &&
        changes &&
        [...changes].every(
          ([id, item]) =>
            (!previous.has(id) || !!layer.getInstance(id)) &&
            (!item || (!!layer.getConfig(item.gameId) && !failedAssets.has(item.gameId)))
        )
      ) {
        const items = [...changes.values()].filter((item): item is AppItem => !!item)
        try {
          const assetIds = [...new Set(items.map((item) => item.gameId))]
          if (projectionDirty && assetIds.length) {
            session = loadingStore.startLoading('model', assetIds.length * 2, 'parallel')
            loadingSession = session
          }
          let loaded = 0,
            prepared = 0
          await layer.load(assetIds, {
            signal,
            onProgress: ({ phase, completed }) => {
              if (stale() || session === undefined) return
              if (phase === 'loading') loaded = completed
              else if (phase === 'preparing') prepared = completed
              loadingStore.setPhase(
                loaded < assetIds.length ? 'network' : 'shaders',
                assetIds.length * 2,
                session
              )
              loadingStore.updateParallelProgress(loaded, prepared, 0, session)
            },
          })
          if (stale()) return false
          layer.remove([...changes].filter(([, item]) => !item).map(([id]) => id))
          await layer.upsert(
            items.map((item) => ({
              id: item.internalId,
              assetId: item.gameId,
              matrix: matrixFor(item, true),
              customData: resolveCustomData(
                layer.getConfig(item.gameId)!,
                decodeColorMapToGroupMap(item.extra.ColorMap)
              ),
            })),
            { signal }
          )
          if (stale()) return false
          syncChangedModels(changes)
          renderVersion = version
          renderScope = scope
          renderWasCapped = isCapped
          structureChanged = true
          projectionDirty = false
          if (session !== undefined) loadingStore.finishLoading(session)
          invalidateScene()
          return true
        } catch (error) {
          if (stale()) return false
          console.warn('[ModelMode] Incremental asset load failed; rebuilding with fallback', error)
        }
      }
      structureChanged = true
      let models = items.filter((item) => layer.getConfig(item.gameId))
      const fallback = items.filter((item) => !layer.getConfig(item.gameId))
      // A cancelled build may have changed layer slots without publishing its snapshot.
      const changed = models.filter(
        (item) => previous.get(item.internalId) !== item || !layer.getInstance(item.internalId)
      )
      const tierChange = current === scheme && key !== profile
      const replace = current !== scheme
      const assetIds = [...new Set((replace ? models : changed).map((item) => item.gameId))]
      const totalAssets = tierChange
        ? new Set(models.map((item) => item.gameId)).size
        : assetIds.length
      session = loadingStore.startLoading('model', totalAssets * 2, 'parallel')
      loadingSession = session
      let preloaded = false
      let loadedAssets = 0
      let preparedAssets = 0
      let progressTotal = totalAssets
      const reportProgress = () => {
        if (stale() || session === undefined || progressTotal <= 0) return
        const loading = loadedAssets < progressTotal
        loadingStore.setPhase(loading ? 'network' : 'shaders', progressTotal * 2, session)
        loadingStore.updateParallelProgress(
          loadedAssets,
          preparedAssets,
          failedAssets.size,
          session
        )
      }
      const task = {
        signal,
        onProgress: (progress: { phase: string; completed: number; total: number }) => {
          // Resource/preparation counts are assets; ready counts are instances.
          if (stale() || session === undefined || progress.total <= 0 || progress.phase === 'ready')
            return
          // Preloads already prepared the retained batches; assembly only rechecks them.
          if (preloaded) return
          progressTotal = progress.total
          if (progress.phase === 'loading') loadedAssets = progress.completed
          else preparedAssets = progress.completed
          reportProgress()
        },
      }
      const collectLayerInstanceIds = () => {
        const ids: string[] = []
        for (const assetId of layer.batches.keys()) {
          const batch = layer.getBatchInstances(assetId)
          // Remove from the tail to avoid copying slots in a discarded batch.
          for (let i = batch.length - 1; i >= 0; i--) ids.push(batch[i]!)
        }
        return ids
      }

      // The old scheme is hidden. Remove its instances without discarding
      // same-tier assets/programs, so preloading and replacement share one store.
      if (replace) {
        const ids = collectLayerInstanceIds()
        if (ids.length) layer.remove(ids)
      }
      if (stale()) return false
      let tierFallback = false
      if (key !== profile) {
        try {
          await layer.setTiers(selection, task)
        } catch (error) {
          if (stale()) return false
          // A single missing asset in the target tier fails setTiers() atomically.
          // Clear live instances, switch the empty layer tier, and retry per-asset with fallback.
          console.warn('[ModelMode] Tier switch failed; retrying per-asset with fallback', error)
          const ids = collectLayerInstanceIds()
          if (ids.length) layer.remove(ids)
          await layer.setTiers(selection, { signal })
          if (stale()) return false
          tierFallback = true
        }
      }
      const fullReplace = replace || tierFallback
      if (fullReplace) {
        failedAssets.clear()
      }
      const loadAssetIds = tierFallback ? [...new Set(models.map((item) => item.gameId))] : assetIds
      if (loadAssetIds.length) {
        progressTotal = loadAssetIds.length
        loadedAssets = 0
        preparedAssets = 0
        loadingStore.setPhase('network', progressTotal * 2, session)
      }
      await Promise.all(
        loadAssetIds.map(async (id) => {
          let loaded = false
          let prepared = false
          try {
            await layer.load([id], {
              signal,
              onProgress: ({ phase }) => {
                if (phase === 'loading') {
                  loaded = true
                  loadedAssets++
                } else if (phase === 'preparing') {
                  prepared = true
                  preparedAssets++
                }
                reportProgress()
              },
            })
            failedAssets.delete(id)
          } catch (error) {
            if (stale()) return
            failedAssets.add(id)
            console.warn(`[ModelMode] Asset ${id} failed; using fallback`, error)
          } finally {
            if (!loaded) loadedAssets++
            if (!prepared) preparedAssets++
            reportProgress()
          }
        })
      )
      if (stale()) return false
      if (loadAssetIds.length && session !== undefined) {
        preloaded = true
      }
      fallback.push(...models.filter((item) => failedAssets.has(item.gameId)))
      models = models.filter((item) => !failedAssets.has(item.gameId))
      const renderItems = (
        fullReplace ? models : changed.filter((item) => !failedAssets.has(item.gameId))
      ).map((item): FurnitureInstance => ({
        id: item.internalId,
        assetId: item.gameId,
        matrix: matrixFor(item, true),
        customData: resolveCustomData(
          layer.getConfig(item.gameId)!,
          decodeColorMapToGroupMap(item.extra.ColorMap)
        ),
      }))
      if (fullReplace) {
        await layer.replaceAll(renderItems, task)
      } else {
        const ids = new Set(models.map((item) => item.internalId))
        const removed: string[] = []
        for (const assetId of layer.batches.keys()) {
          for (const id of layer.getBatchInstances(assetId)) {
            if (!ids.has(id)) {
              removed.push(id)
            }
          }
        }
        layer.remove(removed)
        if (renderItems.length) {
          await layer.upsert(renderItems, task)
        }
      }
      if (tierChange && !tierFallback)
        layer.updateMatrices(
          models.map((item) => ({ id: item.internalId, matrix: matrixFor(item, true) }))
        )
      if (stale()) return false
      previous = new Map(items.map((item) => [item.internalId, item]))
      scheme = current
      profile = key
      renderVersion = version
      renderScope = scope
      renderWasCapped = isCapped
      rebuildFallback(fallback)
      syncMappings(items, fallback)
      projectionDirty = false
      setVisible(true)
      if (session !== undefined) loadingStore.finishLoading(session)
      invalidateScene()
      return true
    } catch (error) {
      if (stale()) return false
      if (session === undefined) {
        session = loadingStore.startLoading('model', 2, 'parallel')
        loadingSession = session
      }
      loadingStore.failLoading(error, session)
      throw error
    } finally {
      if (stale() && session !== undefined) loadingStore.cancelLoading(session)
    }
  }

  function cancelPending() {
    controller.abort()
    if (loadingSession !== undefined) loadingStore.cancelLoading(loadingSession)
    loadingSession = undefined
  }

  function clearScene() {
    previous.clear()
    projectionDirty = false
    renderScope = undefined
    renderWasCapped = false
    scheme = null
    hideInstances()
  }

  // Hide a render projection without discarding its asset cache or committed snapshot.
  function hideInstances() {
    cancelPending()
    setVisible(false)
    if (fallbackMesh.value) {
      fallbackMesh.value.count = 0
      fallbackMesh.value.visible = false
    }
    meshMap.value = new Map()
    indexToIdMap.value = new Map()
    idToIndexMap.value = new Map()
    meshToLocalIndexMap.value = new Map()
    internalIdToMeshInfo.value = new Map()
  }

  function setVisible(visible: boolean) {
    const root = furnitureRender.value?.root
    if (!root || root.visible === visible) return
    root.visible = visible
    invalidateScene({ shadows: true })
  }

  return {
    isProjectionCurrent() {
      return (
        scheme === editorStore.activeScheme &&
        renderVersion === editorStore.sceneVersion &&
        profile ===
          `${settingsStore.settings.modelAssetProfile}:${settingsStore.settings.materialAssetProfile}:${gameDataStore.furnitureDBRevision}` &&
        renderScope === (editorStore.renderItemIds ?? null) &&
        !projectionDirty
      )
    },
    meshMap,
    indexToIdMap,
    idToIndexMap,
    meshToLocalIndexMap,
    internalIdToMeshInfo,
    fallbackMesh,
    get structureChanged() {
      return structureChanged
    },
    get changedItems() {
      return changedItems
    },
    rebuild,
    retainItems,
    clearScene,
    hideInstances,
    cancelPending,
    setVisible,
    updateMatrices(values: Map<string, Matrix4>) {
      const inverse = furnitureRender.value?.root.matrixWorld.clone().invert()
      if (!inverse) return
      furnitureRender.value?.updateMatrices(
        [...values].map(([id, matrix]) => ({ id, matrix: inverse.clone().multiply(matrix) }))
      )
    },
    dispose() {
      clearScene()
      fallbackMesh.value?.dispose()
      if (fallbackMesh.value) (fallbackMesh.value.material as any).dispose()
      fallbackGeometry.dispose()
      fallbackMesh.value = null
    },
  }
}
