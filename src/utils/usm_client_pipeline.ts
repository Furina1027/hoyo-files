/**
 * 静态部署的浏览器端 USM 播放管线 (零服务器依赖):
 *   字节组装 (chunk 浏览器直下) → 三模式视频解密 (掩码 / AES-CTR method2 / 明文)
 *   → 封装 (VP9 → WebM via mkvmux / H.264 → MP4 via h264mux) → <video> Blob 播放。
 *
 * 解密语义与 server/refresh.mjs 的 prepareVideoStream 精确对齐:
 *   - 掩码 (4.4 字符串 key): 逐 @SFV/EVID 块 decryptVideo
 *   - method2 (对象 key): findVideoNonce 读 nonce, 每块独立 AES-128-CTR
 *     (IV = nonce 8B + frameTime BE u32 + 0000, 前 0x40 字节明文, @UTF 元数据表跳过)
 *   - 明文 (全零 key / 无 key): 原样; 无 key 时按 nonce 存在性与 magic 防止把
 *     method2 文件误判成明文 (同服务器的防误判分支)
 *
 * 音频不走本管线: @SFA 块保持原样, 由播放器既有 ADX/HCA 机制处理。
 */
import type { ChunkManifest, ParsedChunk } from '@/types'
import type { UsmChunk, UsmKeyEntry } from './usm_demux'
import { API_BASE } from '@/constants/core'
import { downloadChunks } from './chunk'
import { annexbToMp4 } from './h264mux'
import { fetchAndParseManifest } from './manifest'
import { muxMkv } from './mkvmux'
import { decryptVideo, findVideoNonce, makeVideoMask, parseUsmChunks } from './usm_demux'

export interface AssembleProgress {
  received: number
  total: number | null
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++)
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

/**
 * 组装完整 USM 字节: 扫描 chunk manifest 定位文件 → 浏览器直下全部 chunk → 拼接。
 * (语义与「通过 Chunk 下载」按钮一致)
 */
export async function assembleUsmFromChunkData(
  gameId: string,
  filePath: string,
  chunkVersion: string,
  opts: { signal?: AbortSignal, onProgress?: (p: AssembleProgress) => void } = {},
): Promise<Uint8Array> {
  const res = await fetch(`${API_BASE}/chunk/${gameId}_${chunkVersion}.json`, { signal: opts.signal })
  if (!res.ok)
    throw new Error(`Chunk 列表获取失败：HTTP ${res.status}`)
  const json = await res.json()
  const manifests: ChunkManifest[] = json.data?.manifests ?? []
  // 'game' 分类优先, 避免扫上百个无关 manifest (与 fetchFirstChunk 同策略)
  manifests.sort((a, b) => (a.matching_field === 'game' ? 0 : 1) - (b.matching_field === 'game' ? 0 : 1))

  for (const m of manifests) {
    if (opts.signal?.aborted)
      throw new DOMException('Aborted', 'AbortError')
    const parsed = await fetchAndParseManifest(
      `${m.manifest_download.url_prefix}/${m.manifest.id}`,
      `${gameId}_${chunkVersion}_${m.manifest.id}`,
      Number(m.manifest.uncompressed_size),
      opts.signal,
    )
    const match = parsed.files.find(f => f.path === filePath)
    if (!match || !match.chunks.length)
      continue

    const total = match.chunks.reduce((s, c) => s + Number(c.uncompressedSize), 0)
    const buffers: Uint8Array[] = []
    let received = 0
    await downloadChunks(
      match.chunks as ParsedChunk[],
      m.chunk_download.url_prefix,
      opts.signal ?? new AbortController().signal,
      (decompressed) => {
        buffers.push(decompressed)
        received += decompressed.length
        opts.onProgress?.({ received, total })
      },
    )
    const out = new Uint8Array(total)
    let off = 0
    for (const b of buffers) {
      out.set(b, off)
      off += b.length
    }
    return out
  }
  throw new Error(`文件不在 ${chunkVersion} 的 chunk 数据中`)
}

/** WebCrypto AES-128-CTR 解密单个视频块 (前 0x40 字节明文, 与 server decryptChunkAesCtr 一致) */
async function aesCtrDecryptChunk(
  data: Uint8Array,
  aesKeyHex: string,
  nonce: Uint8Array,
  frameTime: number,
): Promise<Uint8Array> {
  if (data.length <= 0x40)
    return data
  const iv = new Uint8Array(16)
  iv.set(nonce.subarray(0, 8), 0)
  new DataView(iv.buffer).setUint32(8, frameTime >>> 0, false)
  const key = await crypto.subtle.importKey('raw', hexToBytes(aesKeyHex), 'AES-CTR', false, ['decrypt'])
  // slice 产生独立 ArrayBuffer (WebCrypto BufferSource 类型要求; 数据量级可接受)
  const body = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-CTR', counter: iv, length: 128 },
    key,
    data.slice(0x40),
  ))
  const out = new Uint8Array(data.length)
  out.set(data.subarray(0, 0x40), 0)
  out.set(body, 0x40)
  return out
}

function isUtfTable(data: Uint8Array): boolean {
  // @UTF 元数据表 (0x40 'U' 'T' 'F') 原样跳过
  return data.length > 4 && data[0] === 0x40 && data[1] === 0x55 && data[2] === 0x54 && data[3] === 0x46
}

function looksPlainMagic(data: Uint8Array | undefined): boolean {
  return !!data && data.length >= 4
    && ((data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 1)
      || (data[0] === 0x44 && data[1] === 0x4b && data[2] === 0x49 && data[3] === 0x46)
      || (data[0] === 0 && data[1] === 0 && data[2] === 1 && data[3] === 0xb3))
}

function detectFormatFromPart(part: Uint8Array | undefined): 'vp9' | 'h264' | 'mpeg1' | null {
  if (!part || part.length < 4)
    return null
  if (part[0] === 0x44 && part[1] === 0x4B && part[2] === 0x49 && part[3] === 0x46)
    return 'vp9'
  if (part[0] === 0 && part[1] === 0 && part[2] === 0 && part[3] === 1)
    return 'h264'
  if (part[0] === 0 && part[1] === 0 && part[2] === 1 && part[3] === 0xB3)
    return 'mpeg1'
  return null
}

export interface ClientDecryptResult {
  format: 'vp9' | 'h264' | 'mpeg1'
  /** 解密后的视频块 (按流顺序; VP9 供 muxMkv 逐帧解析, H.264 需 concat 后 annexbToMp4) */
  parts: Uint8Array[]
  /** 视频块已解密的完整 USM (音频块原样保留; 供 ADX/HCA 音频提取) */
  decryptedUsm: Uint8Array
}

/**
 * 三模式视频解密 (镜像 server prepareVideoStream)。返回解密后的完整 USM
 * 与解密后的视频块序列; 音频块不动 (由播放器 ADX/HCA 机制处理)。
 */
export async function decryptVideoStreamParts(
  usm: Uint8Array,
  keyEntry: UsmKeyEntry,
  opts: { signal?: AbortSignal } = {},
): Promise<ClientDecryptResult> {
  const chunks = parseUsmChunks(usm)
  const videoChunks = chunks.filter(c => c.type === '@SFV' || c.type === 'EVID')
  if (!videoChunks.length)
    throw new Error('USM 中没有视频数据块')
  const out = new Uint8Array(usm)
  const applyPart = (c: UsmChunk, part: Uint8Array) => out.set(part, c.data.byteOffset - usm.byteOffset)

  if (keyEntry && typeof keyEntry === 'object' && 'aes' in keyEntry) {
    // method2: AES-128-CTR, nonce 从 VIDEO_HDRINFO 现读, 每块独立计数器 (frameTime)
    const nonce = findVideoNonce(usm)
    if (!nonce || !nonce.some(b => b !== 0))
      throw new Error('method2 视频缺少 VIDEO_HDRINFO nonce (文件不是 4.5 method2 或已损坏)')
    for (const c of videoChunks) {
      if (opts.signal?.aborted)
        throw new DOMException('Aborted', 'AbortError')
      const part = (!isUtfTable(c.data) && c.data.length > 0x40)
        ? await aesCtrDecryptChunk(c.data, keyEntry.aes, nonce, c.frameTime)
        : c.data
      applyPart(c, part)
    }
  }
  else if (keyEntry && typeof keyEntry === 'object' && 'mask' in keyEntry) {
    // {mask} 条目 (星布谷地): 即使 mask=0 也按掩码解密, 不能当明文
    const { mask1, mask2 } = makeVideoMask(BigInt(`0x${keyEntry.mask}`))
    for (const c of videoChunks)
      applyPart(c, decryptVideo(c.data, mask1, mask2))
  }
  else if (typeof keyEntry === 'string' && keyEntry && keyEntry !== '0000000000000000') {
    const { mask1, mask2 } = makeVideoMask(BigInt(`0x${keyEntry}`))
    for (const c of videoChunks)
      applyPart(c, decryptVideo(c.data, mask1, mask2))
  }
  else if (!keyEntry) {
    // 无 key 记录: method2 文件前 0x40 也是明文, 明文探测会被骗 — 先查 nonce
    const nonce = findVideoNonce(usm)
    if (nonce && nonce.some(b => b !== 0))
      throw new Error('视频已加密 (method2) 且未找到对应 key')
    if (!looksPlainMagic(videoChunks[0]?.data))
      throw new Error('视频已加密且未找到对应 key (需抓包获取)')
    // 全零 key = 明文约定: 原样
  }
  // 全零 key: 明文, 原样

  const parts = videoChunks.map(c =>
    out.subarray(c.data.byteOffset - usm.byteOffset, c.data.byteOffset - usm.byteOffset + c.data.length),
  )
  const format = detectFormatFromPart(parts[0])
  if (!format)
    throw new Error('解密后不是可识别的视频流 (key 可能不正确)')
  return { format, parts, decryptedUsm: out }
}

/**
 * VP9 明文 IVF → WebM (复用 mkvmux 的 EBML 封装)。
 * 供两条路径: 4.4 明文 LOOP 系列 (wasm 解码器对明文输入会跑掩码反馈打乱数据,
 * 不能用) 与 method2 AES 解密后的 VP9 (同样明文)。
 */
export function muxVp9IvfToWebM(parts: Uint8Array[]): { webm: Uint8Array, fps: number, width: number, height: number } {
  const ivf = parts.length === 1 ? parts[0] : concatBytes(parts)
  if (ivf.length < 32 || ivf[0] !== 0x44 || ivf[1] !== 0x4B || ivf[2] !== 0x49 || ivf[3] !== 0x46)
    throw new Error('IVF 头异常 (非 DKIF)')
  const dv = new DataView(ivf.buffer, ivf.byteOffset, ivf.byteLength)
  const headerLen = dv.getUint16(6, true)
  const width = dv.getUint16(12, true)
  const height = dv.getUint16(14, true)
  const rate = dv.getUint32(16, true)
  const scale = dv.getUint32(20, true)
  if (!rate || !scale)
    throw new Error('IVF 帧率字段异常')

  const frames: Uint8Array[] = []
  const frameKeyflags: boolean[] = []
  let pos = headerLen
  while (pos + 12 <= ivf.length) {
    const size = dv.getUint32(pos, true)
    if (size === 0 || pos + 12 + size > ivf.length)
      break
    frames.push(ivf.subarray(pos + 12, pos + 12 + size))
    // VP9 uncompressed header byte0 bit3 = frame_type (0=keyframe, 1=inter);
    // IVF frame header 的 keyframe bit (size 字段 bit31) 在 mihoyo 产物中恒 0, 不可信
    frameKeyflags.push((frames[frames.length - 1][0] & 0x08) === 0)
    pos += 12 + size
  }
  if (!frames.length)
    throw new Error('IVF 无帧数据')

  const webmParts = muxMkv({
    codec: 'vp9',
    frames,
    width,
    height,
    fps: rate / scale,
    codecPrivate: new Uint8Array(0),
    frameKeyflags,
  }, null)
  return { webm: concatBytes(webmParts), fps: rate / scale, width, height }
}

/** H.264 明文 (Annex-B) → MP4 (复用 h264mux 纯 JS 封装器, 浏览器播放用) */
export function muxH264PartsToMp4(parts: Uint8Array[]): Uint8Array {
  return annexbToMp4(concatBytes(parts))
}
