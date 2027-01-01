import type { MkvAudioCodec } from '@/store/settings'
import type { ChunkManifest, DownloadStatus, DownloadTask, GameFileRecord, ParsedFile } from '@/types'
import type { UsmKeyEntry } from '@/utils/usm_demux'
import { defineStore } from 'pinia'
import { API_BASE } from '@/constants/core'
import { decodeAdx, extractAdxFromUsm } from '@/utils/adx_decoder'
import { chunkUrl, downloadChunks } from '@/utils/chunk'
import { createDownloadSink, saveResponseDownload, triggerDownload } from '@/utils/downloadFile'
import { fetchAndParseManifest } from '@/utils/manifest'
import { injectPcmAudioToWebm } from '@/utils/mkvmux'
import { decodeUsmToMkv, getUsmStreamDecoder } from '@/utils/usm'

function concatU8(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

const MAX_CONCURRENT = 3

function makeId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export const useDownload = defineStore('download', () => {
  const tasks = ref<DownloadTask[]>([])
  const isListOpen = ref(false)
  // 用户手动关掉面板后不再被新任务自动弹开, 直到再次手动打开
  const userClosed = ref(false)
  const controllers = new Map<string, AbortController>()

  const downloadingCount = computed(
    () => tasks.value.filter(t => t.status === 'downloading').length,
  )

  const activeCount = computed(
    () => tasks.value.filter(t => t.status === 'pending' || t.status === 'downloading' || t.status === 'decompressing' || t.status === 'merging').length,
  )

  function openList() {
    if (!userClosed.value)
      isListOpen.value = true
  }
  function closeList() {
    isListOpen.value = false
    userClosed.value = true
  }
  function toggleList() {
    if (isListOpen.value) {
      closeList()
    }
    else {
      userClosed.value = false
      isListOpen.value = true
    }
  }

  function clearCompleted() {
    for (const task of tasks.value) {
      if (task.status === 'success' || task.status === 'failed' || task.status === 'cancelled')
        releaseTaskData(task.id)
    }
    tasks.value = tasks.value.filter(
      t => t.status !== 'success' && t.status !== 'failed' && t.status !== 'cancelled',
    )
  }

  function setTaskStatus(id: string, status: DownloadStatus, error?: string) {
    const task = tasks.value.find(t => t.id === id)
    if (!task || task.status === 'cancelled')
      return
    task.status = status
    if (error !== undefined)
      task.error = error
  }

  function setTaskProgress(id: string, progress: number) {
    const task = tasks.value.find(t => t.id === id)
    if (task && task.status !== 'cancelled')
      task.progress = progress
  }

  function cancelTask(id: string) {
    const task = tasks.value.find(t => t.id === id)
    if (!task)
      return
    if (task.status === 'pending') {
      // 保留任务数据, 允许之后重试或手动移除
      task.status = 'cancelled'
      return
    }
    if (controllers.has(id)) {
      task.status = 'cancelled'
      controllers.get(id)?.abort()
    }
  }

  function isTerminalStatus(status: DownloadStatus) {
    return status === 'success' || status === 'failed' || status === 'cancelled'
  }

  /** 失败/取消的任务重新入队; 任务数据在非成功路径上会保留 */
  function retryTask(id: string) {
    const task = tasks.value.find(t => t.id === id)
    if (!task || (task.status !== 'failed' && task.status !== 'cancelled'))
      return
    // 取消后旧执行栈还没走到 finally, 此时重试会被旧 finally 误删新 controller
    if (controllers.has(id))
      return
    task.status = 'pending'
    task.error = undefined
    task.progress = 0
    processQueue()
  }

  /** 仅终态任务可移除, 同时释放其任务数据 */
  function removeTask(id: string) {
    const task = tasks.value.find(t => t.id === id)
    if (!task || !isTerminalStatus(task.status))
      return
    releaseTaskData(id)
    tasks.value = tasks.value.filter(t => t.id !== id)
  }

  function processQueue() {
    while (controllers.size < MAX_CONCURRENT) {
      const pending = [...tasks.value].reverse().find(t => t.status === 'pending')
      if (!pending)
        break

      pending.status = 'downloading'
      controllers.set(pending.id, new AbortController())
      executeTask(pending)
    }
  }

  const manifestTaskData = new Map<string, {
    manifest: ChunkManifest
    gameId: string
    version: string
  }>()

  const chunkTaskData = new Map<string, {
    file: GameFileRecord
    manifests: ChunkManifest[]
    gameId: string
    version: string
  }>()

  const mkvExportTaskData = new Map<string, {
    filename: string
    filePath: string
    keyEntry: UsmKeyEntry
    directDownloadUrl: string | null
    bestChunkVersion: string | null
    contentVersion?: string
    expectedMd5?: string | null
    expectedSize?: number | null
    gameId: string
    audioCodec: MkvAudioCodec
    chIndex?: number
    manifests?: ChunkManifest[]
  }>()

  function releaseTaskData(id: string) {
    manifestTaskData.delete(id)
    chunkTaskData.delete(id)
    mkvExportTaskData.delete(id)
  }

  async function executeTask(task: DownloadTask) {
    try {
      if (task.type === 'manifest-json') {
        await runManifestJsonTask(task)
      }
      else if (task.type === 'usm-mkv-export') {
        await runUsmMkvExportTask(task)
      }
      else {
        await runChunkFileTask(task)
      }
    }
    catch (e) {
      if (controllers.get(task.id)?.signal.aborted || (e as Error).name === 'AbortError') {
        setTaskStatus(task.id, 'cancelled')
      }
      else {
        setTaskStatus(task.id, 'failed', (e as Error).message)
      }
    }
    finally {
      controllers.delete(task.id)
      // 失败/取消保留任务数据, 供重试复用; 只有成功才在这里释放。
      // 终态任务的残留数据由 removeTask / clearCompleted 显式清理。
      if (task.status === 'success')
        releaseTaskData(task.id)
      processQueue()
    }
  }

  async function runManifestJsonTask(task: DownloadTask) {
    const data = manifestTaskData.get(task.id)
    if (!data)
      throw new Error('任务数据丢失')

    const { manifest, gameId, version } = data
    const url = chunkUrl(manifest.manifest_download.url_prefix, manifest.manifest.id, manifest.manifest_download.url_suffix)
    const cacheKey = `${gameId}_${version}_${manifest.manifest.id}`
    const uncompressedSize = Number(manifest.manifest.uncompressed_size)

    const controller = controllers.get(task.id)!

    if (tasks.value.find(t => t.id === task.id)?.status === 'cancelled')
      return

    setTaskStatus(task.id, 'decompressing')

    const parsed = await fetchAndParseManifest(url, cacheKey, uncompressedSize, controller.signal, manifest.manifest.checksum)
    controller.signal.throwIfAborted()

    if (tasks.value.find(t => t.id === task.id)?.status === 'cancelled')
      return

    const json = JSON.stringify(parsed, null, 2)
    triggerDownload(`${manifest.manifest.id}.json`, json, 'application/json')

    setTaskStatus(task.id, 'success')
    setTaskProgress(task.id, 100)
  }

  async function runChunkFileTask(task: DownloadTask) {
    const data = chunkTaskData.get(task.id)
    if (!data)
      throw new Error('任务数据丢失')

    const { file, manifests, gameId, version } = data
    const controller = controllers.get(task.id)!

    if (tasks.value.find(t => t.id === task.id)?.status === 'cancelled')
      return

    let foundFile: ParsedFile | null = null
    let chunkUrlPrefix = ''
    let chunkUrlSuffix = ''

    // 游戏文件基本都在 matching_field === 'game' 的 manifest 里, 排到最前
    // (排序稳定保序), 避免串行扫描时拉完上百个无关 manifest
    const orderedManifests = [...manifests].sort(
      (a, b) => (a.matching_field === 'game' ? 0 : 1) - (b.matching_field === 'game' ? 0 : 1),
    )
    for (const m of orderedManifests) {
      const cacheKey = `${gameId}_${version}_${m.manifest.id}`
      const url = chunkUrl(m.manifest_download.url_prefix, m.manifest.id, m.manifest_download.url_suffix)
      const uncompressedSize = Number(m.manifest.uncompressed_size)

      let parsed
      try {
        parsed = await fetchAndParseManifest(url, cacheKey, uncompressedSize, controller.signal, m.manifest.checksum)
      }
      catch (e) {
        if ((e as Error).name === 'AbortError' || e instanceof TypeError)
          throw e
        continue
      }

      const match = parsed.files.find(f => f.path === file.remoteName)
      if (match) {
        foundFile = match
        chunkUrlPrefix = m.chunk_download.url_prefix
        chunkUrlSuffix = m.chunk_download.url_suffix
        break
      }

      if (tasks.value.find(t => t.id === task.id)?.status === 'cancelled')
        return
    }

    if (!foundFile) {
      throw new Error('无可用资源')
    }

    if (tasks.value.find(t => t.id === task.id)?.status === 'cancelled')
      return

    const chunks = [...foundFile.chunks].sort((a, b) => a.offset - b.offset)
    if (foundFile.size !== file.fileSize || (file.md5 && foundFile.checksum && file.md5.toLowerCase() !== foundFile.checksum.toLowerCase()))
      throw new Error('Chunk 清单与所选文件版本不匹配')

    setTaskStatus(task.id, 'downloading')
    setTaskProgress(task.id, 0)

    const filename = file.remoteName.slice(file.remoteName.lastIndexOf('/') + 1)
    const sink = await createDownloadSink(filename, 'application/octet-stream', foundFile.size)
    try {
      await downloadChunks(chunks, chunkUrlPrefix, controller.signal, async (bytes, i, total) => {
        await sink.write(bytes)
        setTaskProgress(task.id, Math.round(((i + 1) / total) * 90))
      }, { size: foundFile.size, checksum: foundFile.checksum || file.md5, urlSuffix: chunkUrlSuffix })
      controller.signal.throwIfAborted()
      setTaskStatus(task.id, 'merging')
      await sink.finish(controller.signal)
    }
    catch (error) {
      await sink.abort()
      throw error
    }

    setTaskStatus(task.id, 'success')
    setTaskProgress(task.id, 100)
  }

  function addManifestJsonTask(manifest: ChunkManifest, gameId: string, version: string) {
    const id = makeId()
    const task: DownloadTask = {
      id,
      type: 'manifest-json',
      status: 'pending',
      name: `${manifest.manifest.id}.json`,
      progress: 0,
    }
    manifestTaskData.set(id, { manifest, gameId, version })
    tasks.value.unshift(task)
    processQueue()
  }

  function addChunkFileTask(file: GameFileRecord, manifests: ChunkManifest[], gameId: string, version: string) {
    const id = makeId()
    const filename = file.remoteName.slice(file.remoteName.lastIndexOf('/') + 1)
    const task: DownloadTask = {
      id,
      type: 'chunk-file',
      status: 'pending',
      name: filename,
      progress: 0,
    }
    chunkTaskData.set(id, { file, manifests, gameId, version })
    tasks.value.unshift(task)
    processQueue()
  }

  /** 流式下载响应并回报进度 (0-95%) */
  async function streamResponseWithProgress(res: Response, onProgress: (pct: number) => void): Promise<Uint8Array> {
    const total = Number(res.headers.get('Content-Length') ?? 0)
    const reader = res.body!.getReader()
    const buffers: Uint8Array[] = []
    const preallocated = total > 0 ? new Uint8Array(total) : null
    let received = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done)
          break
        if (preallocated)
          preallocated.set(value, received)
        else
          buffers.push(value)
        received += value.byteLength
        if (total > 0)
          onProgress(Math.min(95, Math.round((received / total) * 95)))
      }
    }
    finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
    if (preallocated) {
      if (received !== total)
        throw new Error('USM 大小不匹配')
      return preallocated
    }
    const totalSize = buffers.reduce((s, b) => s + b.length, 0)
    const out = new Uint8Array(totalSize)
    let off = 0
    for (const buf of buffers) {
      out.set(buf, off)
      off += buf.length
    }
    return out
  }

  async function runUsmMkvExportTask(task: DownloadTask) {
    const data = mkvExportTaskData.get(task.id)
    if (!data)
      throw new Error('任务数据丢失')

    const { filename, filePath, keyEntry, gameId, audioCodec } = data
    const controller = controllers.get(task.id)!
    const { signal } = controller

    if (tasks.value.find(t => t.id === task.id)?.status === 'cancelled')
      return

    const baseName = filename.replace(/\.usm$/i, '')

    // 全程经服务器: 浏览器不直连外部 CDN, 直链失效自动回退 chunk 组装
    const params = new URLSearchParams()
    params.set('game', gameId)
    params.set('file', filePath)
    if (data.directDownloadUrl)
      params.set('url', data.directDownloadUrl)
    if (data.bestChunkVersion)
      params.set('version', data.bestChunkVersion)
    if (data.contentVersion)
      params.set('content_version', data.contentVersion)
    if (data.expectedMd5)
      params.set('expected_md5', data.expectedMd5)
    if (data.expectedSize != null)
      params.set('expected_size', String(data.expectedSize))

    // 探测格式: H.264 → 服务器解密转 MP4 导出; VP9 → 下载 USM 后 wasm 解码 MKV (含音频)
    let fmt: string | null = null
    try {
      const gameDir = localStorage.getItem(`game_dir_${gameId}`) || null
      if (gameDir)
        params.set('game_dir', gameDir)
      const detectRes = await fetch(`${API_BASE}/api/usm-detect?${params}`, { signal })
      if (detectRes.ok)
        fmt = ((await detectRes.json()) as { format?: string }).format ?? null
    }
    catch { /* 按未知格式走 VP9 分支 */ }
    signal.throwIfAborted()

    setTaskStatus(task.id, 'downloading')
    setTaskProgress(task.id, 0)

    if (fmt === 'mpeg1') {
      // MPEG-1: 服务器 ffmpeg 转码为 MP4; 星布谷地真实 ADX 音轨会同时封装 AAC (静音轨跳过)
      const t = tasks.value.find(x => x.id === task.id)
      if (t)
        t.name = `${baseName}.mp4`
      const res = await fetch(`${API_BASE}/api/usm-mp4?${params}`, { signal })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(text.replace(/^USM 转换失败:\s*/, '') || `HTTP ${res.status}`)
      }
      await saveResponseDownload(res, `${baseName}.mp4`, 'video/mp4', signal, pct => setTaskProgress(task.id, pct))
    }
    else if (fmt === 'vp9' && gameId === 'hk4e' && typeof keyEntry === 'object') {
      const t = tasks.value.find(x => x.id === task.id)
      if (t)
        t.name = `${baseName}.mkv`
      const mkvParams = new URLSearchParams(params)
      if (data.chIndex != null)
        mkvParams.set('ch', String(data.chIndex))
      mkvParams.set('acodec', audioCodec)
      const res = await fetch(`${API_BASE}/api/usm-mkv?${mkvParams}`, { signal })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(text.replace(/^USM 转换失败:\s*/, '') || `HTTP ${res.status}`)
      }
      await saveResponseDownload(res, `${baseName}.mkv`, 'video/x-matroska', signal, pct => setTaskProgress(task.id, pct))
    }
    else if (fmt === 'vp9' && typeof keyEntry === 'object') {
      // 绝区零 3.3 method2: VP9 + AES 只能由服务器解密后封装; USM 内无音轨
      const t = tasks.value.find(x => x.id === task.id)
      if (t)
        t.name = `${baseName}.webm`
      const webmParams = new URLSearchParams(params)
      // 绝区零/星布谷地: USM 内多数无音轨 (星布谷地仅 test_enc 有近静音 ADX), 只导视频
      webmParams.set('audio', gameId === 'nap' || gameId === 'hyg' ? '0' : '1')
      const res = await fetch(`${API_BASE}/api/usm-webm?${webmParams}`, { signal })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(text.replace(/^USM 转换失败:\s*/, '') || `HTTP ${res.status}`)
      }
      await saveResponseDownload(res, `${baseName}.webm`, 'video/webm', signal, pct => setTaskProgress(task.id, pct))
    }
    else if (fmt === 'h264') {
      const t = tasks.value.find(x => x.id === task.id)
      // 崩铁: H.264 USM 的 @SFA 是 ADX 音频, 服务器封装为含音轨的 MKV
      // (原神/绝区零保持 MP4/纯视频: 音频为 HCA 或不存在, 走 wasm 路径)
      const useMkv = gameId === 'hkrpg'
      const ext = useMkv ? 'mkv' : 'mp4'
      if (t)
        t.name = `${baseName}.${ext}`
      const mkvParams = new URLSearchParams(params)
      if (useMkv && data.chIndex != null)
        mkvParams.set('ch', String(data.chIndex))
      if (useMkv)
        mkvParams.set('acodec', audioCodec)
      const res = await fetch(`${API_BASE}${useMkv ? '/api/usm-mkv' : '/api/usm-mp4'}?${mkvParams}`, { signal })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(text.replace(/^USM 转换失败:\s*/, '') || `HTTP ${res.status}`)
      }
      await saveResponseDownload(res, `${baseName}.${ext}`, useMkv ? 'video/x-matroska' : 'video/mp4', signal, pct => setTaskProgress(task.id, pct))
    }
    else {
      const res = await fetch(`${API_BASE}/api/usm-proxy?${params}`, { signal })
      if (!res.ok)
        throw new Error(`USM 下载失败: HTTP ${res.status}`)
      const usmBytes = await streamResponseWithProgress(res, pct => setTaskProgress(task.id, pct))
      signal.throwIfAborted()
      setTaskStatus(task.id, 'merging')
      setTaskProgress(task.id, 85)

      // VP9 wasm 路径只支持 4.4 掩码字符串 key; 4.5 method2 对象 key 不应出现 VP9
      if (typeof keyEntry !== 'string')
        throw new Error('未识别的视频格式, 无法导出')
      const keyHex = keyEntry

      // 先尝试 MKV (含音频); 音频不可用时自动降级为流式解码导出视频
      // (崩铁: 音频非 HCA 兼容 → 降级后注入 ADX 音频 / 绝区零: USM 内无音轨)
      try {
        const mkvData = await decodeUsmToMkv(usmBytes, keyHex, data.chIndex ?? undefined)
        signal.throwIfAborted()
        triggerDownload(`${baseName}.mkv`, mkvData, 'video/x-matroska')
      }
      catch (mkvErr) {
        signal.throwIfAborted()
        const msg = typeof mkvErr === 'string' ? mkvErr : ((mkvErr as Error)?.message ?? String(mkvErr))
        console.warn(`[usm-export] MKV 导出降级: ${msg}`)
        const t = tasks.value.find(x => x.id === task.id)
        if (t)
          t.name = `${baseName}.webm`
        const dec = await getUsmStreamDecoder(keyHex)
        const parts: Uint8Array[] = []
        const PUSH_SIZE = 4 * 1024 * 1024
        // dec 持有 wasm 线性内存, 只有 free() 才回收; 中止早退和 push/finish
        // 抛错这两条路径原来都绕过了 free(), 每取消或失败一个视频就漏一个
        // 实例。getUsmStreamDecoder 每次都 new, 不共享, 所以这里独占释放安全。
        try {
          for (let off = 0; off < usmBytes.length; off += PUSH_SIZE) {
            signal.throwIfAborted()
            const r = dec.push(usmBytes.subarray(off, off + PUSH_SIZE)) as {
              init_segment?: Uint8Array
              clusters?: Uint8Array[]
            }
            if (r.init_segment)
              parts.push(r.init_segment)
            for (const c of r.clusters ?? [])
              parts.push(c)
            setTaskProgress(task.id, Math.min(98, 85 + Math.round((off / usmBytes.length) * 13)))
          }
          const fin = dec.finish() as { init_segment?: Uint8Array, clusters?: Uint8Array[] }
          if (fin.init_segment)
            parts.push(fin.init_segment)
          for (const c of fin.clusters ?? [])
            parts.push(c)
        }
        finally {
          dec.free()
        }

        // 崩铁: 视频 WebM + 注入 ADX 音频 → 带音轨 MKV
        let output = concatU8(parts)
        let mime = 'video/webm'
        let ext = 'webm'
        if (gameId === 'hkrpg') {
          try {
            const adx = await extractAdxFromUsm(usmBytes, data.chIndex ?? 0, keyHex)
            const audio = decodeAdx(adx)
            output = injectPcmAudioToWebm(parts, {
              pcm: audio.pcm,
              sampleRate: audio.sampleRate,
              channels: audio.channels,
            })
            mime = 'video/x-matroska'
            ext = 'mkv'
            if (t) {
              t.name = `${baseName}.mkv`
            }
          }
          catch (audioErr) {
            console.warn(`[usm-export] ADX 音频注入失败, 保留纯视频: ${(audioErr as Error)?.message ?? String(audioErr)}`)
          }
        }
        signal.throwIfAborted()
        triggerDownload(`${baseName}.${ext}`, output, mime)
      }
    }

    setTaskStatus(task.id, 'success')
    setTaskProgress(task.id, 100)
  }

  function addUsmMkvExportTask(params: {
    filename: string
    filePath: string
    keyEntry: UsmKeyEntry
    directDownloadUrl: string | null
    bestChunkVersion: string | null
    contentVersion?: string
    expectedMd5?: string | null
    expectedSize?: number | null
    gameId: string
    audioCodec: MkvAudioCodec
    chIndex?: number
  }) {
    const id = makeId()
    const baseName = params.filename.replace(/\.usm$/i, '')
    const task: DownloadTask = {
      id,
      type: 'usm-mkv-export',
      status: 'pending',
      name: `${baseName}.mkv`,
      progress: 0,
    }
    mkvExportTaskData.set(id, params)
    tasks.value.unshift(task)
    processQueue()
  }

  return {
    tasks,
    isListOpen,
    downloadingCount,
    activeCount,
    openList,
    closeList,
    toggleList,
    clearCompleted,
    cancelTask,
    retryTask,
    removeTask,
    addManifestJsonTask,
    addChunkFileTask,
    addUsmMkvExportTask,
  }
})
