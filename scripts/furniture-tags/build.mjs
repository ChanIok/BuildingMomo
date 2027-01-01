// Compile raw AI-generated tag files from scripts/furniture-tags/raw/*.json through taxonomy.json
// into public/assets/data/furniture-tags.json, print empirical frequency stats, or list pending items.
//
// Usage:
//   node scripts/furniture-tags/build.mjs                   # compile & print frequency report
//   node scripts/furniture-tags/build.mjs --report-only     # print report without writing output
//   node scripts/furniture-tags/build.mjs --pending [--pilot | --ids ... | --limit N]
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  PILOT_GAME_IDS,
  PUBLISHED_TAGS_PATH,
  RAW_DIR,
  ROOT_DIR,
  TAXONOMY_PATH,
  VALID_HIDDEN_FACES,
  VIEWS_DIR,
  fileExists,
  loadFurnitureCatalog,
  parseIdList,
  readJsonOrDefault,
  viewImagePath,
  writeJsonAtomic,
} from './shared.mjs'

const VALID_FACE_SET = new Set(VALID_HIDDEN_FACES)

function parseArgs(argv) {
  const opts = {
    pending: false,
    pilot: false,
    ids: [],
    limit: null,
    batchSize: null,
    outDir: null,
    reportOnly: false,
    minCount: null,
    rawDir: RAW_DIR,
    viewsDir: VIEWS_DIR,
    taxonomyPath: TAXONOMY_PATH,
    outPath: PUBLISHED_TAGS_PATH,
    pendingOutPath: null,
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
      case '--pending':
        opts.pending = true
        break
      case '--pilot':
        opts.pilot = true
        break
      case '--ids':
        opts.ids = parseIdList(next())
        break
      case '--limit':
        opts.limit = Math.max(1, Number(next()))
        break
      case '--batch-size':
        opts.batchSize = Math.max(1, Number(next()))
        break
      case '--out-dir':
        opts.outDir = path.resolve(next())
        break
      case '--report-only':
      case '--dry-run':
        opts.reportOnly = true
        break
      case '--min-count':
        opts.minCount = Math.max(1, Number(next()))
        break
      case '--raw-dir':
        opts.rawDir = path.resolve(next())
        break
      case '--views':
        opts.viewsDir = path.resolve(next())
        break
      case '--taxonomy':
        opts.taxonomyPath = path.resolve(next())
        break
      case '--out': {
        const resolved = path.resolve(next())
        opts.outPath = resolved
        opts.pendingOutPath = resolved
        break
      }
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }
  return opts
}

function printHelp() {
  console.log(`Usage: node scripts/furniture-tags/build.mjs [options]

Options:
  --pending            Export JSON list of rendered furniture not yet tagged in scripts/furniture-tags/raw/
  --pilot              Scope --pending to the curated 24-item pilot set
  --ids <id1,id2,...>  Scope --pending to explicit gameIds
  --limit <N>          Limit number of items returned by --pending
  --out <file>         Write --pending manifest JSON to a file (or override published output path)
  --batch-size <N>     With --pending and --out-dir, split pending items into batch-001.json, ...
  --out-dir <dir>      Directory to write split pending batch JSON files
  --report-only        Print frequency & consolidation report without writing furniture-tags.json
  --min-count <N>      Override taxonomy.minCount threshold
`)
}

async function loadRawTagEntries(rawDir) {
  let files = []
  try {
    files = (await fs.readdir(rawDir)).filter((name) => name.endsWith('.json')).sort()
  } catch (error) {
    if (error && error.code === 'ENOENT') return { files: [], entries: new Map(), warnings: [] }
    throw error
  }

  const entries = new Map()
  const warnings = []

  for (const fileName of files) {
    const filePath = path.join(rawDir, fileName)
    let parsed
    try {
      parsed = JSON.parse(await fs.readFile(filePath, 'utf8'))
    } catch (error) {
      warnings.push(`${fileName}: invalid JSON (${error.message})`)
      continue
    }
    const sourceMap =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed.items && typeof parsed.items === 'object' && !Array.isArray(parsed.items)
          ? parsed.items
          : parsed
        : null
    if (!sourceMap) {
      warnings.push(`${fileName}: root must be an object keyed by gameId`)
      continue
    }
    for (const [key, value] of Object.entries(sourceMap)) {
      const gameId = Number(key)
      if (!Number.isSafeInteger(gameId) || gameId <= 0) continue
      if (!value || typeof value !== 'object' || !Array.isArray(value.tags)) {
        warnings.push(`${fileName}[${key}]: missing tags array`)
        continue
      }
      const tags = value.tags
        .filter((t) => typeof t === 'string')
        .map((t) => t.trim())
        .filter(Boolean)
      const hiddenFaces = {}
      if (
        value.hiddenFaces &&
        typeof value.hiddenFaces === 'object' &&
        !Array.isArray(value.hiddenFaces)
      ) {
        for (const [face, faceTags] of Object.entries(value.hiddenFaces)) {
          if (!VALID_FACE_SET.has(face) || !Array.isArray(faceTags)) continue
          const cleaned = faceTags
            .filter((t) => typeof t === 'string')
            .map((t) => t.trim())
            .filter(Boolean)
          if (cleaned.length) hiddenFaces[face] = cleaned
        }
      }
      entries.set(gameId, {
        sourceFile: fileName,
        tags,
        hiddenFaces,
      })
    }
  }

  return { files, entries, warnings }
}

function normalizeTags(tag, aliases, dropSet, visited = new Set()) {
  const current = String(tag ?? '').trim()
  if (!current || visited.has(current)) return []
  const replacement = aliases[current]
  if (replacement !== undefined) {
    const nextVisited = new Set(visited)
    nextVisited.add(current)
    const targets = Array.isArray(replacement) ? replacement : [replacement]
    return targets.flatMap((t) => normalizeTags(t, aliases, dropSet, nextVisited))
  }
  if (dropSet.has(current)) return []
  return [current]
}

function dedupe(list) {
  return [...new Set(list)]
}

async function runPending(opts, catalog, rawEntries) {
  let candidateIds
  if (opts.ids.length) {
    candidateIds = opts.ids
  } else if (opts.pilot) {
    candidateIds = PILOT_GAME_IDS
  } else {
    candidateIds = catalog.singlesWithModel.map((item) => item.gameId)
  }

  const pending = []
  let missingImages = 0
  for (const gameId of candidateIds) {
    const item = catalog.byId.get(gameId)
    if (!item || item.isCombination) continue
    if (rawEntries.has(gameId)) continue
    const imgPath = viewImagePath(gameId, opts.viewsDir)
    if (!(await fileExists(imgPath))) {
      missingImages++
      continue
    }
    pending.push({
      gameId,
      name: item.nameZh,
      category: item.categoryPath || item.categoryName,
      sizeCm: item.sizeCm,
      dyeable: item.dyeable,
      dyeAreaCount: item.dyeAreaCount,
      imagePath: imgPath.replace(/\\/g, '/'),
    })
  }

  const sliced = opts.limit !== null ? pending.slice(0, opts.limit) : pending
  if (missingImages > 0) {
    console.error(
      `Note: ${missingImages} untagged item(s) have no rendered image yet. Run render.mjs --missing first.`
    )
  }
  if (opts.outDir) {
    const size = opts.batchSize ?? Math.max(1, sliced.length)
    await fs.mkdir(opts.outDir, { recursive: true })
    const written = []
    for (let i = 0; i < sliced.length; i += size) {
      const batchIndex = Math.floor(i / size) + 1
      const fileName = `batch-${String(batchIndex).padStart(3, '0')}.json`
      const filePath = path.join(opts.outDir, fileName)
      const chunk = sliced.slice(i, i + size)
      await writeJsonAtomic(filePath, chunk)
      written.push({ file: path.relative(ROOT_DIR, filePath), count: chunk.length })
    }
    console.log(
      `Wrote ${sliced.length} pending item(s) across ${written.length} batch file(s) -> ${path.relative(ROOT_DIR, opts.outDir)}`
    )
    return
  }
  if (opts.pendingOutPath) {
    await writeJsonAtomic(opts.pendingOutPath, sliced)
    console.log(
      `Wrote ${sliced.length} pending item(s) -> ${path.relative(ROOT_DIR, opts.pendingOutPath)}`
    )
    return
  }
  console.log(JSON.stringify(sliced, null, 2))
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const catalog = await loadFurnitureCatalog()
  const { files, entries: rawEntries, warnings } = await loadRawTagEntries(opts.rawDir)

  if (warnings.length) {
    console.error('Warnings while reading raw tag files:')
    for (const w of warnings) console.error(`  - ${w}`)
  }

  if (opts.pending) {
    await runPending(opts, catalog, rawEntries)
    return
  }

  if (!rawEntries.size) {
    console.log(
      `No raw tag files found in ${path.relative(ROOT_DIR, opts.rawDir)}. Ask an AI client to tag rendered sheets using scripts/furniture-tags/PROMPT.md first.`
    )
    return
  }

  const taxonomy = await readJsonOrDefault(opts.taxonomyPath, {
    version: 1,
    seedTags: [],
    aliases: {},
    drop: [],
    minCount: 1,
  })
  const aliases = taxonomy.aliases ?? {}
  const dropSet = new Set(taxonomy.drop ?? [])
  const seedSet = new Set(taxonomy.seedTags ?? [])
  const minCount = opts.minCount ?? taxonomy.minCount ?? 1

  const rawUnique = new Set()
  const freq = new Map()
  const intermediate = new Map()

  const recordCount = (tag, label) => {
    let bucket = freq.get(tag)
    if (!bucket) {
      bucket = { count: 0, samples: [] }
      freq.set(tag, bucket)
    }
    bucket.count++
    if (bucket.samples.length < 4 && !bucket.samples.includes(label)) {
      bucket.samples.push(label)
    }
  }

  const sortedIds = [...rawEntries.keys()].sort((a, b) => a - b)

  for (const gameId of sortedIds) {
    const entry = rawEntries.get(gameId)
    const name = catalog.byId.get(gameId)?.nameZh ?? String(gameId)
    const normTags = []
    for (const rawTag of entry.tags) {
      rawUnique.add(rawTag)
      normTags.push(...normalizeTags(rawTag, aliases, dropSet))
    }
    const uniqueTags = dedupe(normTags)
    for (const t of uniqueTags) recordCount(t, name)

    const normHidden = {}
    for (const [face, faceTags] of Object.entries(entry.hiddenFaces)) {
      const mappedList = []
      for (const rawTag of faceTags) {
        rawUnique.add(rawTag)
        mappedList.push(...normalizeTags(rawTag, aliases, dropSet))
      }
      const uniqueFaceTags = dedupe(mappedList)
      if (uniqueFaceTags.length) {
        normHidden[face] = uniqueFaceTags
        for (const t of uniqueFaceTags) recordCount(t, `${name}[${face}]`)
      }
    }

    intermediate.set(gameId, { tags: uniqueTags, hiddenFaces: normHidden })
  }

  const publishedItems = {}
  const finalTagCounts = new Map()
  const hiddenFaceStats = new Map()
  const hiddenSamples = []
  let hiddenItemCount = 0

  for (const gameId of sortedIds) {
    const item = intermediate.get(gameId)
    const keepTag = (tag) => seedSet.has(tag) || (freq.get(tag)?.count ?? 0) >= minCount
    const finalTags = item.tags.filter(keepTag)
    const finalHidden = {}
    for (const [face, faceTags] of Object.entries(item.hiddenFaces)) {
      const kept = faceTags.filter(keepTag)
      if (kept.length) {
        finalHidden[face] = kept
        hiddenFaceStats.set(face, (hiddenFaceStats.get(face) ?? 0) + 1)
      }
    }
    for (const t of finalTags) finalTagCounts.set(t, (finalTagCounts.get(t) ?? 0) + 1)
    for (const faceTags of Object.values(finalHidden)) {
      for (const t of faceTags) finalTagCounts.set(t, (finalTagCounts.get(t) ?? 0) + 1)
    }

    const hasHidden = Object.keys(finalHidden).length > 0
    if (hasHidden) {
      hiddenItemCount++
      if (hiddenSamples.length < 25) {
        const name = catalog.byId.get(gameId)?.nameZh ?? String(gameId)
        hiddenSamples.push({ gameId, name, hiddenFaces: finalHidden })
      }
    }

    publishedItems[String(gameId)] = hasHidden
      ? { tags: finalTags, hiddenFaces: finalHidden }
      : { tags: finalTags }
  }

  const vocabulary = [...finalTagCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([tag]) => tag)

  const newTags = [...freq.entries()]
    .filter(([tag]) => !seedSet.has(tag))
    .sort((a, b) => b[1].count - a[1].count)

  const totalTagged = sortedIds.length
  const totalCatalogSingles = catalog.singlesWithModel.length
  console.log('=== Furniture Tags Consolidation Report ===')
  console.log(`Raw batch files:  ${files.length} (${files.join(', ')})`)
  console.log(`Tagged items:     ${totalTagged} / ${totalCatalogSingles} (singles with 3D model)`)
  console.log(`Unique raw tags:  ${rawUnique.size}`)
  console.log(`Published vocab:  ${vocabulary.length} (minCount=${minCount})`)
  console.log(
    `Hidden faces hit: ${hiddenItemCount} / ${totalTagged} (${((hiddenItemCount / totalTagged) * 100).toFixed(1)}%)`
  )
  if (hiddenFaceStats.size) {
    console.log(
      `Face breakdown:   ${[...hiddenFaceStats.entries()].map(([f, c]) => `${f}:${c}`).join(', ')}`
    )
  }

  console.log('\n--- All Normalized Tags (by frequency) ---')
  for (const tag of vocabulary) {
    const bucket = freq.get(tag)
    const marker = seedSet.has(tag) ? 'seed' : 'NEW '
    console.log(
      `  [${marker}] ${tag.padEnd(8)} x${String(bucket.count).padStart(4)}  (${bucket.samples.join('、')})`
    )
  }

  if (newTags.length) {
    console.log('\n--- Unlisted / New Tags to Review (merge via taxonomy.aliases or drop) ---')
    for (const [tag, bucket] of newTags) {
      const status = bucket.count < minCount ? ' [BELOW minCount]' : ''
      console.log(
        `  ${tag.padEnd(8)} x${String(bucket.count).padStart(4)}${status}  (${bucket.samples.join('、')})`
      )
    }
  }

  if (hiddenSamples.length) {
    console.log('\n--- hiddenFaces Hits ---')
    for (const sample of hiddenSamples) {
      console.log(`  ${sample.gameId} ${sample.name}: ${JSON.stringify(sample.hiddenFaces)}`)
    }
  }

  if (!opts.reportOnly) {
    const published = {
      version: 1,
      generatedAt: new Date().toISOString(),
      vocabulary,
      items: publishedItems,
    }
    await writeJsonAtomic(opts.outPath, published)
    console.log(`\nWrote published index -> ${path.relative(ROOT_DIR, opts.outPath)}`)
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
