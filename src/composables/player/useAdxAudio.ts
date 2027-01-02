import type { useStreamAudio } from './useStreamAudio'
import { GameList } from '@/constants/core'
import { useSettings } from '@/store/settings'
import { decodeAdx, extractAdxFromChunks } from '@/utils/adx_decoder'
import { decodeHcaToWav, parseWavPcm } from '@/utils/usm'
import { parseUsmChunks } from '@/utils/usm_demux'

interface Options {
  gameId: () => string
  maskKeyHex: string
  useZeroMask: boolean
  hcaAudioKeyHex: string
  streamAudio: ReturnType<typeof useStreamAudio>
}

/** 取指定 chno 第一个 @SFA 数据块头部 (ADX `80 00` / HCA 最高位混淆 magic 判别用) */
function firstAudioChunkHead(chunks: ReturnType<typeof parseUsmChunks>, chno: number): Uint8Array {
  for (const c of chunks) {
    if (c.type === '@SFA' && c.chno === chno && c.data.length >= 2)
      return c.data
  }
  return new Uint8Array(0)
}

/**
 * 从 USM 字节加载音频 (崩铁/原神服务端 VP9 路径):
 * 对每个 chno 提取 @SFA 块 → ADX(掩码/明文) 或 HCA(audioKey) 解码 → AudioBuffer
 */
export function useAdxAudio(options: Options) {
  const { gameId, maskKeyHex, useZeroMask, hcaAudioKeyHex, streamAudio } = options
  const settings = useSettings()

  async function loadAdxAudio(usmBytes: Uint8Array, signal: AbortSignal) {
    if (signal.aborted)
      return

    const langs = GameList.find(g => g.id === gameId())?.audioLangs ?? []
    const numChannels = langs.length || 4

    const audioCtx = streamAudio.ensureAudioContext()

    // 整份 USM 只解析一次: 原来每个通道在 firstAudioChunkHead 和
    // extractAdxFromUsm 里各全量解析一遍, 4 通道 = 8 次遍历几百 MB。
    const allChunks = parseUsmChunks(usmBytes)

    for (let chno = 0; chno < numChannels; chno++) {
      if (signal.aborted)
        return
      try {
        let pcm: Int16Array
        let sampleRate: number
        let channels: number
        // 4.5 method2 剧情视频的 @SFA 是 HCA (magic 最高位混淆), 其余为 ADX
        const head = firstAudioChunkHead(allChunks, chno)
        const isHca = head.length > 1 && (head[0] & 0x7F) === 0x48 && (head[1] & 0x7F) === 0x43
        if (isHca) {
          if (!hcaAudioKeyHex)
            throw new Error('缺少 audioKey')
          // HCA 不经过 ADX mask；历史 67 直接把原始 HCA 字节交给 HCA 解码器。
          const hca = await extractAdxFromChunks(allChunks, chno, '', false)
          const wav = await decodeHcaToWav(hca, hcaAudioKeyHex)
          ;({ pcm, sampleRate, channels } = parseWavPcm(wav))
        }
        else {
          const adx = await extractAdxFromChunks(allChunks, chno, maskKeyHex, true, useZeroMask)
          ;({ pcm, sampleRate, channels } = decodeAdx(adx))
        }
        const totalSamples = pcm.length / channels
        const buf = audioCtx.createBuffer(channels, totalSamples, sampleRate)
        for (let ch = 0; ch < channels; ch++) {
          const data = buf.getChannelData(ch)
          for (let i = 0; i < totalSamples; i++)
            data[i] = pcm[i * channels + ch] / 32768.0
        }
        streamAudio.adxAudioBuffers.set(chno, buf)
        streamAudio.addChannel(chno)
      }
      catch {
        // 某些 chno 可能不存在, 忽略
      }
    }

    if (signal.aborted || streamAudio.adxAudioBuffers.size === 0)
      return

    // 自动选择偏好语言通道
    if (!streamAudio.getHasAutoSwitched()) {
      const prefIdx = langs.indexOf(settings.usmDefaultAudioLang)
      const targetCh = prefIdx >= 0 && streamAudio.adxAudioBuffers.has(prefIdx) ? prefIdx : 0
      if (streamAudio.adxAudioBuffers.has(targetCh)) {
        streamAudio.switchChannel(targetCh)
        streamAudio.setHasAutoSwitched(true)
      }
    }
    else if (streamAudio.adxAudioBuffers.has(streamAudio.currentChannel.value)) {
      // 已切换过, 重新绑定
      streamAudio.switchChannel(streamAudio.currentChannel.value)
    }
  }

  return { loadAdxAudio }
}
