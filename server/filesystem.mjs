import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'

if (!isMainThread && workerData?.parseJsonFile) {
  try {
    parentPort.postMessage({ data: JSON.parse(await fs.promises.readFile(workerData.parseJsonFile, 'utf8')) })
  }
  catch (err) {
    parentPort.postMessage({ error: err.message })
  }
}

let jsonParseQueue = Promise.resolve()

/** 大索引在后台线程排队解析，避免多个大 JSON 同时冲击主线程。 */
export async function parseJsonFile(file, size) {
  if (size < 8 * 1024 * 1024)
    return JSON.parse(await fs.promises.readFile(file, 'utf8'))
  const job = jsonParseQueue.then(() => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { parseJsonFile: file } })
    worker.once('message', result => result.error ? reject(new Error(result.error)) : resolve(result.data))
    worker.once('error', reject)
    worker.once('exit', code => { if (code !== 0) reject(new Error(`JSON worker exited ${code}`)) })
  }))
  jsonParseQueue = job.then(() => {}, () => {})
  return job
}

export async function fileExists(file) {
  try { await fs.promises.access(file); return true }
  catch { return false }
}

export function temporaryPath(file) {
  return `${file}.${randomUUID()}.tmp`
}

/** Windows 上 rename 覆盖"刚被另一并发任务 rename 完成"的目标文件会短暂 EPERM
 *  (对方句柄尚未完全释放/杀软扫描锁定), 稍候重试即可; 其它错误原样抛出。 */
export async function renameOverwrite(temp, file, retries = 5) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(temp, file)
      return
    }
    catch (err) {
      if (err.code !== 'EPERM' || attempt >= retries)
        throw err
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
}

export async function atomicWrite(file, data) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  const temp = temporaryPath(file)
  try {
    await fs.promises.writeFile(temp, data, { flag: 'wx' })
    await renameOverwrite(temp, file)
  }
  finally {
    await fs.promises.rm(temp, { force: true })
  }
}

export async function fileMatches(file, size, checksum, signal) {
  try {
    signal?.throwIfAborted()
    const stat = await fs.promises.stat(file)
    if (!stat.isFile() || (size != null && stat.size !== size))
      return false
    if (!checksum)
      return true
    const hash = createHash('md5')
    for await (const chunk of fs.createReadStream(file, { signal: signal ?? undefined }))
      hash.update(chunk)
    return hash.digest('hex') === checksum.toLowerCase()
  }
  catch (err) {
    signal?.throwIfAborted()
    if (err.code === 'ENOENT')
      return false
    throw err
  }
}

/** 流式保存响应并在写入过程中校验，避免把整个 bundle 读入内存。 */
export async function saveResponse(response, file, size, checksum, signal) {
  if (!response.body)
    throw new Error('响应缺少内容')
  const hash = createHash('md5')
  let received = 0
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length
      if (size != null && received > size)
        callback(new Error('下载数据超出预期大小'))
      else {
        hash.update(chunk)
        callback(null, chunk)
      }
    },
  })
  await pipeline(Readable.fromWeb(response.body), verify, fs.createWriteStream(file, { flags: 'wx' }), { signal: signal ?? undefined })
  if ((size != null && received !== size) || (checksum && hash.digest('hex') !== checksum.toLowerCase()))
    throw new Error('文件大小或 MD5 校验失败')
}
