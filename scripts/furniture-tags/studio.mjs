import {
  Box3,
  Color,
  Group,
  Matrix4,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three'
import { createFurnitureLayer, createRenderContext } from '@nuan5-pro/render'
import { resolveCustomData } from '@nuan5-pro/render/furniture'
import { captureBoxCorners, frameAnalysisCamera } from '@/composables/viewport/sceneCapture'
import { homeOutputUniforms, resetHomeDistanceTint } from '@/composables/environment/homeOutput'
import { sampleHomeTod } from '@/lib/environment/homeTod'
import { setFurnitureScaleFrames } from '@/lib/transform/furnitureScale'
import {
  buildDisplayLocalMatrix,
  buildDisplayWorldMatrixFromItem,
} from '@/lib/transform/scaleRenderCompensation'

const PANEL_SIZE = 384
const HEADER_HEIGHT = 28
const COLS = 4
const ROWS = 2
const CELL_W = PANEL_SIZE
const CELL_H = PANEL_SIZE + HEADER_HEIGHT
const SHEET_W = COLS * CELL_W
const SHEET_H = ROWS * CELL_H

const BG_HEX = '#7f848c'
const BG_LINEAR = (() => {
  const c = new Color(BG_HEX)
  return [c.r, c.g, c.b]
})()
const HEADER_BG = '#181b20'
const HEADER_FG = '#f3f4f6'
const BORDER_COLOR = '#2d323b'

const VIEWS = [
  { key: '+X', label: '+X (az=0)', camera: { azimuth: 0, elevation: 0, fov: 35 } },
  { key: '-X', label: '-X (az=180)', camera: { azimuth: 180, elevation: 0, fov: 35 } },
  { key: '+Y', label: '+Y (az=90)', camera: { azimuth: 90, elevation: 0, fov: 35 } },
  { key: '-Y', label: '-Y (az=-90)', camera: { azimuth: -90, elevation: 0, fov: 35 } },
  { key: 'top', label: 'top (+Z)', camera: { azimuth: 0, elevation: 90, fov: 35 } },
  { key: 'bottom', label: 'bottom (-Z)', camera: { azimuth: 0, elevation: -90, fov: 35 } },
  { key: 'iso', label: '3/4 实景 (az=45, el=25)', camera: { azimuth: 45, elevation: 25, fov: 40 } },
]

const statusEl = document.getElementById('status')
const hostGlCanvas = document.getElementById('host-gl')
const gpuCanvas = document.getElementById('viewport-gpu')

function setStatus(text) {
  if (statusEl) statusEl.textContent = text
}

function makeDefaultAppItem(gameId) {
  return {
    internalId: `studio:${gameId}`,
    gameId,
    instanceId: 1,
    x: 0,
    y: 0,
    z: 0,
    rotation: { x: 0, y: 0, z: 0 },
    groupId: 0,
    extra: {
      AttachID: 0,
      IsLock: false,
      Scale: { X: 1, Y: 1, Z: 1 },
    },
  }
}

function loadImage(url) {
  return new Promise((resolve) => {
    if (!url) {
      resolve(null)
      return
    }
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = url
  })
}

function drawTileHeader(ctx, x, y, text) {
  ctx.fillStyle = HEADER_BG
  ctx.fillRect(x, y, CELL_W, HEADER_HEIGHT)
  ctx.fillStyle = HEADER_FG
  ctx.font = '600 14px "Segoe UI", system-ui, -apple-system, sans-serif'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, x + 10, y + HEADER_HEIGHT / 2)
}

function computeViewLightDirection(camera) {
  const target = new Vector3(
    camera.userData.analysis?.target?.x ?? 0,
    camera.userData.analysis?.target?.y ?? 0,
    camera.userData.analysis?.target?.z ?? 0
  )
  const camDir = camera.position.clone().sub(target).normalize()
  const right = new Vector3(1, 0, 0).applyQuaternion(camera.quaternion)
  const up = new Vector3(0, 1, 0).applyQuaternion(camera.quaternion)
  return camDir
    .addScaledVector(right, 0.35)
    .addScaledVector(up, 0.35)
    .normalize()
    .toArray()
}

function createStudio() {
  let hostRenderer = null
  let scene = null
  let flipRoot = null
  let activeCamera = new PerspectiveCamera(45, 1, 0.1, 10000)
  let context = null
  let gpu = null
  let layer = null
  let outputUniforms = null
  let initialized = false
  let currentSunDirection = [0.4, 0.5, 0.76]
  const iconCache = new Map()

  const sheetCanvas = document.createElement('canvas')
  sheetCanvas.width = SHEET_W
  sheetCanvas.height = SHEET_H
  const sheetCtx = sheetCanvas.getContext('2d')

  async function init(options = {}) {
    if (initialized) return getStats()
    if (!navigator.gpu) {
      throw new Error('WebGPU (navigator.gpu) is unavailable; launch Edge/Chrome with WebGPU flags')
    }
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter) {
      throw new Error('WebGPU adapter unavailable')
    }

    setStatus('Creating WebGPU studio render context...')
    hostRenderer = new WebGLRenderer({
      canvas: hostGlCanvas,
      antialias: false,
      alpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    })
    hostRenderer.setPixelRatio(1)
    hostRenderer.setSize(16, 16, false)

    scene = new Scene()
    scene.userData.homeDayWeight = 1
    flipRoot = new Group()
    flipRoot.scale.set(1, -1, 1)
    scene.add(flipRoot)

    outputUniforms = homeOutputUniforms(hostRenderer)
    outputUniforms.editorPaperCharSunScale.value = 1
    outputUniforms.editorPaperCharIndirectScale.value = 1
    outputUniforms.editorPaperCharFillScale.value = 0
    resetHomeDistanceTint(hostRenderer)

    const noonTod = sampleHomeTod(720)
    context = createRenderContext({
      renderer: hostRenderer,
      scene,
      getCamera: () => activeCamera,
      invalidate: () => {},
      materialAnimation: false,
      outputUniforms,
      lighting: () => ({
        primaryDirection: currentSunDirection,
        primaryColor: [2.8, 2.7, 2.55],
        tod: noonTod,
      }),
    })

    gpu = context.webgpu ?? context.createWebGpuController?.() ?? null
    if (!gpu) {
      throw new Error('@nuan5-pro/render WebGPU controller is unavailable')
    }
    const mounted = await gpu.mountCanvas(gpuCanvas)
    if (!mounted || !gpu.active) {
      throw new Error('Failed to mount WebGPU canvas')
    }
    gpu.setViewportSize(PANEL_SIZE, PANEL_SIZE, 1)
    gpu.setQuality?.(options.shadingQuality ?? 'original')
    gpu.setAntiAliasing?.('off')
    gpu.setShadowDistance?.('off')
    gpu.setLocalLighting?.('off')
    gpu.setAoEnabled?.(false)

    layer = createFurnitureLayer(context, {
      decoderPath: '/draco/',
      shadingQuality: options.shadingQuality ?? 'original',
      offscreen: true,
    })

    setStatus('Loading furniture manifest...')
    await layer.setup('/assets/furniture-v3/')
    const configs = layer.getSharedAssets?.()?.configs
    if (configs?.length) {
      setFurnitureScaleFrames(new Map(configs.map((config) => [config.id, config])))
    }
    if (typeof layer.setTiers === 'function') {
      await layer.setTiers({
        model: options.modelTier ?? 'full',
        material: options.materialTier ?? 'full',
      })
    }
    flipRoot.add(layer.root)
    flipRoot.updateMatrixWorld(true)

    initialized = true
    setStatus(`WebGPU Studio ready (${configs?.length ?? 0} model configs).`)
    return getStats()
  }

  function getStats() {
    const configs = layer?.getSharedAssets?.()?.configs ?? []
    return {
      ready: initialized,
      backend: gpu?.active ? 'webgpu' : 'inactive',
      configCount: configs.length,
    }
  }

  async function preloadBatch(entries = []) {
    if (!initialized) await init()
    iconCache.clear()
    const validIds = []
    const iconLoads = []
    for (const entry of entries) {
      if (layer.getConfig?.(entry.gameId)) {
        validIds.push(entry.gameId)
      }
      if (entry.iconId && !iconCache.has(entry.iconId)) {
        iconCache.set(entry.iconId, null)
        iconLoads.push(
          loadImage(`/assets/furniture-icon/${entry.iconId}.webp`).then((img) => {
            iconCache.set(entry.iconId, img)
          })
        )
      }
    }
    const modelLoad = validIds.length
      ? layer.load(validIds).catch((error) => {
          console.warn('[Studio] Batch preload partial error, will retry per item:', error)
        })
      : Promise.resolve()
    await Promise.all([modelLoad, ...iconLoads])
    return { preloaded: validIds.length, icons: iconLoads.length }
  }

  async function clearBatch() {
    iconCache.clear()
    try {
      await layer?.replaceAll?.([])
      layer?.clearUnused?.()
      gpu?.releaseOffscreenResources?.()
    } catch {
      // ignore cleanup errors
    }
    return layer?.getResourceStats?.() ?? null
  }

  async function renderSheet(gameId, meta = {}) {
    if (!initialized) await init()
    if (!gpu?.active || typeof gpu.renderOffscreenFrame !== 'function') {
      throw new Error('WebGPU offscreen renderer is not active')
    }
    const config = layer.getConfig?.(gameId)
    if (!config) {
      return { ok: false, reason: 'no_model_config', gameId }
    }

    const item = makeDefaultAppItem(gameId)
    const localMatrix = buildDisplayLocalMatrix(item, new Matrix4())
    const instance = {
      id: item.internalId,
      assetId: gameId,
      matrix: localMatrix,
      customData: resolveCustomData(config, {}),
      state: 0,
    }

    if (!layer.getModelBounds?.(gameId)) {
      await layer.load([gameId])
    }
    await layer.replaceAll([instance])
    flipRoot.updateMatrixWorld(true)

    const resolved = layer.getInstance?.(item.internalId)
    const localBox =
      layer.getModelBounds?.(gameId, item.internalId) ?? resolved?.mesh?.geometry?.boundingBox
    if (!localBox || localBox.isEmpty()) {
      layer.remove([item.internalId])
      return { ok: false, reason: 'empty_bounds', gameId }
    }

    const worldMatrix = buildDisplayWorldMatrixFromItem(item, {
      getModelConfig: (id) => layer.getConfig?.(id) ?? null,
      getModelBoundingBox: (id, instanceId) => layer.getModelBounds?.(id, instanceId) ?? null,
      getFurnitureSize: () => meta.sizeCm ?? null,
      currentMode: 'model',
    }).worldMatrix
    const corners = captureBoxCorners(localBox, worldMatrix)
    const visibleBounds = corners.reduce((box, pt) => box.expandByPoint(pt), new Box3())

    sheetCtx.fillStyle = BG_HEX
    sheetCtx.fillRect(0, 0, SHEET_W, SHEET_H)

    // Tile 0: official icon
    drawTileHeader(sheetCtx, 0, 0, 'ICON (官方缩略图)')
    const iconImg = meta.iconId
      ? iconCache.has(meta.iconId)
        ? iconCache.get(meta.iconId)
        : await loadImage(`/assets/furniture-icon/${meta.iconId}.webp`)
      : null
    if (iconImg) {
      const pad = 16
      const avail = PANEL_SIZE - pad * 2
      const scale = Math.min(avail / iconImg.width, avail / iconImg.height)
      const dw = Math.round(iconImg.width * scale)
      const dh = Math.round(iconImg.height * scale)
      const dx = Math.round((PANEL_SIZE - dw) / 2)
      const dy = HEADER_HEIGHT + Math.round((PANEL_SIZE - dh) / 2)
      sheetCtx.drawImage(iconImg, dx, dy, dw, dh)
    } else {
      sheetCtx.fillStyle = '#d1d5db'
      sheetCtx.font = '14px system-ui, sans-serif'
      sheetCtx.fillText('无缩略图', 16, HEADER_HEIGHT + 28)
    }

    // Tiles 1..7: WebGPU offscreen renders
    for (let i = 0; i < VIEWS.length; i++) {
      const view = VIEWS[i]
      const tileIndex = i + 1
      const col = tileIndex % COLS
      const row = Math.floor(tileIndex / COLS)
      const ox = col * CELL_W
      const oy = row * CELL_H

      const camera = frameAnalysisCamera(corners, view.camera, 1, visibleBounds)
      activeCamera = camera
      currentSunDirection = computeViewLightDirection(camera)

      const env = {
        backgroundColor: BG_LINEAR,
        environmentMap: null,
        sunDirection: currentSunDirection,
        sunColor: [1.0, 0.96, 0.91],
        sunIntensity: 3.2,
        skyColor: [0.9, 0.95, 1.0],
        skyIntensity: 1.8,
        groundColor: [0.82, 0.8, 0.78],
        specularTint: [1, 1, 1],
        waterTint: [1, 1, 1],
        diffuseWeight: 1,
        envIntensity: 0.85,
        dayWeight: 1,
        shadowsEnabled: false,
        aoEnabled: false,
      }

      layer.flush?.()
      layer.beginRender?.(camera)
      let frame
      try {
        frame = await gpu.renderOffscreenFrame({
          roots: [flipRoot],
          camera,
          width: PANEL_SIZE,
          height: PANEL_SIZE,
          quality: 'original',
          antiAliasing: 'off',
          env,
          postProcess: { fxaaEnabled: false },
          outputUniforms,
          lights: false,
          localLights: [],
          localLightingTier: 'off',
          shadows: false,
          ao: false,
        })
      } finally {
        layer.endRender?.()
      }

      if (!frame || frame.width !== PANEL_SIZE || frame.height !== PANEL_SIZE) {
        throw new Error(`WebGPU offscreen frame failed for view ${view.key}`)
      }

      drawTileHeader(sheetCtx, ox, oy, view.label)
      sheetCtx.putImageData(
        new ImageData(new Uint8ClampedArray(frame.data), frame.width, frame.height),
        ox,
        oy + HEADER_HEIGHT
      )
    }

    sheetCtx.strokeStyle = BORDER_COLOR
    sheetCtx.lineWidth = 2
    for (let c = 1; c < COLS; c++) {
      sheetCtx.beginPath()
      sheetCtx.moveTo(c * CELL_W, 0)
      sheetCtx.lineTo(c * CELL_W, SHEET_H)
      sheetCtx.stroke()
    }
    for (let r = 1; r < ROWS; r++) {
      sheetCtx.beginPath()
      sheetCtx.moveTo(0, r * CELL_H)
      sheetCtx.lineTo(SHEET_W, r * CELL_H)
      sheetCtx.stroke()
    }

    layer.remove([item.internalId])

    const dataUrl = sheetCanvas.toDataURL('image/webp', 0.9)
    setStatus(`Rendered ${gameId} ${meta.name ?? ''}`)
    return {
      ok: true,
      gameId,
      width: SHEET_W,
      height: SHEET_H,
      hasIcon: Boolean(iconImg),
      dataUrl,
    }
  }

  function dispose() {
    iconCache.clear()
    try {
      gpu?.releaseOffscreenResources?.()
      gpu?.unmountCanvas?.()
      layer?.dispose?.()
      context?.dispose?.()
      hostRenderer?.dispose?.()
    } catch {
      // ignore cleanup errors
    }
    initialized = false
  }

  return { init, getStats, preloadBatch, clearBatch, renderSheet, dispose }
}

window.__furnitureTagStudio = createStudio()
setStatus('WebGPU Furniture Tag Studio loaded. Waiting for init()...')
