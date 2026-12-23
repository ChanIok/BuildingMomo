import { toRaw } from 'vue'
import type { Camera } from 'three'

export interface OrbitControlsLike {
  object?: unknown
  target?: {
    x: number
    y: number
    z: number
    set(x: number, y: number, z: number): unknown
  }
  update(): void
}

export interface OrbitRuntimePoseSnapshot {
  position: [number, number, number]
  target: [number, number, number]
  zoom?: number
}

export interface OrbitRuntimePoseInput {
  position: [number, number, number]
  target: [number, number, number]
  up: [number, number, number]
  zoom?: number
}

export interface BoundOrbitControls<TControls extends OrbitControlsLike = OrbitControlsLike> {
  controls: TControls
  camera: Camera
}

/**
 * Resolve OrbitControls only when it is actively bound to the current Three.js camera.
 * Prevents reading or writing stale camera instances across Perspective <-> Orthographic transitions.
 */
export function resolveBoundOrbitControls<TControls extends OrbitControlsLike>(
  controls: TControls | null | undefined,
  activeCamera: Camera | null | undefined
): BoundOrbitControls<TControls> | null {
  if (!controls?.target || !activeCamera) return null
  const rawActive = toRaw(activeCamera)
  const boundObject = controls.object ? toRaw(controls.object) : null
  if (boundObject !== rawActive) return null
  return { controls, camera: rawActive }
}

export function readBoundOrbitPose(
  controls: OrbitControlsLike | null | undefined,
  activeCamera: Camera | null | undefined,
  isWriting: boolean
): OrbitRuntimePoseSnapshot | null {
  if (isWriting) return null
  const bound = resolveBoundOrbitControls(controls, activeCamera)
  if (!bound) return null
  const { camera, controls: ctrl } = bound
  return {
    position: [camera.position.x, camera.position.y, camera.position.z],
    target: [ctrl.target!.x, ctrl.target!.y, ctrl.target!.z],
    zoom:
      typeof (camera as Camera & { zoom?: unknown }).zoom === 'number'
        ? (camera as Camera & { zoom: number }).zoom
        : undefined,
  }
}

export function writeBoundOrbitPose(
  controls: OrbitControlsLike | null | undefined,
  activeCamera: Camera | null | undefined,
  pose: OrbitRuntimePoseInput
): Camera | null {
  const bound = resolveBoundOrbitControls(controls, activeCamera)
  if (!bound) return null
  const { camera, controls: ctrl } = bound

  camera.position.set(...pose.position)
  camera.up.set(...pose.up)

  const zoomable = camera as Camera & { zoom?: number; updateProjectionMatrix?: () => void }
  if (typeof pose.zoom === 'number' && typeof zoomable.zoom === 'number') {
    zoomable.zoom = pose.zoom
    zoomable.updateProjectionMatrix?.()
  }

  ctrl.target!.set(...pose.target)
  ctrl.update()
  return camera
}

export function translateBoundOrbitPose(
  controls: OrbitControlsLike | null | undefined,
  activeCamera: Camera | null | undefined,
  delta: readonly [number, number, number]
): Camera | null {
  const bound = resolveBoundOrbitControls(controls, activeCamera)
  if (!bound) return null
  const { camera, controls: ctrl } = bound
  const [dx, dy, dz] = delta

  camera.position.x += dx
  camera.position.y += dy
  camera.position.z += dz
  ctrl.target!.x += dx
  ctrl.target!.y += dy
  ctrl.target!.z += dz
  camera.updateMatrixWorld()
  return camera
}
