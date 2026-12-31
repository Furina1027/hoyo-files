const DISK_THRESHOLD = 32 * 1024 * 1024
const TEMP_PREFIX = 'hoyo-files-export-'
const TEMP_MAX_AGE = 24 * 60 * 60 * 1000
let cleanupStarted = false

async function cleanupStaleFiles(root: FileSystemDirectoryHandle) {
  if (cleanupStarted)
    return
  cleanupStarted = true
  // 关闭标签页会中断定时器，下一次下载时回收一天前的临时文件。
  const iterable = root as FileSystemDirectoryHandle & { keys?: () => AsyncIterable<string> }
  if (!iterable.keys)
    return
  for await (const name of iterable.keys()) {
    if (!name.startsWith(TEMP_PREFIX))
      continue
    const timestamp = Number(name.slice(TEMP_PREFIX.length).split('-')[0])
    if (Number.isFinite(timestamp) && Date.now() - timestamp > TEMP_MAX_AGE)
      await root.removeEntry(name).catch(() => {})
  }
}

function blobPart(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer ? bytes as Uint8Array<ArrayBuffer> : Uint8Array.from(bytes)
}

function saveBlob(filename: string, blob: Blob, cleanup?: () => Promise<void>) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  setTimeout(() => {
    URL.revokeObjectURL(url)
  }, 120_000)
  if (cleanup)
    setTimeout(() => { void cleanup().catch(() => {}) }, 600_000)
}

export function triggerDownload(filename: string, data: Uint8Array | string, mimeType: string) {
  saveBlob(filename, new Blob([typeof data === 'string' ? data : blobPart(data)], { type: mimeType }))
}

interface DownloadSink {
  write: (bytes: Uint8Array) => Promise<void>
  finish: (signal?: AbortSignal) => Promise<void>
  abort: () => Promise<void>
}

/** 大文件优先分块写入 OPFS；不支持的浏览器使用 Blob 分段，避免额外的完整拼接。 */
export async function createDownloadSink(filename: string, mimeType: string, size?: number): Promise<DownloadSink> {
  if (size == null || size >= DISK_THRESHOLD) {
    let root: FileSystemDirectoryHandle | undefined
    const name = `${TEMP_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}`
    try {
      root = await navigator.storage.getDirectory()
      void cleanupStaleFiles(root).catch(() => {})
      const handle = await root.getFileHandle(name, { create: true })
      const stream = await handle.createWritable()
      const remove = () => root!.removeEntry(name)
      return {
        write: bytes => stream.write(blobPart(bytes)),
        async finish(signal) {
          await stream.close()
          const file = await handle.getFile()
          signal?.throwIfAborted()
          saveBlob(filename, file, remove)
        },
        async abort() {
          await stream.abort().catch(() => {})
          await remove().catch(() => {})
        },
      }
    }
    catch {
      await root?.removeEntry(name).catch(() => {})
    }
  }

  const parts: BlobPart[] = []
  return {
    async write(bytes) { parts.push(blobPart(bytes)) },
    async finish(signal) {
      signal?.throwIfAborted()
      saveBlob(filename, new Blob(parts, { type: mimeType }))
      parts.length = 0
    },
    async abort() { parts.length = 0 },
  }
}

export async function saveResponseDownload(response: Response, filename: string, mimeType: string, signal: AbortSignal, onProgress: (pct: number) => void) {
  const total = Number(response.headers.get('Content-Length') ?? 0)
  const reader = response.body?.getReader()
  if (!reader)
    throw new Error('下载响应为空')
  const sink = await createDownloadSink(filename, mimeType, total || undefined)
  let received = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done)
        break
      await sink.write(value)
      received += value.length
      if (total > 0)
        onProgress(Math.min(95, Math.round(received / total * 95)))
    }
    if (total > 0 && received !== total)
      throw new Error('响应体大小不匹配')
    signal.throwIfAborted()
    await sink.finish(signal)
  }
  catch (error) {
    await sink.abort()
    throw error
  }
  finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
