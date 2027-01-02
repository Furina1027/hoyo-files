const MAX_SOURCE_BUFFER_QUEUE_BYTES = 16 * 1024 * 1024
const MAX_BUFFER_AHEAD_SECONDS = 18
const MAX_PAUSED_BUFFER_AHEAD_SECONDS = 45

/**
 * MSE SourceBuffer 写入队列: 串行 appendBuffer, 队列字节数 / 缓冲时长超限时
 * 背压等待, QuotaExceededError 短暂重试。队列与状态都封闭在本次播放的闭包里。
 */
export function useSourceBufferQueue(sb: SourceBuffer, video: HTMLVideoElement) {
  const queue: Uint8Array[] = []
  const stateWaiters: Array<() => void> = []
  let queuedBytes = 0
  let activeOp: 'append' | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let fatalError: Error | null = null

  function notifyStateChange() {
    while (stateWaiters.length)
      stateWaiters.shift()?.()
  }

  function scheduleRetry() {
    if (retryTimer !== null)
      return
    retryTimer = setTimeout(() => {
      retryTimer = null
      notifyStateChange()
      drain()
    }, 50)
  }

  function getBufferedAhead() {
    const currentTime = video.currentTime
    const { buffered } = sb

    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i)
      const end = buffered.end(i)

      if (end <= currentTime)
        continue
      if (start <= currentTime + 0.1)
        return end - currentTime
      return end - start
    }

    return 0
  }

  function drain() {
    if (fatalError || activeOp !== null || sb.updating)
      return

    if (!queue.length) {
      notifyStateChange()
      return
    }

    activeOp = 'append'

    try {
      sb.appendBuffer(queue[0] as BufferSource)
    }
    catch (error) {
      activeOp = null

      if (error instanceof DOMException && error.name === 'QuotaExceededError') {
        scheduleRetry()
        return
      }

      fatalError = error instanceof Error ? error : new Error(String(error))
      notifyStateChange()
    }
  }

  sb.addEventListener('updateend', () => {
    if (activeOp === 'append') {
      const appended = queue.shift()
      if (appended)
        queuedBytes -= appended.byteLength
    }
    activeOp = null
    notifyStateChange()
    drain()
  })

  async function waitForStateChange(signal: AbortSignal) {
    if (signal.aborted)
      return

    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>
      let onStateChange: () => void
      let onAbort: () => void

      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        const index = stateWaiters.indexOf(onStateChange)
        if (index >= 0)
          stateWaiters.splice(index, 1)
      }
      onStateChange = () => {
        cleanup()
        resolve()
      }
      onAbort = () => {
        cleanup()
        resolve()
      }
      timer = setTimeout(() => {
        cleanup()
        resolve()
      }, 120)

      stateWaiters.push(onStateChange)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  return {
    append(data: Uint8Array) {
      if (fatalError)
        throw fatalError

      const copy = data.slice()
      queue.push(copy)
      queuedBytes += copy.byteLength
      drain()
    },
    async waitForCapacity(signal: AbortSignal) {
      while (!signal.aborted) {
        if (fatalError)
          throw fatalError

        const maxBufferedAhead = video.paused ? MAX_PAUSED_BUFFER_AHEAD_SECONDS : MAX_BUFFER_AHEAD_SECONDS
        if (queuedBytes <= MAX_SOURCE_BUFFER_QUEUE_BYTES && getBufferedAhead() < maxBufferedAhead)
          return

        await waitForStateChange(signal)
      }
    },
    async waitDrained(signal: AbortSignal) {
      while (!signal.aborted) {
        if (fatalError)
          throw fatalError
        if (activeOp === null && !sb.updating && queue.length === 0 && retryTimer === null)
          return

        await waitForStateChange(signal)
      }
    },
  }
}

export type SourceBufferQueue = ReturnType<typeof useSourceBufferQueue>
