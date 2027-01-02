import { Buffer } from 'node:buffer'
/**
 * USM 测试样本合成工具（纯函数，不依赖本机游戏文件或网络）
 *
 * 字节布局严格对齐 src/utils/usm_demux.ts 的 parseUsmChunks、
 * src/utils/adx_decoder.ts 的 decodeAdx 与 src/utils/usm.ts 的 parseWavPcm。
 */
import { decryptAudio, makeAudioMask } from '../../src/utils/usm_demux.ts'

/**
 * 构造一个 24 字节头的 USM chunk。
 * parseUsmChunks 中: dataOffset=16, padding=0 时 chunkSize = 16 + payload.length,
 * start = pos + 24, nextPos = pos + 24 + payload.length。
 */
export function makeUsmChunk(type, payload, { chno = 0, dataType = 0, frameTime = 0 } = {}) {
  const head = Buffer.alloc(24)
  for (let i = 0; i < 4; i++)
    head[i] = type.charCodeAt(i)
  head.writeUInt32BE(16 + payload.length, 4)
  head[9] = 16 // dataOffset
  head.writeUInt16BE(0, 10) // padding
  head[12] = chno
  head[15] = dataType
  head.writeUInt32BE(frameTime, 16)
  return Buffer.concat([head, Buffer.from(payload)])
}

export function concatBytes(parts) {
  const total = parts.reduce((s, p) => s + p.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

/**
 * 合成最小可解码 ADX 字节流（scale=256, nibble=0 → 非空全零 PCM）。
 * decodeAdx 要求: [0..1]=80 00, dataOffset 字段 = headerSize - 4, [7]=channels,
 * [8..11]=sampleRate (BE), [16..17]=cutoff (BE), 随后每通道 18 字节块。
 */
export function makeAdx({ channels = 2, sampleRate = 48000, frames = 8, cutoff = 4000 } = {}) {
  const headerSize = 20
  const data = new Uint8Array(headerSize + frames * 18 * channels)
  data[0] = 0x80
  data[1] = 0x00
  data[2] = (headerSize - 4) >> 8
  data[3] = (headerSize - 4) & 0xFF
  data[7] = channels
  data[8] = (sampleRate >>> 24) & 0xFF
  data[9] = (sampleRate >>> 16) & 0xFF
  data[10] = (sampleRate >>> 8) & 0xFF
  data[11] = sampleRate & 0xFF
  data[16] = (cutoff >> 8) & 0xFF
  data[17] = cutoff & 0xFF
  for (let f = 0; f < frames; f++) {
    for (let ch = 0; ch < channels; ch++) {
      const off = headerSize + (f * channels + ch) * 18
      data[off] = 0x01 // scale = 0x0100
      data[off + 1] = 0x00
    }
  }
  return data
}

/** 把 ADX 按 CRI 音频掩码加密（decryptAudio 为纯 XOR 且自逆，0x140 之前不变） */
export function encryptAdx(adx, keyHex) {
  return decryptAudio(adx, makeAudioMask(BigInt(`0x${keyHex}`)))
}

/** 构造包含指定通道 @SFA（可选加密）和可选 @SFV 视频块的 USM 容器 */
export function makeUsmWithAudio({ channels = [0, 1], adxKeyHex = '', audioCodec = 'adx', videoMagic = null } = {}) {
  const parts = []
  if (videoMagic === 'vp9') {
    const payload = new Uint8Array(64)
    payload.set([0x44, 0x4B, 0x49, 0x46], 0) // DKIF
    parts.push(makeUsmChunk('@SFV', payload, { chno: 0 }))
  }
  else if (videoMagic === 'h264') {
    const payload = new Uint8Array(64)
    payload.set([0, 0, 0, 1, 0x67], 0)
    parts.push(makeUsmChunk('@SFV', payload, { chno: 0 }))
  }
  for (const ch of channels) {
    if (audioCodec === 'hca') {
      // HCA magic: (b0 & 0x7F) === 0x48 ('H') 且 (b1 & 0x7F) === 0x43 ('C')
      const hca = new Uint8Array(0x200)
      hca[0] = 0xC8
      hca[1] = 0xC3
      parts.push(makeUsmChunk('@SFA', hca, { chno: ch }))
    }
    else {
      const adx = makeAdx()
      // decryptAudio 只处理 > 0x140 的部分，短 ADX 加密与否无差别；补齐到 0x180 以覆盖加密区
      const padded = new Uint8Array(0x180)
      padded.set(adx, 0)
      // 补齐部分填有效 block，避免被当成 0 scale 也无妨 (scale=0 合法)
      const body = adxKeyHex ? encryptAdx(padded, adxKeyHex) : padded
      parts.push(makeUsmChunk('@SFA', body, { chno: ch }))
    }
  }
  return concatBytes(parts)
}

/** 合成 16bit PCM WAV（供 HCA 解码 stub 返回） */
export function makeWav({ channels = 2, sampleRate = 48000, samplesPerChannel = 64 } = {}) {
  const dataSize = samplesPerChannel * channels * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * channels * 2, 28)
  buf.writeUInt16LE(channels * 2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}
