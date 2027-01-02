import type { Ref } from 'vue'
import { computed, ref, watch } from 'vue'
import { GameList } from '@/constants/core'
import { useSettings } from '@/store/settings'

/**
 * 播放器音频状态: AudioContext / 流式 PCM 调度 / ADX 预解码缓冲 / 视频音频同步。
 * 所有可变状态都创建在本次调用作用域内 (每个播放器实例独占一份), 关闭弹窗时
 * 由 cleanupAudio 释放 AudioContext 与节点, 不能提升为模块级单例。
 */
export function useStreamAudio(gameId: () => string, videoRef: Ref<HTMLVideoElement | null>) {
  const settings = useSettings()

  const audioChannelList = ref<number[]>([])
  const currentChannel = ref(0)
  const audioStatusText = ref('')

  const audioVolume = computed({
    get: () => settings.usmPlayerVolume,
    set: (val: number) => { settings.usmPlayerVolume = val },
  })

  let audioCtx: AudioContext | null = null
  let gainNode: GainNode | null = null
  let audioBuffer: AudioBuffer | null = null
  let audioSource: AudioBufferSourceNode | null = null

  const audioPcmByChannel = new Map<number, any[]>()
  const adxAudioBuffers = new Map<number, AudioBuffer>()
  let streamAudioNodes: AudioBufferSourceNode[] = []
  let streamAudioActive = false
  let streamAudioReady = false
  let audioTimeBase = 0
  let pendingPcmChunks: any[] = []
  let videoAudioSyncCleanup: (() => void) | null = null
  let hasAutoSwitched = false

  watch(audioVolume, (val) => {
    if (gainNode)
      gainNode.gain.value = val
  })

  watch(audioChannelList, (channels) => {
    if (hasAutoSwitched || channels.length === 0)
      return
    const langs = GameList.find(g => g.id === gameId())?.audioLangs ?? []
    const prefIdx = langs.indexOf(settings.usmDefaultAudioLang)
    if (prefIdx >= 0 && channels.includes(prefIdx)) {
      switchChannel(prefIdx)
      hasAutoSwitched = true
    }
  }, { deep: true })

  function audioFrameCount(chunk: any): number {
    if (!chunk.pcm_i16_bytes || !chunk.channel_count)
      return 0
    return Math.floor(chunk.pcm_i16_bytes.byteLength / 2 / chunk.channel_count)
  }

  function audioChunkDurationMs(chunk: any): number {
    const frames = audioFrameCount(chunk)
    return chunk.sample_rate > 0 ? frames * 1000 / chunk.sample_rate : 0
  }

  function scheduleOnePcmChunk(chunk: any) {
    if (!audioCtx)
      return
    const sr: number = chunk.sample_rate
    const nc: number = chunk.channel_count
    const frames = audioFrameCount(chunk)
    if (!sr || !nc || frames <= 0)
      return
    const duration = frames / sr
    const t = audioTimeBase + (chunk.playback_ms ?? 0) / 1000
    const lateBy = Math.max(0, audioCtx.currentTime - t)
    if (lateBy >= duration)
      return
    const abuf = audioCtx.createBuffer(nc, frames, sr)
    const i16 = new Int16Array(chunk.pcm_i16_bytes.buffer, chunk.pcm_i16_bytes.byteOffset, chunk.pcm_i16_bytes.byteLength / 2)
    for (let ch = 0; ch < nc; ch++) {
      const d = abuf.getChannelData(ch)
      for (let i = 0; i < frames; i++)
        d[i] = i16[i * nc + ch] / 32768.0
    }
    const src = audioCtx.createBufferSource()
    src.buffer = abuf
    src.connect(gainNode ?? audioCtx.destination)
    // 迟到块从正确的样本偏移开始，避免整块重播与下一块重叠产生杂音
    src.start(Math.max(t, audioCtx.currentTime), lateBy)
    streamAudioNodes.push(src)
  }

  function stopAllStreamNodes() {
    for (const node of streamAudioNodes) {
      try {
        node.stop(0)
      }
      catch {}
      node.disconnect()
    }
    streamAudioNodes.length = 0
  }

  function rescheduleStreamAudio() {
    if (!streamAudioActive || !streamAudioReady || !videoRef.value || !audioCtx)
      return
    stopAllStreamNodes()
    audioTimeBase = audioCtx.currentTime - videoRef.value.currentTime
    const vt = videoRef.value.currentTime
    const chunks = audioPcmByChannel.get(currentChannel.value) ?? []
    for (const chunk of chunks) {
      if ((chunk.playback_ms + audioChunkDurationMs(chunk)) / 1000 >= vt - 0.05)
        scheduleOnePcmChunk(chunk)
    }
  }

  function feedAudioChunk(chunk: any) {
    const chNo: number = chunk.channel
    if (!audioPcmByChannel.has(chNo)) {
      audioPcmByChannel.set(chNo, [])
      if (!audioChannelList.value.includes(chNo))
        audioChannelList.value.push(chNo)
    }
    const chChunks = audioPcmByChannel.get(chNo)!
    const previous = chChunks[chChunks.length - 1]
    if (previous) {
      // 解码器未必给出时间戳；按上一块实际结束时间续接，避免累计误差
      const expected = previous.playback_ms + audioChunkDurationMs(previous)
      const reported = typeof chunk.timestamp_ms === 'number' ? chunk.timestamp_ms : null
      const correction = reported == null ? 0 : Math.abs(reported - expected)
      const threshold = Math.max(5, audioChunkDurationMs(chunk) / 2)
      chunk.playback_ms = reported != null && correction > threshold ? reported : expected
    }
    else {
      chunk.playback_ms = 0
    }
    chChunks.push(chunk)
    if (chNo !== currentChannel.value)
      return
    if (streamAudioReady)
      scheduleOnePcmChunk(chunk)
    else
      pendingPcmChunks.push(chunk)
  }

  function onStreamVideoPlaying() {
    if (!streamAudioActive || streamAudioReady || !audioCtx || !videoRef.value)
      return
    streamAudioReady = true
    audioTimeBase = audioCtx.currentTime - videoRef.value.currentTime
    audioStatusText.value = ''
    for (const chunk of pendingPcmChunks)
      scheduleOnePcmChunk(chunk)
    pendingPcmChunks.length = 0
  }

  function onStreamPause() {
    if (streamAudioActive)
      audioCtx?.suspend()
  }

  function onStreamPlay() {
    if (streamAudioActive)
      audioCtx?.resume()
  }

  function onStreamSeeked() {
    if (!streamAudioActive)
      return
    rescheduleStreamAudio()
    if (videoRef.value?.paused)
      audioCtx?.suspend()
  }

  function removeStreamVideoListeners() {
    const video = videoRef.value
    if (!video)
      return
    video.removeEventListener('playing', onStreamVideoPlaying)
    video.removeEventListener('pause', onStreamPause)
    video.removeEventListener('play', onStreamPlay)
    video.removeEventListener('seeked', onStreamSeeked)
  }

  function stopAudio() {
    if (audioSource) {
      try {
        audioSource.stop()
      }
      catch {}
      audioSource.disconnect()
      audioSource = null
    }
  }

  function startAudio(offsetSec: number) {
    if (!audioBuffer || !audioCtx)
      return
    if (audioCtx.state === 'suspended')
      audioCtx.resume()
    stopAudio()
    audioSource = audioCtx.createBufferSource()
    audioSource.buffer = audioBuffer
    audioSource.connect(gainNode ?? audioCtx.destination)
    audioSource.start(0, Math.max(0, offsetSec))
  }

  function bindVideoAudioSync(video: HTMLVideoElement) {
    if (videoAudioSyncCleanup)
      videoAudioSyncCleanup()
    const onPlay = () => {
      if (audioBuffer)
        startAudio(video.currentTime)
    }
    const onPause = () => stopAudio()
    const onSeeked = () => {
      if (audioBuffer && !video.paused)
        startAudio(video.currentTime)
    }
    const onEnded = () => stopAudio()
    video.addEventListener('play', onPlay)
    video.addEventListener('pause', onPause)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('ended', onEnded)
    videoAudioSyncCleanup = () => {
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('ended', onEnded)
    }
  }

  function buildAudioBuffer(chNo: number): AudioBuffer | null {
    if (!audioCtx)
      return null
    const chunks = audioPcmByChannel.get(chNo)
    if (!chunks || chunks.length === 0)
      return null
    const sr: number = chunks[0].sample_rate
    const nc: number = chunks[0].channel_count
    const totalFrames = chunks.reduce((sum, chunk) => sum + audioFrameCount(chunk), 0)
    if (!nc || totalFrames <= 0)
      return null
    try {
      const buf = audioCtx.createBuffer(nc, totalFrames, sr)
      let frameOffset = 0
      for (const chunk of chunks) {
        const frames = audioFrameCount(chunk)
        const i16 = new Int16Array(chunk.pcm_i16_bytes.buffer, chunk.pcm_i16_bytes.byteOffset, chunk.pcm_i16_bytes.byteLength / 2)
        for (let ch = 0; ch < nc; ch++) {
          const channelData = buf.getChannelData(ch)
          for (let i = 0; i < frames; i++)
            channelData[frameOffset + i] = i16[i * nc + ch] / 32768.0
        }
        frameOffset += frames
      }
      return buf
    }
    catch (e) {
      console.error('buildAudioBuffer:', e)
      return null
    }
  }

  function switchChannel(chNo: number) {
    currentChannel.value = chNo
    if (streamAudioActive) {
      if (!streamAudioReady) {
        pendingPcmChunks.length = 0
        pendingPcmChunks.push(...(audioPcmByChannel.get(chNo) ?? []))
      }
      else {
        rescheduleStreamAudio()
        if (videoRef.value?.paused)
          audioCtx?.suspend()
      }
      return
    }
    // ADX 音频 (崩铁): 优先使用预解码的 AudioBuffer
    const adxBuf = adxAudioBuffers.get(chNo)
    if (adxBuf) {
      audioBuffer = adxBuf
      if (videoRef.value) {
        bindVideoAudioSync(videoRef.value)
        if (!videoRef.value.paused)
          startAudio(videoRef.value.currentTime)
      }
      audioStatusText.value = `音频通道 ${chNo}（${adxBuf.numberOfChannels}ch · ${adxBuf.sampleRate} Hz · ${adxBuf.duration.toFixed(1)}s）`
      return
    }
    audioStatusText.value = '音频通道切换中'
    const buf = buildAudioBuffer(chNo)
    if (buf) {
      audioBuffer = buf
      if (videoRef.value && !videoRef.value.paused)
        startAudio(videoRef.value.currentTime)
      const { numberOfChannels, sampleRate, duration } = buf
      audioStatusText.value = `音频通道 ${chNo}（${numberOfChannels}ch · ${sampleRate} Hz · ${duration.toFixed(1)}s）`
    }
  }

  function createAudioContext(): AudioContext {
    audioCtx = new AudioContext()
    gainNode = audioCtx.createGain()
    gainNode.gain.value = audioVolume.value
    gainNode.connect(audioCtx.destination)
    return audioCtx
  }

  function ensureAudioContext(): AudioContext {
    return audioCtx ?? createAudioContext()
  }

  /** 流式 VP9 开始前重置音频状态 (AudioContext 已由 createAudioContext 新建) */
  function resetForStream() {
    streamAudioActive = true
    streamAudioReady = false
    audioPcmByChannel.clear()
    adxAudioBuffers.clear()
    streamAudioNodes = []
    pendingPcmChunks = []
    audioChannelList.value = []
    currentChannel.value = 0
    audioStatusText.value = ''
    hasAutoSwitched = false
  }

  /** 流结束时停掉流式节点与监听 */
  function finishStreaming() {
    streamAudioActive = false
    removeStreamVideoListeners()
    stopAllStreamNodes()
    if (audioCtx?.state === 'suspended')
      audioCtx.resume()
  }

  /** 整段 PCM / ADX 缓冲准备好后绑定到视频 */
  function playAudioBuffer(buf: AudioBuffer) {
    audioBuffer = buf
    const video = videoRef.value
    if (!video)
      return
    bindVideoAudioSync(video)
    if (!video.paused)
      startAudio(video.currentTime)
  }

  function addChannel(chno: number) {
    if (!audioChannelList.value.includes(chno))
      audioChannelList.value.push(chno)
  }

  function cleanupAudio() {
    if (streamAudioActive) {
      stopAllStreamNodes()
      streamAudioActive = false
    }
    removeStreamVideoListeners()
    stopAudio()
    adxAudioBuffers.clear()
    audioPcmByChannel.clear()
    pendingPcmChunks.length = 0
    audioBuffer = null
    if (videoAudioSyncCleanup) {
      videoAudioSyncCleanup()
      videoAudioSyncCleanup = null
    }
    if (audioCtx) {
      void audioCtx.close().catch(() => {})
      audioCtx = null
      gainNode = null
    }
  }

  return {
    audioChannelList,
    currentChannel,
    audioStatusText,
    audioVolume,
    audioPcmByChannel,
    adxAudioBuffers,
    getAudioCtx: () => audioCtx,
    createAudioContext,
    ensureAudioContext,
    resetForStream,
    finishStreaming,
    playAudioBuffer,
    addChannel,
    getHasAutoSwitched: () => hasAutoSwitched,
    setHasAutoSwitched: (value: boolean) => { hasAutoSwitched = value },
    feedAudioChunk,
    switchChannel,
    buildAudioBuffer,
    onStreamVideoPlaying,
    onStreamPause,
    onStreamPlay,
    onStreamSeeked,
    cleanupAudio,
  }
}
