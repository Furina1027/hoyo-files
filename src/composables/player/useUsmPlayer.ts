import type { Ref } from 'vue'
import type { SourceBufferQueue } from './useSourceBufferQueue'
import type { ParsedFile } from '@/types'
import type { UsmKeyEntry } from '@/utils/usm_demux'
import { nextTick, ref } from 'vue'
import { fetchChunkInfo } from '@/api/files'
import { API_BASE, AUDIO_LANG_LABELS, GameList } from '@/constants/core'
import { chunkUrl, downloadChunks } from '@/utils/chunk'
import { formatBytes } from '@/utils/file'
import { fetchAndParseManifest } from '@/utils/manifest'
import { getUsmStreamDecoder } from '@/utils/usm'
import { parseUsmChunks } from '@/utils/usm_demux'
import { useAdxAudio } from './useAdxAudio'
import { useSourceBufferQueue } from './useSourceBufferQueue'
import { useStreamAudio } from './useStreamAudio'

export interface UsmPlayerProps {
  filename: string
  keyEntry: UsmKeyEntry
  directDownloadUrl: string | null
  bestChunkVersion: string | null
  gameId: string
  filePath: string
  /**
   * 本地游戏目录里已确认存在该文件（官方 CDN 已下架的情况）。
   * 此时 directDownloadUrl / bestChunkVersion 都会是 null，
   * 但服务器仍可从本地游戏文件取字节，仍需做一次格式探测以选对播放通路。
   */
  localAvailable?: boolean
  contentVersion?: string
  expectedMd5?: string | null
  expectedSize?: number | null
}

const MIME_TYPE = 'video/webm; codecs="vp9"'

/** 探测 USM 视频格式 (检查流 chunk 数据 magic) */
function detectVideoFormat(buf: Uint8Array): 'vp9' | 'h264' | 'mpeg1' | null {
  let checked = 0
  for (const c of parseUsmChunks(buf)) {
    if (c.data.length < 8)
      continue
    const d = c.data
    if (d[0] === 0x44 && d[1] === 0x4B && d[2] === 0x49 && d[3] === 0x46)
      return 'vp9' // DKIF (IVF)
    if (d[0] === 0 && d[1] === 0 && d[2] === 0 && d[3] === 1)
      return 'h264' // 00000001 (Annex-B)
    if (d[0] === 0 && d[1] === 0 && d[2] === 1 && d[3] === 0xB3)
      return 'mpeg1' // 000001B3 (MPEG-1 ES)
    if (++checked >= 4)
      break
  }
  return null
}

/**
 * USM 在线播放编排: 格式探测 → H.264/MPEG-1、服务端 VP9、wasm VP9 流式三条通路,
 * 以及关闭/重试时的统一清理。所有状态都在本次调用内创建, 随组件实例释放。
 */
export function useUsmPlayer(props: UsmPlayerProps, videoRef: Ref<HTMLVideoElement | null>) {
  const phase = ref<'init' | 'buffering' | 'playing' | 'error'>('init')
  const errorMsg = ref('')
  const progress = ref(0)
  const showHelp = ref(false)
  const progressLabel = ref('')

  /** 掩码 key: 字符串条目 / {mask} 条目; {aes} 对象条目不使用掩码 → 传全零 */
  const maskKeyHex = typeof props.keyEntry === 'string'
    ? props.keyEntry
    : (typeof props.keyEntry === 'object' && props.keyEntry && 'mask' in props.keyEntry)
        ? props.keyEntry.mask
        : '0000000000000000'
  /** {mask} 条目即使 key=0 也要按掩码解密 (星布谷地) */
  const useZeroMask = typeof props.keyEntry === 'object' && props.keyEntry !== null && 'mask' in props.keyEntry
  /**
   * HCA 音频 keycode。每个游戏/版本的派生方式不同:
   *   - 4.5 method2 对象条目: 官方下发的独立 audio 字段 (原神 7.1)
   *   - 4.4 mask 字符串条目: HCA keycode 由 mask key 派生 (原神 7.1 之前全系列,
   *     与 wasm 流式解码器内部行为一致; 崩铁/绝区零音频是 ADX, 不会走到 HCA 分支)
   * 全零 mask key (明文约定) 不作为 keycode 使用。
   */
  const hcaAudioKeyHex = (typeof props.keyEntry === 'object' && props.keyEntry && 'audio' in props.keyEntry && props.keyEntry.audio)
    ? props.keyEntry.audio
    : maskKeyHex !== '0000000000000000' ? maskKeyHex : ''

  const streamAudio = useStreamAudio(() => props.gameId, videoRef)
  const { audioChannelList, currentChannel, audioStatusText, audioVolume } = streamAudio
  const { loadAdxAudio } = useAdxAudio({ gameId: () => props.gameId, maskKeyHex, useZeroMask, hcaAudioKeyHex, streamAudio })

  let abortController: AbortController | null = null
  let mediaSource: MediaSource | null = null
  let objectUrl: string | null = null

  /** 累积 VP9 流式播放时的 USM 原始字节 (用于 ADX 音频提取) */
  let accumulatedUsmBytes: Uint8Array[] = []

  /** 从 localStorage 读取用户设置的游戏安装路径 */
  function getGameDir(gameId: string): string | null {
    try {
      return localStorage.getItem(`game_dir_${gameId}`) || null
    }
    catch {
      return null
    }
  }

  function mediaParams() {
    const params = new URLSearchParams({ game: props.gameId, file: props.filePath })
    const gameDir = getGameDir(props.gameId)
    if (gameDir)
      params.set('game_dir', gameDir)
    if (props.directDownloadUrl)
      params.set('url', props.directDownloadUrl)
    if (props.bestChunkVersion)
      params.set('version', props.bestChunkVersion)
    if (props.contentVersion)
      params.set('content_version', props.contentVersion)
    if (props.expectedMd5)
      params.set('expected_md5', props.expectedMd5)
    if (props.expectedSize != null)
      params.set('expected_size', String(props.expectedSize))
    return params
  }

  function matchesResource(file: ParsedFile) {
    return file.path === props.filePath && (props.expectedSize == null || file.size === props.expectedSize)
      && (!props.expectedMd5 || file.checksum.toLowerCase() === props.expectedMd5.toLowerCase())
  }

  function getChannelLabel(ch: number): string {
    const langs = GameList.find(g => g.id === props.gameId)?.audioLangs ?? []
    return AUDIO_LANG_LABELS[langs[ch] ?? ''] ?? `通道 ${ch}`
  }

  /** 获取完整 USM 字节 (通过服务器代理) */
  async function fetchUsmBytes(signal: AbortSignal): Promise<Uint8Array> {
    const params = mediaParams()
    const res = await fetch(`${API_BASE}/api/usm-proxy?${params}`, { signal })
    if (!res.ok)
      throw new Error(`HTTP ${res.status}`)
    return new Uint8Array(await res.arrayBuffer())
  }

  async function startStreaming() {
    if (!videoRef.value)
      return

    // controller 必须覆盖整个生命周期, 含格式探测阶段。原来它在下面三个播放
    // 函数里各建一个, 于是探测期间 abortController 还是 null —— 那时点关闭
    // (handleClose) 或组件卸载 (onUnmounted) 的 abort() 落空, 探测请求继续跑,
    // 探测完还会继续往下走, 对已卸载的 video 赋值并发起新的 fetch。
    abortController = new AbortController()
    const { signal } = abortController

    // 探测视频格式: H.264 与 MPEG1(4.5 TV 类, 服务器 ffmpeg 转码) 走整体 MP4 播放; VP9 走流式
    try {
      const fmt = await probeVideoFormat(signal)
      if (signal.aborted)
        return
      if (fmt === 'h264' || fmt === 'mpeg1') {
        await playH264(signal)
        return
      }
      if (fmt === 'vp9') {
        // VP9 一律走服务端 ffmpeg 封装 (-c:v copy, 不重编码)。原神 7.1 原本如此;
        // 崩铁 2.3 之前的 LOOP 系列是未加密 VP9/IVF, 浏览器 WASM 流式的 IVF→WebM
        // 封装对明文输入会照跑掩码反馈把数据打乱 (解码器报错 → appendBuffer 抛
        // "HTMLMediaElement.error attribute is not null"), 所以也归到服务端。
        // 服务端不可用时 playServerVp9 抛错, 由下面的 catch 回退流式。
        await playServerVp9(signal)
        return
      }
    }
    catch {
      // 探测失败回退 VP9 流式; 已中止则不再继续
      if (signal.aborted)
        return
    }
    if (signal.aborted)
      return
    await startStreamingVP9(signal)
  }

  async function probeVideoFormat(signal: AbortSignal): Promise<'vp9' | 'h264' | 'mpeg1' | null> {
    // 通过数据服务器探测 (服务器无浏览器网络/大响应限制; 加密文件用 key 解密后判断;
    // 本地游戏文件优先, 直链失败自动回退 chunk)
    if (props.directDownloadUrl || props.bestChunkVersion || props.localAvailable) {
      try {
        const params = mediaParams()
        const res = await fetch(`${API_BASE}/api/usm-detect?${params}`, { signal })
        if (res.ok) {
          const data = await res.json() as { format?: string }
          if (data.format === 'vp9' || data.format === 'h264' || data.format === 'mpeg1')
            return data.format
        }
      }
      catch { /* 回退 */ }
    }
    // chunk 路径: 下载第一个 chunk 解压后探测
    if (props.bestChunkVersion) {
      const firstChunk = await fetchFirstChunk(signal)
      if (firstChunk) {
        const fmt = detectVideoFormat(firstChunk)
        if (fmt)
          return fmt
      }
    }
    return null
  }

  async function fetchFirstChunk(signal: AbortSignal): Promise<Uint8Array | null> {
    if (!props.bestChunkVersion)
      return null
    const { manifests } = await fetchChunkInfo(props.gameId, props.bestChunkVersion, signal)
    // 游戏文件基本都在 matching_field === 'game' 的 manifest 里, 排到最前,
    // 避免串行扫描时把上百个无关 manifest 全部拉一遍 (排序稳定, 保序)
    manifests.sort((a, b) => (a.matching_field === 'game' ? 0 : 1) - (b.matching_field === 'game' ? 0 : 1))
    for (const m of manifests) {
      if (signal.aborted)
        return null
      const cacheKey = `${props.gameId}_${props.bestChunkVersion}_${m.manifest.id}`
      const url = chunkUrl(m.manifest_download.url_prefix, m.manifest.id, m.manifest_download.url_suffix)
      let parsed
      try {
        parsed = await fetchAndParseManifest(url, cacheKey, Number(m.manifest.uncompressed_size), signal, m.manifest.checksum)
      }
      catch {
        continue
      }
      const match = parsed.files.find(matchesResource)
      if (match && match.chunks.length) {
        const first = match.chunks.find(c => c.offset === 0)
        if (!first)
          return null
        let bytes: Uint8Array | null = null
        await downloadChunks([first], m.chunk_download.url_prefix, signal, (data) => {
          bytes = data
        }, { urlSuffix: m.chunk_download.url_suffix })
        return bytes
      }
    }
    return null
  }

  async function playServerVp9(signal: AbortSignal) {
    if (!videoRef.value)
      return
    phase.value = 'buffering'
    progress.value = 0
    progressLabel.value = '服务器解密 VP9...'
    audioStatusText.value = ''
    audioChannelList.value = []
    try {
      const params = mediaParams()
      params.set('audio', '0')
      const res = await fetch(`${API_BASE}/api/usm-webm?${params}`, { signal })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(text.replace(/^USM 转换失败:\s*/, '') || `HTTP ${res.status}`)
      }
      const total = Number(res.headers.get('Content-Length') ?? 0)
      const reader = res.body!.getReader()
      const parts: Uint8Array[] = []
      let received = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done)
          break
        if (signal.aborted)
          return
        parts.push(value)
        received += value.byteLength
        if (total > 0)
          progress.value = Math.min(99, Math.round((received / total) * 99))
      }
      objectUrl = URL.createObjectURL(new Blob(parts as BlobPart[], { type: 'video/webm' }))
      videoRef.value.src = objectUrl
      await videoRef.value.play().catch(() => {})
      try {
        audioStatusText.value = '四音轨加载中...'
        const usmBytes = await fetchUsmBytes(signal)
        if (signal.aborted)
          return
        await loadAdxAudio(usmBytes, signal)
        if (signal.aborted)
          return
        if (audioChannelList.value.length === 0)
          audioStatusText.value = '未找到可用音轨'
        else if (audioStatusText.value === '四音轨加载中...')
          audioStatusText.value = `已加载 ${audioChannelList.value.length} 条音轨`
      }
      catch (e) {
        if ((e as Error).name === 'AbortError')
          return
        audioStatusText.value = '音频加载失败'
      }
      phase.value = 'playing'
      progress.value = 100
      progressLabel.value = '加载完成'
    }
    catch (e) {
      if ((e as Error).name === 'AbortError')
        return
      // 交给 startStreaming 的 catch 回退 wasm 流式；最终失败由 startStreamingVP9 显示
      console.warn('[usm] 服务端 VP9 播放失败, 回退 wasm 流式:', e)
      throw e
    }
  }

  /** H.264 路径: 服务器转 MP4 → 浏览器 fetch 下载 (带进度) → Blob URL 播放 (避开 video 直连加载的卡顿) */
  async function playH264(signal: AbortSignal) {
    if (!videoRef.value)
      return
    phase.value = 'buffering'
    progress.value = 0
    progressLabel.value = '服务器转换中...'
    audioStatusText.value = ''
    audioChannelList.value = []

    try {
      // 服务器转换端点: 带 game+file (查 key 解密) + version (直链失效时回退 chunk 组装)
      const params = mediaParams()
      const mp4Url = `${API_BASE}/api/usm-mp4?${params}`

      const res = await fetch(mp4Url, { signal })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(text.replace(/^USM 转换失败:\s*/, '') || `HTTP ${res.status}`)
      }

      // 流式下载 (真实进度), 完成后用 Blob URL 播放
      const total = Number(res.headers.get('Content-Length') ?? 0)
      progressLabel.value = '下载转换结果...'
      const reader = res.body!.getReader()
      const parts: Uint8Array[] = []
      let received = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done)
          break
        if (signal.aborted)
          return
        parts.push(value)
        received += value.byteLength
        if (total > 0) {
          progress.value = Math.min(99, Math.round((received / total) * 99))
          progressLabel.value = `${formatBytes(received)} / ${formatBytes(total)}`
        }
        else {
          progressLabel.value = `已接收 ${formatBytes(received)}`
        }
      }

      objectUrl = URL.createObjectURL(new Blob(parts as BlobPart[], { type: 'video/mp4' }))
      videoRef.value.src = objectUrl
      await videoRef.value.play().catch(() => {})

      phase.value = 'playing'
      progress.value = 100
      progressLabel.value = '加载完成'

      // 崩铁 H.264 路径: 视频已播放, 后台加载 ADX 音频
      if (props.gameId === 'hkrpg') {
        audioStatusText.value = '加载音频中...'
        try {
          const usmBytes = await fetchUsmBytes(signal)
          if (signal.aborted)
            return
          await loadAdxAudio(usmBytes, signal)
          // 无音轨文件不能让状态一直停在“加载音频中...”
          if (streamAudio.audioChannelList.value.length === 0 && audioStatusText.value === '加载音频中...')
            audioStatusText.value = '未找到可用音轨'
        }
        catch (e) {
          if ((e as Error).name !== 'AbortError')
            audioStatusText.value = '音频加载失败'
        }
      }
    }
    catch (e) {
      if ((e as Error).name === 'AbortError')
        return
      phase.value = 'error'
      errorMsg.value = (e as Error).message || String(e)
    }
  }

  async function startStreamingVP9(signal: AbortSignal) {
    if (!videoRef.value)
      return

    if (!MediaSource.isTypeSupported(MIME_TYPE)) {
      phase.value = 'error'
      errorMsg.value = '当前浏览器不支持 WebM VP9 流式播放（建议使用 Chrome/Edge）'
      return
    }

    streamAudio.createAudioContext()
    streamAudio.resetForStream()

    if (signal.aborted)
      return

    const source = new MediaSource()
    mediaSource = source
    objectUrl = URL.createObjectURL(source)
    videoRef.value.src = objectUrl

    await new Promise<void>((resolve, reject) => {
      source.addEventListener('sourceopen', () => resolve(), { once: true })
      source.addEventListener('error', () => reject(new Error('MediaSource error')), { once: true })
    })

    const sb = source.addSourceBuffer(MIME_TYPE)
    const sbQueue = useSourceBufferQueue(sb, videoRef.value)

    phase.value = 'buffering'
    progress.value = 0

    videoRef.value.addEventListener('playing', streamAudio.onStreamVideoPlaying, { once: true })
    videoRef.value.addEventListener('pause', streamAudio.onStreamPause)
    videoRef.value.addEventListener('play', streamAudio.onStreamPlay)
    videoRef.value.addEventListener('seeked', streamAudio.onStreamSeeked)

    try {
      const dec = await getUsmStreamDecoder(maskKeyHex)

      // dec 持有 wasm 线性内存 (VP9 参考帧 + 缓冲), 只有 free() 能还回去。
      // 原来 free() 只写在成功路径上, 于是「中途点关闭」(:920 的 signal.aborted
      // 早退) 和「streamDirect/streamChunks/dec.push 抛错」这两条出口都漏一个
      // 实例 —— 而播放/关弹窗是本组件最高频的操作, 漏得比导出那条快得多。
      // getUsmStreamDecoder 每次都 new、不共享, 所以这里独占释放安全。
      try {
        // 始终优先走服务器代理 (usm-proxy 内含 本地游戏文件 → 直链 → chunk 组装 三级回退;
        // 浏览器直连 chunk 会绕过本地回退, 导致 Persistent 热更副本失效)
        try {
          await streamDirect(dec, sbQueue, signal)
        }
        catch (e) {
          const msg = typeof e === 'string' ? e : ((e as Error)?.message ?? String(e))
          // 仅"流未开始"的失败才回退浏览器 chunk; 流中途失败直接抛出(避免重复推流)
          if (!props.bestChunkVersion || !(e as any)?.preStream)
            throw e
          console.warn(`[usm] 代理流失败 (${msg}), 回退浏览器 chunk 下载`)
          await streamChunks(props.bestChunkVersion, dec, sbQueue, signal)
        }

        if (signal.aborted)
          return

        const finalResult = dec.finish()
        for (const c of finalResult.clusters as Uint8Array[])
          sbQueue.append(c)
        for (const chunk of (finalResult.audio_pcm_chunks ?? []))
          streamAudio.feedAudioChunk(chunk)
      }
      finally {
        // 紧贴最后一次使用 dec 的位置释放: 下面 waitDrained / 音频收尾只用到
        // 已 append 进 sbQueue 的 Uint8Array, 不再碰 dec。
        dec.free()
      }

      await sbQueue.waitDrained(signal)

      if (!signal.aborted && source.readyState === 'open') {
        source.endOfStream()
      }

      streamAudio.finishStreaming()

      if (streamAudio.audioPcmByChannel.size > 0) {
        const buf = streamAudio.buildAudioBuffer(currentChannel.value)
        if (buf) {
          streamAudio.playAudioBuffer(buf)
          const { numberOfChannels, sampleRate, duration } = buf
          audioStatusText.value = `音频通道 ${currentChannel.value}（${numberOfChannels}ch · ${sampleRate} Hz · ${duration.toFixed(1)}s）`
        }
      }

      // 崩铁: wasm 无法解码 ADX 音频, 从累积的 USM 字节加载
      if (props.gameId === 'hkrpg' && streamAudio.audioPcmByChannel.size === 0 && accumulatedUsmBytes.length > 0) {
        const total = accumulatedUsmBytes.reduce((s, b) => s + b.length, 0)
        const usmBytes = new Uint8Array(total)
        let off = 0
        for (const b of accumulatedUsmBytes) {
          usmBytes.set(b, off)
          off += b.length
        }
        audioStatusText.value = '加载音频中...'
        try {
          await loadAdxAudio(usmBytes, signal)
          if (streamAudio.audioPcmByChannel.size === 0 && streamAudio.adxAudioBuffers.size === 0)
            audioStatusText.value = ''
        }
        catch (e) {
          if ((e as Error).name !== 'AbortError')
            audioStatusText.value = '音频加载失败'
        }
      }

      progress.value = 100
      progressLabel.value = '加载完成'
      phase.value = 'playing'
    }
    catch (e) {
      if ((e as Error).name === 'AbortError')
        return
      phase.value = 'error'
      errorMsg.value = (e as Error).message || String(e)
    }
  }

  async function streamDirect(
    dec: Awaited<ReturnType<typeof getUsmStreamDecoder>>,
    sbQueue: SourceBufferQueue,
    signal: AbortSignal,
  ) {
    // 通过服务器代理获取 USM (浏览器无法直连外部 CDN; 直链失效自动回退 chunk 组装)
    const params = mediaParams()
    const res = await fetch(`${API_BASE}/api/usm-proxy?${params}`, { signal })
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`)
      ;(err as any).preStream = true
      throw err
    }

    const total = Number(res.headers.get('Content-Length') ?? 0)
    let received = 0
    const reader = res.body!.getReader()

    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (signal.aborted)
        return

      received += value.byteLength
      // 累积原始 USM 只为崩铁在 wasm 流式结束后提取 ADX 音频;
      // 原神/绝区零不需要, 省掉几百 MB 的 JS 堆占用
      if (props.gameId === 'hkrpg')
        accumulatedUsmBytes.push(value)
      if (total > 0) {
        progress.value = Math.min(99, Math.round((received / total) * 99))
        progressLabel.value = `${formatBytes(received)} / ${formatBytes(total)}`
      }
      else {
        progressLabel.value = `已接收 ${formatBytes(received)}`
      }

      const result = dec.push(value)
      if (result.init_segment)
        sbQueue.append(result.init_segment as Uint8Array)
      for (const c of result.clusters as Uint8Array[])
        sbQueue.append(c)
      for (const chunk of (result.audio_pcm_chunks ?? []))
        streamAudio.feedAudioChunk(chunk)

      await sbQueue.waitForCapacity(signal)
    }
  }

  async function streamChunks(
    chunkVersion: string,
    dec: Awaited<ReturnType<typeof getUsmStreamDecoder>>,
    sbQueue: SourceBufferQueue,
    signal: AbortSignal,
  ) {
    const { manifests } = await fetchChunkInfo(props.gameId, chunkVersion, signal)
    // 同 fetchFirstChunk: 'game' 分类优先, 大幅缩短 chunk 回退路径的命中时间
    manifests.sort((a, b) => (a.matching_field === 'game' ? 0 : 1) - (b.matching_field === 'game' ? 0 : 1))

    let chunkUrlPrefix = ''
    let chunkUrlSuffix = ''
    let foundFile: ParsedFile | null = null

    for (const m of manifests) {
      if (signal.aborted)
        return
      const cacheKey = `${props.gameId}_${chunkVersion}_${m.manifest.id}`
      const url = chunkUrl(m.manifest_download.url_prefix, m.manifest.id, m.manifest_download.url_suffix)
      let parsed
      try {
        parsed = await fetchAndParseManifest(url, cacheKey, Number(m.manifest.uncompressed_size), signal, m.manifest.checksum)
      }
      catch (e) {
        if ((e as Error).name === 'AbortError' || e instanceof TypeError)
          throw e
        continue
      }
      const match = parsed.files.find(matchesResource)
      if (match) {
        foundFile = match
        chunkUrlPrefix = m.chunk_download.url_prefix
        chunkUrlSuffix = m.chunk_download.url_suffix
        break
      }
    }

    if (!foundFile)
      throw new Error('无可用资源')

    const chunks = [...foundFile.chunks].sort((a, b) => a.offset - b.offset)

    await downloadChunks(chunks, chunkUrlPrefix, signal, async (decompressed, i, total) => {
      if (props.gameId === 'hkrpg')
        accumulatedUsmBytes.push(decompressed)
      const result = dec.push(decompressed)
      if (result.init_segment)
        sbQueue.append(result.init_segment as Uint8Array)
      for (const c of result.clusters as Uint8Array[])
        sbQueue.append(c)
      for (const pcmChunk of (result.audio_pcm_chunks ?? []))
        streamAudio.feedAudioChunk(pcmChunk)

      progress.value = Math.min(99, Math.round(((i + 1) / total) * 99))
      progressLabel.value = `Chunk ${i + 1} / ${total}`

      await sbQueue.waitForCapacity(signal)
    }, { size: foundFile.size, checksum: foundFile.checksum, urlSuffix: chunkUrlSuffix })
  }

  /** 关闭与卸载共用同一套清理, 原来两处各写一份且卸载路径漏了 endOfStream */
  function cleanupPlayback() {
    abortController?.abort()
    abortController = null
    streamAudio.cleanupAudio()
    accumulatedUsmBytes = []
    if (mediaSource && mediaSource.readyState === 'open') {
      try {
        mediaSource.endOfStream()
      }
      catch {}
    }
    mediaSource = null
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl)
      objectUrl = null
    }
  }

  /** 错误态重试: 清理残留后等 <video> 重新渲染, 再走完整探测/播放流程 */
  async function retryPlayback() {
    cleanupPlayback()
    phase.value = 'init'
    errorMsg.value = ''
    progress.value = 0
    progressLabel.value = ''
    audioStatusText.value = ''
    audioChannelList.value = []
    currentChannel.value = 0
    streamAudio.setHasAutoSwitched(false)
    await nextTick()
    void startStreaming()
  }

  return {
    phase,
    errorMsg,
    progress,
    showHelp,
    progressLabel,
    audioChannelList,
    currentChannel,
    audioStatusText,
    audioVolume,
    getChannelLabel,
    switchChannel: streamAudio.switchChannel,
    startStreaming,
    retryPlayback,
    cleanupPlayback,
  }
}
