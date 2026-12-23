// Headless Edge WebGPU profiling runner with unquantized timestamp queries & phase snapshots.
// Usage:
//   node scripts/profile-webgpu.mjs [--url http://localhost:5173] [--scene save.json]
//     [--count 1200] [--types 40] [--mode model] [--backend webgpu] [--quality original]
//     [--sweep-ms 2500] [--sweep-hz 240] [--orbit-ms 1500] [--terrain] [--marks] [--headed]
//     [--output R:/_Temp/opencode/profile-report.json]
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const opts = {
    url: null,
    edge: null,
    scene: null,
    count: 1200,
    types: 40,
    mode: 'model',
    backend: 'webgpu',
    quality: 'original',
    terrain: false,
    grass: 'far',
    marks: false,
    headed: false,
    sweepMs: 2500,
    sweepHz: 240,
    orbitMs: 1500,
    timeoutMs: 90_000,
    output: null,
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      return value
    }
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true
        break
      case '--url':
        opts.url = next()
        break
      case '--edge':
        opts.edge = next()
        break
      case '--scene':
        opts.scene = next()
        break
      case '--count':
        opts.count = Math.max(1, Number(next()))
        break
      case '--types':
        opts.types = Math.max(1, Number(next()))
        break
      case '--mode':
        opts.mode = next()
        break
      case '--backend':
        opts.backend = next()
        break
      case '--quality':
        opts.quality = next()
        break
      case '--terrain':
        opts.terrain = true
        break
      case '--no-terrain':
        opts.terrain = false
        break
      case '--grass':
        opts.grass = next()
        break
      case '--marks':
        opts.marks = true
        break
      case '--headed':
        opts.headed = true
        break
      case '--sweep-ms':
        opts.sweepMs = Math.max(0, Number(next()))
        break
      case '--sweep-hz':
        opts.sweepHz = Math.max(1, Number(next()))
        break
      case '--orbit-ms':
        opts.orbitMs = Math.max(0, Number(next()))
        break
      case '--timeout-ms':
        opts.timeoutMs = Math.max(5000, Number(next()))
        break
      case '--output':
        opts.output = next()
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }
  return opts
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function resolveEdgeBinary(explicitPath) {
  if (explicitPath) return explicitPath
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          path.join(os.homedir(), 'AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe'),
        ]
      : ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable']

  for (const candidate of candidates) {
    try {
      await fs.access(candidate)
      return candidate
    } catch {
      // continue
    }
  }
  throw new Error('Microsoft Edge executable not found; pass --edge <path>')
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
  throw new Error(`Timed out waiting for HTTP endpoint ${url}`)
}

async function buildSyntheticGridScene(count, maxTypes) {
  const manifestPath = path.join(root, 'public/assets/furniture-v3/manifest.json')
  const furniturePath = path.join(root, 'public/assets/data/building-momo-furniture.json')

  let modelIds = []
  try {
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
    const furnDb = JSON.parse(await fs.readFile(furniturePath, 'utf8'))
    const fullIdByShort = new Map()
    for (const row of furnDb.d ?? []) {
      const fullId = Number(row[0])
      if (Number.isFinite(fullId)) fullIdByShort.set(fullId % 1_000_000, fullId)
    }
    const candidates = []
    for (const entry of manifest.furniture ?? []) {
      const id = Number(entry.id)
      const fullId = id >= 1_000_000 ? id : fullIdByShort.get(id)
      if (fullId) candidates.push(fullId)
      if (candidates.length >= maxTypes) break
    }
    modelIds = candidates
  } catch {
    // Fallback to common valid IDs if local assets are not synced yet.
    modelIds = [1170000001, 1170000002, 1170000003, 1170000004]
  }

  const cols = Math.ceil(Math.sqrt(count))
  const spacing = 360
  const halfSpan = ((cols - 1) * spacing) / 2
  const items = []

  for (let i = 0; i < count; i++) {
    const col = i % cols
    const row = Math.floor(i / cols)
    const itemId = modelIds[i % modelIds.length]
    items.push({
      ItemID: itemId,
      InstanceID: 1000 + i,
      Location: {
        X: Math.round(col * spacing - halfSpan),
        Y: Math.round(row * spacing - halfSpan),
        Z: (row % 3) * 15,
      },
      Rotation: { Pitch: 0, Yaw: (i * 37) % 360, Roll: 0 },
      Scale: { X: 1, Y: 1, Z: 1 },
      GroupID: 0,
      AttachID: 0,
    })
  }

  return JSON.stringify({
    Name: `SyntheticGrid_${count}x${modelIds.length}`,
    NeedRestore: false,
    PlaceInfo: items,
  })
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
    this.ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    })
  }

  send(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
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
  const cmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const proc = spawn(
    cmd,
    ['exec', 'vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: root,
      env: { ...process.env, VITE_ENABLE_SECURE_MODE: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    }
  )
  const url = `http://127.0.0.1:${port}`
  await waitForHttpReady(url, 30_000)
  return { proc, url }
}

function formatTable(title, snapshot) {
  console.log(`\n=== ${title} ===`)
  const rows = Object.entries(snapshot.phases ?? {}).sort(([a], [b]) => a.localeCompare(b))
  if (rows.length === 0) {
    console.log('  (no phases recorded)')
  } else {
    console.log(
      `  ${'phase'.padEnd(30)} ${'cnt'.padStart(6)} ${'p50ms'.padStart(9)} ${'p95ms'.padStart(9)} ${'maxms'.padStart(9)} ${'totms'.padStart(10)}`
    )
    for (const [name, s] of rows) {
      console.log(
        `  ${name.padEnd(30)} ${String(s.count).padStart(6)} ${s.p50Ms.toFixed(2).padStart(9)} ${s.p95Ms.toFixed(2).padStart(9)} ${s.maxMs.toFixed(2).padStart(9)} ${s.totalMs.toFixed(1).padStart(10)}`
      )
    }
  }
  const counterEntries = Object.entries(snapshot.counters ?? {})
  if (counterEntries.length > 0) {
    console.log('  counters:', counterEntries.map(([k, v]) => `${k}=${v}`).join(', '))
  }
}

async function run() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(
      'Usage: node scripts/profile-webgpu.mjs [--url <url>] [--scene <save.json>] [--count 1200] [--types 40] [--mode model] [--backend webgpu] [--quality original] [--terrain] [--marks] [--headed] [--sweep-ms 2500] [--sweep-hz 240] [--orbit-ms 1500] [--output <report.json>]'
    )
    return
  }

  const edgeBin = await resolveEdgeBinary(opts.edge)
  const sceneJson = opts.scene
    ? await fs.readFile(path.resolve(opts.scene), 'utf8')
    : await buildSyntheticGridScene(opts.count, opts.types)
  const sceneLabel = opts.scene ? path.basename(opts.scene) : `synthetic-${opts.count}.json`

  let vite = null
  let edgeProc = null
  let cdp = null
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-webgpu-prof-'))

  try {
    const baseUrl = opts.url ?? (vite = await startViteServer()).url
    const targetUrl = new URL(baseUrl)
    targetUrl.searchParams.set('bmPerf', opts.marks ? 'marks' : '1')

    const debugPort = await getFreePort()
    const edgeArgs = [
      ...(opts.headed ? [] : ['--headless=new']),
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1600,900',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--enable-unsafe-webgpu',
      '--enable-webgpu-developer-features',
      '--enable-dawn-features=allow_unsafe_apis,timestamp_quantization=false',
      targetUrl.toString(),
    ]

    edgeProc = spawn(edgeBin, edgeArgs, { stdio: 'ignore' })
    const cdpListUrl = `http://127.0.0.1:${debugPort}/json/list`
    await waitForHttpReady(cdpListUrl, 20_000)

    let pageTarget = null
    const targetDeadline = Date.now() + 15_000
    while (Date.now() < targetDeadline && !pageTarget) {
      const targets = await (await fetch(cdpListUrl)).json()
      pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (!pageTarget) await sleep(100)
    }
    if (!pageTarget) throw new Error('No debuggable Edge page target found')

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl)
    await cdp.connect()
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')

    // Wait for app + dev profiler bridge.
    const readyDeadline = Date.now() + opts.timeoutMs
    let appState = null
    while (Date.now() < readyDeadline) {
      appState = await cdp.evaluate('window.__bmPerf?.dev?.getState?.() ?? null')
      if (appState?.isAppReady) break
      await sleep(150)
    }
    if (!appState?.isAppReady) {
      throw new Error('Timed out waiting for BuildingMomo app readiness (ensure Vite dev server)')
    }

    await cdp.evaluate(
      `window.__bmPerf.dev.setViewportConfig(${JSON.stringify({
        threeDisplayMode: opts.mode,
        renderBackend: opts.backend,
        renderQuality: opts.quality,
        homeTerrainEnabled: opts.terrain,
        homeGrassDistance: opts.grass,
        showFurnitureTooltip: true,
        onDemandRendering: true,
      })})`
    )
    await sleep(250)

    await cdp.evaluate('window.__bmPerf.reset()')
    const importRes = await cdp.evaluate(
      `window.__bmPerf.dev.importJson(${JSON.stringify(sceneJson)}, ${JSON.stringify(sceneLabel)})`
    )
    if (!importRes?.success) {
      throw new Error(`Scene import failed: ${importRes?.error ?? 'unknown error'}`)
    }

    // Wait for loading & first-frame settle.
    const settleDeadline = Date.now() + opts.timeoutMs
    let stableFrames = 0
    while (Date.now() < settleDeadline) {
      const probe = await cdp.evaluate(`(() => {
        const s = window.__bmPerf.dev.getState()
        const snap = window.__bmPerf.snapshot()
        return {
          isLoading: s.isLoading,
          activeRenderBackend: s.activeRenderBackend,
          threeDisplayMode: s.threeDisplayMode,
          itemCount: s.itemCount,
          frameCount: snap.phases['frame.total']?.count ?? 0,
        }
      })()`)
      if (!probe.isLoading && probe.frameCount > 0) {
        stableFrames++
        if (stableFrames >= 4) break
      } else {
        stableFrames = 0
      }
      await sleep(250)
    }

    const finalState = await cdp.evaluate('window.__bmPerf.dev.getState()')
    const loadSnapshot = await cdp.evaluate('window.__bmPerf.snapshot()')

    const canvasRect = await cdp.evaluate(`(() => {
      const canvas = document.querySelector('canvas')
      if (!canvas) return null
      const r = canvas.getBoundingClientRect()
      return { left: r.left, top: r.top, width: r.width, height: r.height }
    })()`)

    let hoverSnapshot = null
    if (opts.sweepMs > 0 && canvasRect && canvasRect.width > 10 && canvasRect.height > 10) {
      await cdp.evaluate('window.__bmPerf.reset()')
      const intervalMs = Math.max(1, 1000 / opts.sweepHz)
      const steps = Math.max(10, Math.round(opts.sweepMs / intervalMs))
      const startAt = performance.now()
      for (let i = 0; i < steps; i++) {
        const t = i / steps
        const x =
          canvasRect.left + canvasRect.width * (0.2 + 0.6 * (0.5 + 0.5 * Math.sin(t * Math.PI * 6)))
        const y =
          canvasRect.top + canvasRect.height * (0.2 + 0.6 * (0.5 + 0.5 * Math.cos(t * Math.PI * 4)))
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: Math.round(x),
          y: Math.round(y),
          buttons: 0,
        })
        const targetTime = startAt + (i + 1) * intervalMs
        const wait = targetTime - performance.now()
        if (wait >= 1) await sleep(wait)
      }
      await sleep(250)
      hoverSnapshot = await cdp.evaluate('window.__bmPerf.snapshot()')
    }

    let orbitSnapshot = null
    if (opts.orbitMs > 0 && canvasRect && canvasRect.width > 10 && canvasRect.height > 10) {
      await cdp.evaluate('window.__bmPerf.reset()')
      const cx = Math.round(canvasRect.left + canvasRect.width * 0.5)
      const cy = Math.round(canvasRect.top + canvasRect.height * 0.5)
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        button: 'middle',
        buttons: 4,
        x: cx,
        y: cy,
        clickCount: 1,
      })
      const steps = Math.max(15, Math.round(opts.orbitMs / 16))
      for (let i = 1; i <= steps; i++) {
        const angle = (i / steps) * Math.PI * 2
        const x = Math.round(cx + Math.sin(angle) * 180)
        const y = Math.round(cy + Math.cos(angle) * 45)
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          button: 'middle',
          buttons: 4,
          x,
          y,
        })
        await sleep(16)
      }
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        button: 'middle',
        buttons: 0,
        x: cx,
        y: cy,
        clickCount: 1,
      })
      await sleep(300)
      orbitSnapshot = await cdp.evaluate('window.__bmPerf.snapshot()')
    }

    const report = {
      scene: sceneLabel,
      options: {
        mode: opts.mode,
        backend: opts.backend,
        quality: opts.quality,
        terrain: opts.terrain,
        count: opts.count,
        types: opts.types,
        sweepMs: opts.sweepMs,
        sweepHz: opts.sweepHz,
        orbitMs: opts.orbitMs,
      },
      state: finalState,
      load: loadSnapshot,
      hoverSweep: hoverSnapshot,
      orbitSweep: orbitSnapshot,
    }

    console.log('\nBuildingMomo WebGPU Profile Summary')
    console.log(
      `  scene=${sceneLabel} items=${finalState.itemCount} backend=${finalState.activeRenderBackend} mode=${finalState.threeDisplayMode} quality=${finalState.renderQuality} terrain=${finalState.homeTerrainEnabled} grass=${finalState.homeGrassDistance}`
    )
    formatTable('1. Scene Load & First Frame', loadSnapshot)
    if (hoverSnapshot)
      formatTable(`2. Hover Sweep (${opts.sweepMs}ms @ ${opts.sweepHz}Hz)`, hoverSnapshot)
    if (orbitSnapshot) formatTable(`3. Orbit Sweep (${opts.orbitMs}ms)`, orbitSnapshot)

    if (opts.output) {
      const outPath = path.resolve(opts.output)
      await fs.mkdir(path.dirname(outPath), { recursive: true })
      await fs.writeFile(outPath, JSON.stringify(report, null, 2))
      console.log(`\nReport written to ${outPath}`)
    }
  } finally {
    cdp?.close()
    edgeProc?.kill()
    vite?.proc?.kill()
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }
}

run().catch((err) => {
  console.error('[profile-webgpu]', err)
  process.exitCode = 1
})
