import type { ParsedChunk } from '@/types'
import { md5 } from '@noble/hashes/legacy.js'
import { bytesToHex } from '@noble/hashes/utils.js'

const CHUNK_CONCURRENCY = 4

export function chunkUrl(prefix: string, id: string, suffix = '') {
  return `${prefix.replace(/\/+$/, '')}/${id}${suffix ? `?${suffix.replace(/^\?/, '')}` : ''}`
}

interface FileValidation {
  size?: number
  checksum?: string
  urlSuffix?: string
}

export async function downloadChunks(
  chunks: ParsedChunk[],
  chunkUrlPrefix: string,
  signal: AbortSignal,
  onChunk: (decompressed: Uint8Array, index: number, total: number) => void | Promise<void>,
  validation: FileValidation = {},
): Promise<void> {
  signal.throwIfAborted()
  let offset = 0
  for (const chunk of chunks) {
    if (chunk.offset !== offset || !Number.isSafeInteger(chunk.uncompressedSize) || chunk.uncompressedSize < 0)
      throw new Error(`Chunk 布局错误：${offset}`)
    offset += chunk.uncompressedSize
  }
  if (validation.size != null && offset !== validation.size)
    throw new Error('Chunk 总大小与文件清单不匹配')

  const { ZSTDDecoder } = await import('zstddec')
  const decoder = new ZSTDDecoder()
  await decoder.init()
  const controller = new AbortController()
  const downloadSignal = AbortSignal.any([signal, controller.signal])
  const pending = new Map<number, Promise<Uint8Array>>()
  const fileHash = validation.checksum ? md5.create() : null

  async function fetchChunk(chunk: ParsedChunk): Promise<Uint8Array> {
    const response = await fetch(chunkUrl(chunkUrlPrefix, chunk.id, validation.urlSuffix), { signal: downloadSignal })
    if (!response.ok)
      throw new Error(`Chunk 下载失败：${response.status}`)
    const compressed = new Uint8Array(await response.arrayBuffer())
    if ((chunk.compressedSize > 0 && chunk.compressedSize !== compressed.length)
      || (chunk.compressedChecksum && bytesToHex(md5(compressed)) !== chunk.compressedChecksum.toLowerCase())) {
      throw new Error(`Chunk ${chunk.id} 压缩数据校验失败`)
    }
    return compressed
  }

  function enqueue(index: number) {
    const promise = fetchChunk(chunks[index])
    // 其他 chunk 可能较早失败，等待按顺序消费时再抛出异常。
    promise.catch(() => {})
    pending.set(index, promise)
  }

  try {
    for (let index = 0; index < Math.min(CHUNK_CONCURRENCY, chunks.length); index++)
      enqueue(index)
    for (let index = 0; index < chunks.length; index++) {
      downloadSignal.throwIfAborted()
      const compressed = await pending.get(index)!
      pending.delete(index)
      if (index + CHUNK_CONCURRENCY < chunks.length)
        enqueue(index + CHUNK_CONCURRENCY)
      const chunk = chunks[index]
      const data = decoder.decode(compressed, chunk.uncompressedSize)
      if (data.length !== chunk.uncompressedSize || (chunk.checksum && bytesToHex(md5(data)) !== chunk.checksum.toLowerCase()))
        throw new Error(`Chunk ${chunk.id} 解压校验失败`)
      fileHash?.update(data)
      downloadSignal.throwIfAborted()
      await onChunk(data, index, chunks.length)
    }
    downloadSignal.throwIfAborted()
    if (fileHash && bytesToHex(fileHash.digest()) !== validation.checksum!.toLowerCase())
      throw new Error('文件 MD5 校验失败')
  }
  finally {
    controller.abort()
    await Promise.allSettled(pending.values())
  }
}
