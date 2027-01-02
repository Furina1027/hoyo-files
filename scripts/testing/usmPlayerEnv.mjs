/**
 * 在 Node `node:test` 中直接加载并运行真实的 `useUsmPlayer`（及其内部的
 * `useAdxAudio` / `useStreamAudio` / `useSourceBufferQueue` / `usm_demux` / `adx_decoder`）。
 *
 * 通过 node:module 的 registerHooks 做最小替身注入（只在测试进程生效，不改 src 源码）：
 * - `vue` → 纯 ESM `vue.runtime.esm-bundler.js`（避免 Node 把 vue 解析为 CJS 导致 pinia 命名导入失败）
 * - `@lucide/vue` → 仅导出 core.ts 引用的图标占位
 * - `@/assets/usm/usm_decoder.js` → 转发到 `globalThis.__USM_TEST__.wasm`（可观察 keyHex / free() 等）
 * - `@/utils/manifest`、`@/utils/chunk` → 转发到 `globalThis.__USM_TEST__.io`（隔离 protobuf/zstd/idb）
 * - `@/` 别名与无扩展名相对导入 → 解析到 src 下的 .ts 文件
 * - `import.meta.env.VITE_API_BASE` → 测试 API 根地址
 */
import fs from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
const SRC_DIR = path.join(repoRoot, 'src')
const vuePkgDir = path.dirname(require.resolve('vue'))
const VUE_ESM = path.join(vuePkgDir, 'dist', 'vue.runtime.esm-bundler.js')
const VUE_SUBMODULE_ESM = Object.fromEntries(['runtime-dom', 'runtime-core', 'reactivity', 'shared'].map((name) => {
  const pkgJson = require.resolve(`@vue/${name}/package.json`, { paths: [vuePkgDir] })
  return [`@vue/${name}`, path.join(path.dirname(pkgJson), 'dist', `${name}.esm-bundler.js`)]
}))

// vite.config.ts 中 unplugin-auto-import 注入的 Vue API
const VUE_AUTO_IMPORTS = [
  'ref',
  'shallowRef',
  'computed',
  'reactive',
  'shallowReactive',
  'readonly',
  'toRef',
  'toRefs',
  'watch',
  'watchEffect',
  'onMounted',
  'onUnmounted',
  'onBeforeMount',
  'onBeforeUnmount',
  'onScopeDispose',
  'nextTick',
  'inject',
  'provide',
  'getCurrentInstance',
  'effectScope',
]

function applyVueAutoImport(source) {
  const imported = new Set()
  for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]vue['"]/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim()
      if (name)
        imported.add(name)
    }
  }
  const missing = VUE_AUTO_IMPORTS.filter(name =>
    !imported.has(name) && new RegExp(`\\b${name}\\s*\\(`).test(source))
  if (!missing.length)
    return source
  return `import { ${missing.join(', ')} } from 'vue';\n${source}`
}

const VIRTUAL_LUCIDE = 'virtual:usm-test-lucide'
const VIRTUAL_WASM = 'virtual:usm-test-wasm'
const VIRTUAL_MANIFEST = 'virtual:usm-test-manifest'
const VIRTUAL_CHUNK = 'virtual:usm-test-chunk'

function resolveSourceFile(base) {
  const candidates = /\.[cm]?[jt]sx?$/.test(base)
    ? [base]
    : [base, `${base}.ts`, `${base}.js`, `${base}.mjs`, path.join(base, 'index.ts')]
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile())
      return pathToFileURL(cand).href
  }
  return null
}

export function installModuleHooks() {
  if (globalThis.__USM_TEST_HOOKS_INSTALLED__)
    return
  globalThis.__USM_TEST_HOOKS_INSTALLED__ = true

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'vue')
        return nextResolve(pathToFileURL(VUE_ESM).href, context)
      if (Object.hasOwn(VUE_SUBMODULE_ESM, specifier))
        return nextResolve(pathToFileURL(VUE_SUBMODULE_ESM[specifier]).href, context)
      if (specifier === '@lucide/vue')
        return { url: VIRTUAL_LUCIDE, shortCircuit: true }
      if (specifier === '@/assets/usm/usm_decoder.js')
        return { url: VIRTUAL_WASM, shortCircuit: true }
      if (specifier === '@/utils/manifest')
        return { url: VIRTUAL_MANIFEST, shortCircuit: true }
      if (specifier === '@/utils/chunk')
        return { url: VIRTUAL_CHUNK, shortCircuit: true }

      if (specifier.startsWith('@/')) {
        const resolved = resolveSourceFile(path.join(SRC_DIR, specifier.slice(2)))
        if (resolved)
          return nextResolve(resolved, context)
      }
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
        const parentPath = fileURLToPath(context.parentURL)
        // node_modules 内的包自行解析，不干预
        if (!parentPath.includes(`${path.sep}node_modules${path.sep}`)) {
          const resolved = resolveSourceFile(path.resolve(path.dirname(parentPath), specifier))
          if (resolved)
            return nextResolve(resolved, context)
        }
      }
      return nextResolve(specifier, context)
    },

    load(url, context, nextLoad) {
      if (url === VIRTUAL_LUCIDE) {
        return { format: 'module', shortCircuit: true, source: 'export const Monitor = {}; export const Moon = {}; export const Sun = {};\n' }
      }
      if (url === VIRTUAL_WASM) {
        return {
          format: 'module',
          shortCircuit: true,
          source: [
            'export default async function initWasm() {}',
            'export class UsmStreamDecoder { constructor(keyHex) { return globalThis.__USM_TEST__.wasm.createDecoder(keyHex) } }',
            'export function decode_hca(bytes, keyHex) { return globalThis.__USM_TEST__.wasm.decodeHca(bytes, keyHex) }',
            '',
          ].join('\n'),
        }
      }
      if (url === VIRTUAL_MANIFEST) {
        return {
          format: 'module',
          shortCircuit: true,
          source: 'export function fetchAndParseManifest(...args) { return globalThis.__USM_TEST__.io.parseManifest(...args) }\n',
        }
      }
      if (url === VIRTUAL_CHUNK) {
        return {
          format: 'module',
          shortCircuit: true,
          source: [
            'export function chunkUrl(prefix, id, suffix = "") { return prefix + id + suffix }',
            'export function downloadChunks(...args) { return globalThis.__USM_TEST__.io.downloadChunks(...args) }',
            '',
          ].join('\n'),
        }
      }
      const result = nextLoad(url, context)
      if (result && result.source != null && url.startsWith('file:') && url.endsWith('.ts') && fileURLToPath(url).startsWith(SRC_DIR)) {
        const source = applyVueAutoImport(String(result.source)).replaceAll('import.meta.env', 'globalThis.__USM_TEST__.importMetaEnv')
        return { ...result, source }
      }
      return result
    },
  })
}

/** 内存 localStorage */
function makeLocalStorage() {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    clear: () => { map.clear() },
  }
}

function makeEventTarget(extra = {}) {
  const listeners = new Map()
  return Object.assign(extra, {
    addEventListener(type, fn, opts) {
      if (!listeners.has(type))
        listeners.set(type, [])
      listeners.get(type).push({ fn, once: !!opts?.once })
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type)
      if (list)
        listeners.set(type, list.filter(l => l.fn !== fn))
    },
    emit(type) {
      const list = [...(listeners.get(type) ?? [])]
      for (const l of list) {
        if (l.once)
          this.removeEventListener(type, l.fn)
        l.fn.call(this, { type, target: this })
      }
    },
  })
}

class MockSourceBuffer {
  constructor() {
    this.updating = false
    this.appended = []
    this.buffered = { length: 0, start: () => 0, end: () => 0 }
    this._target = makeEventTarget()
  }

  addEventListener(...args) { this._target.addEventListener(...args) }
  removeEventListener(...args) { this._target.removeEventListener(...args) }

  appendBuffer(data) {
    this.updating = true
    this.appended.push(new Uint8Array(data))
    setTimeout(() => {
      this.updating = false
      this._target.emit('updateend')
    }, 0)
  }
}

class MockMediaSource {
  constructor() {
    this.readyState = 'closed'
    this.sourceBuffers = []
    this.endOfStreamCalls = 0
    this._target = makeEventTarget()
  }

  static isTypeSupported(mime) {
    return globalThis.__USM_TEST__.mediaSourceSupported(mime)
  }

  addEventListener(...args) { this._target.addEventListener(...args) }
  removeEventListener(...args) { this._target.removeEventListener(...args) }

  _open() {
    if (this.readyState !== 'closed')
      return
    this.readyState = 'open'
    this._target.emit('sourceopen')
  }

  addSourceBuffer() {
    const sb = new MockSourceBuffer()
    this.sourceBuffers.push(sb)
    return sb
  }

  endOfStream() {
    this.readyState = 'ended'
    this.endOfStreamCalls++
  }
}

class MockAudioContext {
  constructor() {
    this.currentTime = 0
    this.state = 'running'
    this.destination = {}
    this.createdBuffers = []
    this.startedSources = 0
  }

  createGain() {
    return { gain: { value: 1 }, connect() {}, disconnect() {} }
  }

  createBuffer(channels, length, sampleRate) {
    const channelsData = Array.from({ length: channels }, () => new Float32Array(length))
    const buf = {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: ch => channelsData[ch],
    }
    this.createdBuffers.push(buf)
    return buf
  }

  createBufferSource() {
    const ctx = this
    return {
      buffer: null,
      connect() {},
      disconnect() {},
      start() { ctx.startedSources++ },
      stop() {},
    }
  }

  async resume() { this.state = 'running' }
  async suspend() { this.state = 'suspended' }
  async close() { this.state = 'closed' }
}

export function makeVideoStub() {
  let src = ''
  const video = makeEventTarget({
    currentTime: 0,
    paused: true,
    ended: false,
    readyState: 2,
    videoWidth: 1920,
    videoHeight: 1080,
    duration: 10,
    volume: 1,
    muted: false,
  })
  Object.defineProperty(video, 'src', {
    get: () => src,
    set(value) {
      src = value
      // 模拟模板 <video autoplay> 的行为
      if (value)
        queueMicrotask(() => video.play())
    },
  })
  video.play = async () => {
    video.paused = false
    video.emit('play')
    video.emit('playing')
  }
  video.pause = () => {
    video.paused = true
    video.emit('pause')
  }
  return video
}

/**
 * 安装浏览器全局 stub，返回每次测试可重置换的状态句柄。
 */
export function installBrowserStubs() {
  const state = {
    createdUrls: [],
    revokedUrls: [],
    mediaSources: [],
    audioContexts: [],
    localStorage: makeLocalStorage(),
    mediaSourceSupported: () => true,
  }

  globalThis.window = {
    matchMedia: () => ({
      matches: false,
      media: '(prefers-color-scheme: dark)',
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.document = {
    documentElement: { classList: { toggle() {}, add() {}, remove() {} } },
    createElement: () => ({ click() {}, remove() {}, style: {} }),
    body: { appendChild() {} },
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: state.localStorage,
    configurable: true,
    writable: true,
  })

  globalThis.MediaSource = MockMediaSource
  globalThis.AudioContext = MockAudioContext
  if (!globalThis.__USM_TEST__) {
    globalThis.__USM_TEST__ = {
      wasm: null,
      io: null,
      importMetaEnv: { VITE_API_BASE: 'http://usm.test' },
      mediaSourceSupported: () => true,
      activeFetch: null,
      urls: state,
    }
  }
  globalThis.fetch = (input, init) => {
    if (!globalThis.__USM_TEST__.activeFetch)
      throw new Error('测试未设置 activeFetch')
    return globalThis.__USM_TEST__.activeFetch(input, init)
  }
  globalThis.URL.createObjectURL = (obj) => {
    const url = `blob:usm-test-${state.createdUrls.length + 1}`
    state.createdUrls.push({ url, obj })
    if (obj instanceof MockMediaSource) {
      state.mediaSources.push(obj)
      queueMicrotask(() => obj._open())
    }
    return url
  }
  globalThis.URL.revokeObjectURL = (url) => {
    state.revokedUrls.push(url)
  }

  return state
}

/** 构造 `fetch` 路由 mock：handlers 为 `{ match: string|RegExp|(url)=>boolean, handle: (url, init) => Response|Promise<Response> }[]` */
export function createFetchMock(handlers) {
  const calls = []
  const fetchFn = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    const parsed = new URL(url)
    const entry = { url, pathname: parsed.pathname, params: Object.fromEntries(parsed.searchParams), signal: init.signal }
    calls.push(entry)
    for (const h of handlers) {
      const matched = typeof h.match === 'string'
        ? url.includes(h.match)
        : h.match instanceof RegExp
          ? h.match.test(url)
          : h.match(url)
      if (matched)
        return await h.handle(url, init, entry)
    }
    throw new Error(`未 mock 的 fetch 请求: ${url}`)
  }
  fetchFn.calls = calls
  return fetchFn
}

export function bytesResponse(bytes, status = 200) {
  return new Response(bytes, { status, headers: { 'Content-Length': String(bytes.byteLength) } })
}

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
}
