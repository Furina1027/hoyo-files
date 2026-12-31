/**
 * 数据刷新模块: 用启动器/下载器官方接口更新本地数据仓库。
 *
 * 数据来源 (全部为已知公开接口):
 *  1. getGameBranches      启动器接口 -> 每游戏 main/pre_download 的 包ID/密码/tag
 *  2. getBuild / getPatchBuild  下载器接口 -> 构建 manifest 列表
 *  3. manifest 下载 (zstd + protobuf) -> 预下载差异 / 当前版本文件清单
 *
 * 产物:
 *  predownload/{game}.json           预下载差异 (前端「预下载」页)
 *  {game}/{version}/pkg_version      版本文件清单 (当前版本 + 预下载版本)
 *  chunk/{game}_{version}.json       版本 chunk 快照
 *  {game}_versions.json              版本条目 (chunk 凭据 + 直链安装包)
 *  usm/{game}_history.json           USM 文件历史 (随版本刷新自动更新)
 */

import { createHash, createDecipheriv } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import protobuf from 'protobufjs'
import { ZSTDDecoder } from 'zstddec'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const GAMES = {
  hk4e: { name: '原神', launcher_id: 'jGHBHlcOq1', game_ids: ['1Z8W5NHUQb'], usm: true },
  hkrpg: { name: '崩坏：星穹铁道', launcher_id: 'jGHBHlcOq1', game_ids: ['64kMb5iAWu'], usm: true },
  nap: { name: '绝区零', launcher_id: 'jGHBHlcOq1', game_ids: ['x6znKlJ0xK'], usm: true },
  // 星布谷地 (国服正式服): 官方只支持 Sophon 分块 (getGamePackages 返回空数组),
  // 且 manifest 里没有 pkg_version 自引用条目 —— 清单必须由 manifest 合成,
  // 否则文件列表 / 版本对比 / USM 历史都读不到数据。
  hyg: {
    name: '星布谷地',
    launcher_id: 'jGHBHlcOq1',
    game_ids: ['ERYDdvf0w8'],
    usm: true, // 刷新时同步 USM 历史 (播放/导出走 {mask} key)
    synthesize_lists: true,
  },
  bh3: { name: '崩坏3', launcher_id: 'jGHBHlcOq1', game_ids: ['osvnlOc0S8'] },
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
const LAUNCHER_HOSTS = ['https://hyp-api.mihoyo.com', 'https://hyp-api-beta.mihoyo.com']
const API_HOSTS = ['https://downloader-api.mihoyo.com', 'https://downloader-api-beta.mihoyo.com']

// ---------- zstd ----------

let _zstd = null
async function zstd() {
  if (!_zstd) {
    const dec = new ZSTDDecoder()
    await dec.init()
    _zstd = dec
  }
  return _zstd
}

async function zstdDecompress(buf, expectedSize) {
  const dec = await zstd()
  const out = dec.decode(new Uint8Array(buf), expectedSize ?? undefined)
  return Buffer.from(out)
}

// ---------- protobuf (动态 schema, 与 Sophon.proto 一致) ----------

const root = new protobuf.Root()
root.add(new protobuf.Type('Chunk')
  .add(new protobuf.Field('id', 1, 'string'))
  .add(new protobuf.Field('uncompressed_md5', 2, 'string'))
  .add(new protobuf.Field('offset', 3, 'int64'))
  .add(new protobuf.Field('compressed_size', 4, 'int64'))
  .add(new protobuf.Field('uncompressed_size', 5, 'int64'))
  .add(new protobuf.Field('unknown', 6, 'int64'))
  .add(new protobuf.Field('compressed_md5', 7, 'string')))
root.add(new protobuf.Type('File')
  .add(new protobuf.Field('file', 1, 'string'))
  .add(new protobuf.Field('chunks', 2, 'Chunk', 'repeated'))
  .add(new protobuf.Field('is_folder', 3, 'bool'))
  .add(new protobuf.Field('size', 4, 'int64'))
  .add(new protobuf.Field('md5', 5, 'string')))
root.add(new protobuf.Type('ChunkManifest')
  .add(new protobuf.Field('chuncks', 1, 'File', 'repeated'))) // 官方拼写
root.add(new protobuf.Type('Patch')
  .add(new protobuf.Field('id', 1, 'string'))
  .add(new protobuf.Field('tag', 2, 'string'))
  .add(new protobuf.Field('build_id', 3, 'string'))
  .add(new protobuf.Field('patch_file_size', 4, 'int64'))
  .add(new protobuf.Field('patch_file_md5', 5, 'string'))
  .add(new protobuf.Field('patch_offset', 6, 'int64'))
  .add(new protobuf.Field('patch_length', 7, 'int64'))
  .add(new protobuf.Field('original_file_name', 8, 'string'))
  .add(new protobuf.Field('original_file_size', 9, 'int64'))
  .add(new protobuf.Field('original_file_md5', 10, 'string')))
root.add(new protobuf.Type('PatchInfo')
  .add(new protobuf.Field('tag', 1, 'string'))
  .add(new protobuf.Field('patch', 2, 'Patch')))
root.add(new protobuf.Type('PatchFile')
  .add(new protobuf.Field('file', 1, 'string'))
  .add(new protobuf.Field('size', 2, 'int64'))
  .add(new protobuf.Field('md5', 3, 'string'))
  .add(new protobuf.Field('patches', 4, 'PatchInfo', 'repeated')))
root.add(new protobuf.Type('PatchDeleteFile')
  .add(new protobuf.Field('file', 1, 'string'))
  .add(new protobuf.Field('size', 2, 'int64'))
  .add(new protobuf.Field('md5', 3, 'string')))
root.add(new protobuf.Type('PatchDeleteCollection')
  .add(new protobuf.Field('delete_files', 1, 'PatchDeleteFile', 'repeated')))
root.add(new protobuf.Type('PatchDeleteTag')
  .add(new protobuf.Field('tag', 1, 'string'))
  .add(new protobuf.Field('delete_collection', 2, 'PatchDeleteCollection')))
root.add(new protobuf.Type('PatchManifest')
  .add(new protobuf.Field('patches', 1, 'PatchFile', 'repeated'))
  .add(new protobuf.Field('delete_tags', 2, 'PatchDeleteTag', 'repeated'))
  .add(new protobuf.Field('compress_mode', 3, 'int32')))

const DECODE_OPTS = { longs: Number, defaults: true, arrays: true, objects: true }
const ChunkManifestMsg = root.lookupType('ChunkManifest')
const PatchManifestMsg = root.lookupType('PatchManifest')

// ---------- 基础工具 ----------

function md5(buf) {
  return createHash('md5').update(buf).digest('hex')
}

async function fetchBytes(url, { expectedSize, expectedMd5 } = {}, retries = 3) {
  let lastErr
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(60_000),
      })
      if (!res.ok)
        throw new Error(`HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (expectedSize != null && buf.length !== expectedSize)
        throw new Error(`大小不匹配 ${buf.length} != ${expectedSize}`)
      if (expectedMd5 && md5(buf) !== expectedMd5.toLowerCase())
        throw new Error(`MD5 不匹配 ${md5(buf)} != ${expectedMd5}`)
      return buf
    }
    catch (err) {
      lastErr = err
    }
  }
  throw new Error(`下载失败: ${url} -> ${lastErr.message}`)
}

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

function cleanUrl(url) {
  url = (url || '').trim()
  if (url.includes('?')) {
    const [base, query] = url.split('?')
    return base.replaceAll(' ', '%20') + '?' + query
  }
  return url.replaceAll(' ', '%20')
}

function joinUrl(prefix, id, suffix = '') {
  let url = `${cleanUrl(prefix).replace(/\/+$/, '')}/${id}`
  if (suffix)
    url += `?${suffix}`
  return url
}

// ---------- 启动器 / 下载器 API ----------

export async function getBranches(game) {
  const hosts = LAUNCHER_HOSTS
  let lastErr
  for (const host of hosts) {
    try {
      const params = new URLSearchParams()
      for (const gid of game.game_ids)
        params.append('game_ids[]', gid)
      params.append('launcher_id', game.launcher_id)
      const res = await fetch(`${host}/hyp/hyp-connect/api/getGameBranches?${params}`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(30_000),
      })
      const j = await res.json()
      const branches = j.data?.game_branches ?? []
      if (branches.length)
        return { main: branches[0].main ?? null, pre_download: branches[0].pre_download ?? null }
      lastErr = new Error(`retcode ${j.retcode} ${j.message}`)
    }
    catch (err) {
      lastErr = err
    }
  }
  throw lastErr ?? new Error('getGameBranches 失败')
}

/**
 * 游戏包信息: main / pre_download 各自的完整安装包 (major: game_pkgs/audio_pkgs/
 * res_list_url) 与增量包 (patches)。
 *
 * 这是「直链安装包有没有」的唯一判据: major 非空 = 有完整安装包; patches 非空 =
 * 有增量包。注意官方在全量包停发后仍会返回最后一个有全量包的版本 (如原神 5.5.0、
 * 崩铁 4.4.0), 所以调用方必须校验 major.version === 目标版本才能采用。
 *
 * 返回 null 表示官方明确没有直链安装包 (如星布谷地仅提供 Sophon 分块)。
 */
export async function getGamePackages(game) {
  let lastErr
  for (const host of LAUNCHER_HOSTS) {
    try {
      const params = new URLSearchParams()
      for (const gid of game.game_ids)
        params.append('game_ids[]', gid)
      params.append('launcher_id', game.launcher_id)
      const res = await fetch(`${host}/hyp/hyp-connect/api/getGamePackages?${params}`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(30_000),
      })
      const j = await res.json()
      const list = j.data?.game_packages ?? []
      if (list.length)
        return list[0]
      // retcode=0 + 空数组 = 官方明确表示该游戏没有直链安装包 (星布谷地仅 Sophon),
      // 属于合法结果而非接口失败: 返回 null, 不再浪费一次 beta 端点请求。
      if (j.retcode === 0)
        return null
      lastErr = new Error(`retcode ${j.retcode} ${j.message}`)
    }
    catch (err) {
      lastErr = err
    }
  }
  throw lastErr ?? new Error('getGamePackages 失败')
}

export async function apiCall(api, creds) {
  let lastErr
  for (const host of API_HOSTS) {
    try {
      let url = `${host}/downloader/sophon_chunk/api/${api}`
      let init = {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(30_000),
      }
      if (api === 'getBuild') {
        url += `?${new URLSearchParams(creds)}`
      }
      else {
        init = { ...init, method: 'POST', headers: { ...init.headers, 'Content-Type': 'application/json' }, body: JSON.stringify(creds) }
      }
      const res = await fetch(url, init)
      const j = await res.json()
      if (j.retcode === 0)
        return j
      lastErr = new Error(`retcode ${j.retcode} ${j.message}`)
    }
    catch (err) {
      lastErr = err
    }
  }
  throw lastErr ?? new Error(`${api} 失败`)
}

// ---------- manifest 下载与解析 ----------

// getBuild 的 matching_field → 版本目录下清单文件名。
// 与前端 src/constants/core.ts 的 AUDIO_LANG_FILES 保持一致（那份在 src 里，
// 服务端不能 import —— 它会连带引入 @lucide/vue）。
const AUDIO_LIST_FILES = [
  { field: 'zh-cn', name: 'Audio_Chinese_pkg_version' },
  { field: 'en-us', name: 'Audio_English(US)_pkg_version' },
  { field: 'ja-jp', name: 'Audio_Japanese_pkg_version' },
  { field: 'ko-kr', name: 'Audio_Korean_pkg_version' },
]

/** 一个版本的目录里应有的全部清单文件 */
const ALL_LIST_FILES = [{ field: 'game', name: 'pkg_version' }, ...AUDIO_LIST_FILES]

/** matching_field → 输出文件名; 不在已知表里返回 null (不回退, 避免把未知分类误认成 pkg_version) */
function targetsFor(field) {
  return ALL_LIST_FILES.find(t => t.field === field)?.name ?? null
}

/**
 * 该 manifest 是否可能含清单自引用条目 —— 用来避免全量解析 manifest。
 * 已知 matching_field 直接放行; 再按 category_name 含「语音」兜底, 防官方改名后漏掉。
 */
function isListCandidate(ref) {
  if (ref?.matching_field && targetsFor(ref.matching_field))
    return true
  return /语音/.test(ref?.category_name ?? '')
}

export async function fetchAndParseManifest(ref, verify = true) {
  const url = joinUrl(ref.manifest_download?.url_prefix, ref.manifest.id, ref.manifest_download?.url_suffix)
  const expectedSize = verify ? Number(ref.manifest.compressed_size) : undefined
  const buf = await fetchBytes(url, { expectedSize })
  // zstd 帧: 有魔数则解压, 否则原样 (极少数未压缩)
  const data = buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd
    ? await zstdDecompress(buf, Number(ref.manifest.uncompressed_size))
    : buf
  if (verify && ref.manifest.checksum && md5(data) !== ref.manifest.checksum.toLowerCase())
    throw new Error(`manifest ${ref.manifest.id} 校验失败`)
  return data
}

async function fetchAllManifests(buildInfo, concurrency = 8) {
  const manifests = buildInfo.data?.manifests ?? []
  return mapPool(manifests, concurrency, ref => fetchAndParseManifest(ref))
}

// ---------- 预下载差异 ----------

function dedupe(entries) {
  const seen = new Map()
  for (const e of entries)
    seen.set(e.file, e)
  return [...seen.values()]
}

async function buildPredownloadDiff(buildInfo) {
  const parsed = await fetchAllManifests(buildInfo)
  const diffs = new Map() // tag -> { added, modified, deleted }

  for (let idx = 0; idx < parsed.length; idx++) {
    const ref = buildInfo.data.manifests[idx]
    const msg = PatchManifestMsg.decode(parsed[idx])
    const man = PatchManifestMsg.toObject(msg, DECODE_OPTS)
    const diffBase = {
      url_prefix: ref.diff_download?.url_prefix ?? '',
      url_suffix: ref.diff_download?.url_suffix ?? '',
    }
    for (const pf of man.patches ?? []) {
      for (const pi of pf.patches ?? []) {
        const tag = String(pi.tag ?? '')
        const d = diffs.get(tag) ?? { added: [], modified: [], deleted: [] }
        diffs.set(tag, d)
        const p = pi.patch ?? {}
        const entry = {
          file: pf.file,
          size: Number(pf.size ?? 0),
          md5: pf.md5 ?? '',
          original_file: '',
          original_size: 0,
          ...diffBase,
          bundle_id: p.id ?? '',
          bundle_offset: Number(p.patch_offset ?? 0),
          bundle_length: Number(p.patch_length ?? 0),
          bundle_size: Number(p.patch_file_size ?? 0),
          bundle_md5: p.patch_file_md5 ?? '',
        }
        if (!p.original_file_name)
          d.added.push(entry)
        else
          d.modified.push({ ...entry, original_file: p.original_file_name, original_size: Number(p.original_file_size ?? 0) })
      }
    }
    for (const dt of man.delete_tags ?? []) {
      const tag = String(dt.tag ?? '')
      const d = diffs.get(tag) ?? { added: [], modified: [], deleted: [] }
      diffs.set(tag, d)
      for (const df of dt.delete_collection?.delete_files ?? [])
        d.deleted.push({ file: df.file, size: Number(df.size ?? 0), md5: df.md5 ?? '', original_file: '', original_size: 0, ...diffBase })
    }
  }

  const payload = {}
  for (const [tag, d] of diffs) {
    d.added = dedupe(d.added)
    d.modified = dedupe(d.modified)
    d.deleted = dedupe(d.deleted)
    const stats = {
      added: d.added.length,
      modified: d.modified.length,
      deleted: d.deleted.length,
      added_size: d.added.reduce((s, e) => s + e.size, 0),
      modified_size: d.modified.reduce((s, e) => s + e.size, 0),
      deleted_size: d.deleted.reduce((s, e) => s + e.size, 0),
    }
    payload[tag] = { entries: d, stats }
  }
  return payload
}

// ---------- 当前版本文件清单 (chunk 模式) ----------

/**
 * 定位每个分类的「清单文件本体」在 manifest 里的条目。
 *
 * 关键: pkg_version / Audio_*_pkg_version 本身就是游戏安装包里的文件, manifest
 * 里有它们的 chunk 信息, 直接下载即可 (pkg_version 只有 1 个 chunk, ~110 KB)。
 *
 * 不能从 manifest 反推内容 —— 真实清单里每条记录都带 hash 字段 (xxHash64), 而
 * manifest 的 File 消息只有 file/chunks/is_folder/size/md5, 完全没有这个信息。
 * 实测: 真实安装目录里的 pkg_version 与官方发布的逐字节相同, 说明官方也是
 * 下载本体后直接发布, 不是生成的。
 *
 * matching_field 是官方的分类标识 (launcher API):
 *   'game'   → 主资源, pkg_version
 *   'zh-cn' / 'en-us' / 'ja-jp' / 'ko-kr' → 四个语音包清单
 * 见 pkg_version/chunk/{game}_{ver}.json 里每个 manifest 的 matching_field 字段。
 *
 * 不是所有游戏都有语音包清单, 且并非所有语音 manifest 都含自引用条目, 实测:
 *   hk4e 5 个 manifest  → game + 4 语音, 语音 manifest 都有自引用条目  → 5 个清单
 *   nap  118 个 manifest → 同上, 但另有 4 个 mini-* 登录语音小包, 内容与对应
 *                         语音包清单完全相同 (同一文件名/大小), 去重后仍是 5 个
 *   hkrpg 5 个 manifest  → 语音 manifest 里没有自引用条目              → 只有 1 个
 *   bh3  2 个 manifest  → 完全没有语音分类                            → 只有 1 个
 * 与各游戏官方实际发布的文件数一致。
 *
 * 返回 Map<matching_field, { name, urlPrefix, entry } | { name, synthetic, files }>,
 * 默认只含确实存在自引用条目的分类; synthesizeLists=true 时, 没有自引用条目的
 * 分类会从 manifest 文件条目合成清单 (官方条目优先, 不受 manifest 顺序影响)。
 * 同一输出文件名只下载一次 (nap 的 mini-* 与常规语音包指向同一文件)。
 */
async function locateListFileEntries(buildInfo, concurrency = 8, { synthesizeLists = false } = {}) {
  const manifests = buildInfo.data?.manifests ?? []
  // 只下载可能含清单自引用条目的 manifest。nap 有 118 个, 其中 113 个是活动场景/
  // 影像档案之类的资源分类, 全量解析纯属浪费。
  const candidates = manifests.filter(isListCandidate)
  const parsed = await mapPool(candidates, concurrency, ref => fetchAndParseManifest(ref))
  const out = new Map()
  const byName = new Map()
  // name -> { key, files }: 合成清单候选, 循环结束后才采用, 让官方条目优先
  const synthetic = new Map()

  for (const [i, raw] of parsed.entries()) {
    const ref = candidates[i]
    const key = ref?.matching_field || 'game'
    const name = targetsFor(key)
    if (!name || byName.has(name))
      continue
    const msg = ChunkManifestMsg.decode(raw)
    const man = ChunkManifestMsg.toObject(msg, DECODE_OPTS)
    const entry = (man.chuncks ?? []).find(f => !f.is_folder && f.file === name)
    if (!entry) {
      // 星布谷地这类仅 Sophon 的游戏: manifest 里没有 pkg_version 自引用条目,
      // 清单只能从文件条目合成。先记候选, 循环结束后若无官方条目再采用。
      if (synthesizeLists && !synthetic.has(name)) {
        synthetic.set(name, {
          key,
          files: (man.chuncks ?? [])
            .filter(f => !f.is_folder)
            .map(f => ({ remoteName: f.file, md5: f.md5 ?? '', hash: '', fileSize: Number(f.size ?? 0) })),
        })
      }
      continue
    }
    byName.set(name, key)
    out.set(key, {
      name,
      urlPrefix: ref?.chunk_download?.url_prefix ?? '',
      entry: {
        size: Number(entry.size ?? 0),
        md5: entry.md5 ?? '',
        chunks: (entry.chunks ?? []).map(c => ({
          id: c.id,
          offset: Number(c.offset ?? 0),
          compressed_size: Number(c.compressed_size ?? 0),
          uncompressed_size: Number(c.uncompressed_size ?? 0),
          compressed_md5: c.compressed_md5 ?? '',
          uncompressed_md5: c.uncompressed_md5 ?? '',
        })),
      },
    })
  }

  for (const [name, hit] of synthetic) {
    if (byName.has(name) || !hit.files.length)
      continue
    byName.set(name, hit.key)
    out.set(hit.key, { name, synthetic: true, files: hit.files })
  }
  return out
}

// ---------- 版本落盘 (清单 / chunk 快照 / 直链安装包) ----------

/** 安装包 URL → versions.json 的 PkgFile 结构 (checksum 统一小写, 与历史条目一致) */
function pkgFileOf(entry) {
  const url = String(entry?.url ?? '')
  return {
    name: url.split('/').pop() ?? '',
    url,
    checksum: String(entry?.md5 ?? '').toLowerCase(),
    size: Number(entry?.size ?? 0),
  }
}

/**
 * getGamePackages 的 main / pre_download → versions.json 条目的
 * game / voice / update / decompressed_path 字段。
 *
 * 只认 major.version === 目标 tag: 官方在停发全量包后仍会返回最后一个有全量包的
 * 版本 (原神 5.5.0 / 崩铁 4.4.0 / 崩坏3 8.4.0), 若直接套到当前版本上就是张冠李戴,
 * 所以版本对不上时返回 null, 保持条目的既有字段不动。
 */
function packagesToVersionFields(sidePkg, tag) {
  const major = sidePkg?.major
  if (!major || major.version !== tag)
    return null

  const fields = { game: {}, voice: {}, update: {}, decompressed_path: null }

  const segments = (major.game_pkgs ?? []).filter(p => p?.url).map(pkgFileOf)
  if (segments.length === 1)
    fields.game.full = segments[0]
  else if (segments.length > 1)
    fields.game.segments = segments

  for (const audio of major.audio_pkgs ?? []) {
    if (audio?.language && audio.url)
      fields.voice[audio.language] = pkgFileOf(audio)
  }

  for (const patch of sidePkg.patches ?? []) {
    if (!patch?.version)
      continue
    const entry = { voice: {} }
    const gamePkg = (patch.game_pkgs ?? []).find(p => p?.url)
    if (gamePkg)
      entry.game = pkgFileOf(gamePkg)
    for (const audio of patch.audio_pkgs ?? []) {
      if (audio?.language && audio.url)
        entry.voice[audio.language] = pkgFileOf(audio)
    }
    fields.update[patch.version] = entry
  }

  if (major.res_list_url)
    fields.decompressed_path = String(major.res_list_url)

  return fields
}

/**
 * 从 getBuild 快照下载该版本的清单文件本体 (pkg_version + 各语言语音包清单)。
 * 清单文件通常是游戏安装包里的真实文件, 按 chunk 下载后直接落盘; 官方 manifest
 * 不含自引用条目时 (星布谷地等仅 Sophon 的游戏), 由 manifest 的文件条目合成同格式清单。
 */
async function downloadVersionLists(gameId, dataDir, version, buildInfo, log = () => {}) {
  const game = GAMES[gameId]
  const located = await locateListFileEntries(buildInfo, 8, { synthesizeLists: !!game?.synthesize_lists })
  const listDir = path.join(dataDir, gameId, version)
  fs.mkdirSync(listDir, { recursive: true })
  let total = 0
  for (const [key, hit] of located) {
    const out = path.join(listDir, hit.name)
    if (hit.synthetic) {
      // manifest 的 File 消息没有 xxHash64, hash 留空 (仅 FileInfoPanel 按需展示)
      const lines = [...hit.files].sort((a, b) => a.remoteName.localeCompare(b.remoteName))
      fs.writeFileSync(out, `${lines.map(l => JSON.stringify(l)).join('\n')}\n`, 'utf-8')
      total += lines.length
      log(`[${gameId}]   ${hit.name} (${key}): 由 manifest 合成 ${lines.length} 条`)
      continue
    }
    if (!hit.urlPrefix) {
      log(`[${gameId}]   ${hit.name}: manifest 未提供 chunk_download.url_prefix, 跳过`)
      continue
    }
    await downloadChunkFile({
      url_prefix: hit.urlPrefix,
      url_suffix: '',
      size: hit.entry.size,
      md5: hit.entry.md5,
      chunks: hit.entry.chunks,
    }, out, log)
    const count = fs.readFileSync(out, 'utf-8').split('\n').filter(s => s.trim()).length
    total += count
    log(`[${gameId}]   ${hit.name} (${key}): ${hit.entry.size} 字节 / ${count} 条 (${hit.entry.chunks.length} 个 chunk)`)
  }
  const absent = ALL_LIST_FILES.filter(t => !located.has(t.field)).map(t => t.name)
  if (absent.length)
    log(`[${gameId}]   该版本无对应清单文件: ${absent.join(', ')}`)
  return { total, lists: located.size }
}

/**
 * 确保某个分支版本在本地是一份「完整版本」:
 *   chunk/{game}_{tag}.json    getBuild 快照 (chunk 下载的 url_prefix 都在里面)
 *   {game}/{tag}/pkg_version   该版本完整文件清单 (+ 有就下语音包清单)
 *
 * getBuild 的 branch=predownload 返回的就是下一版本的完整包 (不是增量), 因此预下载
 * 分支和 main 分支走完全相同的落盘逻辑; 发布日 main 指向同一 tag 时, 若 build_id
 * 未变则只更新凭据, 变了才重下清单覆盖。
 */
async function ensureBuildSnapshot(gameId, dataDir, creds, log = () => {}) {
  const version = creds.tag
  if (!version)
    throw new Error('分支缺少 tag')

  const chunkDir = path.join(dataDir, 'chunk')
  const snapshotPath = path.join(chunkDir, `${gameId}_${version}.json`)
  const snapshotExists = fs.existsSync(snapshotPath)
  let prevBuildId = null
  let snapshotOk = false
  if (snapshotExists) {
    try {
      prevBuildId = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'))?.data?.build_id ?? null
      snapshotOk = true
    }
    catch { /* 快照损坏 → 重写 */ }
  }

  log(`[${gameId}] 拉取 ${version} (${creds.branch ?? 'main'}) 的 getBuild 快照...`)
  const buildInfo = await apiCall('getBuild', {
    branch: creds.branch ?? 'main',
    package_id: creds.package_id,
    password: creds.password,
  })
  const tag = buildInfo.data?.tag
  if (tag && tag !== version)
    throw new Error(`官方 getBuild 返回 ${tag}, 与分支 tag ${version} 不一致`)
  const buildId = buildInfo.data?.build_id ?? null
  const changed = snapshotExists && (!snapshotOk || (!!prevBuildId && !!buildId && prevBuildId !== buildId))

  fs.mkdirSync(chunkDir, { recursive: true })
  if (!snapshotExists || changed)
    fs.writeFileSync(snapshotPath, JSON.stringify(buildInfo), 'utf-8')

  const listPath = path.join(dataDir, gameId, version, 'pkg_version')
  const listMissing = !fs.existsSync(listPath)
  let fileList
  if (listMissing || changed) {
    const downloaded = await downloadVersionLists(gameId, dataDir, version, buildInfo, log)
    fileList = { version, files: downloaded.total }
    log(`[${gameId}] ${version} 文件清单已下载: ${downloaded.total} 条 (${downloaded.lists} 个清单文件)`)
  }
  else {
    fileList = { version, existed: true }
  }

  return { version, build_id: buildId, file_list: fileList, rebuilt: listMissing || changed }
}

// ---------- versions.json ----------

function updateVersionsJson(dataDir, gameId, branch, packages = null) {
  const p = path.join(dataDir, `${gameId}_versions.json`)
  let data = {}
  if (fs.existsSync(p)) {
    try {
      data = JSON.parse(fs.readFileSync(p, 'utf-8'))
    }
    catch { /* 重写 */ }
  }
  const ver = branch.tag
  const entry = data[ver] ?? {
    game: {}, voice: {}, update: {}, decompressed_path: null, chunk: null,
  }
  entry.chunk = {
    branch: branch.branch ?? 'main',
    diff_tags: branch.diff_tags ?? [],
    package_id: branch.package_id,
    password: branch.password,
    tag: ver,
  }
  // 直链安装包信息 (版本对不上时不传 packages, 保留既有字段)
  if (packages) {
    entry.game = packages.game ?? {}
    entry.voice = packages.voice ?? {}
    entry.update = packages.update ?? {}
    entry.decompressed_path = packages.decompressed_path ?? null
  }
  data[ver] = entry
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf-8')
  return ver
}

// ---------- 主流程 ----------

export async function refreshGame(gameId, dataDir, log = () => {}) {
  const game = GAMES[gameId]
  if (!game)
    throw new Error(`未知游戏: ${gameId}`)

  const { main, pre_download: pre } = await getBranches(game)
  log(`[${gameId}] 启动器分支: main=${main?.tag ?? '无'}, pre_download=${pre?.tag ?? '无'}`)

  const result = {
    game: gameId,
    name: game.name,
    main_tag: main?.tag ?? null,
    predownload: null,
    predownload_version: null,
    file_list: null,
    versions_updated: false,
  }

  // 0) 直链安装包信息 (main / pre_download 一次取回)
  let gamePackages = null
  try {
    gamePackages = await getGamePackages(game)
  }
  catch (err) {
    result.packages_error = err.message
    log(`[${gameId}] 安装包信息获取失败: ${err.message}`)
  }

  // 1) 预下载差异 (branch 用启动器返回的原值, 不可硬编码 'predownload')
  const preCreds = pre ?? main
  if (preCreds) {
    try {
      const buildInfo = await apiCall('getPatchBuild', {
        branch: preCreds.branch ?? 'main',
        package_id: preCreds.package_id,
        password: preCreds.password,
      })
      const manifests = buildInfo.data?.manifests ?? []
      if (manifests.length) {
        log(`[${gameId}] 预下载 ${buildInfo.data.tag}: ${manifests.length} 个 manifest, 下载解析中...`)
        const diffs = await buildPredownloadDiff(buildInfo)
        // 降序 (最新在前)。diffs 是 Map, Object.keys 的顺序取决于官方 manifest 里
        // patch 条目的出现次序, 属外部数据决定的 incidental 顺序; 下面 :397 / :407
        // 的 tags.at(-1) 都按"末尾=最新"的假设写的, 不排序就会取到最旧的 tag。
        const tags = Object.keys(diffs).sort((a, b) => compareVersions(b, a))
        const payload = {
          game: gameId,
          current_version: main?.tag ?? tags.at(-1) ?? '',
          predownload_version: buildInfo.data?.tag ?? '',
          build_id: buildInfo.data?.build_id ?? '',
          generated_at: new Date().toISOString(),
          tags,
          diffs,
        }
        const out = path.join(dataDir, 'predownload', `${gameId}.json`)
        fs.mkdirSync(path.dirname(out), { recursive: true })
        fs.writeFileSync(out, JSON.stringify(payload), 'utf-8')
        const s = tags.length ? diffs[tags.at(-1)].stats : null
        result.predownload = {
          tag: payload.predownload_version,
          manifests: manifests.length,
          tags,
          stats: s,
        }
        log(`[${gameId}] 预下载差异已写入: ${tags.map(t => `${t}: 新${diffs[t].stats.added}/改${diffs[t].stats.modified}/删${diffs[t].stats.deleted}`).join(' ')}`)
      }
      else {
        log(`[${gameId}] 预下载 manifest 为空, 跳过`)
      }
    }
    catch (err) {
      result.predownload = { error: err.message }
      log(`[${gameId}] 预下载刷新失败: ${err.message}`)
    }
  }

  // 2) 预下载版本按「完整版本」落盘 (getBuild branch=predownload 返回下一版本完整包)
  //    这样它在文件列表/版本对比/USM 历史里就是普通版本, 不需要等正式发布。
  if (pre?.tag && main?.tag && compareVersions(pre.tag, main.tag) > 0) {
    try {
      const snap = await ensureBuildSnapshot(gameId, dataDir, pre, log)
      const fields = packagesToVersionFields(gamePackages?.pre_download, pre.tag)
      updateVersionsJson(dataDir, gameId, pre, fields)
      result.predownload_version = {
        tag: pre.tag,
        build_id: snap.build_id,
        file_list: snap.file_list,
        packages: fields
          ? {
              segments: fields.game.full ? 1 : (fields.game.segments?.length ?? 0),
              voice: Object.keys(fields.voice).length,
              update: Object.keys(fields.update).length,
              decompressed_path: fields.decompressed_path,
            }
          : null,
      }
      log(`[${gameId}] 预下载版本 ${pre.tag} 已作为完整版本写入${fields ? ' (含直链安装包)' : ''}`)
    }
    catch (err) {
      result.predownload_version = { tag: pre.tag, error: err.message }
      log(`[${gameId}] 预下载版本 ${pre.tag} 落盘失败: ${err.message}`)
    }
  }

  // 3) 当前版本: chunk 快照/清单 + 直链安装包
  if (main?.tag) {
    try {
      const snap = await ensureBuildSnapshot(gameId, dataDir, main, log)
      result.file_list = snap.file_list
      const fields = packagesToVersionFields(gamePackages?.main, main.tag)
      updateVersionsJson(dataDir, gameId, main, fields)
      result.versions_updated = true
      if (fields)
        log(`[${gameId}] ${main.tag} 直链安装包已更新`)
    }
    catch (err) {
      result.file_list = { version: main.tag, error: err.message }
      log(`[${gameId}] 当前版本 ${main.tag} 刷新失败: ${err.message}`)
    }
  }

  // 4) USM 历史与版本数据一起刷新
  if (game.usm) {
    try {
      result.usm_history = updateUsmHistory(gameId, dataDir, log)
    }
    catch (err) {
      result.usm_history = { error: err.message }
      log(`[${gameId}] USM 历史更新失败: ${err.message}`)
    }
  }

  return result
}

// ---------- USM 文件历史更新 ----------

/** 读取某版本 pkg_version 清单中的 USM 文件: { path: {md5, size} } */
function readUsmFilesFromList(dataDir, gameId, version) {
  const listPath = path.join(dataDir, gameId, version, 'pkg_version')
  if (!fs.existsSync(listPath))
    return null
  const text = fs.readFileSync(listPath, 'utf-8')
  const files = {}
  for (const line of text.split('\n')) {
    if (!line.includes('.usm'))
      continue
    try {
      const obj = JSON.parse(line)
      if (obj.remoteName && obj.remoteName.endsWith('.usm'))
        files[obj.remoteName] = { md5: obj.md5 ?? '', size: obj.fileSize ?? 0 }
    }
    catch { /* 忽略坏行 */ }
  }
  return files
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0)
      return d
  }
  return 0
}

/**
 * 用预下载差异，把「基准版本的 USM 清单」推演成「预下载版本的 USM 清单」。
 *
 * 预下载 payload 只保存相对某个基准版本的 added/modified/deleted，没有完整清单，
 * 因此需要 base(基准版本 pkg_version 清单) + 差异 合成 —— 与下载功能同一套语义。
 * 基准版本优先取 payload.current_version，其次取 tags 中本地有清单的最新者。
 */
function synthPredownloadList(dataDir, gameId, pre, log = () => {}) {
  const tags = [pre.current_version, ...(pre.tags ?? [])].filter(Boolean)
  let baseTag = null
  let base = null
  for (const t of tags) {
    const list = readUsmFilesFromList(dataDir, gameId, t)
    if (list) {
      baseTag = t
      base = list
      break
    }
  }
  if (!base) {
    log(`[${gameId}] 预下载清单推演失败: 基准版本清单都不存在 (${tags.join(', ') || '无'})`)
    return null
  }
  const entries = pre.diffs?.[baseTag]?.entries
  if (!entries) {
    log(`[${gameId}] 预下载清单推演失败: payload 里没有 ${baseTag} 的差异`)
    return null
  }
  const isUsm = p => typeof p === 'string' && p.toLowerCase().endsWith('.usm')
  const files = { ...base }
  let nAdd = 0
  let nMod = 0
  let nDel = 0
  for (const e of entries.added ?? []) {
    if (!isUsm(e.file))
      continue
    if (!files[e.file])
      nAdd++
    files[e.file] = { md5: e.md5 ?? '', size: e.size ?? 0 }
  }
  for (const e of entries.modified ?? []) {
    if (!isUsm(e.file))
      continue
    nMod++
    files[e.file] = { md5: e.md5 ?? '', size: e.size ?? 0 }
  }
  for (const e of entries.deleted ?? []) {
    if (!isUsm(e.file))
      continue
    if (files[e.file]) {
      delete files[e.file]
      nDel++
    }
  }
  log(`[${gameId}] 预下载清单推演 (基准 ${baseTag}): ${Object.keys(base).length} → ${Object.keys(files).length} 个 usm (新增 ${nAdd} · 修改 ${nMod} · 删除 ${nDel})`)
  return { tag: baseTag, files }
}

/**
 * 更新 USM 文件历史: 对比「当前版本 vs 上一个版本」的 pkg_version 清单,
 * 只处理最新一个版本之间的差异 (以前版本不动)。
 *
 * 预下载联动: 若本地有 `predownload/{game}.json` 且其 predownload_version 比最新已发布版本更新,
 * 则「当前版本」取**预下载版本**, 对比基准 = 最新已发布版本。预下载版本在刷新时已经作为
 * 完整版本落盘 (`{game}/{ver}/pkg_version`), 优先直接读它; 没有完整清单时才回退到
 * 「基准清单 + 预下载差异」推演。依据: 预下载只是临时的, 正式版内容与其一致 ⇒
 * 新文件应立刻进历史, 不必等正式版发布。
 *
 * 规则:
 *   - 新增 (当前有、上版本无): 新增条目 {filename, state: AVAILABLE, versions:[{当前, AVAILABLE, md5, size}]}
 *   - 删除 (当前无、上版本有): 已有条目追加 {当前, DELETED, md5:null, size:null}, 条目 state → DELETED
 *   - 修改 (两边有但 md5 变): 已有条目追加 {当前, AVAILABLE, md5, size}
 *   - 已存在同版本记录: 幂等跳过; 若官方重发构建导致 md5/size 变化则就地修正
 *   - 不变: 不追加
 *   - 单版本游戏首次接入 (没有上一版本): 当前版本全部按新增写入, 历史初始化
 *
 * @returns { {version, prev, added, deleted, changed, history_path} }
 */
export function updateUsmHistory(gameId, dataDir, log = () => {}) {
  const gameDir = path.join(dataDir, gameId)
  if (!fs.existsSync(gameDir))
    throw new Error(`没有 ${gameId} 的版本目录`)

  // 已发布的版本目录 (按 semver 排序)
  const versions = fs.readdirSync(gameDir).filter(v => {
    const lp = path.join(gameDir, v, 'pkg_version')
    return fs.existsSync(lp) && /^\d+\.\d+\.\d+$/.test(v)
  }).sort(compareVersions)

  // 预下载版本优先：预下载只是临时的，正式版与其内容一致，
  // 所以只要本地有预下载数据、且它比最新已发布版本更新，就把「最新版本」当成预下载版本，
  // 让这些新文件当场进历史（对比基准 = 最新已发布版本）。
  let version = null
  let prev = null
  let cur = null
  let old = null
  const pre = loadPredownloadPayload(gameId, dataDir)
  const latest = versions.at(-1) ?? null
  if (pre?.predownload_version && pre.predownload_version !== latest
    && (!latest || compareVersions(pre.predownload_version, latest) > 0)) {
    // 优先用预下载版本自己的完整清单 (刷新时已落盘), 缺失时才按差异推演
    const realList = readUsmFilesFromList(dataDir, gameId, pre.predownload_version)
    if (realList) {
      version = pre.predownload_version
      prev = latest
      cur = realList
      old = readUsmFilesFromList(dataDir, gameId, prev)
      log(`[${gameId}] USM 历史: 对比 ${prev} → ${version} (预下载版本完整清单)`)
    }
    else {
      const synth = latest ? synthPredownloadList(dataDir, gameId, pre, log) : null
      if (synth) {
        version = pre.predownload_version
        prev = latest
        cur = synth.files
        old = readUsmFilesFromList(dataDir, gameId, prev)
        log(`[${gameId}] USM 历史: 对比 ${prev} → ${version} (预下载版本, 基准清单 ${synth.tag})`)
      }
    }
  }

  if (version == null) {
    if (versions.length === 0)
      throw new Error('没有可用的版本清单')
    version = versions.at(-1)
    prev = versions.at(-2) ?? null
    if (prev == null) {
      // 新游戏首次接入时只有一个版本, 没有可对比的基线: 视为全部新增,
      // 让 USM 历史立即可用; 重复刷新由 recordAvailable 的幂等逻辑去重。
      log(`[${gameId}] USM 历史: 初始化 ${version} (无上一版本)`)
    }
    else {
      log(`[${gameId}] USM 历史: 对比 ${prev} → ${version}`)
    }
    cur = readUsmFilesFromList(dataDir, gameId, version)
    if (!cur)
      throw new Error(`${version} 的 pkg_version 清单不存在`)
    old = prev ? readUsmFilesFromList(dataDir, gameId, prev) : {}
  }
  if (!old)
    throw new Error(`${prev} 的 pkg_version 清单不存在`)

  const historyPath = path.join(dataDir, 'usm', `${gameId}_history.json`)
  let history = {}
  if (fs.existsSync(historyPath)) {
    try {
      history = JSON.parse(fs.readFileSync(historyPath, 'utf-8'))
    }
    catch {
      log(`[${gameId}] 历史文件损坏, 重建`)
    }
  }

  const added = []
  const deleted = []
  const changed = []

  /**
   * 追加版本记录到 history 条目 (幂等)
   * - 同版本 AVAILABLE 记录已存在: md5/size 一致 → 'skipped'; 不一致 (官方重发构建) → 就地修正
   * - 同版本仅有 DELETED 记录 (官方把文件加回来): 覆盖为 AVAILABLE
   * @returns 'skipped' | 'added' | 'changed'
   */
  function recordAvailable(path, info) {
    const filename = path.slice(path.lastIndexOf('/') + 1)
    const rec = { version, state: 'AVAILABLE', md5: info.md5, size: info.size }
    if (history[path]) {
      const existing = history[path].versions.find(v => v.version === version && v.state === 'AVAILABLE')
      if (existing) {
        if (existing.md5 === info.md5 && existing.size === info.size)
          return 'skipped'
        existing.md5 = info.md5
        existing.size = info.size
        history[path].state = 'AVAILABLE'
        return 'changed'
      }
      const deletedSame = history[path].versions.find(v => v.version === version && v.state === 'DELETED')
      if (deletedSame) {
        deletedSame.state = 'AVAILABLE'
        deletedSame.md5 = info.md5
        deletedSame.size = info.size
        history[path].state = 'AVAILABLE'
        return 'changed'
      }
      history[path].state = 'AVAILABLE'
      history[path].versions.push(rec)
      return 'changed'
    }
    history[path] = { filename, state: 'AVAILABLE', versions: [rec] }
    return 'added'
  }

  // 1) 新增: 当前有、上版本无
  for (const [path, info] of Object.entries(cur)) {
    if (old[path])
      continue
    const r = recordAvailable(path, info)
    if (r === 'skipped') continue
    if (r === 'added')
      added.push(path.slice(path.lastIndexOf('/') + 1))
    else
      changed.push(path.slice(path.lastIndexOf('/') + 1))
  }

  // 2) 修改: 两边都有但 md5 变
  for (const [path, info] of Object.entries(cur)) {
    if (!old[path] || old[path].md5 === info.md5)
      continue
    const r = recordAvailable(path, info)
    if (r !== 'skipped')
      changed.push(path.slice(path.lastIndexOf('/') + 1))
  }

  // 3) 删除: 上版本有、当前无
  for (const [path, info] of Object.entries(old)) {
    if (cur[path])
      continue
    const filename = path.slice(path.lastIndexOf('/') + 1)
    const rec = { version, state: 'DELETED', md5: null, size: null }
    if (history[path]) {
      const same = history[path].versions.find(v => v.version === version)
      if (same) {
        // 幂等: 已有该版本记录; 若此前被记成 AVAILABLE (官方重发构建后删除), 就地修正
        if (same.state === 'AVAILABLE') {
          same.state = 'DELETED'
          same.md5 = null
          same.size = null
          history[path].state = 'DELETED'
          deleted.push(filename)
        }
        continue
      }
      history[path].state = 'DELETED'
      history[path].versions.push(rec)
      deleted.push(filename)
    }
    else {
      // 上版本有但 history 无记录 (异常) — 先补上版本记录再标记删除
      history[path] = {
        filename,
        state: 'DELETED',
        versions: [
          { version: prev, state: 'AVAILABLE', md5: info.md5, size: info.size },
          rec,
        ],
      }
      deleted.push(filename)
    }
  }

  fs.mkdirSync(path.dirname(historyPath), { recursive: true })
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2), 'utf-8')
  log(`[${gameId}] USM 历史已更新: 新增 ${added.length}, 删除 ${deleted.length}, 修改 ${changed.length} → ${historyPath}`)
  return { version, prev, added: added.length, deleted: deleted.length, changed: changed.length, history_path: historyPath }
}

// ---------- 预下载文件下载 (服务端重建, 按游戏内目录落盘) ----------

function findHpatchz() {  const candidates = [
    process.env.HPATCHZ,
    path.resolve(__dirname, '../../hoyo-sophon/third_party/hpatchz.exe'),
    path.resolve(__dirname, '../third_party/hpatchz.exe'),
  ].filter(Boolean)
  for (const c of candidates) {
    if (fs.existsSync(c))
      return c
  }
  return null
}

async function applyHdiff(oldPath, patchPath, outPath, hpatchz) {
  const { execFile } = await import('node:child_process')
  await new Promise((resolve, reject) => {
    execFile(hpatchz, ['-f', oldPath, patchPath, outPath], { timeout: 600_000 }, (err) => {
      if (err)
        reject(new Error(`hpatchz 失败: ${err.message}`))
      else
        resolve()
    })
  })
}

/**
 * 带磁盘缓存的 diff 切片提取: 同一个 diff bundle 通常装着多个文件的切片,
 * 逐文件各下一次整包是批量重建时最大的流量浪费。bundle 按 id 落盘
 * (bundleCache 目录随整批任务结束删除), 同批内同 id 只下一次。
 */
async function sliceEntryCached(entry, bundleCacheDir, bundleFileMap) {
  let cachedPath = bundleFileMap.get(entry.bundle_id)
  if (!cachedPath || !fs.existsSync(cachedPath)) {
    const url = joinUrl(entry.url_prefix, entry.bundle_id, entry.url_suffix)
    const buf = await fetchBytes(url, { expectedSize: entry.bundle_size || undefined, expectedMd5: entry.bundle_md5 || undefined })
    cachedPath = path.join(bundleCacheDir, `bundle_${String(entry.bundle_id).replace(/[^\w-]/g, '_')}.bin`)
    fs.writeFileSync(cachedPath, buf)
    bundleFileMap.set(entry.bundle_id, cachedPath)
  }
  const buf = fs.readFileSync(cachedPath)
  return buf.subarray(entry.bundle_offset, entry.bundle_offset + entry.bundle_length)
}

/**
 * 下载预下载文件并重建内容, 按游戏内目录保存到 outRoot/{game}/<file>。
 * files/dirs 为空时下载全部 added + modified;
 * kinds 可限定类型 ('added' / 'modified' / 'added,modified')。
 * files 与 dirs 同时给出时取并集。
 * modified 文件需要 gameDir (游戏安装目录) 中的原文件。
 */
export async function downloadPredownloadFiles(gameId, dataDir, { files = null, dirs = null, kinds = null, tag = '', gameDir = null, outRoot = null, log = () => {}, signal = null, onProgress = null } = {}) {
  const payloadPath = path.join(dataDir, 'predownload', `${gameId}.json`)
  if (!fs.existsSync(payloadPath))
    throw new Error(`${gameId} 没有预下载数据`)
  const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf-8'))

  // 只取指定基准 tag 的 added/modified (与预下载页当前浏览的 tag 一致);
  // 未指定时回退到最新基准 tag (与前端 sortedTags[0] 一致), 绝不跨 tag 合并覆盖。
  const orderedTags = [...(payload.tags ?? [])].sort((a, b) => compareVersions(b, a))
  const useTag = tag && payload.diffs?.[tag] ? tag : orderedTags[0]
  const tagDiff = useTag ? payload.diffs?.[useTag] : null
  if (!tagDiff?.entries)
    throw new Error(`${gameId} 没有可用的预下载基准 tag 差异数据`)
  const wanted = new Map()
  for (const e of tagDiff.entries.added ?? [])
    wanted.set(e.file, { ...e, kind: 'added' })
  for (const e of tagDiff.entries.modified ?? [])
    wanted.set(e.file, { ...e, kind: 'modified' })
  const fileSet = files ? new Set(files) : null
  const dirPrefixes = dirs && dirs.length ? dirs.map(d => (d ? `${d}/` : '')) : null
  const kindSet = kinds ? new Set(String(kinds).split(',').map(s => s.trim()).filter(Boolean)) : null
  const hasFileFilter = fileSet || dirPrefixes
  const targets = [...wanted.values()].filter((e) => {
    if (kindSet && !kindSet.has(e.kind))
      return false
    if (fileSet && fileSet.has(e.file))
      return true
    if (dirPrefixes?.some(p => e.file.startsWith(p)))
      return true
    return !hasFileFilter
  })

  const hpatchz = findHpatchz()
  if (!hpatchz)
    throw new Error('未找到 hpatchz (HDiffPatch), 请设置 HPATCHZ 环境变量或放置于 third_party/hpatchz.exe')

  const root = path.resolve(outRoot ?? path.join(dataDir, '..', 'downloads'), gameId)
  const bundleCache = path.join(root, '.bundle_cache')
  fs.mkdirSync(bundleCache, { recursive: true })
  // bundle_id -> 本地缓存路径 (本批任务内复用, 目录最终整体删除)
  const bundleFileMap = new Map()

  // chunk 直下信息 (目标版本可用时优先; 不可用则为 null)
  let chunkIndex = null
  try {
    chunkIndex = await ensureChunkIndex(gameId, dataDir, payload.predownload_version, log)
  }
  catch (err) {
    log(`chunk 索引不可用, 将使用 diff 方式: ${err.message}`)
  }
  // 下载前缀在同一批目标里是常量, 提到循环外 (原来每个文件都重读+重解析一次快照)
  const chunkUrlPrefix = chunkUrlPrefixOf(gameId, dataDir, payload.predownload_version)

  const ok = []
  const failed = []
  let processed = 0

  const total = targets.length
  for (const entry of targets) {
    if (signal?.aborted)
      throw new Error('下载已取消')
    processed++
    let tmp = null
    try {
      const outPath = path.join(root, entry.file)
      if (fs.existsSync(outPath) && fs.statSync(outPath).size === entry.size) {
        ok.push({ file: entry.file, skipped: true })
        onProgress?.({ processed, total, current: entry.file, kind: entry.kind, status: 'skipped' })
        log(`[${processed}/${total}] 已存在: ${entry.file}`)
        continue
      }
      onProgress?.({ processed, total, current: entry.file, kind: entry.kind, status: 'downloading' })
      log(`[${processed}/${total}] ${entry.kind === 'added' ? '新增' : '修改'}: ${entry.file}`)

      fs.mkdirSync(path.dirname(outPath), { recursive: true })

      // 优先 chunk 直下 (与文件列表页相同, 无需本地客户端文件; 也不必下载 diff 切片)
      const chunkEntry = chunkIndex?.[entry.file]
      if (chunkEntry?.chunks?.length) {
        try {
          const info = {
            file: entry.file,
            size: chunkEntry.size,
            md5: chunkEntry.md5,
            url_prefix: chunkUrlPrefix,
            url_suffix: '',
            chunks: chunkEntry.chunks,
          }
          const buf = await downloadChunkFile(info, outPath, log)
          ok.push({ file: entry.file, size: buf.length, mode: 'chunk' })
          log(`  ✓ chunk 直下 ${buf.length} 字节`)
          continue
        }
        catch (err) {
          log(`  chunk 直下失败, 回退 diff: ${err.message}`)
        }
      }

      // 仅当 chunk 直下不可用/失败时才取 diff 切片
      // (切片需整包下载, 大包在 60s 超时内下不完, 放在最后可避免拖死可直下的文件)
      const slice = await sliceEntryCached(entry, bundleCache, bundleFileMap)
      tmp = path.join(bundleCache, `slice_${processed}_${Date.now()}.bin`)

      if (entry.kind === 'added') {
        // 新文件: 尝试 zstd 直解, 否则 hpatchz(空源)
        if (slice.length >= 4 && slice[0] === 0x28 && slice[1] === 0xb5 && slice[2] === 0x2f && slice[3] === 0xfd) {
          const data = await zstdDecompress(slice, entry.size)
          if (md5(data) === entry.md5) {
            fs.writeFileSync(outPath, data)
            ok.push({ file: entry.file, size: data.length })
            log(`  ✓ zstd 直解 ${data.length} 字节`)
            continue
          }
        }
        const empty = path.join(bundleCache, `empty_${processed}.bin`)
        fs.writeFileSync(empty, Buffer.alloc(0))
        fs.writeFileSync(tmp, slice)
        await applyHdiff(empty, tmp, outPath, hpatchz)
        const data = fs.readFileSync(outPath)
        if (md5(data) !== entry.md5)
          throw new Error(`输出 MD5 不匹配: ${md5(data)} != ${entry.md5}`)
        ok.push({ file: entry.file, size: data.length })
        log(`  ✓ hpatchz 重建 ${data.length} 字节`)
      }
      else {
        // 修改文件: 需要游戏目录中的原文件
        if (!gameDir)
          throw new Error('修改文件需要游戏安装目录 (game_dir)')
        const original = path.join(gameDir, entry.original_file)
        if (!fs.existsSync(original))
          throw new Error(`原文件不存在: ${entry.original_file}`)
        if (entry.original_size && fs.statSync(original).size !== entry.original_size)
          throw new Error(`原文件大小不匹配: ${entry.original_file}`)
        fs.writeFileSync(tmp, slice)
        await applyHdiff(original, tmp, outPath, hpatchz)
        const data = fs.readFileSync(outPath)
        if (md5(data) !== entry.md5)
          throw new Error(`输出 MD5 不匹配: ${md5(data)} != ${entry.md5}`)
        ok.push({ file: entry.file, size: data.length })
        log(`  ✓ 增量补丁应用 ${data.length} 字节`)
      }
    }
    catch (err) {
      failed.push({ file: entry.file, error: err.message })
      onProgress?.({ processed, total, current: entry.file, kind: entry.kind, status: 'failed', error: err.message })
      log(`  ✗ ${entry.file}: ${err.message}`)
    }
    finally {
      if (tmp)
        fs.rmSync(tmp, { force: true })
    }
  }

  fs.rmSync(bundleCache, { recursive: true, force: true })
  return { game: gameId, output_dir: root, ok, failed }
}

// ---------- 预下载目录浏览 API (按需加载, 避免大响应) ----------

function loadPredownloadPayload(gameId, dataDir) {
  const p = path.join(dataDir, 'predownload', `${gameId}.json`)
  if (!fs.existsSync(p))
    return null
  // 单个 payload 实测 2.7MB (nap 2351 条), 而这个函数每次请求预下载相关接口
  // 都要走一遍; 走 mtime 缓存后首次解析后只剩一次 statSync。
  return readJsonCached(p)
}

export function predownloadSummary(gameId, dataDir) {
  const payload = loadPredownloadPayload(gameId, dataDir)
  if (!payload)
    return null
  const summary = {}
  for (const tag of payload.tags ?? []) {
    const d = payload.diffs?.[tag]
    if (d)
      summary[tag] = d.stats
  }
  return {
    game: payload.game,
    current_version: payload.current_version,
    predownload_version: payload.predownload_version,
    build_id: payload.build_id,
    generated_at: payload.generated_at,
    tags: payload.tags ?? [],
    stats: summary,
  }
}

/** 目录浏览: 返回指定目录的直接子项; q 非空时全局搜索 (限制条数) */
export function predownloadDir(gameId, dataDir, tag, dir = '', q = '') {
  const payload = loadPredownloadPayload(gameId, dataDir)
  if (!payload || !payload.diffs?.[tag])
    return null
  const dd = payload.diffs[tag]
  const entries = [
    ...dd.entries.added.map(e => ({ ...e, type: 'added' })),
    ...dd.entries.modified.map(e => ({ ...e, type: 'modified' })),
    ...dd.entries.deleted.map(e => ({ ...e, type: 'deleted' })),
  ]
  if (!entries.length)
    return { dirs: [], files: [] }

  if (q.trim()) {
    const query = q.trim().toLowerCase()
    const files = entries
      .filter(e => e.file.toLowerCase().includes(query))
      .slice(0, 300)
      .map(e => ({ file: e.file, size: e.size, md5: e.md5, type: e.type, original_file: e.original_file ?? '' }))
    return { dirs: [], files, truncated: true }
  }

  const depth = dir ? dir.split('/').length : 0
  const prefix = dir ? `${dir}/` : ''
  const dirs = new Map()
  const files = []
  for (const e of entries) {
    if (!e.file.startsWith(prefix))
      continue
    const rest = e.file.slice(prefix.length)
    const parts = rest.split('/')
    if (parts.length === 0)
      continue
    if (parts.length > 1) {
      const name = parts[0]
      const d = dirs.get(name) ?? { name, added: 0, modified: 0, deleted: 0, size: 0 }
      d[e.type]++
      d.size += e.size
      dirs.set(name, d)
    }
    else {
      files.push({ file: e.file, size: e.size, md5: e.md5, type: e.type, original_file: e.original_file ?? '', original_size: e.original_size ?? 0 })
    }
  }
  return { dirs: [...dirs.values()], files }
}

// ---------- 目标版本 chunk 索引 (浏览器端直下 / 服务器直下共用) ----------

async function getBranchesCached(gameId) {
  const game = GAMES[gameId]
  if (!game)
    throw new Error(`未知游戏: ${gameId}`)
  return getBranches(game)
}

/**
 * 确保目标版本的 chunk 索引存在 (getBuild → 解析全部 manifest → 索引文件)。
 * 索引: { file: { size, md5, chunks: [{id, offset, compressed_size, uncompressed_size, compressed_md5, uncompressed_md5}] } }
 */
export async function ensureChunkIndex(gameId, dataDir, version, log = () => {}) {
  const indexPath = path.join(dataDir, 'chunk', `${gameId}_${version}.index.json`)
  if (fs.existsSync(indexPath)) {
    // 索引可达 38MB+, 每次调用都 readFileSync + JSON.parse 实测阻塞事件循环 239ms,
    // 而这条路径每点一次"Chunk 下载"就走一次。readJsonCached 按 mtime 缓存,
    // 首次解析后只花一次 statSync。
    const cached = readJsonCached(indexPath)
    if (cached)
      return cached
    // 缓存返回 null = 文件损坏/不可读 → 落到下面重建
  }

  // 已有 getBuild 快照则直接解析, 否则拉取
  const snapshotPath = path.join(dataDir, 'chunk', `${gameId}_${version}.json`)
  let buildInfo
  if (fs.existsSync(snapshotPath)) {
    buildInfo = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'))
  }
  else {
    const { main, pre_download: pre } = await getBranchesCached(gameId)
    const creds = pre ?? main
    if (!creds)
      throw new Error('无构建凭据')
    log(`[${gameId}] 拉取 ${version} 的 getBuild 快照...`)
    buildInfo = await apiCall('getBuild', {
      branch: creds.branch ?? 'main',
      package_id: creds.package_id,
      password: creds.password,
    })
    // 官方 getBuild 只给「当前」构建，没有按版本回溯的接口。若拿回来的 tag 与请求
    // 版本不符，说明这个版本官方已不再提供 chunk 清单 —— 必须在这里停下，
    // 否则会把「最新版的文件清单」写成 `${gameId}_${version}.index.json`，
    // 让这个版本的索引从此永久错标。
    const tag = buildInfo.data?.tag
    if (tag && tag !== version)
      throw new Error(`官方仅提供最新构建 (${tag})，无法取得 ${version} 的 chunk 清单`)
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true })
    fs.writeFileSync(snapshotPath, JSON.stringify(buildInfo), 'utf-8')
  }

  const manifests = buildInfo.data?.manifests ?? []
  log(`[${gameId}] 解析 ${manifests.length} 个 manifest 构建索引...`)
  const parsed = await fetchAllManifests(buildInfo, 8)
  const index = {}
  for (let i = 0; i < parsed.length; i++) {
    const ref = manifests[i]
    const msg = ChunkManifestMsg.decode(parsed[i])
    const man = ChunkManifestMsg.toObject(msg, DECODE_OPTS)
    for (const f of man.chuncks ?? []) {
      if (f.is_folder)
        continue
      index[f.file] = {
        size: Number(f.size ?? 0),
        md5: f.md5 ?? '',
        chunks: (f.chunks ?? []).map(c => ({
          id: c.id,
          offset: Number(c.offset),
          compressed_size: Number(c.compressed_size),
          uncompressed_size: Number(c.uncompressed_size),
          compressed_md5: c.compressed_md5 ?? '',
          uncompressed_md5: c.uncompressed_md5 ?? '',
        })),
      }
    }
  }
  fs.writeFileSync(indexPath, JSON.stringify(index), 'utf-8')
  log(`[${gameId}] chunk 索引已生成: ${Object.keys(index).length} 个文件`)
  return index
}

/** 从 getBuild 快照取 chunk 下载前缀 */
function chunkUrlPrefixOf(gameId, dataDir, version) {
  const snapshotPath = path.join(dataDir, 'chunk', `${gameId}_${version}.json`)
  const buildInfo = readJsonCached(snapshotPath)
  if (!buildInfo)
    return ''
  const ref = (buildInfo.data?.manifests ?? []).find(m => (m.chunk_download?.url_prefix ?? '').length > 0)
  return ref?.chunk_download?.url_prefix ?? ''
}

/** 预下载单文件的 chunk 直下信息 (浏览器端与文件列表页相同的方式) */
export async function predownloadChunkInfo(gameId, dataDir, file, log = () => {}) {
  const payload = loadPredownloadPayload(gameId, dataDir)
  if (!payload)
    throw new Error(`${gameId} 没有预下载数据`)
  const version = payload.predownload_version
  const index = await ensureChunkIndex(gameId, dataDir, version, log)
  const entry = index[file]
  if (!entry)
    return null

  return {
    file,
    size: entry.size,
    md5: entry.md5,
    url_prefix: chunkUrlPrefixOf(gameId, dataDir, version),
    url_suffix: '',
    chunks: entry.chunks,
  }
}

/** 按 chunk 索引下载单个文件 (校验每块大小/MD5, 输出 MD5)。
 *  skipWrite 时不在落盘, 直接返回内存中的 Buffer (组装 USM 传给转换时省一次写+读)。 */
async function downloadChunkFile(chunkInfo, outPath, log, { skipWrite = false } = {}) {
  const parts = []
  await mapPool(chunkInfo.chunks, 8, async (c) => {
    const url = joinUrl(chunkInfo.url_prefix, c.id, chunkInfo.url_suffix)
    const raw = await fetchBytes(url, {
      expectedSize: c.compressed_size || undefined,
      expectedMd5: c.compressed_md5 || undefined,
    })
    const data = await zstdDecompress(raw, c.uncompressed_size)
    if (c.uncompressed_md5 && md5(data) !== c.uncompressed_md5)
      throw new Error(`chunk ${c.id} 解压 MD5 不匹配`)
    parts.push({ offset: c.offset, data })
  })

  parts.sort((a, b) => a.offset - b.offset)
  const end = parts.reduce((m, p) => Math.max(m, p.offset + p.data.length), 0)
  if (end > chunkInfo.size)
    throw new Error(`chunk 数据超出文件大小`)
  const buf = Buffer.alloc(chunkInfo.size)
  let cursor = 0
  for (const p of parts) {
    if (p.offset > cursor)
      throw new Error(`chunk 空洞 @ ${cursor}`)
    Buffer.from(p.data).copy(buf, p.offset)
    cursor = Math.max(cursor, p.offset + p.data.length)
  }
  if (chunkInfo.md5 && md5(buf) !== chunkInfo.md5)
    throw new Error(`文件 MD5 不匹配: ${md5(buf)} != ${chunkInfo.md5}`)
  if (!skipWrite)
    fs.writeFileSync(outPath, buf)
  return buf
}

// ---------- USM 探测与 MP4 转换 (浏览器 <video> 直接加载, 避开 fetch 大响应限制) ----------

/** 下载前 512KB 探测 USM 视频格式 (加密文件用 key 逐 chunk 解密后再判断) */
export async function detectUsmFormat(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Range: 'bytes=0-524287' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok)
    throw new Error(`HTTP ${res.status}`)
  return detectUsmBytes(new Uint8Array(await res.arrayBuffer()), opts)
}

/** 探测 USM 字节数据的视频格式 (与 hsr_usm2mp4.py 第 4/6 步一致: 明文探测 → key 解密探测) */
export async function detectUsmBytes(usm, { game = '', file = '', dataDir = null, log = () => {} } = {}) {
  const { parseUsmChunks, makeVideoMask, decryptVideo, findVideoNonce } = await importUsmDemux()

  const check = (chunks) => {
    let checked = 0
    for (const c of chunks) {
      if (c.data.length < 8)
        continue
      const d = c.data
      if (d[0] === 0x44 && d[1] === 0x4b && d[2] === 0x49 && d[3] === 0x46)
        return 'vp9'
      if (d[0] === 0 && d[1] === 0 && d[2] === 0 && d[3] === 1)
        return 'h264'
      if (d[0] === 0 && d[1] === 0 && d[2] === 1 && d[3] === 0xb3)
        return 'mpeg1'
      if (++checked >= 4)
        break
    }
    return null
  }

  const videoChunks = parseUsmChunks(usm).filter(c => c.type === '@SFV' || c.type === 'EVID')
  const fmt = check(videoChunks)
  if (fmt)
    return fmt

  // 原始探测失败 → 尝试 key 逐 chunk 解密
  const key = resolveKeyEntry(findUsmKey(dataDir, game, file))
  if (key.mode === 'mask') {
    const { mask1, mask2 } = makeVideoMask(BigInt(`0x${key.keyHex}`))
    const decrypted = videoChunks.map(c => decryptVideo(c.data, mask1, mask2))
    const fmt2 = check(decrypted)
    if (fmt2) {
      log(`[usm] 加密格式探测: ${fmt2} (key ${key.keyHex})`)
      return fmt2
    }
  }
  else if (key.mode === 'aes') {
    // method2 (AES-CTR, 原神 7.1 / 绝区零 3.3): 解密首个大块后探测
    const nonce = findVideoNonce(usm)
    const first = videoChunks.find(c => c.data.length > 0x400)
    if (nonce && first) {
      const pt = decryptChunkAesCtr(first.data, Buffer.from(key.aesHex, 'hex'), nonce, first.frameTime)
      const fmt2 = check([{ data: pt }])
      if (fmt2) {
        log(`[usm] 加密格式探测: ${fmt2} (method2 aes, nonce=${Buffer.from(nonce).toString('hex')})`)
        return fmt2
      }
    }
  }
  return null
}

// Node 24 类型剥离可直接 import 前端 TS 模块
async function importUsmDemux() {
  return import(pathToFileURL(path.join(__dirname, '../src/utils/usm_demux.ts')).href)
}

/** 下载完整 USM → usmBytesToMp4 */
export async function usmToMp4(url, opts = {}) {
  const { log = () => {} } = opts
  log(`[usm] 下载 ${url}`)
  const res = await fetch(url, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(300_000),
  })
  if (!res.ok)
    throw new Error(`下载失败 HTTP ${res.status}`)
  return usmBytesToMp4(new Uint8Array(await res.arrayBuffer()), opts)
}

/**
 * 解析 key 条目为统一的解密模式。
 * keys.json 值有三种形态:
 *   - "16位hex" 字符串: 全零=明文, 非零=反馈式 XOR 掩码 (4.4 体系)
 *   - { mask: "16位hex" } 对象: 反馈式 XOR 掩码; 即使 mask=0 也按掩码解密
 *     (星布谷地等 key=0 仍加密的游戏)
 *   - { aes: "<32hex>", audio?: "<16hex>" } 对象: method2 (AES-CTR 视频;
 *     原神 7.1 另含 HCA 音频 audio, 绝区零 3.3 无音频字段)
 *     (nonce 不入库 — 每个版本文件各不相同, 从 USM 字节的 VIDEO_HDRINFO 表现读)
 */
function resolveKeyEntry(entry) {
  if (!entry)
    return { mode: 'plain' }
  if (typeof entry === 'string')
    return entry === '0000000000000000' ? { mode: 'plain' } : { mode: 'mask', keyHex: entry }
  if (typeof entry === 'object' && entry.mask)
    return { mode: 'mask', keyHex: String(entry.mask) }
  if (typeof entry === 'object' && entry.aes)
    return { mode: 'aes', aesHex: entry.aes, audioHex: entry.audio ?? '' }
  return { mode: 'plain' }
}

/** 单 chunk 的 AES-128-CTR 解密: 计数器 = nonce(8B) ‖ frameTime(4B) ‖ 00000000, 加密区 = payload[0x40:] */
function decryptChunkAesCtr(data, aesKeyBytes, nonceBytes, frameTime) {
  if (data.length <= 0x40)
    return data
  const iv = Buffer.alloc(16)
  Buffer.from(nonceBytes).copy(iv, 0)
  iv.writeUInt32BE(frameTime >>> 0, 8)
  const dec = createDecipheriv('aes-128-ctr', aesKeyBytes, iv)
  const head = data.slice(0, 0x40)
  const body = dec.update(data.subarray(0x40))
  const tail = dec.final()
  const out = new Uint8Array(head.length + body.length + tail.length)
  out.set(head, 0)
  out.set(body, head.length)
  out.set(tail, head.length + body.length)
  return out
}

/**
 * 提取并解密视频流 (mask / aes / 明文三模式共用)。
 * 返回 { format, stream, streamParts, chunks, key } — chunks 是整份 USM 的解析结果,
 * 调用方提取音频时直接复用, 不再重复 parseUsmChunks (300MB 级文件全量遍历)。
 * stream 为连续缓冲 (仅 H.264/MPEG1 填充, 供解析器使用); VP9 一律用 streamParts
 * 分段 (解密后的各 chunk), 免 concat、可直喂 ffmpeg 管道。
 */
async function prepareVideoStream(usm, { game = '', file = '', dataDir = null, log = () => {} } = {}) {
  const { parseUsmChunks, makeVideoMask, decryptVideo, findVideoNonce } = await importUsmDemux()

  log(`[usm] ${usm.length} 字节, 解析容器...`)
  const chunks = parseUsmChunks(usm)
  const videoChunks = chunks.filter(c => c.type === '@SFV' || c.type === 'EVID')
  const key = resolveKeyEntry(findUsmKey(dataDir, game, file))

  let parts
  if (key.mode === 'mask') {
    log(`[usm] 使用 key 解密 (掩码): ${key.keyHex}`)
    const { mask1, mask2 } = makeVideoMask(BigInt(`0x${key.keyHex}`))
    parts = videoChunks.map(c => decryptVideo(c.data, mask1, mask2))
  }
  else if (key.mode === 'aes') {
    const nonce = findVideoNonce(usm)
    if (!nonce)
      throw new Error('method2 视频缺少 VIDEO_HDRINFO nonce (文件不是 4.5 method2 或已损坏)')
    const aesKeyBytes = Buffer.from(key.aesHex, 'hex')
    log(`[usm] 使用 key 解密 (AES-CTR method2), nonce=${Buffer.from(nonce).toString('hex')}`)
    // 每个 dtype==0 的 @SFV 块独立 CTR: 计数器用该块自己的 frameTime; 块前 0x40 字节是明文。
    // 注意小块 (csize 可低至 ~0x100) 也是加密视频数据, 不能按大小跳过 (Act3060/520 等
    // 39 个文件的流以小块开头, 漏解 = 黑屏); @UTF 开头的块是元数据表, 原样跳过。
    parts = videoChunks.map(c => {
      const isUtfTable = c.data.length > 4 && c.data[0] === 0x40 && c.data[1] === 0x55 && c.data[2] === 0x54 && c.data[3] === 0x46
      return (!isUtfTable && c.data.length > 0x40)
        ? decryptChunkAesCtr(c.data, aesKeyBytes, nonce, c.frameTime)
        : c.data
    })
  }
  else {
    if (!findUsmKey(dataDir, game, file)) {
      // 无 key 记录: 按明文兜底 (UI 层已限制无 key 不可播放)。
      // 注意 4.5 method2 文件前 0x40 字节也是明文 h264, 明文探测会被骗 —
      // 先查 VIDEO_HDRINFO nonce: 存在且非零 = method2 加密, 直接拒绝。
      const { findVideoNonce } = await importUsmDemux()
      const nonce = findVideoNonce(usm)
      if (nonce && nonce.some(b => b !== 0))
        throw new Error('视频已加密 (method2) 且未找到对应 key')
      const rawFirst = videoChunks[0]?.data
      const looksPlain = rawFirst && rawFirst.length >= 4
        && ((rawFirst[0] === 0 && rawFirst[1] === 0 && rawFirst[2] === 0 && rawFirst[3] === 1)
          || (rawFirst[0] === 0x44 && rawFirst[1] === 0x4b && rawFirst[2] === 0x49 && rawFirst[3] === 0x46)
          || (rawFirst[0] === 0 && rawFirst[1] === 0 && rawFirst[2] === 1 && rawFirst[3] === 0xb3))
      if (!looksPlain)
        throw new Error('视频已加密且未找到对应 key (需抓包获取)')
      log('[usm] 无 key 记录, 按明文处理')
    }
    else {
      log('[usm] key 全零, 明文视频')
    }
    parts = videoChunks.map(c => c.data)
  }

  // 格式从第一个分段头判定; VP9 全程只需分段（喂 ffmpeg 管道）,
  // H.264/MPEG1 解析器需要连续缓冲才 concat
  const first = parts[0]
  let format = null
  if (first) {
    if (first[0] === 0x44 && first[1] === 0x4b && first[2] === 0x49 && first[3] === 0x46)
      format = 'vp9'
    else if (first[0] === 0 && first[1] === 0 && first[2] === 0 && first[3] === 1)
      format = 'h264'
    else if (first[0] === 0 && first[1] === 0 && first[2] === 1 && first[3] === 0xb3)
      format = 'mpeg1'
  }

  if (!format) {
    if (key.mode !== 'plain')
      throw new Error('解密后不是可识别的视频流 (key 可能不正确)')
    throw new Error('视频已加密且未找到对应 key (需抓包获取)')
  }

  let video = null
  if (format !== 'vp9') {
    video = concatBytes(parts)
    log(`[usm] 视频流 ${video.length} 字节`)
  }
  else {
    const total = parts.reduce((s, p) => s + p.length, 0)
    log(`[usm] 视频流 ${total} 字节 (分段)`)
  }
  return { format, stream: video, streamParts: parts, chunks, key }
}

/** MPEG1 裸流 → MP4 (H.264): 借本机 ffmpeg 转码 (4.5 TV 类小视频为明文 MPEG1)。
 *  MP4 封装器要求可寻址输出, 故走临时文件而不是管道。
 *  audioWav 非空时同时封装一条 AAC 音轨 (星布谷地 MPEG-1 + ADX)。 */
async function transcodeMpeg1ToMp4(mpegStream, audioWav = null, log = () => {}) {
  const { spawn } = await import('node:child_process')
  const os = await import('node:os')
  const candidates = [
    process.env.FFMPEG_PATH,
    'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    'ffmpeg',
  ].filter(Boolean)
  let ffmpeg = null
  for (const c of candidates) {
    try {
      await new Promise((resolve, reject) => {
        const p = spawn(c, ['-version'], { stdio: 'ignore' })
        p.on('exit', code => (code === 0 ? resolve() : reject(new Error('exit ' + code))))
        p.on('error', reject)
      })
      ffmpeg = c
      break
    }
    catch { /* 尝试下一个 */ }
  }
  if (!ffmpeg)
    throw new Error('未找到 ffmpeg (MPEG1 转码需要; 可用环境变量 FFMPEG_PATH 指定)')

  const stamp = `${Date.now()}_${Math.random().toString(16).slice(2)}`
  const tmpIn = path.join(os.tmpdir(), `hoyo-files_${stamp}.mpg`)
  const tmpOut = path.join(os.tmpdir(), `hoyo-files_${stamp}.mp4`)
  const tmpWav = audioWav ? path.join(os.tmpdir(), `hoyo-files_${stamp}.wav`) : null
  fs.writeFileSync(tmpIn, mpegStream)
  if (audioWav && tmpWav)
    fs.writeFileSync(tmpWav, audioWav)
  log(`[usm] MPEG1 → MP4 转码 (ffmpeg${audioWav ? ' + AAC 音轨' : ''})...`)
  try {
    await new Promise((resolve, reject) => {
      const args = ['-y', '-i', tmpIn]
      if (tmpWav)
        args.push('-i', tmpWav)
      args.push('-map', '0:v:0')
      if (tmpWav)
        args.push('-map', '1:a:0')
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p')
      if (tmpWav)
        args.push('-c:a', 'aac', '-b:a', '160k')
      args.push('-movflags', '+faststart', tmpOut)
      const p = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let errText = ''
      p.stderr.on('data', d => (errText += d.toString()))
      p.on('error', reject)
      p.on('exit', (code) => {
        if (code === 0)
          resolve()
        else
          reject(new Error(`ffmpeg 转码失败 (exit ${code}): ${errText.slice(-300)}`))
      })
    })
    const out = fs.readFileSync(tmpOut)
    log(`[usm] 转码完成: ${out.length} 字节`)
    return new Uint8Array(out)
  }
  finally {
    try { fs.unlinkSync(tmpIn) } catch { /* 忽略 */ }
    try { fs.unlinkSync(tmpOut) } catch { /* 忽略 */ }
    if (tmpWav)
      try { fs.unlinkSync(tmpWav) } catch { /* 忽略 */ }
  }
}

/**
 * USM 字节 → MP4 (与 hsr_usm2mp4.py 流程一致):
 *   - 只取 @SFV/EVID 视频块 (排除 @SFA 音频块)
 *   - key 决定解密方式: 字符串=掩码 XOR, 对象 {mask}=零值掩码, 对象 {aes}=AES-CTR, 全零/缺失=明文
 *   - H.264 直接封装; MPEG1 (4.5 TV 类/星布谷地) 借 ffmpeg 转码, 有真实 ADX 时同时封装 AAC; VP9 抛错走流式播放
 */
export async function usmBytesToMp4(usm, { game = '', file = '', dataDir = null, log = () => {} } = {}) {
  const { annexbToMp4 } = await import(pathToFileURL(path.join(__dirname, '../src/utils/h264mux.ts')).href)

  const { format, stream: video, chunks } = await prepareVideoStream(usm, { game, file, dataDir, log })

  if (format === 'vp9')
    throw new Error('VP9 视频请使用流式播放')

  if (format === 'mpeg1') {
    // MPEG1 的 @SFA 可能是真实 ADX (星布谷地 test_download), 也可能是占位静音:
    // 峰值足够才封装 AAC, 避免给纯视频塞一条空音轨。
    let audioWav = null
    if (chunks.some(c => c.type === '@SFA')) {
      try {
        const wav = await decodeAudioWav(chunks, { game, file, dataDir, chIndex: 0, log })
        if (wav) {
          const { pcm } = parseWavPcm(wav)
          let peak = 0
          for (let i = 0; i < pcm.length; i++) {
            const v = Math.abs(pcm[i])
            if (v > peak)
              peak = v
          }
          if (peak >= 16) {
            audioWav = wav
            log(`[usm] MPEG1 音轨峰值 ${peak}, 随 MP4 封装`)
          }
          else {
            log(`[usm] MPEG1 音轨峰值 ${peak} (静音), 跳过`)
          }
        }
      }
      catch (err) {
        log(`[usm] MPEG1 音频不可用: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    const mp4 = await transcodeMpeg1ToMp4(video, audioWav, log)
    log(`[usm] MP4 (转码) ${mp4.length} 字节`)
    return mp4
  }

  log(`[usm] 封装 MP4...`)
  // SPS 可能不带 VUI timing (星布谷地 screen_indoor 的 SPS 解析成 30fps,
  // 实际是 60fps); 以 USM @UTF 的 framerate_n/d 为准, 缺失时回退 30。
  const { findVideoInfo } = await importUsmDemux()
  const meta = findVideoInfo(usm)
  const metaFps = meta.framerate_n && meta.framerate_d ? meta.framerate_n / meta.framerate_d : 0
  if (metaFps >= 1 && metaFps <= 120)
    log(`[usm] 使用 USM 元数据帧率 ${metaFps}`)
  const mp4 = annexbToMp4(video, 30, metaFps >= 1 && metaFps <= 120 ? metaFps : 0)
  log(`[usm] MP4 ${mp4.length} 字节`)
  return mp4
}

async function findFfmpeg() {
  const { spawn } = await import('node:child_process')
  const candidates = [
    process.env.FFMPEG_PATH,
    'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    'ffmpeg',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      await new Promise((resolve, reject) => {
        const process = spawn(candidate, ['-version'], { stdio: 'ignore' })
        process.once('error', reject)
        process.once('exit', code => code === 0 ? resolve() : reject(new Error(`exit ${code}`)))
      })
      return candidate
    }
    catch {}
  }
  return null
}

/** 平台是否小端 (现实中所有 Node 平台均如此); 非小端走逐样本回退, 保证字节序正确 */
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

function pcmToWav(pcm, sampleRate, channels) {
  const dataSize = pcm.length * 2
  const output = Buffer.alloc(44 + dataSize)
  output.write('RIFF', 0)
  output.writeUInt32LE(36 + dataSize, 4)
  output.write('WAVE', 8)
  output.write('fmt ', 12)
  output.writeUInt32LE(16, 16)
  output.writeUInt16LE(1, 20)
  output.writeUInt16LE(channels, 22)
  output.writeUInt32LE(sampleRate, 24)
  output.writeUInt32LE(sampleRate * channels * 2, 28)
  output.writeUInt16LE(channels * 2, 32)
  output.writeUInt16LE(16, 34)
  output.write('data', 36)
  output.writeUInt32LE(dataSize, 40)
  if (IS_LITTLE_ENDIAN) {
    // Int16Array 的内存表示即 LE PCM, 按字节整块拷贝
    output.set(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), 44)
  }
  else {
    for (let i = 0; i < pcm.length; i++)
      output.writeInt16LE(pcm[i], 44 + i * 2)
  }
  return new Uint8Array(output)
}

/**
 * HCA 音频 keycode。每个游戏/版本的派生方式不同:
 *   - 对象条目 {aes, audio}: 用官方下发的 audio 字段 (原神 7.1 method2)
 *   - mask 字符串条目: HCA keycode 由 mask key 派生 (原神 7.1 之前全系列, 含
 *     Video_Reunion_67; 与 wasm 流式解码器内部行为一致)
 *   - 崩铁/绝区零音频是 ADX, 不会走到 HCA 分支
 * 全零 mask key (明文约定) 不作为 keycode 使用。
 */
function resolveHcaAudioKey(key) {
  if (key.audioHex)
    return key.audioHex
  if (key.mode === 'mask' && key.keyHex && key.keyHex !== '0000000000000000')
    return key.keyHex
  return ''
}

async function decodeAudioWav(chunks, { game = '', file = '', dataDir = null, chIndex = 0, log = () => {} } = {}) {
  const { makeAudioMask, decryptAudio } = await importUsmDemux()
  const audioChunks = chunks.filter(c => c.type === '@SFA' && c.chno === chIndex)
  if (!audioChunks.length) {
    log(`[usm] 未找到 chno=${chIndex} 音频`)
    return null
  }
  const first = audioChunks[0].data
  const isHca = first.length > 4 && (first[0] & 0x7f) === 0x48 && (first[1] & 0x7f) === 0x43
  if (isHca) {
    const key = resolveKeyEntry(findUsmKey(dataDir, game, file))
    const audioKey = resolveHcaAudioKey(key)
    if (!audioKey)
      throw new Error(`HCA 文件缺少音频 audioKey (keys.json 条目需含 audio 字段)`)
    return await decodeHcaWavInNode(concatBytes(audioChunks.map(c => c.data)), audioKey, log)
  }
  const key = resolveKeyEntry(findUsmKey(dataDir, game, file))
  const { decodeAdx } = await import(pathToFileURL(path.join(__dirname, '../src/utils/adx_decoder.ts')).href)
  const mask = key.mode === 'mask' ? makeAudioMask(BigInt(`0x${key.keyHex}`)) : null
  const parts = audioChunks.map(c => mask ? decryptAudio(c.data, mask) : c.data)
  const audio = decodeAdx(concatBytes(parts))
  return pcmToWav(audio.pcm, audio.sampleRate, audio.channels)
}

/** 输入 prepareVideoStream 返回的 chunks (整份 USM 只解析一次)。 */
async function decodeAudioWavs(chunks, { game = '', file = '', dataDir = null, chIndex = null, log = () => {} } = {}) {
  // 绝区零等 USM 内无 @SFA 块: 先短路, 避免对每个候选通道各做一次全量过滤
  if (!chunks.some(c => c.type === '@SFA'))
    throw new Error(chIndex == null ? '未找到可用 @SFA 音频' : `未找到 chno=${chIndex} 音频`)
  const channels = chIndex == null ? [0, 1, 2, 3] : [chIndex]
  const tracks = []
  for (const channel of channels) {
    try {
      const wav = await decodeAudioWav(chunks, { game, file, dataDir, chIndex: channel, log })
      if (wav)
        tracks.push({ channel, wav })
    }
    catch (e) {
      if (chIndex != null)
        throw e
      log(`[usm] chno=${channel} 音频不可用: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (!tracks.length)
    throw new Error(chIndex == null ? '未找到可用 @SFA 音频' : `未找到 chno=${chIndex} 音频`)
  return tracks
}

async function runFfmpeg(args, log) {
  await runFfmpegWithInput(args, null, log)
}

/** 运行 ffmpeg 并把 inputParts (Uint8Array[]) 逐段经 stdin 喂给 `-i pipe:0`。
 *  背压: 写满等 drain; ffmpeg 提前退出时 EPIPE → kill 并由 exit code 路径报错。 */
async function runFfmpegWithInput(args, inputParts, log) {
  const ffmpeg = await findFfmpeg()
  if (!ffmpeg)
    throw new Error('未找到 ffmpeg (VP9 7.1 导出需要; 可用 FFMPEG_PATH 指定)')
  const { spawn } = await import('node:child_process')
  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    proc.stderr.on('data', data => { stderr += data.toString() })
    let stdinErr = null
    proc.stdin.on('error', (e) => { stdinErr = e })
    proc.once('error', reject)
    proc.once('exit', (code) => {
      if (code === 0)
        resolve()
      else
        reject(new Error(`ffmpeg 失败 (exit ${code}): ${stderr.slice(-500)}`))
    })
    ;(async () => {
      try {
        if (inputParts) {
          for (const part of inputParts) {
            if (stdinErr)
              throw stdinErr
            if (!proc.stdin.write(part)) {
              await Promise.race([
                new Promise(r => proc.stdin.once('drain', r)),
                new Promise(r => proc.once('exit', r)),
              ])
            }
          }
          proc.stdin.end()
        }
      }
      catch (e) {
        try { proc.kill() } catch {}
        reject(e)
      }
    })()
  })
  log(`[usm] ffmpeg 完成: ${args.at(-1)}`)
}

async function muxVp9WithFfmpeg(videoParts, audio, container, { log = () => {}, audioCodec = 'flac' } = {}) {
  const os = await import('node:os')
  const stamp = `${Date.now()}_${Math.random().toString(16).slice(2)}`
  const outputPath = path.join(os.tmpdir(), `hoyo-files_${stamp}.${container === 'webm' ? 'webm' : 'mkv'}`)
  const tracks = (Array.isArray(audio) ? audio : audio ? [{ channel: 0, wav: audio }] : []).filter(track => track?.wav)
  const wavPaths = tracks.map((_, index) => path.join(os.tmpdir(), `hoyo-files_${stamp}_${index}.wav`))
  const parts = Array.isArray(videoParts) ? videoParts : [videoParts]
  try {
    // 解密后的视频分段经 stdin 直喂 ffmpeg (IVF), 省掉临时 IVF 文件的整遍写+读;
    // 分段也免去解密流的 concat
    const args = ['-y', '-f', 'ivf', '-i', 'pipe:0']
    for (let index = 0; index < tracks.length; index++) {
      fs.writeFileSync(wavPaths[index], Buffer.from(tracks[index].wav))
      args.push('-i', wavPaths[index])
    }
    args.push('-map', '0:v:0')
    for (let index = 0; index < tracks.length; index++)
      args.push('-map', `${index + 1}:a:0`)
    args.push('-c:v', 'copy')
    if (tracks.length) {
      if (container === 'webm') {
        args.push('-c:a', 'libopus', '-b:a', '128k')
      }
      else if (audioCodec === 'flac') {
        args.push('-c:a', 'flac')
      }
      else {
        args.push('-c:a', 'aac', '-b:a', '256k')
      }
      const languages = ['chi', 'eng', 'jpn', 'kor']
      for (let index = 0; index < tracks.length; index++)
        args.push(`-metadata:s:a:${index}`, `language=${languages[tracks[index].channel] ?? 'und'}`)
    }
    args.push(outputPath)
    await runFfmpegWithInput(args, parts, log)
    return new Uint8Array(fs.readFileSync(outputPath))
  }
  finally {
    for (const filePath of [...wavPaths, outputPath]) {
      try { fs.unlinkSync(filePath) } catch {}
    }
  }
}

export async function usmBytesToWebm(usm, { game = '', file = '', dataDir = null, chIndex = null, includeAudio = true, log = () => {} } = {}) {
  const { format, streamParts, chunks } = await prepareVideoStream(usm, { game, file, dataDir, log })
  const keyMode = resolveKeyEntry(findUsmKey(dataDir, game, file)).mode
  // 67_test 的历史回退源是旧 mask VP9；与 7.1 AES VP9 共用同一条服务器解密播放路径。
  // 崩铁 2.3 之前的 LOOP 系列是**未加密** VP9/IVF（key 库全 0 约定值），此前被这条
  // gate 挡掉，只能退回浏览器 WASM 流式；而 WASM 的 IVF→WebM 封装对明文输入会照跑
  // 掩码反馈（decryptVideo 从每块 0x140 起），把数据打乱，浏览器 VP9 解码器直接报错，
  // 最终表现为 appendBuffer 抛 "HTMLMediaElement.error attribute is not null"。
  // 明文 VP9 无需解密 —— prepareVideoStream 的 plain 分支已按原样返回裸流，
  // 直接交给 ffmpeg -c:v copy 封装即可（无音轨的 LOOP 文件会自动只映射视频轨）。
  if (format !== 'vp9' || (keyMode !== 'aes' && keyMode !== 'mask' && keyMode !== 'plain'))
    throw new Error('WebM 导出仅支持 VP9 视频')
  const audio = includeAudio ? await decodeAudioWavs(chunks, { game, file, dataDir, chIndex, log }) : []
  return await muxVp9WithFfmpeg(streamParts, audio, 'webm', { log })
}

/**
 * USM 字节 → MKV (H.264 视频 + 音频, 崩铁导出用):
 *   - 视频: 与 usmBytesToMp4 相同的解密/提取逻辑 (掩码 / 4.5 AES-CTR / 明文)
 *   - 音频: @SFA 按 chno 分流, 两种格式:
 *       ADX (4.4 / 4.5 明文类) → 音频掩码 XOR (仅字符串 key) → decodeAdx → PCM
 *       HCA (4.5 method2 剧情类, magic 最高位混淆) → 拼装 HCA 流 → wasm decode_hca(audioKey) → WAV → PCM
 *   - 无音频/解密失败时抛错 (调用方降级为纯视频 WebM)
 * @param chIndex 音频通道下标 (0=第一语言...), 默认 0
 */
export async function usmBytesToMkv(usm, { game = '', file = '', dataDir = null, chIndex = null, audioCodec = 'flac', log = () => {} } = {}) {
  const h264Mod = await import(pathToFileURL(path.join(__dirname, '../src/utils/h264mux.ts')).href)
  const { splitAnnexBToFrames, parseSps, makeAvcC } = h264Mod
  const { muxMkv } = await import(pathToFileURL(path.join(__dirname, '../src/utils/mkvmux.ts')).href)

  // ---- 视频 ----
  const { format, stream: video, streamParts, chunks, key } = await prepareVideoStream(usm, { game, file, dataDir, log })
  if (format === 'vp9') {
    // 同 usmBytesToWebm: 明文 VP9(崩铁 2.3 前的 LOOP 系列) 也走 ffmpeg 封装
    if (key.mode === 'aes' || key.mode === 'mask' || key.mode === 'plain') {
      const audio = await decodeAudioWavs(chunks, { game, file, dataDir, chIndex, log })
      // 与 H.264 分支一致, 统一返回分段数组 (ffmpeg 输出为单段)
      return [await muxVp9WithFfmpeg(streamParts, audio, 'mkv', { log, audioCodec })]
    }
    throw new Error('VP9 视频请使用流式播放')
  }
  if (video[0] === 0 && video[1] === 0 && video[2] === 1 && video[3] === 0xb3)
    throw new Error('MPEG1 视频请使用 MP4 转码导出')
  if (!(video[0] === 0 && video[1] === 0 && video[2] === 0 && video[3] === 1))
    throw new Error('解密后不是 H.264 视频流')

  const frames = splitAnnexBToFrames(video)
  if (!frames.length)
    throw new Error('无视频帧')

  // SPS/PPS (第一个 access unit 内)
  let sps = null
  let pps = null
  for (const nal of frames[0]) {
    const t = nal[0] & 0x1f
    if (t === 7 && !sps)
      sps = nal
    else if (t === 8 && !pps)
      pps = nal
  }
  if (!sps || !pps)
    throw new Error('缺少 SPS/PPS')
  const spsInfo = parseSps(sps)
  const fps = spsInfo.fps >= 1 && spsInfo.fps <= 120 ? spsInfo.fps : 30

  // ---- 音频: @SFA 按 chno 汇总, ADX / HCA 双格式 ----
  const audioChannel = chIndex ?? 0
  const audioChunks = chunks.filter(c => c.type === '@SFA' && c.chno === audioChannel)
  if (!audioChunks.length)
    throw new Error(`未找到 chno=${audioChannel} 的 @SFA 音频块`)
  const firstA = audioChunks[0].data
  const isHca = firstA.length > 4 && (firstA[0] & 0x7f) === 0x48 && (firstA[1] & 0x7f) === 0x43

  let audio
  if (isHca) {
    // HCA (type56 子帧加密, keycode=audioKey) → wasm 解码出 WAV → PCM
    // keycode 来源随版本不同: 7.1 method2 用官方 audio 字段, 7.1 之前由 mask key 派生
    const hcaAudioKey = resolveHcaAudioKey(key)
    if (!hcaAudioKey)
      throw new Error(`HCA 文件缺少音频 keycode (keys.json 条目需含 audio 字段或为非零 mask key)`)
    const hca = concatBytes(audioChunks.map(c => c.data))
    const wav = await decodeHcaWavInNode(hca, hcaAudioKey, log)
    audio = parseWavPcm(wav)
    log(`[usm] 音频(HCA) chno=${audioChannel}: ${audio.channels}ch ${audio.sampleRate}Hz ${(audio.totalSamples / audio.sampleRate).toFixed(2)}s`)
  }
  else {
    // ADX: 4.4 加密文件用视频 key 派生的音频掩码; 4.5 明文文件 (对象 key/全零) 不解密
    const { makeAudioMask, decryptAudio } = await importUsmDemux()
    const { decodeAdx } = await import(pathToFileURL(path.join(__dirname, '../src/utils/adx_decoder.ts')).href)
    const audioMask = key.mode === 'mask' ? makeAudioMask(BigInt(`0x${key.keyHex}`)) : null
    const audioParts = audioChunks.map(c => audioMask ? decryptAudio(c.data, audioMask) : c.data)
    const adx = concatBytes(audioParts)
    audio = decodeAdx(adx)
    log(`[usm] 音频(ADX) chno=${audioChannel}: ${audio.channels}ch ${audio.sampleRate}Hz ${(audio.totalSamples / audio.sampleRate).toFixed(2)}s`)
  }

  // ---- MKV 封装 ----
  log(`[usm] 封装 MKV...`)
  // frames 直接以 NAL 组交给 muxer (framesNals), 省掉「重拼 start code →
  // muxer 里再扫掉」的两遍全帧处理; muxMkv 返回分段数组, 由响应层逐段写出。
  const mkvParts = muxMkv(
    {
      framesNals: frames,
      width: spsInfo.width,
      height: spsInfo.height,
      fps,
      codecPrivate: makeAvcC(sps, pps),
      codec: 'h264',
    },
    {
      pcm: audio.pcm,
      sampleRate: audio.sampleRate,
      channels: audio.channels,
    },
  )
  const total = mkvParts.reduce((s, p) => s + p.length, 0)
  log(`[usm] MKV ${total} 字节`)
  if (audioCodec === 'flac' || audioCodec === 'aac')
    return await remuxMkvAudio(mkvParts, audioCodec, log)
  return mkvParts
}

/** 把自研 muxer 的 PCM 音轨无损转封为 FLAC (或按选项转 AAC)，视频流直接 copy。 */
async function remuxMkvAudio(parts, audioCodec, log = () => {}) {
  const os = await import('node:os')
  const outputPath = path.join(os.tmpdir(), `hoyo-files_${Date.now()}_${Math.random().toString(16).slice(2)}.mkv`)
  try {
    const args = ['-y', '-f', 'matroska', '-i', 'pipe:0', '-map', '0', '-c:v', 'copy']
    if (audioCodec === 'flac')
      args.push('-c:a', 'flac')
    else
      args.push('-c:a', 'aac', '-b:a', '256k')
    args.push('-map_metadata', '0', '-f', 'matroska', outputPath)
    log(`[usm] 音轨转封 ${audioCodec.toUpperCase()}...`)
    await runFfmpegWithInput(args, parts, log)
    return [new Uint8Array(fs.readFileSync(outputPath))]
  }
  finally {
    try { fs.unlinkSync(outputPath) } catch {}
  }
}

/** 在 Node 里跑前端 wasm 的 decode_hca: 输入 [HCA 流], 输出 WAV 字节。
 *  wasm 实例模块级缓存: 原来每次解码都重新读 wasm 文件 + initSync。 */
let _hcaGlue = null
async function loadHcaGlue() {
  if (_hcaGlue)
    return _hcaGlue
  const dir = path.join(__dirname, '../src/assets/usm/')
  const glue = await import(pathToFileURL(path.join(dir, 'usm_decoder.js')).href)
  glue.initSync({ module: new Uint8Array(fs.readFileSync(path.join(dir, 'usm_decoder_bg.wasm'))) })
  _hcaGlue = glue
  return glue
}

async function decodeHcaWavInNode(hcaBytes, audioKeyHex, log = () => {}) {
  const glue = await loadHcaGlue()
  const wav = glue.decode_hca([hcaBytes], audioKeyHex)
  if (!wav || !wav.length || wav[0] !== 0x52 || wav[1] !== 0x49)
    throw new Error('HCA 解码失败 (audioKey 可能不正确)')
  return wav
}

/** 极简 WAV (RIFF/pcm_s16le) 解析 → { pcm: Int16Array, sampleRate, channels, totalSamples } */
function parseWavPcm(wav) {
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  if (wav.length < 44 || dv.getUint32(0, false) !== 0x52494646 || dv.getUint32(8, false) !== 0x57415645)
    throw new Error('HCA 解码输出不是 WAV')
  let pos = 12
  let fmt = null
  let dataOff = -1
  let dataLen = 0
  while (pos + 8 <= wav.length) {
    const id = dv.getUint32(pos, false)
    const size = dv.getUint32(pos + 4, true)
    if (id === 0x666d7420)
      fmt = { channels: dv.getUint16(pos + 10, true), sampleRate: dv.getUint32(pos + 12, true), bits: dv.getUint16(pos + 22, true) }
    else if (id === 0x64617461) { dataOff = pos + 8; dataLen = size; break }
    pos += 8 + size + (size & 1)
  }
  if (!fmt || dataOff < 0 || fmt.bits !== 16)
    throw new Error('WAV 格式不支持 (需 16bit PCM)')
  const samples = Math.floor(dataLen / 2 / fmt.channels)
  const byteOffset = wav.byteOffset + dataOff
  if (IS_LITTLE_ENDIAN && byteOffset % 2 === 0) {
    // data chunk 对齐且平台小端: PCM 视图直接引用, 免掉逐样本读取
    const pcm = new Int16Array(wav.buffer, byteOffset, samples * fmt.channels)
    return { pcm, sampleRate: fmt.sampleRate, channels: fmt.channels, totalSamples: samples }
  }
  const pcm = new Int16Array(samples * fmt.channels)
  for (let i = 0; i < pcm.length; i++)
    pcm[i] = dv.getInt16(dataOff + i * 2, true)
  return { pcm, sampleRate: fmt.sampleRate, channels: fmt.channels, totalSamples: samples }
}

function concatBytes(parts) {
  const total = parts.reduce((s, p) => s + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

const jsonCache = new Map()

/** 读 JSON（按 mtime 缓存，避免每次请求都重复解析同一个大文件） */
export function readJsonCached(file) {
  try {
    const mtimeMs = fs.statSync(file).mtimeMs
    const hit = jsonCache.get(file)
    if (hit && hit.mtimeMs === mtimeMs)
      return hit.data
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'))
    jsonCache.set(file, { mtimeMs, data })
    return data
  }
  catch {
    return null
  }
}

/**
 * 按路径的 key 覆盖表 {game}_keys_by_path.json（可选）:
 *   { "keys": { "相对视频根且去掉 .usm 的路径": key条目 } }
 * 绝区零存在同名但内容不同的视频（Transfer/HollowLoading/* 与 Yorozuya/* 等），
 * 官方给它们配了**不同**的 key，而 keys.json 只能按文件名存一把 —— 靠本表区分。
 */
function loadUsmPathKeys(dataDir, game) {
  if (!dataDir || !game)
    return null
  const j = readJsonCached(path.join(dataDir, 'usm', `${game}_keys_by_path.json`))
  if (!j || typeof j !== 'object')
    return null
  const map = (j.keys && typeof j.keys === 'object') ? j.keys : j
  const entries = Object.entries(map).filter(([k, v]) => k && typeof k === 'string'
    && (typeof v === 'string' || (v && typeof v === 'object' && typeof v.aes === 'string')))
  return entries.length ? entries : null
}

/** 在路径覆盖表里匹配：整段路径相同，或给出的路径以表内条目结尾（兼容带前缀/绝对路径） */
function matchPathKey(entries, file) {
  const noExt = String(file).replace(/\\/g, '/').replace(/\.usm$/i, '')
  const low = noExt.toLowerCase()
  for (const [k, v] of entries) {
    const kk = String(k).replace(/\\/g, '/').replace(/\.usm$/i, '').toLowerCase()
    if (low === kk || low.endsWith(`/${kk}`))
      return v
  }
  return undefined
}

/**
 * 查文件名/路径对应的 key 原始条目 (16位hex 字符串 或 {aes,audio} 对象)。
 * 顺序: 路径覆盖表(精确到目录) → {game}_keys.json(纯文件名)。
 * 同名不同内容的视频必须靠路径命中，否则会拿到另一个同名文件的 key。
 */
function findUsmKey(dataDir, game, file) {
  if (!dataDir || !game || !file)
    return ''
  try {
    const pathKeys = loadUsmPathKeys(dataDir, game)
    if (pathKeys) {
      const hit = matchPathKey(pathKeys, file)
      if (hit !== undefined)
        return hit
    }
    const base = path.basename(String(file).replace(/\\/g, '/')).replace(/\.usm$/i, '')
    const keys = readJsonCached(path.join(dataDir, 'usm', `${game}_keys.json`))
    return (keys && keys[base]) ?? ''
  }
  catch {
    return ''
  }
}

/**
 * 从 chunk CDN 组装 USM 文件 (直链失效/过期时的回退路径)。
 * version 留空时自动取该游戏本地最新版本。
 */
export async function assembleUsmFromChunks(gameId, file, { version = '', dataDir = null, log = () => {} } = {}) {
  if (!dataDir || !gameId || !file)
    throw new Error('缺少 game/file 参数')
  if (!version) {
    const versionsPath = path.join(dataDir, `${gameId}_versions.json`)
    if (fs.existsSync(versionsPath)) {
      const versions = readJsonCached(versionsPath)
      // 裸 sort() 是字典序, 会把 '1.9.0' 排在 '1.10.0' 之后而选错版本
      version = Object.keys(versions ?? {}).sort(compareVersions).at(-1) ?? ''
    }
  }
  if (!version)
    throw new Error('无可用版本')
  const index = await ensureChunkIndex(gameId, dataDir, version, log)
  const entry = index[file]
  if (!entry)
    throw new Error(`文件不在 ${version} 的 chunk 清单中（该文件可能已从该版本 CDN 下架，且本地游戏目录未找到）`)
  const chunkInfo = {
    file,
    size: entry.size,
    md5: entry.md5,
    url_prefix: chunkUrlPrefixOf(gameId, dataDir, version),
    url_suffix: '',
    chunks: entry.chunks,
  }
  if (!chunkInfo.url_prefix)
    throw new Error(`版本 ${version} 缺少 chunk 下载前缀`)
  // chunk 数据在 downloadChunkFile 内存里已经拼好, 不再落临时文件再读回
  const buf = await downloadChunkFile(chunkInfo, '', log, { skipWrite: true })
  log(`[usm] chunk 组装完成: ${file} (${buf.length} 字节)`)
  return buf
}

export function gameStatus(dataDir) {
  const status = {}
  for (const [id, game] of Object.entries(GAMES)) {
    const item = { name: game.name, versions: 0, latest_version: null, predownload: null }
    const versions = readJsonCached(path.join(dataDir, `${id}_versions.json`))
    if (versions) {
      try {
        const keys = Object.keys(versions)
        item.versions = keys.length
        // 裸 sort() 是字典序, 会把 '1.9.0' 排在 '1.10.0' 之后而选错版本
        item.latest_version = [...keys].sort(compareVersions).at(-1) ?? null
      }
      catch { /* 忽略 */ }
    }
    // /api/games 是前端常调的接口, predownload payload 有 2.7MB,
    // 走 loadPredownloadPayload 的 mtime 缓存而不是每次重新解析
    const pre = loadPredownloadPayload(id, dataDir)
    if (pre) {
      item.predownload = {
        version: pre.predownload_version ?? null,
        generated_at: pre.generated_at ?? null,
        tags: pre.tags ?? [],
      }
    }
    status[id] = item
  }
  return status
}
