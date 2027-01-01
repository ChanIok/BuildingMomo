// One-command multi-view furniture sheet renderer using BuildingMomo's WebGPU @nuan5-pro/render pipeline.
// Usage:
//   node scripts/furniture-tags/render.mjs [--missing | --all | --pilot | --ids 1170001384,...]
//     [--limit N] [--preload-batch 16] [--batch-reset 400]
//     [--url http://127.0.0.1:5173] [--browser <path>] [--headed]
//     [--out temp/furniture-tags/views]
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  PILOT_GAME_IDS,
  ROOT_DIR,
  VIEWS_DIR,
  fileExists,
  loadFurnitureCatalog,
  parseIdList,
  viewImagePath,
} from './shared.mjs'

function parseArgs(argv) {
  const opts = {
    mode: 'missing', // 'missing' | 'all' | 'pilot' | 'ids'
    ids: [],
    limit: null,
    url: null,
    browser: null,
    headed: false,
    preloadBatch: 16,
    batchReset: 400,
    outDir: VIEWS_DIR,
    quality: 'original',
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
      case '--all':
        opts.mode = 'all'
        break
      case '--pilot':
        opts.mode = 'pilot'
        break
      case '--ids':
        opts.mode = 'ids'
        opts.ids = parseIdList(next())
        break
      case '--limit':
        opts.limit = Math.max(1, Number(next()))
        break
      case '--url':
        opts.url = next().replace(/\/+$/, '')
        break
      case '--browser':
      case '--edge':
        opts.browser = next()
        break
      case '--headed':
        opts.headed = true
        break
      case '--preload-batch':
        opts.preloadBatch = Math.max(1, Math.min(128, Number(next())))
        break
      case '--batch-reset':
        opts.batchReset = Math.max(0, Number(next()))
        break
      case '--out':
        opts.outDir = path.resolve(next())
        break
      case '--quality':
        opts.quality = next()
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }
  return opts
}

function printHelp() {
  console.log(`Usage: node scripts/furniture-tags/render.mjs [options]

Options:
  --missing            Render only single furniture missing on disk (default)
  --all                Re-render all single furniture with 3D models
  --pilot              Render the curated 24-item pilot set (overwrites existing pilot images)
  --ids <id1,id2,...>  Render explicit gameIds (overwrites existing)
  --limit <N>          Stop after rendering N items
  --preload-batch <N>  Parallel model/icon preload chunk size (default: 16)
  --batch-reset <N>    Reload studio page every N items, 0 to disable (default: 400)
  --url <url>          Reuse an already running Vite dev server instead of starting one
  --browser <path>     Path to Edge/Chrome executable (auto-detected by default)
  --headed             Show browser window while rendering
  --out <dir>          Output directory (default: temp/furniture-tags/views)
`)
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForHttpReady(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      // retry
    }
    await sleep(150)
  }
  throw new Error(`Timed out waiting for ${url}`)
}

async function resolveBrowserBinary(explicitPath) {
  if (explicitPath) return explicitPath
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          path.join(os.homedir(), 'AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe'),
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          path.join(os.homedir(), 'AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'),
        ]
      : [
          '/usr/bin/microsoft-edge',
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
        ]
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate
  }
  throw new Error('Could not find Edge or Chrome executable; pass --browser <path>')
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.nextId = 1
    this.pending = new Map()
    this.ws = null
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl)
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', reject, { once: true })
    })
    this.ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error('CDP WebSocket closed unexpectedly'))
      }
      this.pending.clear()
    })
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else resolve(msg.result)
      } else if (msg.method === 'Inspector.targetCrashed') {
        console.error('[browser] Target crashed!')
        for (const { reject } of this.pending.values()) {
          reject(new Error('Browser target crashed'))
        }
        this.pending.clear()
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const desc =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          JSON.stringify(msg.params)
        console.error(`[browser exception] ${desc}`)
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const args = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
        console.error(`[browser console.error] ${args}`)
      }
    })
  }

  send(method, params = {}, timeoutMs = 60_000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (this.pending.delete(id)) {
                reject(new Error(`CDP call ${method} timed out after ${timeoutMs}ms`))
              }
            }, timeoutMs)
          : null
      const done = (fn) => (val) => {
        if (timer) clearTimeout(timer)
        fn(val)
      }
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression, timeoutMs = 60_000) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs
    )
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    }
    return res.result?.value
  }

  close() {
    try {
      this.ws?.close()
    } catch {
      // ignore
    }
  }
}

async function startViteServer() {
  const port = await getFreePort()
  const viteBin = path.join(ROOT_DIR, 'node_modules/vite/bin/vite.js')
  const proc = spawn(
    process.execPath,
    [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: ROOT_DIR,
      env: { ...process.env },
      stdio: ['ignore', 'ignore', 'pipe'],
      shell: false,
    }
  )
  proc.stderr?.on('data', (chunk) => {
    const text = String(chunk).trim()
    if (text) console.error(`[vite] ${text}`)
  })
  const url = `http://127.0.0.1:${port}`
  await waitForHttpReady(`${url}/scripts/furniture-tags/studio.html`, 45_000)
  return { proc, url }
}

async function launchBrowser(browserPath, headed, pageUrl) {
  const debugPort = await getFreePort()
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-tag-webgpu-'))
  const args = [
    ...(headed ? [] : ['--headless=new']),
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=640,640',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--enable-unsafe-webgpu',
    '--enable-webgpu-developer-features',
    '--enable-dawn-features=allow_unsafe_apis,timestamp_quantization=false',
    'about:blank',
  ]

  const proc = spawn(browserPath, args, { stdio: ['ignore', 'ignore', 'ignore'] })
  const listUrl = `http://127.0.0.1:${debugPort}/json/list`
  await waitForHttpReady(listUrl, 20_000)

  let target = null
  for (let attempt = 0; attempt < 40; attempt++) {
    const targets = await (await fetch(listUrl)).json()
    target = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    if (target) break
    await sleep(150)
  }
  if (!target) throw new Error('Browser launched but no inspectable page target appeared')

  const cdp = new CdpClient(target.webSocketDebuggerUrl)
  await cdp.connect()
  await cdp.send('Inspector.enable').catch(() => {})
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Page.navigate', { url: pageUrl })

  return { proc, cdp, profileDir }
}

async function closeBrowser(browser) {
  if (!browser) return
  try {
    await browser.cdp.evaluate('window.__furnitureTagStudio?.dispose?.()', 5000)
  } catch {
    // ignore
  }
  browser.cdp.close()
  try {
    browser.proc.kill()
  } catch {
    // ignore
  }
  await fs.rm(browser.profileDir, { recursive: true, force: true }).catch(() => {})
}

async function waitForStudio(cdp, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ready = await cdp.evaluate('Boolean(window.__furnitureTagStudio)', 10_000)
    if (ready) return
    await sleep(150)
  }
  throw new Error('Timed out waiting for window.__furnitureTagStudio to load')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const catalog = await loadFurnitureCatalog()
  await fs.mkdir(opts.outDir, { recursive: true })

  let candidates
  if (opts.mode === 'pilot') {
    candidates = PILOT_GAME_IDS.map((id) => catalog.byId.get(id)).filter(Boolean)
  } else if (opts.mode === 'ids') {
    candidates = opts.ids.map((id) => catalog.byId.get(id)).filter(Boolean)
    const missingIds = opts.ids.filter((id) => !catalog.byId.has(id))
    if (missingIds.length) {
      console.warn(`Warning: unknown gameIds skipped: ${missingIds.join(', ')}`)
    }
  } else if (opts.mode === 'all') {
    candidates = catalog.singlesWithModel
  } else {
    candidates = []
    for (const item of catalog.singlesWithModel) {
      if (!(await fileExists(viewImagePath(item.gameId, opts.outDir)))) {
        candidates.push(item)
      }
    }
  }

  if (opts.limit !== null) {
    candidates = candidates.slice(0, opts.limit)
  }

  if (!candidates.length) {
    console.log('No furniture items need rendering.')
    return
  }

  console.log(
    `Rendering ${candidates.length} furniture sheets via WebGPU (mode=${opts.mode}, preloadBatch=${opts.preloadBatch}) -> ${path.relative(ROOT_DIR, opts.outDir)}`
  )

  const browserPath = await resolveBrowserBinary(opts.browser)
  let vite = null
  let browser = null

  try {
    const baseUrl = opts.url ?? (vite = await startViteServer()).url
    const studioUrl = `${baseUrl}/scripts/furniture-tags/studio.html`

    const initStudio = async () => {
      await waitForStudio(browser.cdp)
      return await browser.cdp.evaluate(
        `window.__furnitureTagStudio.init(${JSON.stringify({ shadingQuality: opts.quality })})`,
        60_000
      )
    }

    const restartStudio = async (reason) => {
      console.warn(`[Studio] Restarting browser session (${reason})...`)
      await closeBrowser(browser)
      browser = await launchBrowser(browserPath, opts.headed, studioUrl)
      return await initStudio()
    }

    browser = await launchBrowser(browserPath, opts.headed, studioUrl)
    const stats = await initStudio()
    console.log(`Studio initialized (backend=${stats.backend}, configs=${stats.configCount}).`)

    let rendered = 0
    let failed = 0
    let sinceReset = 0
    const failedItems = []
    const startedAt = Date.now()

    const isRecoverableStudioError = (msg) =>
      /timed out|crashed|closed|WebGPU|lost|renderSheet|__furnitureTagStudio|Execution context|Cannot read properties of undefined/i.test(
        msg
      )

    const renderSingleItem = async (item, idx, pendingWrites) => {
      const meta = {
        name: item.nameZh,
        iconId: item.iconId,
        sizeCm: item.sizeCm,
      }
      let result
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          result = await browser.cdp.evaluate(
            `window.__furnitureTagStudio.renderSheet(${item.gameId}, ${JSON.stringify(meta)})`,
            45_000
          )
          break
        } catch (error) {
          if (attempt === 0 && isRecoverableStudioError(error.message)) {
            console.warn(
              `[${idx + 1}/${candidates.length}] RETRY ${item.gameId} ${item.nameZh} after studio recovery: ${error.message}`
            )
            await restartStudio(`recover after ${item.gameId}`)
            sinceReset = 0
            continue
          }
          failed++
          failedItems.push({ gameId: item.gameId, name: item.nameZh, reason: error.message })
          console.error(
            `[${idx + 1}/${candidates.length}] FAIL ${item.gameId} ${item.nameZh}: ${error.message}`
          )
          return
        }
      }

      if (!result?.ok || !result.dataUrl) {
        failed++
        failedItems.push({
          gameId: item.gameId,
          name: item.nameZh,
          reason: result?.reason ?? 'unknown',
        })
        console.warn(
          `[${idx + 1}/${candidates.length}] SKIP ${item.gameId} ${item.nameZh}: ${result?.reason ?? 'unknown'}`
        )
        return
      }

      const base64 = result.dataUrl.replace(/^data:image\/\w+;base64,/, '')
      const outPath = viewImagePath(item.gameId, opts.outDir)
      pendingWrites.push(fs.writeFile(outPath, Buffer.from(base64, 'base64')))
      rendered++
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1)
      console.log(
        `[${idx + 1}/${candidates.length}] OK ${item.gameId} ${item.nameZh} (${result.width}x${result.height}, ${elapsedSec}s)`
      )
    }

    for (let start = 0; start < candidates.length; start += opts.preloadBatch) {
      if (opts.batchReset > 0 && sinceReset >= opts.batchReset) {
        await restartStudio(`periodic reset at ${start} items`)
        sinceReset = 0
      }

      const chunk = candidates.slice(start, start + opts.preloadBatch)
      const batchNo = Math.floor(start / opts.preloadBatch) + 1
      console.log(
        `[Batch ${batchNo}] Preloading ${chunk.length} items (${start + 1}..${start + chunk.length})...`
      )

      const preloadPayload = chunk.map((item) => ({
        gameId: item.gameId,
        iconId: item.iconId,
      }))
      try {
        await browser.cdp.evaluate(
          `window.__furnitureTagStudio.preloadBatch(${JSON.stringify(preloadPayload)})`,
          90_000
        )
      } catch (error) {
        console.warn(
          `[Batch ${batchNo}] Preload failed (${error.message}); recovering and rendering items individually...`
        )
        await restartStudio(`preload failure in batch ${batchNo}`)
        sinceReset = 0
      }

      const pendingWrites = []
      for (let j = 0; j < chunk.length; j++) {
        await renderSingleItem(chunk[j], start + j, pendingWrites)
      }

      const [, statsAfter] = await Promise.all([
        Promise.all(pendingWrites),
        browser.cdp.evaluate('window.__furnitureTagStudio.clearBatch()', 30_000).catch(() => null),
      ])
      if (statsAfter) {
        console.log(
          `[Batch ${batchNo}] Cleanup: models=${statsAfter.models}, materials=${statsAfter.materials}`
        )
      }
      sinceReset += chunk.length
    }

    console.log(
      `\nDone: ${rendered} rendered, ${failed} skipped/failed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`
    )
    if (failedItems.length) {
      console.log('Skipped/failed items:', failedItems)
    }
  } finally {
    await closeBrowser(browser)
    if (vite) {
      try {
        vite.proc.kill()
      } catch {
        // ignore
      }
    }
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
