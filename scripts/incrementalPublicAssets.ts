import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type { Plugin } from 'vite'

// 只有内容寻址的资源可以按文件名复用，manifest.json 等可变文件每次覆盖。
const immutableAsset =
  /^assets\/furniture-v3\/(?:models-(?:full|lite)\/[^/]+-[a-f0-9]{16}\.glb|textures\/(?:[^/]+\/)?b-[a-f0-9]{16}\.bin|programs\/p-[a-f0-9]{16}\.bin)$/

function syncDirectory(
  source: string,
  target: string,
  prefix = '',
  ancestors: ReadonlySet<string> = new Set()
) {
  const realSource = realpathSync(source)
  if (ancestors.has(realSource)) {
    throw new Error(`Refusing to follow cyclic symlink in public assets: ${source}`)
  }
  const nextAncestors = new Set(ancestors)
  nextAncestors.add(realSource)

  const entries = readdirSync(source, { withFileTypes: true })
  const names = new Set(entries.map((entry) => entry.name))
  mkdirSync(target, { recursive: true })

  // 在写入新 bundle 前清除旧产物和已从 public 移除的资源。
  for (const name of readdirSync(target)) {
    if (!prefix && name === '.git') continue
    if (!names.has(name)) rmSync(join(target, name), { recursive: true, force: true })
  }

  for (const entry of entries) {
    const src = join(source, entry.name)
    const dest = join(target, entry.name)
    const path = prefix + entry.name
    let sourceStat = null
    let isDir = entry.isDirectory()
    if (!isDir && !entry.isFile()) {
      sourceStat = statSync(src)
      isDir = sourceStat.isDirectory()
    }

    const existing = lstatSync(dest, { throwIfNoEntry: false })
    if (existing && (existing.isSymbolicLink() || existing.isDirectory() !== isDir)) {
      rmSync(dest, { recursive: true, force: true })
    }

    if (isDir) {
      syncDirectory(src, dest, path + '/', nextAncestors)
    } else {
      if (
        existing?.isFile() &&
        immutableAsset.test(path) &&
        existing.size === (sourceStat ?? statSync(src)).size
      ) {
        continue
      }
      copyFileSync(src, dest)
    }
  }
}

export function incrementalPublicAssets(): Plugin {
  return {
    name: 'incremental-public-assets',
    // 只接管项目默认的 dist，其他输出路径沿用 Vite 的清理保护。
    apply(config, { command }) {
      return command === 'build' && (config.build?.outDir ?? 'dist') === 'dist'
    },
    config() {
      return { build: { emptyOutDir: false, copyPublicDir: false } }
    },
    renderStart() {
      const { root, publicDir, build } = this.environment.config
      if (!build.write) return
      const target = resolve(root, 'dist')
      if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error('Refusing to clean dist because it is a symbolic link.')
      }
      syncDirectory(publicDir, target)
    },
  }
}
