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
    if (
      root.href !== new URL('./assets/furniture-v2/', location.href).href ||
      newResponse.status !== 200
    )
      return
    const catalog = await newResponse.json()
    if (
      catalog.schemaVersion !== 5 ||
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
    // 目录缺少被纹理引用的包时，不能据此判断哪些旧文件已失效。
    for (const id of Object.keys(catalog.textures)) {
      const texture = catalog.textures[id]
      if (!catalog.bundles[texture.full.bundle] || !catalog.bundles[texture.lite.bundle]) return
    }

    for (const name of ['model-assets', 'model-textures']) {
      if (!(await caches.has(name))) continue
      const cache = await caches.open(name)
      const keys = await cache.keys()
      for (const key of keys) {
        if (!key.url.startsWith(root.href)) continue
        const path = decodeURIComponent(new URL(key.url).pathname.slice(root.pathname.length))
        if ((modelPath.test(path) || bundlePath.test(path)) && !valid.has(path)) {
          await cache.delete(key)
        }
      }
    }
  } catch (error) {
    console.warn('[PWA] Skipped furniture cache cleanup:', error)
  }
}
