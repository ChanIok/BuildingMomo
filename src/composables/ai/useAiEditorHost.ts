import { getCurrentScope, nextTick, onScopeDispose } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import { useEditorOrganization } from '@/composables/editor/useEditorOrganization'
import {
  sceneEditPostcondition,
  useEditorSceneEdit,
  verifySceneEdit,
} from '@/composables/editor/useEditorSceneEdit'
import { createAnalysisSnapshot } from '@/lib/sceneAnalysis/snapshot'
import { createAnalysisRenderSnapshot } from '@/lib/sceneAnalysis/renderSnapshot'
import { getAnalysisBounds } from '@/lib/sceneAnalysis/geometry'
import { renderAnalysisAtlas, renderCatalogAtlasEntries } from '@/lib/sceneAnalysis/catalogAtlas'
import { composeBoard } from '@/lib/sceneAnalysis/board'
import {
  organizationPostcondition,
  verifyOrganization,
} from '@/lib/sceneAnalysis/organizationState'
import {
  BUILD_Z_RANGE,
  MAX_GROUP_SIZE,
  isPointInPolygon2D,
  isWorldBuildFilePath,
  validateSchemeItems,
} from '@/lib/scheme/schemeValidation'
import { analyzeHomeLoad, type HomeLoadItemInput } from '@/lib/scheme/homeLoad'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import { dataScaleToVisualScale } from '@/lib/transform/selectionScaleTransform'
import {
  AiError,
  assertNotAborted,
  type BuildAreaInfo,
  type BuildAreaPolygon,
  type CatalogCategory,
  type CatalogEntry,
  type EditorHost,
  type SchemeSummary,
  type SchemeValidationReport,
} from '@/lib/ai/types'
import type { AnalysisCaptureProvider, AnalysisImageOutput } from '@/lib/sceneAnalysis/images'
import type { HomeScheme } from '@/types/editor'
import type { FurnitureColorConfig } from '@/types/furniture'

function summarizeColorConfig(
  config: FurnitureColorConfig | undefined
): Record<string, number[]> | null {
  if (!config) return null
  const result: Record<string, number[]> = {}
  const areas = Object.entries(config)
    .map(([key, variants]) => [Number(key), variants] as const)
    .filter(([area]) => Number.isSafeInteger(area) && area >= 0)
    .sort((a, b) => a[0] - b[0])
  for (const [area, variants] of areas) {
    const indices = Object.keys(variants ?? {})
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0)
      .sort((a, b) => a - b)
    if (indices.length) result[String(area)] = indices
  }
  return Object.keys(result).length ? result : null
}

function formatSizeSubtitle(
  size: readonly [number, number, number] | null | undefined
): string | null {
  if (!size) return null
  return size.map((v) => Math.round(v)).join('×')
}

/** Captures explicit targets per operation; never owns a conversation-wide selection. */
export function useAiEditorHost(
  options: { getCaptureProvider?: () => AnalysisCaptureProvider | null } = {}
) {
  const editor = useEditorStore(),
    game = useGameDataStore(),
    settings = useSettingsStore(),
    tabStore = useTabStore()
  const organization = useEditorOrganization()
  const sceneEdit = useEditorSceneEdit({
    isReady: () => game.isInitialized,
    getFurniture: game.getFurniture,
    getScaleRange: game.getFurnitureScaleRange,
    isLimitDetectionEnabled: () => settings.settings.enableLimitDetection,
  })
  const provider = options.getCaptureProvider ?? (() => null)
  const epoch = crypto.randomUUID()
  let revisions = new WeakMap<HomeScheme, { tokens: unknown[]; revision: number }>()
  let nextRevision = 0
  let disposed = false
  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      revisions = new WeakMap()
    })
  }
  function getScheme(id: string) {
    if (disposed) throw new AiError('cancelled')
    const scheme = editor.getSchemeById(id)
    if (!scheme) throw new AiError('scope', `Scheme is not loaded: ${id}`)
    return scheme
  }
  function summarizeScheme(scheme: ReturnType<typeof getScheme>): SchemeSummary {
    return {
      id: scheme.id,
      name: scheme.name.value,
      active: editor.activeSchemeId === scheme.id,
      source: scheme.source.value,
      itemCount: scheme.items.value.length,
    }
  }
  const geometry = () => ({
    getFurnitureSize: game.getFurnitureSize,
    getModelConfig: game.getFurnitureModelConfig,
    getModelBoundingBox: (id: number) =>
      furnitureRender.value?.getModelBounds(id) ?? provider()?.getModelBounds?.(id) ?? null,
  })
  function revision(id: string) {
    const s = getScheme(id)
    const tokens = [
      s,
      s.items.value,
      s.collectionTree.value,
      s.groupOrigins.value,
      s.hiddenGroupIds.value,
      s.lockedGroupIds.value,
      s.hiddenCollectionIds.value,
      s.lockedCollectionIds.value,
      game.furnitureDBRevision,
    ]
    const previous = revisions.get(s)
    const changed = !previous || tokens.some((v, i) => previous.tokens[i] !== v)
    const next = changed ? { tokens, revision: ++nextRevision } : previous!
    revisions.set(s, next)
    return `${epoch}:${id}:${next.revision}`
  }
  const host: EditorHost = {
    context: () => ({
      schemeId: editor.activeScheme?.id ?? null,
      title: editor.activeScheme?.name.value,
    }),
    schemes: () => editor.schemes.map(summarizeScheme),
    async createScheme(name?: string, createOptions?: { activate?: boolean }) {
      if (disposed) throw new AiError('cancelled')
      const trimmed = name?.trim()
      const id = editor.createScheme(trimmed || undefined, createOptions)
      await nextTick()
      if (disposed) throw new AiError('cancelled')
      return summarizeScheme(getScheme(id))
    },
    async switchScheme(id: string) {
      const scheme = getScheme(id)
      tabStore.openSchemeTab(scheme.id, scheme.name.value)
      await nextTick()
      if (disposed) throw new AiError('cancelled')
      return summarizeScheme(getScheme(id))
    },
    revision,
    selection: (id) => [...getScheme(id).selectedItemIds.value],
    structure(id) {
      const scheme = getScheme(id)
      const tree = scheme.collectionTree.value
      const instanceById = new Map(
        scheme.items.value.map((item) => [item.internalId, item.instanceId])
      )
      return {
        groups: tree.groups.map((g) => {
          const originId = scheme.groupOrigins.value.get(g.groupId)
          return {
            ...g,
            originInstanceId: originId ? (instanceById.get(originId) ?? null) : null,
          }
        }),
        collections: tree.nodes.map((c) => ({ ...c })),
      }
    },
    snapshot(id, members) {
      const scheme = getScheme(id)
      const editable = editor.getEditableItemIds(scheme)
      members ??= [...editable]
      if (members.some((id) => !editable.has(id)))
        throw new AiError('scope', 'Members must exist and be visible and unlocked')
      if (!members.length)
        return {
          version: 1,
          id: revision(id),
          schemeId: id,
          coordinateSystem: {
            position: 'world-z-up',
            lengthUnit: 'cm',
            rotation: 'visual-degrees',
            scale: 'visual-axes',
          },
          items: [],
          furniture: [],
          groups: [],
          collections: [],
        }
      return createAnalysisSnapshot({
        id: revision(id),
        schemeId: scheme.id,
        items: scheme.items.value,
        itemIds: members,
        collectionTree: scheme.collectionTree.value,
        groupOrigins: scheme.groupOrigins.value,
        getFurniture(gameId) {
          const item = game.getFurniture(gameId)
          if (!item) return null
          const category = game.furnitureCategories[item.categoryId]
          return {
            gameId,
            nameZh: item.name_cn,
            nameEn: item.name_en,
            sizeCm: item.size,
            iconUrl: game.getIconUrl(gameId) || null,
            load: item.load ?? 0,
            localLoad: item.localLoad ?? 0,
            category: category
              ? {
                  id: category.id,
                  nameZh: category.name_cn,
                  nameEn: category.name_en,
                  parentId: category.parentId,
                }
              : null,
          }
        },
        getBounds: (item) => getAnalysisBounds(item, geometry()),
      })
    },
    categories(): CatalogCategory[] {
      const counts = new Map<number, number>()
      const categories = game.furnitureCategories
      for (const item of Object.values(game.furnitureData)) {
        let cursor: number | null | undefined = item.categoryId
        const visited = new Set<number>()
        while (cursor !== null && cursor !== undefined && !visited.has(cursor)) {
          visited.add(cursor)
          counts.set(cursor, (counts.get(cursor) ?? 0) + 1)
          cursor = categories[cursor]?.parentId ?? null
        }
      }
      return Object.values(categories)
        .map((category) => ({
          id: category.id,
          nameZh: category.name_cn ?? null,
          nameEn: category.name_en ?? null,
          parentId: category.parentId ?? null,
          itemCount: counts.get(category.id) ?? 0,
        }))
        .sort((a, b) => a.id - b.id)
    },
    catalog(): CatalogEntry[] {
      return Object.entries(game.furnitureData).map(([key, item]) => {
        const gameId = Number(key)
        const category = game.furnitureCategories[item.categoryId]
        return {
          gameId,
          nameZh: item.name_cn ?? null,
          nameEn: item.name_en ?? null,
          categoryId: Number.isSafeInteger(item.categoryId) ? item.categoryId : null,
          categoryZh: category?.name_cn ?? null,
          categoryEn: category?.name_en ?? null,
          iconUrl: game.getIconUrl(gameId) || null,
          sizeCm: item.size ?? null,
          scaleRange: game.getFurnitureScaleRange(gameId) ?? item.scaleRange ?? null,
          rotationAllowed: item.rotationAllowed,
          colors: summarizeColorConfig(item.colors),
          load: item.load ?? 0,
          localLoad: item.localLoad ?? 0,
          combination: Boolean(item.combination?.length),
          combinationColorPresets: item.combinationColorPresets?.length
            ? item.combinationColorPresets.map((preset) => preset.id)
            : null,
        }
      })
    },
    buildArea(): BuildAreaInfo {
      const raw = game.buildableAreas
      const polygons: BuildAreaPolygon[] = []
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      if (raw) {
        for (const [id, polygon] of Object.entries(raw)) {
          const points: { x: number; y: number }[] = []
          let pMinX = Infinity
          let pMinY = Infinity
          let pMaxX = -Infinity
          let pMaxY = -Infinity
          for (const vertex of polygon) {
            if (!vertex || vertex.length < 2) continue
            const world = matrixTransform.dataPositionToWorld({
              x: vertex[0]!,
              y: vertex[1]!,
              z: 0,
            })
            points.push({ x: world.x, y: world.y })
            pMinX = Math.min(pMinX, world.x)
            pMinY = Math.min(pMinY, world.y)
            pMaxX = Math.max(pMaxX, world.x)
            pMaxY = Math.max(pMaxY, world.y)
          }
          if (!points.length) continue
          polygons.push({
            id,
            bounds: { min: { x: pMinX, y: pMinY }, max: { x: pMaxX, y: pMaxY } },
            points,
          })
          minX = Math.min(minX, pMinX)
          minY = Math.min(minY, pMinY)
          maxX = Math.max(maxX, pMaxX)
          maxY = Math.max(maxY, pMaxY)
        }
      }
      return {
        loaded: Boolean(raw),
        coordinateSystem: 'world-z-up',
        zRange: { ...BUILD_Z_RANGE },
        maxGroupSize: MAX_GROUP_SIZE,
        bounds: polygons.length
          ? {
              min: { x: minX, y: minY, z: BUILD_Z_RANGE.min },
              max: { x: maxX, y: maxY, z: BUILD_Z_RANGE.max },
            }
          : null,
        polygons,
      }
    },
    validate(id, options): SchemeValidationReport {
      const scheme = getScheme(id)
      const items = scheme.items.value
      const byId = new Map(items.map((item) => [item.internalId, item]))
      const constraints = game.getFurnitureConstraintsMap()
      const buildableAreas = game.buildableAreas
      const coordinateChecksSkipped = isWorldBuildFilePath(scheme.filePath.value)
      const limitDetectionEnabled = settings.settings.enableLimitDetection
      const checkRotation = options?.checkRotation ?? limitDetectionEnabled
      const checkGroupSize = options?.checkGroupSize ?? limitDetectionEnabled
      const result = validateSchemeItems(
        items,
        { enableDuplicateDetection: true, enableLimitDetection: true },
        {
          buildableAreas,
          furnitureConstraints: constraints,
          schemeFilePath: scheme.filePath.value,
          checkRotation,
          checkGroupSize,
        }
      )
      const polygons = buildableAreas ? Object.values(buildableAreas) : []
      const groupCounts = new Map<number, number>()
      for (const item of items) {
        if (item.groupId > 0)
          groupCounts.set(item.groupId, (groupCounts.get(item.groupId) ?? 0) + 1)
      }
      const outOfBounds = result.limitIssues.outOfBoundsItemIds
        .map((internalId) => byId.get(internalId))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .map((item) => {
          const zBad = item.z < BUILD_Z_RANGE.min || item.z > BUILD_Z_RANGE.max
          const xyBad =
            polygons.length > 0 &&
            !polygons.some((polygon) => isPointInPolygon2D({ x: item.x, y: item.y }, polygon))
          const reason: 'xy' | 'z' | 'xy+z' = zBad && xyBad ? 'xy+z' : zBad ? 'z' : 'xy'
          return { instanceId: item.instanceId, gameId: item.gameId, reason }
        })
      const oversizedGroups = result.limitIssues.oversizedGroups.map((groupId) => ({
        groupId,
        count: groupCounts.get(groupId) ?? 0,
        max: MAX_GROUP_SIZE,
      }))
      const invalidScale = result.limitIssues.invalidScaleItemIds
        .map((internalId) => byId.get(internalId))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .map((item) => ({
          instanceId: item.instanceId,
          gameId: item.gameId,
          scale: dataScaleToVisualScale(item.extra.Scale),
          allowed: (game.getFurnitureScaleRange(item.gameId) ?? [1, 1]) as [number, number],
        }))
      const invalidRotation = result.limitIssues.invalidRotationItemIds
        .map((internalId) => byId.get(internalId))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .map((item) => ({
          instanceId: item.instanceId,
          gameId: item.gameId,
          rotation: matrixTransform.dataRotationToVisual(item.rotation),
          allowed: game.getFurniture(item.gameId)?.rotationAllowed ?? { x: true, y: true, z: true },
        }))
      const invalidColor = result.limitIssues.invalidColorItemIds
        .map((internalId) => byId.get(internalId))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .map((item) => ({ instanceId: item.instanceId, gameId: item.gameId }))
      const conflictingColor = result.limitIssues.conflictingColorItemIds
        .map((internalId) => byId.get(internalId))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .map((item) => ({ instanceId: item.instanceId, gameId: item.gameId }))
      const duplicates = result.duplicateGroups.map((group) =>
        group
          .map((internalId) => byId.get(internalId)?.instanceId)
          .filter((instanceId): instanceId is number => instanceId !== undefined)
      )
      const ok =
        !outOfBounds.length &&
        !oversizedGroups.length &&
        !invalidScale.length &&
        !invalidRotation.length &&
        !invalidColor.length &&
        !conflictingColor.length &&
        !duplicates.length
      return {
        ok,
        limitDetectionEnabled,
        checks: {
          rotation: checkRotation,
          groupSize: checkGroupSize,
        },
        buildAreaLoaded: Boolean(buildableAreas),
        coordinateChecksSkipped,
        totalItems: items.length,
        outOfBounds,
        oversizedGroups,
        invalidScale,
        invalidRotation,
        invalidColor,
        conflictingColor,
        duplicates,
      }
    },
    load(options = {}, language = 'zh') {
      const getMeta = (gameId: number) => {
        const item = game.getFurniture(gameId)
        if (!item) return null
        return {
          name:
            (language === 'en' ? item.name_en || item.name_cn : item.name_cn || item.name_en) ||
            null,
          load: item.load ?? 0,
          localLoad: item.localLoad ?? 0,
        }
      }

      if (options.items !== undefined) {
        const inferredScheme =
          options.schemeId !== undefined
            ? getScheme(options.schemeId)
            : (editor.activeScheme ?? null)
        const mode =
          options.mode ??
          (inferredScheme && isWorldBuildFilePath(inferredScheme.filePath.value)
            ? 'world'
            : 'island')

        const entries: HomeLoadItemInput[] = []
        for (const candidate of options.items) {
          const count = candidate.count ?? 1
          if (count <= 0) continue

          const dataPos = candidate.position
            ? matrixTransform.worldPositionToData(candidate.position)
            : null
          const info = game.getFurniture(candidate.gameId)

          if (info?.combination?.length) {
            for (const member of info.combination) {
              entries.push({
                gameId: member.itemId,
                count,
                dataPosition: dataPos
                  ? {
                      x: dataPos.x + member.position[0],
                      y: dataPos.y + member.position[1],
                      z: dataPos.z + member.position[2],
                    }
                  : null,
              })
            }
          } else {
            entries.push({
              gameId: candidate.gameId,
              count,
              dataPosition: dataPos,
            })
          }
        }

        return analyzeHomeLoad(entries, getMeta, {
          mode,
          scope: 'items',
          maxTotalLoad: options.maxTotalLoad,
          topCells: options.topCells,
          topSpecies: options.topSpecies,
        })
      }

      const schemeId = options.schemeId ?? editor.activeScheme?.id
      if (!schemeId) throw new AiError('scope', 'No target scheme; pass schemeId or items')

      const scheme = getScheme(schemeId)
      const mode =
        options.mode ?? (isWorldBuildFilePath(scheme.filePath.value) ? 'world' : 'island')
      const editable = editor.getEditableItemIds(scheme)
      let hiddenOrLockedFurniture = 0

      const entries: HomeLoadItemInput[] = scheme.items.value.map((item) => {
        if (!editable.has(item.internalId)) hiddenOrLockedFurniture++
        return {
          gameId: item.gameId,
          dataPosition: { x: item.x, y: item.y, z: item.z },
        }
      })

      return analyzeHomeLoad(entries, getMeta, {
        mode,
        scope: 'scheme',
        maxTotalLoad: options.maxTotalLoad,
        hiddenOrLockedFurniture,
        topCells: options.topCells,
        topSpecies: options.topSpecies,
      })
    },
    camera() {
      if (disposed) return null
      return provider()?.getCamera?.() ?? null
    },
    async render(id, panels, signal, layout) {
      const hasViewportPanel = panels.some((panel) => panel.kind === 'viewport')
      const hasScenePanel = panels.some((panel) => panel.kind === 'scene')
      const needsCapture = hasScenePanel || hasViewportPanel

      const viewportScheme = hasViewportPanel ? editor.activeScheme : null
      if (hasViewportPanel && !viewportScheme)
        throw new AiError(
          'image',
          'Open a scheme in the model viewport before capturing the current view.'
        )

      const panelSchemes = new Map<number, HomeScheme>()
      const trackedSchemes = new Map<string, HomeScheme>()
      if (viewportScheme) trackedSchemes.set(viewportScheme.id, viewportScheme)

      panels.forEach((panel, index) => {
        if (panel.kind === 'viewport' || (panel.kind === 'atlas' && panel.gameIds)) return
        const targetId = panel.schemeId ?? id
        if (!targetId) {
          throw new AiError('scope', 'Scene or item panels require a loaded scheme')
        }
        const scheme = getScheme(targetId)
        panelSchemes.set(index, scheme)
        trackedSchemes.set(scheme.id, scheme)
      })

      const editableByScheme = new Map<string, Set<string>>()
      const getEditable = (scheme: HomeScheme) => {
        let set = editableByScheme.get(scheme.id)
        if (!set) {
          set = editor.getEditableItemIds(scheme)
          editableByScheme.set(scheme.id, set)
        }
        return set
      }

      const resolvedMembersByPanel = new Map<number, string[]>()
      panels.forEach((panel, index) => {
        const scheme = panelSchemes.get(index)
        if (!scheme) return
        const editable = getEditable(scheme)
        if (panel.members !== undefined) {
          if (panel.members.some((memberId) => !editable.has(memberId)))
            throw new AiError('scope', 'Members must exist and be visible and unlocked')
          resolvedMembersByPanel.set(index, panel.members)
        } else {
          const allEditable = [...editable]
          if (!allEditable.length)
            throw new AiError('scope', 'Scheme has no visible editable items to render')
          if (panel.focus?.some((focusId) => !editable.has(focusId)))
            throw new AiError('scope', 'Focus members must exist and be visible and unlocked')
          resolvedMembersByPanel.set(index, allEditable)
        }
      })

      const versions = new Map<string, string>()
      for (const schemeId of trackedSchemes.keys()) {
        versions.set(schemeId, revision(schemeId))
      }
      const dbRevision = game.furnitureDBRevision
      const capture = needsCapture ? provider() : null
      if (hasScenePanel && !capture)
        throw new AiError('image', 'Load the model viewport before rendering')
      if (hasViewportPanel && !capture?.captureViewport)
        throw new AiError('image', 'Load the model viewport before capturing the current view')

      const policy = () =>
        JSON.stringify([
          settings.settings.threeDisplayMode,
          settings.settings.modelAssetProfile,
          settings.settings.materialAssetProfile,
          settings.settings.renderQuality,
          settings.settings.lightingMode,
          settings.settings.todMinute,
          settings.settings.shadowsEnabled,
        ])
      const renderPolicy = hasViewportPanel ? policy() : null

      const assertDataCurrent = () => {
        assertNotAborted(signal)
        if (disposed) throw new AiError('cancelled')
        if (hasViewportPanel && editor.activeScheme !== viewportScheme) {
          throw new AiError('stale')
        }
        for (const [schemeId, expectedVersion] of versions) {
          if (revision(schemeId) !== expectedVersion) throw new AiError('stale')
        }
        if (trackedSchemes.size === 0 && game.furnitureDBRevision !== dbRevision) {
          throw new AiError('stale')
        }
        if (needsCapture && capture !== provider()) throw new AiError('stale')
        if (hasViewportPanel && renderPolicy !== policy()) throw new AiError('stale')
      }

      if (needsCapture && capture?.waitUntilReady) {
        await capture.waitUntilReady(hasScenePanel ? 'scene' : 'viewport', signal)
        assertDataCurrent()
      }

      // 预加载后台方案中尚未缓存的家具模型，确保后续快照能拿到真实 model-aabb 而不是退化缺失。
      if (hasScenePanel && capture?.ensureModelBounds) {
        const missingByScheme = new Map<string, Set<number>>()
        const geom = geometry()
        panels.forEach((panel, index) => {
          if (panel.kind !== 'scene') return
          const scheme = panelSchemes.get(index)
          const members = resolvedMembersByPanel.get(index)
          if (!scheme || !members?.length) return
          const memberSet = new Set(members)
          for (const item of scheme.items.value) {
            if (!memberSet.has(item.internalId) || item.gameId === SLIDE_PATH_GAME_ID) continue
            if (geom.getModelBoundingBox(item.gameId)) continue
            let set = missingByScheme.get(scheme.id)
            if (!set) {
              set = new Set<number>()
              missingByScheme.set(scheme.id, set)
            }
            set.add(item.gameId)
          }
        })

        for (const [schemeId, missingAssets] of missingByScheme) {
          if (missingAssets.size === 0) continue
          await capture.ensureModelBounds([...missingAssets], signal, schemeId)
          assertDataCurrent()
        }
      }

      const captureWithOffscreen = capture as
        (AnalysisCaptureProvider & { offscreenRevision?: () => number }) | null
      const viewportCaptureRevision = hasViewportPanel
        ? captureWithOffscreen?.revision?.()
        : undefined
      const sceneCaptureRevision = hasScenePanel
        ? (captureWithOffscreen?.offscreenRevision ?? captureWithOffscreen?.revision)?.()
        : undefined
      const task = {
        signal,
        assertCurrent: () => {
          assertDataCurrent()
          if (hasViewportPanel && viewportCaptureRevision !== captureWithOffscreen?.revision?.()) {
            throw new AiError('stale')
          }
          if (
            hasScenePanel &&
            sceneCaptureRevision !==
              (captureWithOffscreen?.offscreenRevision ?? captureWithOffscreen?.revision)?.()
          ) {
            throw new AiError('stale')
          }
        },
      }

      // Preflight every member set before the first image. Repeated views share
      // one immutable data/render snapshot for this batch, never a global cache.
      const batches = new Map<
        string,
        {
          scheme: HomeScheme
          members: readonly string[]
          snapshot: ReturnType<EditorHost['snapshot']>
          descriptor?: ReturnType<typeof createAnalysisRenderSnapshot>
        }
      >()
      const visibleItemsByScheme = new Map<string, ReturnType<typeof editor.getVisibleItems>>()
      const getVisibleItems = (scheme: HomeScheme) => {
        let list = visibleItemsByScheme.get(scheme.id)
        if (!list) {
          list = editor.getVisibleItems(scheme)
          visibleItemsByScheme.set(scheme.id, list)
        }
        return list
      }

      const prepared = panels.map((panel, index) => {
        if (panel.kind === 'viewport') return { panel }
        if (panel.kind === 'atlas' && panel.gameIds) {
          const entries = panel.gameIds.map((gameId, entryIndex) => {
            const info = game.getFurniture(gameId)
            return {
              label: `C${entryIndex + 1}`,
              gameId,
              nameZh: info?.name_cn ?? null,
              nameEn: info?.name_en ?? null,
              iconUrl: game.getIconUrl(gameId) || null,
              subtitle: formatSizeSubtitle(info?.size),
            }
          })
          return { panel, entries }
        }
        const scheme = panelSchemes.get(index)!
        const members = resolvedMembersByPanel.get(index) ?? []
        const key = `${scheme.id}:${JSON.stringify(members)}`
        let batch = batches.get(key)
        if (!batch) {
          batch = { scheme, members, snapshot: host.snapshot(scheme.id, members) }
          batches.set(key, batch)
        }
        return { panel, batch }
      })

      const outputs: { label: string; output: AnalysisImageOutput }[] = []
      for (const item of prepared) {
        const { panel } = item
        task.assertCurrent()
        let output: AnalysisImageOutput
        if (panel.kind === 'viewport') {
          const captured = await capture!.captureViewport!(task)
          output = {
            ...captured,
            details: {
              ...captured.details,
              schemeId: viewportScheme!.id,
              revision: versions.get(viewportScheme!.id),
            },
          }
        } else if (panel.kind === 'atlas' && item.entries) {
          output = await renderCatalogAtlasEntries(item.entries, panel.layout ?? {}, task)
        } else if (panel.kind === 'atlas') {
          output = await renderAnalysisAtlas(item.batch!.snapshot, panel.layout ?? {}, task)
        } else {
          const batch = item.batch!
          const snapshot = batch.snapshot
          const descriptor = (batch.descriptor ??= createAnalysisRenderSnapshot(
            snapshot,
            batch.scheme.items.value,
            geometry()
          ))
          output = await capture!.render(
            descriptor,
            {
              schemeId: batch.scheme.id,
              schemeItems: getVisibleItems(batch.scheme),
              camera: panel.camera,
              focusItemIds: panel.focus,
              width: panel.width,
              height: panel.height,
              itemIds: batch.members,
              color: panel.color,
              lights: panel.lights,
              shadows: panel.shadows,
              ao: panel.ao,
              lightingMode: panel.lightingMode,
              todMinute: panel.todMinute,
              moundGrass: panel.moundGrass,
              background: panel.background,
              labels: panel.labels
                ? Object.fromEntries(
                    snapshot.items
                      .filter((i) => !Array.isArray(panel.labels) || panel.labels.includes(i.id))
                      .map((i) => [i.id, String(i.instanceId)])
                  )
                : undefined,
            },
            task
          )
        }
        task.assertCurrent()
        if (panel.kind === 'scene') {
          const batch = item.batch!
          const snapshot = batch.snapshot
          const ids = new Map(snapshot.items.map((i) => [i.id, i.instanceId]))
          const missing = output.details.missingItemIds as string[] | undefined
          output = {
            ...output,
            details: {
              schemeId: batch.scheme.id,
              width: output.width,
              height: output.height,
              camera: output.details.camera,
              focus: panel.focus ? 'subset' : 'members',
              requested: batch.members.length,
              rendered: Array.isArray(output.details.renderedItemIds)
                ? output.details.renderedItemIds.length
                : null,
              missingCount: missing?.length ?? null,
              missingInstanceIds: missing?.slice(0, 10).map((missingId) => ids.get(missingId)),
              lighting: output.details.lighting,
              shadows: output.details.shadows ?? Boolean(panel.shadows),
              ...(output.details.lights !== undefined ? { lights: output.details.lights } : {}),
              ...(output.details.ao !== undefined ? { ao: output.details.ao } : {}),
              ...(output.details.moundGrass !== undefined
                ? { moundGrass: output.details.moundGrass }
                : {}),
              ...(output.details.background !== undefined
                ? { background: output.details.background }
                : {}),
            },
          }
        }
        outputs.push({ label: panel.label, output })
      }
      const board = await composeBoard(outputs, task, layout)
      task.assertCurrent()
      return board
    },
    apply(id, parameters, version) {
      const scheme = getScheme(id)
      if (revision(id) !== version)
        throw new AiError('stale', 'Scheme changed; refresh the items before editing.')
      const kind =
        parameters && typeof parameters === 'object' && !Array.isArray(parameters)
          ? (parameters as { kind?: unknown }).kind
          : undefined
      if (
        kind === 'edit' ||
        kind === 'place' ||
        kind === 'remove' ||
        kind === 'rotate' ||
        kind === 'translate' ||
        kind === 'scale' ||
        kind === 'duplicate'
      ) {
        const result = sceneEdit.apply(parameters, {
          schemeId: id,
          schemeVersion: editor.getSchemeVersion(id),
        })
        return {
          // Internal item IDs stay host-side; the model re-reads via api.items().
          ok: true,
          data: { kind: result.kind, count: result.count },
          edit: {
            schemeId: id,
            transactionId: result.transactionId,
            postcondition: sceneEditPostcondition(scheme, result.itemIds),
            itemIds: result.itemIds,
            itemIdGroups: result.itemIdGroups,
          },
        }
      }
      const result = organization.organize(parameters, {
        schemeId: id,
        schemeVersion: editor.getSchemeVersion(id),
      })
      return {
        ok: true,
        data: result,
        edit: {
          schemeId: id,
          transactionId: result.transactionId,
          postcondition: organizationPostcondition(scheme, result),
        },
      }
    },
    verify: (edit) => {
      const scheme = editor.getSchemeById(edit.schemeId)
      let kind: unknown
      try {
        kind = JSON.parse(edit.postcondition).kind
      } catch {
        kind = undefined
      }
      return kind === 'scene'
        ? verifySceneEdit(scheme, edit.postcondition)
        : verifyOrganization(scheme, edit.postcondition)
    },
  }
  return { host }
}
