/**
 * USM 真实浏览器播放矩阵测试的支撑工具：
 * - 本地服务复用 / 自动拉起（参数对齐 scripts/launcher.ps1）
 * - Chrome/Edge 可执行文件查找与 CDP 端口分配
 * - 本机游戏目录 USM 盘点（复用 src/utils/usmKey.ts 选 key 逻辑）与抽样
 */
import { Buffer } from 'node:buffer'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { selectUsmKey } from '../../src/utils/usmKey.ts'

export const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))

export const sleep = ms => new Promise(r => setTimeout(r, ms))

/** 与 server/server.mjs 的 GAME_DIRS / GAME_VIDEO_DIRS / GAME_ROOT_MARKER 保持一致 */
export const GAME_LAYOUT = {
  hkrpg: {
    envKey: 'HSR_GAME_DIR',
    defaultRoot: 'E:/miHoYo Launcher/games/Star Rail Game',
    marker: 'StarRail_Data',
    videoDirs: ['StarRail_Data/Persistent/Video/Windows', 'StarRail_Data/StreamingAssets/Video/Windows'],
  },
  hk4e: {
    envKey: 'HK4E_GAME_DIR',
    defaultRoot: 'E:/Genshin Impact bilibili/games/Genshin Impact Game',
    marker: 'YuanShen_Data',
    videoDirs: ['YuanShen_Data/Persistent/VideoAssets/StandaloneWindows64', 'YuanShen_Data/StreamingAssets/VideoAssets/StandaloneWindows64'],
  },
  nap: {
    envKey: 'NAP_GAME_DIR',
    defaultRoot: 'E:/miHoYo Launcher/games/ZenlessZoneZero Game',
    marker: 'ZenlessZoneZero_Data',
    videoDirs: ['ZenlessZoneZero_Data/Persistent/Video/HD', 'ZenlessZoneZero_Data/StreamingAssets/Video/HD'],
  },
  hyg: {
    envKey: 'HYG_GAME_DIR',
    defaultRoot: 'E:/miHoYo Launcher/games/PetitPlanet Game',
    marker: 'PetitPlanet_Data',
    videoDirs: ['PetitPlanet_Data/Persistent/GenerateAssets/VideoAssets', 'PetitPlanet_Data/StreamingAssets/GenerateAssets/VideoAssets'],
  },
}

export function resolveGameRoots(cliGameDirs = {}) {
  const roots = {}
  for (const [game, layout] of Object.entries(GAME_LAYOUT)) {
    const dir = cliGameDirs[game] || process.env[layout.envKey] || layout.defaultRoot
    const markerOk = fs.existsSync(path.join(dir, layout.marker))
    if (markerOk)
      roots[game] = dir
  }
  return roots
}

async function isHttpOk(url, validate, timeoutMs = 2500) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const res = await fetch(url, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok)
      return false
    if (!validate)
      return true
    const text = await res.text()
    return validate(text)
  }
  catch {
    return false
  }
}

/**
 * 确保服务可用：已在运行的直接复用（绝不在结束时关闭），缺失且 allowStart 时自动拉起。
 */
export async function ensureServices({ apiUrl, webUrl, allowStart = true, logDir }) {
  fs.mkdirSync(logDir, { recursive: true })
  const spawned = []
  const apiPort = new URL(apiUrl).port || (new URL(apiUrl).protocol === 'https:' ? '443' : '80')
  const webPort = new URL(webUrl).port || '80'
  const webHost = new URL(webUrl).hostname

  async function waitReady(check, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await check())
        return
      await sleep(400)
    }
    throw new Error(`${label} 在 ${Math.round(timeoutMs / 1000)}s 内未就绪`)
  }

  const apiCheck = () => isHttpOk(`${apiUrl}/api/games`, (text) => {
    try {
      JSON.parse(text)
      return true
    }
    catch {
      return false
    }
  })
  const webCheck = () => isHttpOk(`${webUrl}/`, text => text.includes('id="app"'))

  if (!(await apiCheck())) {
    if (!allowStart)
      throw new Error(`数据服务不可达: ${apiUrl}/api/games（未开启自动启动）`)
    console.log(`[setup] 数据服务未运行，自动启动 ${apiUrl} ...`)
    const logFd = fs.openSync(path.join(logDir, 'server.log'), 'w')
    const proc = spawn(process.execPath, [
      path.join(repoRoot, 'server', 'server.mjs'),
      '--host',
      '127.0.0.1',
      '--port',
      String(apiPort),
    ], { cwd: repoRoot, stdio: ['ignore', logFd, logFd], windowsHide: true })
    fs.closeSync(logFd)
    spawned.push(proc)
    await waitReady(apiCheck, 30000, '数据服务')
  }
  else {
    console.log(`[setup] 复用已运行的数据服务 ${apiUrl}`)
  }

  if (!(await webCheck())) {
    if (!allowStart)
      throw new Error(`前端服务不可达: ${webUrl}（未开启自动启动）`)
    console.log(`[setup] 前端服务未运行，自动启动 vite dev ${webUrl} (VITE_API_BASE=${apiUrl}) ...`)
    const logFd = fs.openSync(path.join(logDir, 'web.log'), 'w')
    const proc = spawn(process.execPath, [
      path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
      '--host',
      webHost === 'localhost' ? '127.0.0.1' : webHost,
      '--port',
      String(webPort),
      '--strictPort',
    ], {
      cwd: repoRoot,
      env: { ...process.env, VITE_API_BASE: apiUrl },
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    })
    fs.closeSync(logFd)
    spawned.push(proc)
    await waitReady(webCheck, 45000, '前端服务')
  }
  else {
    console.log(`[setup] 复用已运行的前端服务 ${webUrl}`)
  }

  return {
    spawned,
    async stop() {
      for (const proc of spawned) {
        if (!proc.killed) {
          try {
            proc.kill('SIGTERM')
          }
          catch {}
        }
      }
      await sleep(500)
      for (const proc of spawned) {
        if (proc.exitCode === null) {
          try {
            proc.kill('SIGKILL')
          }
          catch {}
        }
      }
    },
  }
}

export function findBrowserExecutable(explicit) {
  const candidates = [
    explicit,
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean)
  for (const p of candidates) {
    if (fs.existsSync(p))
      return p
  }
  throw new Error('未找到 Chrome/Edge，请通过 --chrome=<path> 或环境变量 CHROME_PATH 指定')
}

export async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

/** 杀掉整个浏览器进程树并等其退出: Windows 单杀主进程会留下握着 profile 句柄的 utility 子进程 */
async function killBrowserTree(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null)
    return
  try {
    if (process.platform === 'win32')
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    else
      proc.kill('SIGKILL')
  }
  catch {
    try {
      proc.kill('SIGKILL')
    }
    catch {}
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    await Promise.race([
      new Promise(resolve => proc.once('exit', resolve)),
      sleep(5000),
    ])
  }
}

export async function launchBrowser({ executable, port, profileDir, headless = true }) {
  const proc = spawn(executable, [
    ...(headless ? ['--headless=new'] : []),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1400,900',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true })

  let wsUrl = null
  const deadline = Date.now() + 20000
  while (Date.now() < deadline && !wsUrl) {
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
      wsUrl = list.find(t => t.type === 'page')?.webSocketDebuggerUrl
    }
    catch {}
    if (!wsUrl)
      await sleep(200)
  }
  if (!wsUrl) {
    await killBrowserTree(proc)
    throw new Error('Chrome CDP 连接超时')
  }

  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = rej
  })

  let seq = 0
  const pending = new Map()
  const listeners = new Set()

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    }
    else if (msg.method) {
      for (const fn of listeners)
        fn(msg.method, msg.params)
    }
  }

  function send(method, params = {}) {
    const id = ++seq
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async function evaluate(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }

  async function close() {
    try {
      ws.close()
    }
    catch {}
    try {
      await killBrowserTree(proc)
      // 子进程退出后句柄释放可能仍有延迟, 异步重试等待释放; 清理失败只告警, 不影响已得出的测试结果
      for (let attempt = 0; attempt < 15; attempt++) {
        try {
          fs.rmSync(profileDir, { recursive: true, force: true })
          return
        }
        catch (err) {
          if (attempt === 14) {
            console.warn(`[e2e] 清理浏览器临时目录失败 (保留待系统清理): ${profileDir} (${err.code || err.message})`)
            return
          }
          await sleep(300)
        }
      }
    }
    catch (err) {
      console.warn(`[e2e] 关闭浏览器清理异常: ${err.message}`)
    }
  }

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })

  return {
    proc,
    send,
    evaluate,
    on: fn => listeners.add(fn),
    close,
  }
}

export function cmpVersion(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d)
      return d
  }
  return 0
}

function getEntryCandidates(fileVersions, entryVersion, availableVersions, allGameVersions) {
  const idx = availableVersions.indexOf(entryVersion)
  const nextAvailChange = idx >= 0 && idx + 1 < availableVersions.length ? availableVersions[idx + 1] : null
  const nextDeletion = fileVersions
    .filter(v => v.state === 'DELETED' && cmpVersion(v.version, entryVersion) > 0)
    .map(v => v.version)
    .sort(cmpVersion)[0] ?? null
  const nextChange = [nextAvailChange, nextDeletion].filter(Boolean).sort(cmpVersion)[0] ?? null
  return allGameVersions.filter((gv) => {
    if (cmpVersion(gv, entryVersion) < 0)
      return false
    if (nextChange && cmpVersion(gv, nextChange) >= 0)
      return false
    return true
  })
}

function walkUsm(dir, base, out) {
  if (!fs.existsSync(dir))
    return
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory())
      walkUsm(p, base, out)
    else if (/\.usm$/i.test(e.name))
      out.push({ abs: p, suffix: path.relative(base, p).split(path.sep).join('/') })
  }
}

function rawFormat(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(384 * 1024)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    const b = buf.subarray(0, n)
    for (let i = 0; i < b.length - 4; i++) {
      if (b[i] === 0x44 && b[i + 1] === 0x4B && b[i + 2] === 0x49 && b[i + 3] === 0x46)
        return 'vp9'
    }
    let zeros = 0
    let mpeg = 0
    for (let i = 0; i < b.length - 4; i++) {
      if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 0 && b[i + 3] === 1)
        zeros++
      else if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1 && b[i + 3] === 0xB3)
        mpeg++
    }
    if (mpeg > 0)
      return 'mpeg1'
    if (zeros > 5)
      return 'h264'
    return 'unknown'
  }
  finally {
    fs.closeSync(fd)
  }
}

export function keyModeOf(entry) {
  if (!entry)
    return 'none'
  if (typeof entry === 'string')
    return entry === '0000000000000000' ? 'plain' : 'mask-str'
  if ('mask' in entry)
    return 'mask-obj'
  if ('aes' in entry)
    return entry.audio ? 'aes+audio' : 'aes'
  return 'other'
}

export function mediaQuery(rec) {
  const p = new URLSearchParams({ game: rec.game, file: rec.path, content_version: rec.entryVersion })
  if (rec.directUrl)
    p.set('url', rec.directUrl)
  if (rec.bestChunkVersion)
    p.set('version', rec.bestChunkVersion)
  if (rec.md5)
    p.set('expected_md5', rec.md5)
  if (rec.size != null)
    p.set('expected_size', String(rec.size))
  return p
}

/**
 * 盘点本机游戏目录中「能在 UsmHistory 中找到对应版本条目且可在线获取」的 USM 候选。
 * 返回 { byGame: Record<game, rows>, missingGames: string[], roots }
 */
export function inventoryLocalUsm(gameRoots) {
  const byGame = {}
  const missingGames = []
  for (const game of Object.keys(GAME_LAYOUT)) {
    const root = gameRoots[game]
    if (!root) {
      missingGames.push(game)
      continue
    }
    const pkgDir = path.join(repoRoot, 'pkg_version')
    const versionsPath = path.join(pkgDir, `${game}_versions.json`)
    const historyPath = path.join(pkgDir, 'usm', `${game}_history.json`)
    const keysPath = path.join(pkgDir, 'usm', `${game}_keys.json`)
    if (!fs.existsSync(versionsPath) || !fs.existsSync(historyPath) || !fs.existsSync(keysPath)) {
      console.warn(`[inventory] ${game} 缺少 pkg_version 元数据，跳过`)
      missingGames.push(game)
      continue
    }
    const versions = JSON.parse(fs.readFileSync(versionsPath, 'utf8'))
    const history = JSON.parse(fs.readFileSync(historyPath, 'utf8'))
    const keys = JSON.parse(fs.readFileSync(keysPath, 'utf8'))
    const kbpPath = path.join(pkgDir, 'usm', `${game}_keys_by_path.json`)
    const kvPath = path.join(pkgDir, 'usm', `${game}_keys_versions.json`)
    const kbpRaw = fs.existsSync(kbpPath) ? JSON.parse(fs.readFileSync(kbpPath, 'utf8')) : null
    const library = {
      keys,
      pathKeys: kbpRaw ? (kbpRaw.keys ?? kbpRaw) : null,
      versionKeys: fs.existsSync(kvPath) ? JSON.parse(fs.readFileSync(kvPath, 'utf8')) : null,
    }
    const allVersions = Object.keys(versions).sort(cmpVersion)

    const local = []
    for (const sub of GAME_LAYOUT[game].videoDirs) {
      const base = path.join(root, sub)
      walkUsm(base, base, local)
    }
    const pathBySuffix = new Map()
    for (const hp of Object.keys(history)) {
      const rel = hp
        .replace(/^[^/]+\/(?:StreamingAssets|Persistent)\//, '')
        .replace(/^(?:VideoAssets\/StandaloneWindows64|Video\/Windows|Video\/HD|GenerateAssets\/VideoAssets)\//, '')
      pathBySuffix.set(rel.toLowerCase(), hp)
    }

    const rows = []
    const seenPath = new Set()
    for (const f of local) {
      const hp = pathBySuffix.get(f.suffix.toLowerCase())
      if (!hp || seenPath.has(hp))
        continue
      seenPath.add(hp)
      const rec = history[hp]
      const fvs = [...(rec.versions ?? [])].sort((a, b) => cmpVersion(a.version, b.version))
      const avail = fvs.filter(v => v.state === 'AVAILABLE').map(v => v.version).sort(cmpVersion)
      let picked = null
      for (let i = fvs.length - 1; i >= 0; i--) {
        const entry = fvs[i]
        if (entry.state !== 'AVAILABLE')
          continue
        const candidates = getEntryCandidates(fvs, entry.version, avail, allVersions)
        let direct = null
        let bestChunk = null
        for (let j = candidates.length - 1; j >= 0; j--) {
          const gv = candidates[j]
          if (!direct && versions[gv]?.decompressed_path)
            direct = `${versions[gv].decompressed_path.replace(/\/$/, '')}/${hp}`
          if (!bestChunk && versions[gv]?.chunk)
            bestChunk = gv
          if (direct && bestChunk)
            break
        }
        const key = selectUsmKey(library, hp, entry.version)
        if (key && (direct || bestChunk)) {
          picked = { entry, directUrl: direct, bestChunk, key }
          break
        }
      }
      if (!picked)
        continue
      const st = fs.statSync(f.abs)
      rows.push({
        game,
        path: hp,
        filename: rec.filename,
        abs: f.abs,
        localSize: st.size,
        entryVersion: picked.entry.version,
        md5: picked.entry.md5,
        size: picked.entry.size,
        directUrl: picked.directUrl,
        bestChunkVersion: picked.bestChunk,
        keyMode: keyModeOf(picked.key),
        raw: rawFormat(f.abs),
      })
    }
    byGame[game] = rows
  }
  return { byGame, missingGames }
}
