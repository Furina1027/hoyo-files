/**
 * hoyo-files 本地数据服务器 (零依赖 Node)
 *
 * 静态托管 pkg_version 数据仓库, 供前端 (VITE_API_BASE) 使用:
 *   GET /{game}_versions.json
 *   GET /chunk/{game}_{version}.json
 *   GET /{game}/{version}/pkg_version
 *   GET /predownload/{game}.json
 *
 * 用法: node server/server.mjs [--port 8787] [--data ../pkg_version]
 * 数据仓库默认位于本仓库根目录: <hoyo-files>/pkg_version
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

import { assembleUsmFromChunks, detectUsmBytes, detectUsmFormat, downloadPredownloadFiles, gameStatus, GAMES, predownloadChunkInfo, predownloadDir, predownloadSummary, readJsonCached, refreshGame, updateUsmHistory, usmBytesToMkv, usmBytesToMp4, usmBytesToWebm } from './refresh.mjs'
import { allowedHost, existingFileWithin, fetchCdn, isSafeRelPath, isSafeVersion, isWithin, originAllowed, safeDirectUrl } from './security.mjs'
import { fileMatches, saveResponse } from './filesystem.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const args = process.argv.slice(2)
function argValue(name, fallback) {
  const idx = args.indexOf(name)
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback
}

const PORT = Number(argValue('--port', process.env.PORT || 8787))
const DATA_ROOT = path.resolve(__dirname, argValue('--data', '../pkg_version'))
const HOST = argValue('--host', '127.0.0.1')
const ALLOWED_HOSTS = argValue('--allow-host', '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
if (!['0.0.0.0', '::', '127.0.0.1', 'localhost', '::1'].includes(HOST))
  ALLOWED_HOSTS.push(HOST.toLowerCase())

// ---- 本地游戏文件回退（USM 视频）----
// 游戏实际播放的可能是 Persistent 热更副本（如崩铁 Act3060/3070，其 VIDEO_HDRINFO
// nonce 与 CDN/StreamingAssets 基线版不同，密钥只对热更副本有效），因此 USM 一律
// 优先读本地游戏文件：Persistent → StreamingAssets → （否则走 CDN/chunk）。
// 目录表按游戏配置；游戏安装位置可用环境变量 HSR_GAME_DIR / HK4E_GAME_DIR / NAP_GAME_DIR / HYG_GAME_DIR 覆盖。
const GAME_DIRS = {
  hkrpg: process.env.HSR_GAME_DIR || 'E:/miHoYo Launcher/games/Star Rail Game',
  hk4e: process.env.HK4E_GAME_DIR || 'E:/Genshin Impact bilibili/games/Genshin Impact Game',
  nap: process.env.NAP_GAME_DIR || 'E:/miHoYo Launcher/games/ZenlessZoneZero Game',
  hyg: process.env.HYG_GAME_DIR || 'E:/miHoYo Launcher/games/PetitPlanet Game',
}
const GAME_VIDEO_DIRS = {
  hkrpg: ['StarRail_Data/Persistent/Video/Windows', 'StarRail_Data/StreamingAssets/Video/Windows'],
  hk4e: ['YuanShen_Data/Persistent/VideoAssets/StandaloneWindows64', 'YuanShen_Data/StreamingAssets/VideoAssets/StandaloneWindows64'],
  nap: ['ZenlessZoneZero_Data/Persistent/Video/HD', 'ZenlessZoneZero_Data/StreamingAssets/Video/HD'],
  // 星布谷地: 目前一阶段不播放, 目录先按 StreamingAssets 基线预留 (二阶段验证 Persistent 路径)
  hyg: ['PetitPlanet_Data/Persistent/GenerateAssets/VideoAssets', 'PetitPlanet_Data/StreamingAssets/GenerateAssets/VideoAssets'],
}
const GAME_NAMES = {
  hkrpg: '崩坏：星穹铁道',
  hk4e: '原神',
  nap: '绝区零',
  hyg: '星布谷地',
}

// ---- 入口安全校验 ----
// 本服务绑定回环, 但能读游戏目录、写下载目录, 一旦 CORS 放开 '*' 任何网页都能
// 直接调用全部 API。因此所有来自客户端的路径类参数都必须过白名单/清洗:
//   1) Origin 只放行回环来源 (vite dev / 本机自访问), 其余 403;
//   2) 直链 url 参数只接受官方 CDN 域名 (否则等于开放 SSRF: usm-proxy 会把
//      上游响应原样回传, 可借本机读内网/云元数据);
//   3) game_dir 必须包含对应游戏的 *_Data 目录, USM 相对路径逐段拒绝 '..';
//   4) game/gameId 只认 GAMES 白名单 (route 参数经 safeDecode 可解出 '../')。

/** game_dir 必须是对应游戏的安装根目录 (含 *_Data), 否则视为无效, 回退内置 GAME_DIRS */
const GAME_ROOT_MARKER = {
  hk4e: 'YuanShen_Data',
  hkrpg: 'StarRail_Data',
  nap: 'ZenlessZoneZero_Data',
  hyg: 'PetitPlanet_Data',
}

async function sanitizeGameDir(game, raw) {
  const dir = String(raw ?? '').trim()
  if (!dir)
    return null
  const marker = GAME_ROOT_MARKER[game]
  // 仅接受盘符绝对路径 (拒绝 UNC, 避免借服务探测网络共享)
  if (!marker || !/^[a-zA-Z]:[\\/]/.test(dir))
    return null
  try {
    return (await fs.promises.stat(path.join(dir, marker))).isDirectory() ? await fs.promises.realpath(dir) : null
  }
  catch {
    return null
  }
}

/** game/gameId 只认 GAMES 白名单; 未知返回 '' */
function knownGameId(raw) {
  const id = String(raw ?? '')
  return Object.hasOwn(GAMES, id) ? id : ''
}

// 67_test 的旧兼容映射只保留给显式 alias=1 请求；精确历史版本请求永远不替换资源。
const USM_BACKEND_ALIASES = {
  hk4e: {
    'video_reunion_67_test.usm': {
      file: 'Video_Reunion_67.usm',
      version: '6.7.0',
      fallbackFile: 'YuanShen_Data/StreamingAssets/VideoAssets/StandaloneWindows64/Video_Reunion_67.usm',
    },
  },
}

function resolveUsmBackendRequest(game, file, version = '', allowAlias = false) {
  const original = String(file ?? '')
  const normalized = original.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  const alias = USM_BACKEND_ALIASES[game]?.[base]
  if (!alias || !allowAlias)
    return { file: original, version, aliased: false }

  const marker = '/StandaloneWindows64/'
  const markerIndex = normalized.lastIndexOf(marker)
  let aliasedFile
  if (markerIndex !== -1)
    aliasedFile = `${normalized.slice(0, markerIndex + marker.length)}${alias.file}`
  else if (normalized.includes('/'))
    aliasedFile = `${normalized.slice(0, normalized.lastIndexOf('/') + 1)}${alias.file}`
  else
    aliasedFile = alias.fallbackFile

  return { file: aliasedFile, version: alias.version || version, aliased: true }
}

/**
 * 从请求的 file 里剥出「相对视频根」的路径，用于同根内精确命中。
 * 例: ZenlessZoneZero_Data/StreamingAssets/Video/HD/Yorozuya/Skyscraper/X.usm + 视频根
 *     ZenlessZoneZero_Data/StreamingAssets/Video/HD  →  Yorozuya/Skyscraper/X.usm
 * 识别不出已知视频根时返回 null，由调用方把多段路径作为相对路径精确查找。
 */
function relWithinVideoRoots(file, dirs) {
  const norm = String(file).replace(/\\/g, '/').replace(/^\/+/, '')
  const normalizedLower = norm.toLowerCase()
  for (const sub of dirs) {
    const s = String(sub).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!s) continue
    const lower = s.toLowerCase()
    if (normalizedLower === lower) return ''
    if (normalizedLower.startsWith(`${lower}/`)) return norm.slice(s.length + 1)
    const idx = normalizedLower.indexOf(`/${lower}/`)
    if (idx !== -1) return norm.slice(idx + s.length + 2)
  }
  return null
}

/**
 * 本地游戏目录的 USM 文件索引缓存: rootDir -> { at, byName, byLower }。
 * 递归兜底（绝区零等分层目录）改为先建一次索引，避免「每个文件都遍历整棵树」。
 * 用短 TTL 而非永久缓存，游戏热更/删除文件后最多 30 秒自行失效。
 */
const LOCAL_DIR_INDEX_TTL = 30_000
const localDirIndexCache = new Map()

async function localDirIndex(rootDir) {
  const now = Date.now()
  const hit = localDirIndexCache.get(rootDir)
  if (hit && now - hit.at < LOCAL_DIR_INDEX_TTL) return hit.promise
  const promise = (async () => {
    const byName = new Map(), byLower = new Map()
    const stack = [rootDir]
    let scanned = 0
    while (stack.length && scanned < 200_000) {
      const cur = stack.pop()
      let entries
      try { entries = await fs.promises.readdir(cur, { withFileTypes: true }) }
      catch { continue }
      for (const entry of entries) {
        scanned++
        if (scanned > 200_000) break
        const target = path.join(cur, entry.name)
        if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(target)
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.usm')) {
          const lower = entry.name.toLowerCase()
          if (!byName.has(entry.name)) byName.set(entry.name, [])
          if (!byLower.has(lower)) byLower.set(lower, [])
          byName.get(entry.name).push(target)
          byLower.get(lower).push(target)
        }
      }
    }
    return { byName, byLower }
  })()
  localDirIndexCache.delete(rootDir)
  localDirIndexCache.set(rootDir, { at: now, promise })
  while (localDirIndexCache.size > 8) localDirIndexCache.delete(localDirIndexCache.keys().next().value)
  return promise
}

/** 视频根属于哪一类（用于日志与前端展示本地来源） */
function localRootKind(sub) {
  return String(sub).includes('Persistent') ? 'Persistent' : 'StreamingAssets'
}

async function pathExists(p) {
  try {
    await fs.promises.stat(p)
    return true
  }
  catch {
    return false
  }
}

/**
 * 有限并发地跑 fn(items[i], i)，保持结果顺序。
 * /api/usm-local-files 一次几百个路径的探测用，避免 Promise.all 全量并发
 * 打爆磁盘，也避免纯串行把事件循环外的等待时间拉长。
 */
async function mapPool(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * 定位本地游戏里的 USM 文件 —— 只探测存在性，不读字节
 * （批量探测数百个文件时，读盘代价不可接受）。
 *
 * 顺序与取字节时完全一致：视频根按目录表顺序（Persistent 热更 → StreamingAssets），
 * 根内先按请求路径精确命中（同名文件很多，只认文件名会拿错那一份），
 * 再按文件名直查，最后递归兜底（路径尾部一致的那一份优先）。
 *
 * 返回 { path, root, kind, how } 或 null。
 */
async function locateLocalUsm(game, file, customRoot = null, identity = {}) {
  const root = customRoot || GAME_DIRS[game]
  const dirs = GAME_VIDEO_DIRS[game]
  if (!root || !dirs || !isSafeRelPath(file)) return null
  const norm = file.replace(/\\/g, '/')
  const base = path.basename(norm)
  if (!base.toLowerCase().endsWith('.usm')) return null
  const rel = relWithinVideoRoots(norm, dirs) ?? (norm.includes('/') ? norm : null)
  if (rel !== null && !isSafeRelPath(rel)) return null
  const gameRoot = await fs.promises.realpath(root).catch(() => null)
  if (!gameRoot) return null
  const roots = []
  for (const sub of dirs) {
    const dir = await fs.promises.realpath(path.join(root, sub)).catch(() => null)
    if (dir && isWithin(gameRoot, dir)) roots.push({ dir, sub })
  }
  const hit = (p, sub, how) => ({ path: p, root: sub, kind: localRootKind(sub), how })
  const verifiedFile = async (dir, candidate) => {
    const verified = await existingFileWithin(dir, candidate)
    if (!verified || !await matchesLocalIdentity(verified, identity)) return null
    return verified
  }
  for (const { dir, sub } of roots) {
    if (!rel) continue
    const exact = await verifiedFile(dir, path.join(dir, rel))
    if (exact) return hit(exact, sub, '')
  }
  // 路径请求无法命中时不允许退回另一个目录的同名文件。
  if (rel !== null) return null
  for (const { dir, sub } of roots) {
    const exact = await verifiedFile(dir, path.join(dir, base))
    if (exact) return hit(exact, sub, '')
  }
  for (const { dir, sub } of roots) {
    const { byName, byLower } = await localDirIndex(dir)
    const hits = byName.get(base) ?? byLower.get(base.toLowerCase()) ?? []
    const verified = (await mapPool(hits, 4, candidate => verifiedFile(dir, candidate))).filter(Boolean)
    if (verified.length === 1) return hit(verified[0], sub, '(递归)')
    if (verified.length > 1) return null
  }
  return null
}

/**
 * 本地 USM 完整字节缓存: 播放/导出一次会话里同一文件会被 usm-detect →
 * usm-webm/usm-mp4 → usm-proxy(音频提取) 依次完整读取，几百 MB 的文件
 * 每次都 readFileSync 既慢又阻塞。键含 mtime/size，游戏热更替换文件后自动失效。
 * 只放最近 2 个文件且总量受限；缓存条目被调用方只读（解密/解析均先拷贝），共享安全。
 */
const LOCAL_USM_CACHE_MAX_ENTRIES = 2
const LOCAL_USM_CACHE_MAX_BYTES = 256 * 1024 * 1024
const localUsmCache = new Map() // key -> Uint8Array
const localUsmReads = new Map()

function localUsmCacheKey(p, stat) {
  return `${p}|${stat.mtimeMs}|${stat.ctimeMs}|${stat.size}|${stat.ino}`
}

const localIdentityCache = new Map()
async function matchesLocalIdentity(file, { size, md5, signal, requireIdentity = false } = {}) {
  if (requireIdentity && !md5) return false
  if (!md5 && size == null) return true
  signal?.throwIfAborted()
  const stat = await fs.promises.stat(file)
  if (size != null && stat.size !== size) return false
  if (!md5) return true
  const key = `${localUsmCacheKey(file, stat)}|${md5}`
  if (localIdentityCache.has(key)) return localIdentityCache.get(key)
  const matches = await fileMatches(file, size, md5, signal)
  localIdentityCache.set(key, matches)
  while (localIdentityCache.size > 256) localIdentityCache.delete(localIdentityCache.keys().next().value)
  return matches
}

function localUsmCacheGet(key) {
  const hit = localUsmCache.get(key)
  if (!hit)
    return null
  // LRU 触碰: 删除再插入，保持 Map 迭代顺序 = 最旧在前
  localUsmCache.delete(key)
  localUsmCache.set(key, hit)
  return hit
}

function localUsmCachePut(key, bytes) {
  if (bytes.length > LOCAL_USM_CACHE_MAX_BYTES) return
  localUsmCache.set(key, bytes)
  let total = 0
  for (const v of localUsmCache.values())
    total += v.length
  while (localUsmCache.size > LOCAL_USM_CACHE_MAX_ENTRIES
    || total > LOCAL_USM_CACHE_MAX_BYTES) {
    const oldest = localUsmCache.keys().next().value
    const evicted = localUsmCache.get(oldest)
    localUsmCache.delete(oldest)
    total -= evicted.length
  }
}

async function fetchLocalUsm(game, file, log = () => {}, customRoot = null, identity = {}) {
  const found = await locateLocalUsm(game, file, customRoot, identity)
  if (!found)
    return null
  let stat
  try {
    stat = await fs.promises.stat(found.path)
  }
  catch {
    return null
  }
  const key = localUsmCacheKey(found.path, stat)
  let bytes = localUsmCacheGet(key)
  if (bytes) {
    log(`[usm] 使用本地游戏文件${found.how} (${found.kind}, 缓存命中): ${found.path} (${bytes.length} 字节)`)
    return bytes
  }
  let pending = localUsmReads.get(key)
  if (!pending) {
    pending = fs.promises.readFile(found.path)
    localUsmReads.set(key, pending)
  }
  let buf
  try {
    buf = await pending
  }
  catch (err) {
    log(`[usm] 本地文件读取失败: ${found.path}: ${err.message}`)
    return null
  }
  finally {
    if (localUsmReads.get(key) === pending)
      localUsmReads.delete(key)
  }
  bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  localUsmCachePut(key, bytes)
  log(`[usm] 使用本地游戏文件${found.how} (${found.kind}): ${found.path} (${bytes.length} 字节)`)
  return bytes
}

/**
 * 只读本地 USM 的前 maxBytes 字节, 供"探测视频格式"用。
 *
 * detectUsmBytes 只需要第一个视频块的 magic (4 字节) 和 VIDEO_HDRINFO 里的
 * AES-CTR nonce, 两者都在文件头部; 而完整文件动辄 300MB+。头部不足时
 * detectUsmBytes 会返回 null, 调用方需回退到 fetchLocalUsm 完整读取,
 * 因此这里不做任何判定逻辑, 只是少读。
 */
async function fetchLocalUsmHead(game, file, log = () => {}, customRoot = null, identity = {}, maxBytes = 8 << 20) {
  const found = await locateLocalUsm(game, file, customRoot, identity)
  if (!found)
    return null
  let stat
  try {
    stat = await fs.promises.stat(found.path)
  }
  catch {
    return null
  }
  const len = Math.min(maxBytes, stat.size)
  if (len <= 0)
    return new Uint8Array(0)

  // 完整文件已在缓存里（例如刚被 usm-webm 转换过）: 直接切片, 不再碰盘
  const cached = localUsmCacheGet(localUsmCacheKey(found.path, stat))
  if (cached)
    return cached.subarray(0, len)

  const buf = Buffer.allocUnsafe(len)
  const fd = await fs.promises.open(found.path, 'r')
  try {
    const { bytesRead } = await fd.read(buf, 0, len, 0)
    return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead)
  }
  finally {
    await fd.close()
  }
}

const MIME = {
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
}

/** JSON gzip 结果缓存: filePath -> { mtimeMs, size, gz } (文件 mtime 变化自动失效) */
const gzipCache = new Map()
const GZIP_CACHE_MAX_BYTES = 32 * 1024 * 1024
let gzipCacheBytes = 0

/**
 * 宽松解码 URL 路径段。
 *
 * WHATWG URL 解析器不对 pathname 做百分号解码/校验, 落单的 '%' 或截断的
 * UTF-8 (如 '/%'、'/%zz'、'/%e0%a4') 会原样留在 pathname 里; 随后调
 * decodeURIComponent 就会抛 URIError。在 async request handler 里那等于
 * unhandledRejection —— Node 15+ 默认 --unhandled-rejections=throw, 进程直接
 * 结束, 而本服务是 start.cmd 后台拉起的, 崩了不会自愈。
 *
 * 非法转义返回 null, 由调用方回 400。
 */
function safeDecode(seg) {
  try {
    return decodeURIComponent(seg)
  }
  catch {
    return null
  }
}

/** 统一的非法路径段响应, 避免每个分支重复三行 */
function sendBadRequest(res) {
  res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('Bad Request')
}

const MEDIA_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'

function verifyMediaBytes(bytes, identity) {
  if (identity.size != null && bytes.length !== identity.size) throw new Error('USM 文件大小与所选版本不匹配')
  if (identity.md5 && createHash('md5').update(bytes).digest('hex') !== identity.md5) throw new Error('USM 文件 MD5 与所选版本不匹配')
  return bytes
}

async function mediaIdentity(url, game, request, signal) {
  const contentVersion = request.aliased ? request.version : url.searchParams.get('content_version') || request.version || ''
  if (contentVersion && !isSafeVersion(contentVersion)) throw new Error('资源版本无效')
  const rawMd5 = request.aliased ? '' : url.searchParams.get('expected_md5') ?? ''
  const rawSize = request.aliased ? null : url.searchParams.get('expected_size')
  if (rawMd5 && !/^[a-f\d]{32}$/i.test(rawMd5)) throw new Error('资源 MD5 无效')
  let size = rawSize == null || rawSize === '' ? undefined : Number(rawSize)
  if (size != null && (!Number.isSafeInteger(size) || size < 0)) throw new Error('资源大小无效')
  let md5 = rawMd5.toLowerCase()
  if (contentVersion && !md5) {
    const history = await readJsonCached(path.join(DATA_ROOT, 'usm', `${game}_history.json`))
    const item = history?.[request.file.replace(/\\/g, '/')]
    const compare = (a, b) => a.localeCompare(b, undefined, { numeric: true })
    const entry = item?.versions?.filter(v => compare(v.version, contentVersion) <= 0).sort((a, b) => compare(a.version, b.version)).at(-1)
    if (entry?.state === 'AVAILABLE') {
      md5 = entry.md5?.toLowerCase() ?? ''
      size ??= entry.size ?? undefined
    }
  }
  return { version: contentVersion, md5, size, signal, requireIdentity: !!contentVersion }
}

async function readRemoteMedia(target, identity, signal) {
  const key = identity.md5 ? `remote|${target}|${identity.md5}|${identity.size}` : null
  const cached = key ? localUsmCacheGet(key) : null
  if (cached) return cached
  const upstream = await fetchCdn(target, { headers: { 'User-Agent': MEDIA_UA }, signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]) })
  if (!upstream.ok) { await upstream.body?.cancel(); throw new Error(`直链下载失败 HTTP ${upstream.status}`) }
  const bytes = verifyMediaBytes(new Uint8Array(await upstream.arrayBuffer()), identity)
  if (key) localUsmCachePut(key, bytes)
  return bytes
}

async function proxyRemoteMedia(target, identity, signal, res) {
  const cached = identity.md5 ? localUsmCacheGet(`remote|${target}|${identity.md5}|${identity.size}`) : null
  if (cached) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': cached.length, 'Cache-Control': 'no-cache' })
    res.end(cached)
    return
  }
  const upstream = await fetchCdn(target, { headers: { 'User-Agent': MEDIA_UA }, signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]) })
  if (!upstream.ok || !upstream.body) { await upstream.body?.cancel(); throw new Error(`直链下载失败 HTTP ${upstream.status}`) }
  if (!identity.md5 && identity.size == null) {
    const length = upstream.headers.get('content-length')
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', ...(length && !upstream.headers.get('content-encoding') ? { 'Content-Length': length } : {}), 'Cache-Control': 'no-cache' })
    await pipeline(Readable.fromWeb(upstream.body), res, { signal })
    return
  }
  // 精确历史下载先流式落盘校验，避免向浏览器发送错误版本或占用整份 USM 内存。
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hoyo-usm-proxy-'))
  const file = path.join(temp, 'resource.usm')
  try {
    await saveResponse(upstream, file, identity.size, identity.md5, signal)
    signal.throwIfAborted()
    const stat = await fs.promises.stat(file)
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': 'no-cache' })
    await pipeline(fs.createReadStream(file), res, { signal })
  }
  finally { await fs.promises.rm(temp, { recursive: true, force: true }) }
}

async function handleMediaRequest(kind, url, res, signal, log) {
  try {
    const game = knownGameId(url.searchParams.get('game'))
    const allowAlias = url.searchParams.get('alias') === '1' && !url.searchParams.has('expected_md5') && !url.searchParams.has('content_version')
    const request = resolveUsmBackendRequest(game, url.searchParams.get('file') ?? '', url.searchParams.get('version') ?? '', allowAlias)
    const { file, version } = request
    const identity = await mediaIdentity(url, game, request, signal)
    const gameDir = await sanitizeGameDir(game, url.searchParams.get('game_dir'))
    const options = { game, file, dataDir: DATA_ROOT, version: identity.version, signal, log }
    let target = request.aliased ? '' : safeDirectUrl(url.searchParams.get('url') ?? '')
    if (!target && version) {
      const versions = await readJsonCached(path.join(DATA_ROOT, `${game}_versions.json`))
      const base = versions?.[version]?.decompressed_path
      if (base) target = safeDirectUrl(`${base.replace(/\/+$/, '')}/${file}`)
    }
    const rawCh = url.searchParams.get('ch')
    const parsedCh = rawCh == null || rawCh === '' ? null : Number(rawCh)
    const chIndex = Number.isInteger(parsedCh) && parsedCh >= 0 ? parsedCh : null
    const audioCodec = url.searchParams.get('acodec') === 'aac' ? 'aac' : 'flac'
    const includeAudio = url.searchParams.get('audio') !== '0'
    const chunkBytes = async () => {
      if (!version) throw new Error('未找到所选版本的本地文件或 CDN 资源')
      const bytes = await assembleUsmFromChunks(game, file, { version, dataDir: DATA_ROOT, log, signal })
      return verifyMediaBytes(bytes, identity)
    }
    let lastError
    async function trySource(label, action) {
      try { signal.throwIfAborted(); return await action() }
      catch (err) { signal.throwIfAborted(); if (res.headersSent) throw err; lastError = err; log(`[usm] ${label}失败: ${err.message}`); return null }
    }

    if (kind === 'proxy') {
      const found = await locateLocalUsm(game, file, gameDir, identity)
      if (found) {
        const stat = await fs.promises.stat(found.path)
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': 'no-cache' })
        await pipeline(fs.createReadStream(found.path), res, { signal })
        return
      }
      if (target) {
        const sent = await trySource('直链', async () => { await proxyRemoteMedia(target, identity, signal, res); return true })
        if (sent) return
      }
      const bytes = await chunkBytes()
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length, 'Cache-Control': 'no-cache' })
      res.end(bytes)
      return
    }

    if (kind === 'detect') {
      let format = await trySource('本地格式探测', async () => {
        const head = await fetchLocalUsmHead(game, file, log, gameDir, identity)
        if (!head) return null
        const detected = await detectUsmBytes(head, options)
        if (detected) return detected
        const local = await fetchLocalUsm(game, file, log, gameDir, identity)
        return local ? detectUsmBytes(verifyMediaBytes(local, identity), options) : null
      })
      if (!format && target) format = await trySource('直链探测', async () => identity.md5 || identity.size != null
        ? detectUsmBytes(await readRemoteMedia(target, identity, signal), options)
        : detectUsmFormat(target, options))
      if (!format && version) format = await trySource('Chunk 探测', async () => detectUsmBytes(await chunkBytes(), options))
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ format: format ?? null }))
      return
    }

    const convert = bytes => kind === 'mp4' ? usmBytesToMp4(bytes, options)
      : kind === 'mkv' ? usmBytesToMkv(bytes, { ...options, chIndex, audioCodec })
        : usmBytesToWebm(bytes, { ...options, chIndex, includeAudio })
    let result = await trySource('本地文件', async () => {
      const local = await fetchLocalUsm(game, file, log, gameDir, identity)
      return local ? convert(verifyMediaBytes(local, identity)) : null
    })
    if (!result && target) result = await trySource('直链转换', async () => convert(await readRemoteMedia(target, identity, signal)))
    if (!result && version) result = await trySource('Chunk 转换', async () => convert(await chunkBytes()))
    if (!result) throw lastError ?? new Error('未找到所选版本的有效视频资源')
    signal.throwIfAborted()
    const parts = Array.isArray(result) ? result : [result]
    const contentType = { mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm' }[kind]
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': parts.reduce((sum, part) => sum + part.length, 0), 'Cache-Control': 'no-cache' })
    for (const part of parts) {
      signal.throwIfAborted()
      if (!res.write(part)) await once(res, 'drain', { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) })
    }
    res.end()
  }
  catch (err) {
    if (res.destroyed || signal.aborted) return
    if (res.headersSent) { res.destroy(); return }
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(`USM 获取或转换失败: ${err.message}`)
  }
}

async function handleRequest(req, res) {
  // 仅放行回环 Origin: 外部网站发出的跨域请求一律 403, 防止被任意网页 drive-by 调用
  // (无 Origin = 地址栏导航 / curl / 同源请求, 照常放行)
  if (!allowedHost(req.headers.host, ALLOWED_HOSTS) || !originAllowed(req.headers.origin, ALLOWED_HOSTS)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Forbidden')
    return
  }
  const origin = req.headers.origin
  res.setHeader('Vary', 'Origin')
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  const url = new URL(req.url, `http://${req.headers.host}`)
  if (url.host !== req.headers.host && !allowedHost(url.host, ALLOWED_HOSTS)) return sendBadRequest(res)
  if (/^\/api\/usm-(?:detect|mp4|mkv|webm|proxy)$/.test(url.pathname)) {
    const game = url.searchParams.get('game')
    const file = url.searchParams.get('file')
    const version = url.searchParams.get('version')
    if (!knownGameId(game) || !isSafeRelPath(file) || !file.toLowerCase().endsWith('.usm') || (version && !isSafeVersion(version))) return sendBadRequest(res)
  }
  const t0 = Date.now()
  const clientAbort = new AbortController()
  res.once('close', () => clientAbort.abort())
  const tlog = (...a) => console.log(`[${new Date().toISOString().slice(11, 23)}]`, ...a)
  if (url.pathname.startsWith('/api/'))
    tlog(`[api] ${req.method} ${url.pathname}${url.searchParams.get('file') ? ' file=' + url.searchParams.get('file').split('/').pop() : ''}`)

  // 限制并严格解析请求体，避免错误 JSON 隐式触发全量下载。
  async function readBody(request) {
    const chunks = []
    let bytes = 0
    for await (const chunk of request) {
      bytes += chunk.length
      if (bytes > 2 * 1024 * 1024) throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
      chunks.push(chunk)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON 请求体无效')
    return body
  }

  // ---- API: 批量探测本地游戏文件 (CDN 已下架时, 前端据此判断还能否播放/导出) ----
  // 只回「在不在 + 在哪」，不读字节：一次请求几百个路径也只做存在性检查。
  if (url.pathname === '/api/usm-local-files' && req.method === 'POST') {
    let body
    try { body = await readBody(req) }
    catch (err) { res.writeHead(err.statusCode ?? 400); res.end('Invalid JSON'); return }
    const game = knownGameId(body.game)
    const gameDir = await sanitizeGameDir(game, body.game_dir)
    const files = Array.isArray(body.files) ? body.files : []
    if (files.length > 10_000 || files.some(f => !isSafeRelPath(f))) return sendBadRequest(res)
    try {
      const found = Object.create(null)
      const results = await mapPool(files.filter(f => typeof f === 'string' && f), 16, async (f) => {
        const request = resolveUsmBackendRequest(game, f, '')
        let hit = await locateLocalUsm(game, request.file, gameDir)
        if (!hit && request.aliased)
          hit = await locateLocalUsm(game, f, gameDir)
        if (!hit)
          return null
        let size = null
        try {
          size = (await fs.promises.stat(hit.path)).size
        }
        catch { /* 忽略 */ }
        return [f, { path: hit.path, source: hit.kind, how: hit.how, size }]
      })
      for (const r of results) {
        if (r)
          found[r[0]] = r[1]
      }
      tlog(`[usm-local] ${game}: 命中本地 ${Object.keys(found).length}/${files.length}`)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ game, game_dir: gameDir ?? GAME_DIRS[game] ?? null, found }))
    }
    catch (err) {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: err.message }))
    }
    return
  }

  // USM 探测、转换与代理使用同一资源身份，避免本地热更副本覆盖历史版本。
  const mediaMatch = /^\/api\/usm-(detect|mp4|mkv|webm|proxy)$/.exec(url.pathname)
  if (mediaMatch && req.method === 'GET') {
    await handleMediaRequest(mediaMatch[1], url, res, clientAbort.signal, tlog)
    return
  }

  // ---- API: 原生文件夹选择对话框 (Windows 本地开发用) ----
  if (url.pathname === '/api/browse-dir' && req.method === 'POST') {
    if (process.platform !== 'win32') {
      res.writeHead(501, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '文件夹选择对话框仅支持 Windows' }))
      return
    }
    let body
    try { body = await readBody(req) }
    catch (err) { res.writeHead(err.statusCode ?? 400); res.end('Invalid JSON'); return }
    // 只取已知游戏 id 对应的中文名, 客户端字符串绝不拼进 PowerShell 脚本
    const label = Object.hasOwn(GAME_NAMES, body.gameId) ? GAME_NAMES[body.gameId] : '游戏'
    // 用 PowerShell 调出系统原生文件夹选择对话框; windowsHide 避免闪窗
    const psScript = `
      Add-Type -AssemblyName System.Windows.Forms
      $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
      $dialog.Description = '选择${label}游戏根目录 (含 *_Data 文件夹的那一层)'
      $dialog.ShowNewFolderButton = $true
      $dialog.UseDescriptionForTitle = $true
      if ($dialog.ShowDialog() -eq 'OK') { Write-Output $dialog.SelectedPath }
    `
    try {
      const { spawn } = await import('node:child_process')
      const child = spawn('powershell', ['-NoProfile', '-Command', psScript], { windowsHide: true })
      const result = await new Promise((resolve) => {
        let out = ''
        let settled = false
        const finish = (v) => {
          if (!settled) {
            settled = true
            resolve(v)
          }
        }
        child.stdout.on('data', d => out += d.toString())
        child.on('error', () => finish(null))
        child.on('exit', code => finish(code === 0 && out.trim() ? out.trim() : null))
        // 客户端断开(关页面/请求超时)时结束对话框进程, 避免残留
        res.on('close', () => {
          if (!settled) {
            try { child.kill() }
            catch { /* 忽略 */ }
            finish(null)
          }
        })
      })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ path: result }))
    }
    catch (err) {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: err.message }))
    }
    return
  }

  // ---- API: 游戏数据状态 ----
  if (url.pathname === '/api/games' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(await gameStatus(DATA_ROOT)))
    return
  }

  // ---- API: 刷新指定游戏数据 ----
  const refreshMatch = url.pathname.match(/^\/api\/refresh\/([^/]+)$/)
  if (refreshMatch && req.method === 'POST') {
    const gameId = knownGameId(safeDecode(refreshMatch[1]))
    if (!gameId) {
      sendBadRequest(res)
      return
    }
    try {
      const result = await refreshGame(gameId, DATA_ROOT, msg => console.log(msg))
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(result))
    }
    catch (err) {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: err.message }))
    }
    return
  }

  // ---- API: 更新 USM 文件历史 (对比当前版本 vs 上一个版本的 pkg_version 清单) ----
  const usmRefreshMatch = url.pathname.match(/^\/api\/refresh-usm-history\/([^/]+)$/)
  if (usmRefreshMatch && req.method === 'POST') {
    const gameId = knownGameId(safeDecode(usmRefreshMatch[1]))
    if (!gameId) {
      sendBadRequest(res)
      return
    }
    try {
      const result = await updateUsmHistory(gameId, DATA_ROOT, msg => tlog(msg))
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(result))
    }
    catch (err) {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: err.message }))
    }
    return
  }

  // ---- API: 预下载单文件 chunk 直下信息 (浏览器端下载) ----
  const ciMatch = url.pathname.match(/^\/api\/predownload-chunkinfo\/([^/]+)$/)
  if (ciMatch && req.method === 'GET') {
    const gameId = knownGameId(safeDecode(ciMatch[1]))
    if (!gameId) {
      sendBadRequest(res)
      return
    }
    const file = url.searchParams.get('file') ?? ''
    try {
      const data = await predownloadChunkInfo(gameId, DATA_ROOT, file, msg => console.log(msg), { tag: url.searchParams.get('tag') ?? '', buildId: url.searchParams.get('build_id') ?? '' })
      res.writeHead(data ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(data ?? { error: 'file not found in chunk build' }))
    }
    catch (err) {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: err.message }))
    }
    return
  }

  // ---- API: 预下载汇总 (小响应, 含各 tag 统计) ----
  const sumMatch = url.pathname.match(/^\/api\/predownload-summary\/([^/]+)$/)
  if (sumMatch && req.method === 'GET') {
    const gameId = knownGameId(safeDecode(sumMatch[1]))
    if (!gameId) {
      sendBadRequest(res)
      return
    }
    const data = await predownloadSummary(gameId, DATA_ROOT)
    res.writeHead(data ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(data ?? { error: 'no predownload data' }))
    return
  }

  // ---- API: 预下载目录浏览 (按需加载, 每次响应都很小) ----
  const dirMatch = url.pathname.match(/^\/api\/predownload\/([^/]+)$/)
  if (dirMatch && req.method === 'GET') {
    const gameId = knownGameId(safeDecode(dirMatch[1]))
    if (!gameId) {
      sendBadRequest(res)
      return
    }
    const data = await predownloadDir(gameId, DATA_ROOT, url.searchParams.get('tag') ?? '', url.searchParams.get('dir') ?? '', url.searchParams.get('q') ?? '', { kind: url.searchParams.get('kind') ?? '', offset: Number(url.searchParams.get('offset') ?? 0), limit: Number(url.searchParams.get('limit') ?? 300) })
    res.writeHead(data ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(data ?? { error: 'no data' }))
    return
  }

  // ---- API: 预下载文件下载 (NDJSON 流式: 每完成一个文件推一行进度, 最后一行是结果) ----
  const dlMatch = url.pathname.match(/^\/api\/predownload-download\/([^/]+)$/)
  if (dlMatch && req.method === 'POST') {
    const gameId = knownGameId(safeDecode(dlMatch[1]))
    if (!gameId) {
      sendBadRequest(res)
      return
    }
    let body
    try { body = await readBody(req) }
    catch (err) { res.writeHead(err.statusCode ?? 400); res.end('Invalid JSON'); return }
    if (!Object.hasOwn(body, 'files') && !Object.hasOwn(body, 'dirs')) return sendBadRequest(res)
    if (body.build_id) {
      const summary = await predownloadSummary(gameId, DATA_ROOT)
      if (!summary || summary.build_id !== body.build_id) { res.writeHead(409); res.end('预下载数据已刷新'); return }
    }
    const abort = new AbortController()
    res.on('close', () => abort.abort())
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    })
    try {
      const result = await downloadPredownloadFiles(gameId, DATA_ROOT, {
        files: body.files ?? null,
        dirs: body.dirs ?? null,
        kinds: body.kinds ?? null,
        tag: String(body.tag ?? ''),
        buildId: String(body.build_id ?? ''),
        // game_dir 只认真实游戏根目录; out_root 不再信任客户端 (曾可写磁盘任意目录),
        // 固定落到服务端下载根 downloads/<gameId>/
        gameDir: await sanitizeGameDir(gameId, body.game_dir),
        log: msg => tlog(msg),
        signal: abort.signal,
        onProgress: (p) => {
          if (!res.destroyed) res.write(`${JSON.stringify({ type: 'progress', ...p })}\n`)
        },
      })
      res.write(`${JSON.stringify({ type: 'done', ...result })}\n`)
      res.end()
    }
    catch (err) {
      if (res.destroyed) return
      if (abort.signal.aborted) {
        if (!res.headersSent) {
          res.writeHead(499, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'cancelled' }))
        }
        else {
          res.write(`${JSON.stringify({ type: 'error', error: 'cancelled' })}\n`)
          res.end()
        }
        return
      }
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: err.message }))
      }
      else {
        res.write(`${JSON.stringify({ type: 'error', error: err.message })}\n`)
        res.end()
      }
    }
    return
  }

  // ---- 静态文件 ----
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405); res.end(); return }
  const decodedPath = safeDecode(url.pathname)
  const relative = decodedPath?.replace(/^\/+/, '')
  if (!isSafeRelPath(relative)) return sendBadRequest(res)
  const filePath = await existingFileWithin(DATA_ROOT, path.resolve(DATA_ROOT, relative))
  if (!filePath) { res.writeHead(404); res.end('Not Found'); return }
  const stat = await fs.promises.stat(filePath)
  const ext = path.extname(filePath)
  const etag = `"${stat.size.toString(36)}-${Math.round(stat.mtimeMs).toString(36)}"`
  const type = MIME[ext] || 'application/octet-stream'
  if (ext === '.json') res.setHeader('Vary', req.headers.origin ? 'Origin, Accept-Encoding' : 'Accept-Encoding')
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); res.end(); return }
  const range = req.headers.range
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    let start = 0, end = stat.size - 1
    if (!match || (!match[1] && !match[2])) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); res.end(); return }
    if (!match[1]) start = Math.max(0, stat.size - Number(match[2]))
    else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])) }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || (!match[1] && Number(match[2]) === 0)) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); res.end(); return
    }
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' })
    if (req.method === 'HEAD') res.end()
    else await pipeline(fs.createReadStream(filePath, { start, end }), res)
    return
  }
  const acceptsGzip = (req.headers['accept-encoding'] ?? '').split(',').some(value => /^\s*gzip\s*(?:;\s*q=(?!0(?:\.0*)?\s*$)[\d.]+)?\s*$/i.test(value))
  if (ext === '.json' && acceptsGzip && req.method === 'GET') {
    let hit = gzipCache.get(filePath)
    if (!hit || hit.mtimeMs !== stat.mtimeMs || hit.size !== stat.size) {
      // 超大文件直接流式 gzip，不进入缓存，避免同时保留原文、压缩结果。
      if (stat.size > GZIP_CACHE_MAX_BYTES) {
        res.writeHead(200, { 'Content-Type': type, 'Content-Encoding': 'gzip', 'ETag': etag, 'Cache-Control': 'no-cache' })
        await pipeline(fs.createReadStream(filePath), zlib.createGzip(), res)
        return
      }
      const raw = await fs.promises.readFile(filePath)
      const gz = await new Promise((resolve, reject) => zlib.gzip(raw, (err, result) => err ? reject(err) : resolve(result)))
      gzipCacheBytes -= gzipCache.get(filePath)?.gz.length ?? 0
      gzipCache.delete(filePath)
      hit = { mtimeMs: stat.mtimeMs, size: stat.size, gz }
      if (gz.length <= GZIP_CACHE_MAX_BYTES) {
        gzipCache.set(filePath, hit); gzipCacheBytes += gz.length
        while (gzipCacheBytes > GZIP_CACHE_MAX_BYTES || gzipCache.size > 32) {
          const oldest = gzipCache.keys().next().value
          gzipCacheBytes -= gzipCache.get(oldest).gz.length; gzipCache.delete(oldest)
        }
      }
    }
    else { gzipCache.delete(filePath); gzipCache.set(filePath, hit) }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': hit.gz.length, 'Content-Encoding': 'gzip', ETag: etag, 'Cache-Control': 'no-cache' })
    res.end(hit.gz)
    return
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', ETag: etag, 'Cache-Control': 'no-cache' })
  if (req.method === 'HEAD') res.end()
  else await pipeline(fs.createReadStream(filePath), res)
}

// 兜底: handler 内部任何未捕获的 rejection 都不允许结束进程。
// 还没发头就回 500; 已经发头(NDJSON / 视频流)就断开, 让客户端看到错误
// 而不是 ECONNRESET。
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (res.destroyed) return
    console.error('[fatal] 请求处理异常:', err)
    if (res.headersSent) res.destroy()
    else { res.writeHead(500); res.end('Internal Server Error') }
  })
})

// 进程级兜底: 只记日志不退出。单请求的异常由上面的 .catch 处理, 这里防的是
// handler 之外(定时器、流回调、未 await 的 promise)漏网的 rejection ——
// 一次崩溃意味着 8787 长时间不可用, 而本服务没有守护重启。
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err)
})
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err)
})

// 仅监听回环: 该服务可经 game_dir 参数读取本机游戏文件, 不应对局域网暴露
server.listen(PORT, HOST, () => {
  console.log(`hoyo-files 数据服务器已启动: http://${HOST}:${server.address().port}`)
  console.log(`数据目录: ${DATA_ROOT}`)
  console.log('前端请设置 VITE_API_BASE=http://localhost:' + PORT)
})
