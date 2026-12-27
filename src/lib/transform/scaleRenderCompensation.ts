import { type Box3, type Matrix4, Vector3 } from 'three'
import type { AppItem } from '@/types/editor'
import { getScalePivot } from './furnitureScale'
import { matrixTransform, resolvePositiveScaleAxis } from './matrixTransform'

export type DisplayMode = 'box' | 'icon' | 'simple-box' | 'model'

export interface DisplayGeometryContext {
  currentMode: DisplayMode
  getFurnitureSize: (gameId: number) => [number, number, number] | null
  getModelConfig: (gameId: number) => { meshes?: unknown[] } | null | undefined
  getModelBoundingBox?: (gameId: number, instanceId?: string) => Box3 | null
}

const axis = new Vector3()
const position = new Vector3()

export function usesModelOrigin(mode: DisplayMode) {
  return mode === 'model' || mode === 'box'
}

export function applyModelRootOffset(matrix: Matrix4, item: AppItem) {
  const scale = item.extra?.Scale
  const delta = resolvePositiveScaleAxis(scale?.X) - resolvePositiveScaleAxis(scale?.Y)
  if (delta === 0) return matrix

  const pivot = getScalePivot(item.gameId)
  if (!pivot) return matrix

  // 根偏移使用父级缩放。取单位列向量，避免把盒子尺寸或缩放再乘一次。
  position.setFromMatrixPosition(matrix)
  position.addScaledVector(axis.setFromMatrixColumn(matrix, 0).normalize(), delta * pivot.x)
  position.addScaledVector(axis.setFromMatrixColumn(matrix, 1).normalize(), delta * pivot.y)
  return matrix.setPosition(position)
}

export function buildDisplayLocalMatrix(
  item: AppItem,
  out: Matrix4,
  size?: readonly [number, number, number]
) {
  matrixTransform.buildWorldMatrixFromItemInto(item, out, !size, size)
  applyModelRootOffset(out, item)
  return matrixTransform.applyParentFlipInPlace(out)
}

export function buildDisplayWorldMatrixFromItem(item: AppItem, context: DisplayGeometryContext) {
  const hasModel =
    context.currentMode === 'model' && context.getModelConfig(item.gameId)?.meshes?.length
  const modelBox = hasModel
    ? (context.getModelBoundingBox?.(item.gameId, item.internalId) ?? null)
    : null
  const size = modelBox ? undefined : (context.getFurnitureSize(item.gameId) ?? undefined)
  const worldMatrix = matrixTransform.buildWorldMatrixFromItem(item, !!modelBox, size)
  if (usesModelOrigin(context.currentMode)) applyModelRootOffset(worldMatrix, item)
  return { modelBox, worldMatrix }
}
