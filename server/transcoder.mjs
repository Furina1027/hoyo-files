import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** 等待子进程释放所有管道后再返回，取消时终止子进程并清理输入。 */
export async function runTranscoder(executable, args, { input = null, signal, timeout = 15 * 60_000 } = {}) {
  const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout)
  deadline.throwIfAborted()
  const child = spawn(executable, args, { stdio: [input ? 'pipe' : 'ignore', 'ignore', 'pipe'], windowsHide: true })
  let stderr = '', spawnError = null
  child.stderr.on('data', bytes => {
    stderr = (stderr + bytes.toString()).slice(-4096)
  })
  child.once('error', error => { spawnError = error })
  const closed = new Promise(resolve => child.once('close', code => resolve(code)))
  const stop = () => { if (child.exitCode === null) child.kill() }
  deadline.addEventListener('abort', stop, { once: true })
  let inputError = null
  try {
    if (deadline.aborted) stop()
    if (input) {
      try { await pipeline(Readable.from(input), child.stdin, { signal: deadline }) }
      catch (err) { inputError = err; stop() }
    }
    const code = await closed
    deadline.throwIfAborted()
    if (spawnError) throw spawnError
    if (code !== 0) throw new Error(`ffmpeg 失败 (exit ${code}): ${stderr.slice(-500)}`)
    if (inputError) throw inputError
  }
  finally {
    deadline.removeEventListener('abort', stop)
    stop()
    await closed
  }
}
