import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const ROOT_DIR = path.resolve(__dirname, '../..')
export const SCRIPT_DIR = __dirname
export const FURNITURE_DB_PATH = path.join(
  ROOT_DIR,
  'public/assets/data/building-momo-furniture.json'
)
export const MANIFEST_PATH = path.join(ROOT_DIR, 'public/assets/furniture-v3/manifest.json')
export const VIEWS_DIR = path.join(ROOT_DIR, 'temp/furniture-tags/views')
export const RAW_DIR = path.join(SCRIPT_DIR, 'raw')
export const API_RAW_TAGS_PATH = path.join(RAW_DIR, 'api-tags.json')
export const PROMPT_DOC_PATH = path.join(SCRIPT_DIR, 'PROMPT.md')
export const TAXONOMY_PATH = path.join(SCRIPT_DIR, 'taxonomy.json')
export const PUBLISHED_TAGS_PATH = path.join(ROOT_DIR, 'public/assets/data/furniture-tags.json')

/** Curated 24-item pilot set spanning hidden-face treasures, frames, walls, lamps, nature, statues, water & fabrics. */
export const PILOT_GAME_IDS = [
  1170001384, // 石制雕饰展台 (经典隐藏底面大理石板)
  1170001338, // 记录芬芳画框 (可染画框)
  1170000203, // 初始相框・横 (可染相框)
  1170000894, // 银装红果挂画 (可染挂画)
  1170001341, // 夜遇花迹吊灯 (吊灯/金属/发光)
  1170000102, // 纸鹤吊灯
  1170000768, // 踏星地砖・中 (地砖)
  1170001344, // 漫步花间地毯 (布艺地毯)
  1170001347, // 酸金香柠树 (自然树木)
  1170000516, // 磐岩 (山石)
  1170000060, // 狸猫欢唱雕像 (复杂雕像)
  1170000207, // 花园拱门 (拱形结构)
  1170000218, // 木白栅栏 (镂空围栏)
  1170001339, // 循迹幽兰屏风 (屏风/正反面)
  1170000161, // 垂缎窗帘 (布艺垂挂)
  1170000282, // 木韵双门衣柜 (柜体/背面)
  1170001213, // 宽面长形木桌 (木桌)
  1170001331, // 醒闻花意沙发 (软包沙发)
  1170000347, // 转角柱・高 (细长立柱)
  1170000575, // 台阶 (阶梯)
  1170000221, // 愿语喷泉 (石材+水体)
  1170001330, // 呱呱立小荷水池 (水体)
  1170001346, // 伴与浮光墙 (墙体)
  1170000530, // 花丛・绯 (植物花丛)
]

export const VALID_HIDDEN_FACES = ['bottom', 'top', '+X', '-X', '+Y', '-Y']

export async function loadFurnitureCatalog() {
  const raw = JSON.parse(await fs.readFile(FURNITURE_DB_PATH, 'utf8'))
  const categories = new Map()
  for (const [idStr, tuple] of Object.entries(raw.c ?? {})) {
    categories.set(Number(idStr), {
      id: Number(idStr),
      nameZh: tuple[0] ?? '',
      nameEn: tuple[1] ?? '',
      parentId: tuple[3] ?? null,
    })
  }

  let manifestIds = null
  try {
    const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8'))
    manifestIds = new Set((manifest.furniture ?? []).map((entry) => Number(entry.id)))
  } catch {
    manifestIds = null
  }

  const items = []
  const byId = new Map()
  for (const [gameIdRaw, info] of raw.d ?? []) {
    const gameId = Number(gameIdRaw)
    const combination = info[8]
    const isCombination = Array.isArray(combination) && combination.length > 0
    const categoryId = Number(info[6])
    const cat = categories.get(categoryId)
    const parentCat = cat?.parentId != null ? categories.get(cat.parentId) : null
    const categoryPath = [parentCat?.nameZh, cat?.nameZh].filter(Boolean).join(' / ')
    const colors = info[7]
    const dyeAreaCount = colors && typeof colors === 'object' ? Object.keys(colors).length : 0
    const hasModel =
      manifestIds === null
        ? true
        : manifestIds.has(gameId) || manifestIds.has(gameId % 1_000_000)

    const entry = {
      gameId,
      nameZh: info[0] ?? '',
      nameEn: info[1] ?? '',
      iconId: Number(info[2]) || 0,
      sizeCm: Array.isArray(info[3]) ? info[3] : null,
      scaleRange: Array.isArray(info[4]) ? info[4] : null,
      rotationAllowed: {
        x: Boolean(info[5]?.[0]),
        y: Boolean(info[5]?.[1]),
        z: true,
      },
      categoryId,
      categoryName: cat?.nameZh ?? '',
      categoryPath,
      dyeable: dyeAreaCount > 0,
      dyeAreaCount,
      isCombination,
      hasModel,
    }
    items.push(entry)
    byId.set(gameId, entry)
  }

  return {
    version: raw.v ?? '',
    items,
    byId,
    singlesWithModel: items.filter((item) => !item.isCombination && item.hasModel),
  }
}

export function viewImagePath(gameId, viewsDir = VIEWS_DIR) {
  return path.join(viewsDir, `${gameId}.webp`)
}

export async function fileExists(targetPath) {
  try {
    await fs.access(targetPath)
    return true
  } catch {
    return false
  }
}

export async function readJsonOrDefault(targetPath, fallback) {
  try {
    return JSON.parse(await fs.readFile(targetPath, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback
    throw error
  }
}

export async function writeJsonAtomic(targetPath, data) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.tmp.${process.pid}`
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await fs.rename(tmpPath, targetPath)
}

export function parseIdList(value) {
  return value
    .split(/[,\s]+/)
    .map((part) => Number(part.trim()))
    .filter((id) => Number.isSafeInteger(id) && id > 0)
}

export async function loadDotEnvLocal() {
  for (const name of ['.env.local', '.env']) {
    const filePath = path.join(ROOT_DIR, name)
    let text
    try {
      text = await fs.readFile(filePath, 'utf8')
    } catch {
      continue
    }
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const key = line.slice(0, eq).trim()
      if (!key || process.env[key] !== undefined) continue
      let val = line.slice(eq + 1).trim()
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1)
      }
      process.env[key] = val
    }
  }
}
