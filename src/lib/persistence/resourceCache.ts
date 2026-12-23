export type ResourceGroup = 'models' | 'images'

const groups = {
  models: ['model-assets', 'model-textures'],
  images: ['images'],
}

function assetRoot() {
  return new URL(import.meta.env.BASE_URL + 'assets/', location.href).href
}

// Cache Storage 在同源下共享。仅操作本次部署的资源，保留地形、天空、应用和游戏数据。
async function entries(group: ResourceGroup) {
  const assets = assetRoot()
  const result: { cache: Cache; request: Request }[] = []
  for (const name of groups[group]) {
    if (!(await caches.has(name))) continue
    const cache = await caches.open(name)
    for (const request of await cache.keys()) {
      if (!request.url.startsWith(assets)) continue
      if (
        group === 'models' &&
        !request.url.startsWith(assets + 'furniture-v3/') &&
        !request.url.startsWith(assets + 'furniture-v2/')
      )
        continue
      result.push({ cache, request })
    }
  }
  return result
}

// 直接按已缓存的目录统计大文件，避免逐个打开数千个 GLB 和材质包。
async function furnitureSizes() {
  const root = assetRoot() + 'furniture-v3/'
  const sizes = new Map<string, number>()
  const response = await caches.match(root + 'manifest.json', { cacheName: 'furniture-catalog' })
  if (!response) return sizes
  const catalog = await response.json()
  for (const item of catalog.furniture) {
    for (const { models } of item.meshes) {
      for (const asset of [models.full, models.lite]) {
        if (asset) sizes.set(new URL(asset.path, root).href, asset.bytes)
      }
    }
  }
  for (const id of Object.keys(catalog.bundles)) {
    sizes.set(root + 'textures/' + id + '.bin', catalog.bundles[id])
  }
  if (Array.isArray(catalog.programs)) {
    for (const prog of catalog.programs) {
      if (typeof prog?.path === 'string' && Number.isSafeInteger(prog?.bytes) && prog.bytes > 0) {
        sizes.set(new URL(prog.path, root).href, prog.bytes)
      }
    }
  }
  return sizes
}

export async function measureResources(group: ResourceGroup, signal: AbortSignal) {
  const items = await entries(group)
  const sizes =
    group === 'models' && items.length ? await furnitureSizes().catch(() => undefined) : undefined
  let bytes = 0
  const unknown = []
  for (const item of items) {
    const size = sizes?.get(item.request.url)
    if (size) bytes += size
    else unknown.push(item)
  }
  // 限制同时打开的响应数量；有长度头时无需读取文件内容。
  for (let i = 0; i < unknown.length; i += 12) {
    signal.throwIfAborted()
    await Promise.all(
      unknown.slice(i, i + 12).map(async ({ cache, request }) => {
        const response = await cache.match(request)
        if (!response) return
        const length = Number(response.headers.get('content-length'))
        const size = length > 0 ? length : (await response.blob()).size
        bytes += size
      })
    )
  }
  return { count: items.length, bytes }
}

export async function clearResources(group: ResourceGroup) {
  const items = await entries(group)
  for (let i = 0; i < items.length; i += 32) {
    await Promise.all(items.slice(i, i + 32).map(({ cache, request }) => cache.delete(request)))
  }
}
