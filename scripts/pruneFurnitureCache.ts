/// <reference lib="webworker" />

// generateSW 将回调直接序列化到 Service Worker，不能引用外部变量或函数。
// NetworkFirst 只有在网络响应成功写入目录缓存后才触发此钩子，离线回退不触发。
export async function pruneFurnitureCache({
  request,
  newResponse,
}: {
  request: Request
  newResponse: Response
}) {
  try {
    const root = new URL('./', request.url)
    const legacyRoot = new URL('./assets/furniture-v2/', location.href)
    if (
      root.href !== new URL('./assets/furniture-v3/', location.href).href ||
      newResponse.status !== 200
    )
      return
    const catalog = await newResponse.json()
    if (
      (catalog.schemaVersion !== 5 && catalog.schemaVersion !== 6) ||
      !Array.isArray(catalog.furniture) ||
      !catalog.furniture.length ||
      !catalog.defaults?.furniture ||
      !catalog.defaults?.mesh ||
      !catalog.materials ||
      !catalog.textures ||
      !catalog.rawResources ||
      !catalog.bundles
    )
      return

    const modelPath = /^models-(full|lite)\/[^/]+-[a-f0-9]{16}\.glb$/
    const bundlePath = /^textures\/b-[a-f0-9]{16}\.bin$/
    const programPath = /^programs\/p-[a-f0-9]{16}\.bin$/
    const valid = new Set<string>()
    for (const item of catalog.furniture) {
      if (!Array.isArray(item.meshes) || !item.meshes.length) return
      for (const { models } of item.meshes) {
        if (!modelPath.test(models.full.path)) return
        valid.add(models.full.path)
        if (models.lite) {
          if (!modelPath.test(models.lite.path)) return
          valid.add(models.lite.path)
        }
      }
    }
    const bundles = Object.keys(catalog.bundles)
    if (!bundles.length) return
    for (const id of bundles) {
      const path = 'textures/' + id + '.bin'
      if (!bundlePath.test(path) || !(catalog.bundles[id] > 0)) return
      valid.add(path)
    }
    if (catalog.programs !== undefined) {
      if (!Array.isArray(catalog.programs)) return
      for (const entry of catalog.programs) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          typeof entry.path !== 'string' ||
          !programPath.test(entry.path) ||
          !Number.isSafeInteger(entry.bytes) ||
          entry.bytes <= 0
        ) {
          return
        }
        valid.add(entry.path)
      }
    }
    // 目录缺少被纹理引用的包或切片引用时，不能据此判断哪些旧文件已失效。
    for (const id of Object.keys(catalog.textures)) {
      const texture = catalog.textures[id]
      if (!texture || typeof texture !== 'object') return

      let hasRef = false
      for (const tier of [texture.full, texture.lite, texture.low]) {
        if (!tier) continue
        if (tier.bundle !== undefined) {
          if (!catalog.bundles[tier.bundle]) return
          hasRef = true
        }
        if (Array.isArray(tier.slices)) {
          if (!tier.slices.length) return
          for (const slice of tier.slices) {
            if (typeof slice === 'string') {
              if (!catalog.textures[slice]) return
            } else if (!slice?.bundle || !catalog.bundles[slice.bundle]) {
              return
            }
            hasRef = true
          }
        }
      }

      if (Array.isArray(texture.slices)) {
        if (!texture.slices.length) return
        for (const slice of texture.slices) {
          if (typeof slice === 'string') {
            if (!catalog.textures[slice]) return
          } else if (!slice?.bundle || !catalog.bundles[slice.bundle]) {
            return
          }
          hasRef = true
        }
      }

      if (!hasRef) return
    }

    for (const name of ['model-assets', 'model-textures']) {
      if (!(await caches.has(name))) continue
      const cache = await caches.open(name)
      const keys = await cache.keys()
      for (const key of keys) {
        if (key.url.startsWith(legacyRoot.href)) {
          await cache.delete(key)
          continue
        }
        if (!key.url.startsWith(root.href)) continue
        const path = decodeURIComponent(new URL(key.url).pathname.slice(root.pathname.length))
        if (
          (modelPath.test(path) || bundlePath.test(path) || programPath.test(path)) &&
          !valid.has(path)
        ) {
          await cache.delete(key)
        }
      }
    }
  } catch (error) {
    console.warn('[PWA] Skipped furniture cache cleanup:', error)
  }
}
