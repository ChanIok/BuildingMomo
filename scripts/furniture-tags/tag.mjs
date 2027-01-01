// Direct OpenAI-compatible multimodal batch tagger.
// Reads scripts/furniture-tags/PROMPT.md + scripts/furniture-tags/taxonomy.json as single source of truth,
// sends N furniture contact sheets per request with bounded concurrency, and saves incrementally
// into scripts/furniture-tags/raw/api-tags.json (compatible with build.mjs).
//
// Usage:
//   node scripts/furniture-tags/tag.mjs [--missing | --pilot | --ids 1170001384,...]
//     [--batch-size 4] [--concurrency 4] [--reasoning medium|low|high|none]
//     [--temperature 0] [--model gpt-6.3-astra] [--base-url https://...] [--api-key ...]
//     [--force] [--limit N] [--dry-run]
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  API_RAW_TAGS_PATH,
  PILOT_GAME_IDS,
  PROMPT_DOC_PATH,
  RAW_DIR,
  ROOT_DIR,
  TAXONOMY_PATH,
  VALID_HIDDEN_FACES,
  VIEWS_DIR,
  fileExists,
  loadDotEnvLocal,
  loadFurnitureCatalog,
  parseIdList,
  readJsonOrDefault,
  viewImagePath,
  writeJsonAtomic,
} from './shared.mjs'

const VALID_FACE_SET = new Set(VALID_HIDDEN_FACES)

function parseArgs(argv) {
  const opts = {
    mode: 'missing', // 'missing' | 'pilot' | 'ids'
    ids: [],
    batchSize: 4,
    concurrency: 4,
    reasoning: null, // defaults to env or 'medium'; pass 'none' to omit
    temperature: null, // omitted by default (reasoning models often reject temperature)
    model: null,
    baseUrl: null,
    apiKey: null,
    force: false,
    limit: null,
    viewsDir: VIEWS_DIR,
    outPath: API_RAW_TAGS_PATH,
    dryRun: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      const val = argv[++i]
      if (val === undefined) throw new Error(`Missing value for ${arg}`)
      return val
    }
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true
        break
      case '--missing':
        opts.mode = 'missing'
        break
      case '--pilot':
        opts.mode = 'pilot'
        break
      case '--ids':
        opts.mode = 'ids'
        opts.ids = parseIdList(next())
        break
      case '--batch-size':
        opts.batchSize = Math.max(1, Math.min(20, Number(next())))
        break
      case '--concurrency':
        opts.concurrency = Math.max(1, Math.min(20, Number(next())))
        break
      case '--reasoning':
      case '--reasoning-effort':
        opts.reasoning = next().trim().toLowerCase()
        break
      case '--temperature':
        opts.temperature = Number(next())
        break
      case '--model':
        opts.model = next()
        break
      case '--base-url':
        opts.baseUrl = next()
        break
      case '--api-key':
        opts.apiKey = next()
        break
      case '--force':
        opts.force = true
        break
      case '--limit':
        opts.limit = Math.max(1, Number(next()))
        break
      case '--views':
        opts.viewsDir = path.resolve(next())
        break
      case '--out':
        opts.outPath = path.resolve(next())
        break
      case '--dry-run':
        opts.dryRun = true
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }
  return opts
}

function printHelp() {
  console.log(`Usage: node scripts/furniture-tags/tag.mjs [options]

Environment variables (also loaded from .env.local / .env):
  FURNITURE_TAG_API_BASE_URL      (or OPENAI_BASE_URL)
  FURNITURE_TAG_API_KEY           (or OPENAI_API_KEY)
  FURNITURE_TAG_MODEL             (default: gpt-6.3-astra)
  FURNITURE_TAG_REASONING_EFFORT  (default: medium; set "none" to omit)
  FURNITURE_TAG_TEMPERATURE       (optional; omitted by default for reasoning models)

Options:
  --missing                 Tag rendered furniture not yet present in scripts/furniture-tags/raw/*.json (default)
  --pilot                   Tag the curated 24-item pilot set
  --ids <id1,id2,...>       Tag explicit gameIds
  --batch-size <N>          Number of furniture sheets per API request (default: 4)
  --concurrency <N>         Max concurrent API requests (default: 4)
  --reasoning <level>       reasoning_effort value: low|medium|high|none (default: medium)
  --temperature <N>         Explicit temperature (omit when using reasoning models unless supported)
  --model <name>            Override model name
  --base-url <url>          Override OpenAI-compatible API base URL
  --api-key <key>           Override API key
  --force                   Re-tag even if already present in raw tags
  --limit <N>               Tag at most N items
  --out <file>              Output raw JSON file (default: scripts/furniture-tags/raw/api-tags.json)
  --dry-run                 Print assembled prompt & batch plan without calling the API
`)
}

async function collectExistingTaggedIds(rawDir) {
  const existing = new Set()
  let files = []
  try {
    files = (await fs.readdir(rawDir)).filter((name) => name.endsWith('.json'))
  } catch {
    return existing
  }
  for (const name of files) {
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(rawDir, name), 'utf8'))
      const map = parsed?.items && typeof parsed.items === 'object' ? parsed.items : parsed
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue
      for (const [key, value] of Object.entries(map)) {
        const id = Number(key)
        if (Number.isSafeInteger(id) && id > 0 && Array.isArray(value?.tags) && value.tags.length) {
          existing.add(id)
        }
      }
    } catch {
      // ignore malformed files
    }
  }
  return existing
}

async function buildSystemPrompt() {
  const doc = (await fs.readFile(PROMPT_DOC_PATH, 'utf8')).trim()
  const taxonomy = await readJsonOrDefault(TAXONOMY_PATH, { seedTags: [] })
  const seedTags = Array.isArray(taxonomy.seedTags) ? taxonomy.seedTags : []
  return [
    doc,
    '',
    '## 参考种子词（seedTags）',
    seedTags.join('、'),
    '',
    '## 响应要求',
    '仅输出一个合法的 JSON 对象，键为本轮提供的全部 `gameId` 字符串，不要输出任何额外说明或 Markdown 代码块。',
  ].join('\n')
}

function formatItemHeader(item, index, total) {
  const sizeText = item.sizeCm ? `${item.sizeCm.join(' × ')} cm` : '未知'
  const dyeText = item.dyeable ? `是（${item.dyeAreaCount} 个染色区）` : '否'
  return `[${index + 1}/${total}] gameId=${item.gameId} | 名称：${item.nameZh} | 分类：${item.categoryPath || item.categoryName || '未知'} | 默认尺寸：${sizeText} | 可染色：${dyeText}`
}

function extractJsonObject(text) {
  const trimmed = String(text ?? '').trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced) return JSON.parse(fenced[1].trim())
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start !== -1 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1))
    }
    throw new Error(`Model response is not valid JSON: ${trimmed.slice(0, 240)}`)
  }
}

function sanitizeTagList(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const val of raw) {
    if (typeof val !== 'string') continue
    const cleaned = val.trim().replace(/^#+/, '').replace(/\s+/g, '')
    if (!cleaned || cleaned.length > 12 || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

function parseBatchEntries(parsed, expectedIds) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Model response root must be a JSON object')
  }
  const source =
    parsed.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items)
      ? parsed.items
      : parsed

  const expectedSet = new Set(expectedIds.map(String))
  const accepted = new Map()

  // Handle single-item shortcut if model returned { tags: [...], hiddenFaces: ... } for batchSize=1
  if (expectedIds.length === 1 && Array.isArray(source.tags) && !source[String(expectedIds[0])]) {
    const tags = sanitizeTagList(source.tags)
    if (tags.length) {
      const hiddenFaces = sanitizeHiddenFaces(source.hiddenFaces)
      accepted.set(expectedIds[0], { tags, hiddenFaces })
    }
    return accepted
  }

  for (const [key, value] of Object.entries(source)) {
    if (!expectedSet.has(key)) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const tags = sanitizeTagList(value.tags)
    if (!tags.length) continue
    const hiddenFaces = sanitizeHiddenFaces(value.hiddenFaces)
    accepted.set(Number(key), { tags, hiddenFaces })
  }
  return accepted
}

function sanitizeHiddenFaces(raw) {
  const hiddenFaces = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return hiddenFaces
  for (const [face, faceTags] of Object.entries(raw)) {
    if (!VALID_FACE_SET.has(face)) continue
    const cleaned = sanitizeTagList(faceTags)
    if (cleaned.length) hiddenFaces[face] = cleaned
  }
  return hiddenFaces
}

async function callVisionBatch({
  baseUrl,
  apiKey,
  model,
  reasoning,
  temperature,
  systemPrompt,
  batch,
}) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  const userContent = [
    {
      type: 'text',
      text: `请为以下 ${batch.length} 件家具逐一输出视觉标签 JSON（须覆盖全部 ${batch.length} 个 gameId）：`,
    },
  ]

  for (let i = 0; i < batch.length; i++) {
    const { item, imgPath } = batch[i]
    const imageBase64 = (await fs.readFile(imgPath)).toString('base64')
    userContent.push({
      type: 'text',
      text: formatItemHeader(item, i, batch.length),
    })
    userContent.push({
      type: 'image_url',
      image_url: {
        url: `data:image/webp;base64,${imageBase64}`,
        detail: 'high',
      },
    })
  }

  const payload = {
    model,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
  }
  if (reasoning && reasoning !== 'none') {
    payload.reasoning_effort = reasoning
  }
  if (temperature !== null && Number.isFinite(temperature)) {
    payload.temperature = temperature
  }

  const expectedIds = batch.map((entry) => entry.item.gameId)
  let lastError
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
      })
      const bodyText = await res.text()
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500
        const err = new Error(`HTTP ${res.status}: ${bodyText.slice(0, 320)}`)
        if (!retryable) throw err
        lastError = err
      } else {
        const json = JSON.parse(bodyText)
        const content = json.choices?.[0]?.message?.content
        const parsed = extractJsonObject(content)
        const accepted = parseBatchEntries(parsed, expectedIds)
        if (!accepted.size) {
          throw new Error('Model returned 0 valid expected gameIds')
        }
        return { accepted, usage: json.usage ?? null }
      }
    } catch (error) {
      lastError = error
      if (attempt === 3) break
    }
    const delayMs = 1500 * Math.pow(2, attempt)
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
  throw lastError
}

function chunkArray(list, size) {
  const chunks = []
  for (let i = 0; i < list.length; i += size) {
    chunks.push(list.slice(i, i + size))
  }
  return chunks
}

async function main() {
  await loadDotEnvLocal()
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const baseUrl =
    opts.baseUrl ||
    process.env.FURNITURE_TAG_API_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    'https://api.openai.com/v1'
  const apiKey =
    opts.apiKey || process.env.FURNITURE_TAG_API_KEY || process.env.OPENAI_API_KEY || ''
  const model = opts.model || process.env.FURNITURE_TAG_MODEL || 'gpt-6.3-astra'
  const reasoning =
    opts.reasoning ??
    (process.env.FURNITURE_TAG_REASONING_EFFORT || 'medium').trim().toLowerCase()
  const envTemp = process.env.FURNITURE_TAG_TEMPERATURE
  const temperature =
    opts.temperature !== null
      ? opts.temperature
      : envTemp !== undefined && envTemp !== ''
        ? Number(envTemp)
        : null

  const catalog = await loadFurnitureCatalog()
  const systemPrompt = await buildSystemPrompt()
  const existingIds = opts.force ? new Set() : await collectExistingTaggedIds(RAW_DIR)
  const outStore = await readJsonOrDefault(opts.outPath, {})

  let candidateIds
  if (opts.mode === 'pilot') {
    candidateIds = PILOT_GAME_IDS
  } else if (opts.mode === 'ids') {
    candidateIds = opts.ids
  } else {
    candidateIds = catalog.singlesWithModel.map((item) => item.gameId)
  }

  const queue = []
  let missingImages = 0
  for (const gameId of candidateIds) {
    const item = catalog.byId.get(gameId)
    if (!item || item.isCombination) continue
    if (!opts.force && existingIds.has(gameId)) continue
    const imgPath = viewImagePath(gameId, opts.viewsDir)
    if (!(await fileExists(imgPath))) {
      missingImages++
      continue
    }
    queue.push({ item, imgPath })
  }

  const targets = opts.limit !== null ? queue.slice(0, opts.limit) : queue

  if (missingImages > 0) {
    console.warn(
      `Note: ${missingImages} untagged item(s) skipped because image is missing in ${path.relative(ROOT_DIR, opts.viewsDir)}. Run render.mjs --missing first.`
    )
  }

  if (!targets.length) {
    console.log('No furniture items need tagging.')
    return
  }

  const batches = chunkArray(targets, opts.batchSize)
  console.log(
    `Tagging ${targets.length} items in ${batches.length} batch(es) ` +
      `(batchSize=${opts.batchSize}, concurrency=${opts.concurrency}, model=${model}, ` +
      `reasoning=${reasoning}, temperature=${temperature ?? 'unset'})`
  )

  if (opts.dryRun) {
    console.log(`\nEndpoint: ${baseUrl.replace(/\/+$/, '')}/chat/completions`)
    console.log(`Output:   ${path.relative(ROOT_DIR, opts.outPath)}`)
    console.log('\n--- System Prompt (from scripts/furniture-tags/PROMPT.md + taxonomy.json) ---')
    console.log(systemPrompt)
    console.log('\n--- Sample Batch 1 ---')
    batches[0].forEach((entry, idx) => {
      console.log(' ', formatItemHeader(entry.item, idx, batches[0].length))
    })
    return
  }

  if (!apiKey) {
    throw new Error(
      'Missing API key. Set FURNITURE_TAG_API_KEY (or OPENAI_API_KEY) in environment / .env.local, or pass --api-key.'
    )
  }

  // Dynamic queue allows re-queuing individual items if a multi-item batch omitted them.
  const pendingBatches = batches.map((items, idx) => ({
    label: `B${idx + 1}`,
    items,
    retriedMissing: false,
  }))
  let nextBatchIndex = 0
  let savedCount = 0
  let failedCount = 0
  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  let saveChain = Promise.resolve()
  const startedAt = Date.now()

  const persistStore = () => {
    saveChain = saveChain.then(() => writeJsonAtomic(opts.outPath, outStore))
    return saveChain
  }

  async function worker() {
    while (true) {
      const idx = nextBatchIndex++
      if (idx >= pendingBatches.length) return
      const job = pendingBatches[idx]
      try {
        const { accepted, usage } = await callVisionBatch({
          baseUrl,
          apiKey,
          model,
          reasoning,
          temperature,
          systemPrompt,
          batch: job.items,
        })
        totalPromptTokens += usage?.prompt_tokens ?? 0
        totalCompletionTokens += usage?.completion_tokens ?? 0

        const missingInBatch = []
        for (const entry of job.items) {
          const hit = accepted.get(entry.item.gameId)
          if (!hit) {
            missingInBatch.push(entry)
            continue
          }
          outStore[String(entry.item.gameId)] = Object.keys(hit.hiddenFaces).length
            ? { tags: hit.tags, hiddenFaces: hit.hiddenFaces }
            : { tags: hit.tags }
          savedCount++
        }
        await persistStore()

        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
        const tokenInfo = usage
          ? ` | tok in=${usage.prompt_tokens ?? '?'} out=${usage.completion_tokens ?? '?'}`
          : ''
        console.log(
          `[${job.label}] OK ${accepted.size}/${job.items.length} ` +
            `(total ${savedCount}/${targets.length}, ${elapsed}s${tokenInfo})`
        )

        if (missingInBatch.length) {
          if (!job.retriedMissing) {
            console.warn(
              `[${job.label}] Re-queuing ${missingInBatch.length} omitted item(s): ` +
                missingInBatch.map((e) => e.item.gameId).join(', ')
            )
            pendingBatches.push({
              label: `${job.label}-retry`,
              items: missingInBatch,
              retriedMissing: true,
            })
          } else {
            failedCount += missingInBatch.length
            console.error(
              `[${job.label}] Dropped after retry: ` +
                missingInBatch.map((e) => `${e.item.gameId}(${e.item.nameZh})`).join(', ')
            )
          }
        }
      } catch (error) {
        failedCount += job.items.length
        console.error(
          `[${job.label}] FAIL (${job.items.map((e) => e.item.gameId).join(', ')}): ${error.message}`
        )
      }
    }
  }

  const workers = Array.from({ length: Math.min(opts.concurrency, pendingBatches.length) }, () =>
    worker()
  )
  await Promise.all(workers)
  await saveChain

  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(
    `\nDone in ${totalSec}s: ${savedCount} tagged, ${failedCount} failed. ` +
      `Total tokens: prompt=${totalPromptTokens}, completion=${totalCompletionTokens}.`
  )
  console.log(`Saved -> ${path.relative(ROOT_DIR, opts.outPath)}`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
