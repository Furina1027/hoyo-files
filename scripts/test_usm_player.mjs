/**
 * USM 播放器（useUsmPlayer 及其内部 composable）单元 / 契约测试
 *
 * 直接加载真实业务代码运行，不启动浏览器、不依赖本机游戏目录：
 * - 三条视频通路：H.264/MPEG-1 MP4、服务端 VP9 WebM、wasm 流式 VP9
 * - 回退：usm-detect 失败回退 chunk 首块探测；服务端 VP9 失败回退 wasm；代理流前失败回退 chunk 流式
 * - 密钥形态：非零 mask 字符串、{ mask } 含零值掩码、{ aes, audio }、{ aes } 无 audio、全零明文 key
 * - 音频状态收敛：无 @SFA 不卡在「加载音频中.../四音轨加载中...」（回归测试）
 * - 生命周期：错误重试、中途 cleanupPlayback 释放 dec/URL/abort、MediaSource 不支持、多实例隔离
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  concatBytes,
  encryptAdx,
  makeAdx,
  makeUsmChunk,
  makeUsmWithAudio,
  makeWav,
} from './testing/usmFixtures.mjs'
import {
  bytesResponse,
  createFetchMock,
  installBrowserStubs,
  installModuleHooks,
  jsonResponse,
  makeVideoStub,
} from './testing/usmPlayerEnv.mjs'

installModuleHooks()
installBrowserStubs()

const { createPinia, setActivePinia } = await import('pinia')
const { effectScope } = await import('vue')
const { useUsmPlayer } = await import('../src/composables/player/useUsmPlayer.ts')
const { parseUsmChunks } = await import('../src/utils/usm_demux.ts')
const { extractAdxFromChunks } = await import('../src/utils/adx_decoder.ts')

const API_BASE = 'http://usm.test'
const MASK_STR = '1122334455667788'
const PLAIN_KEY = '0000000000000000'
const AES_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const AUDIO_KEY = '0102030405060708'

function defaultWasm() {
  const decoders = []
  return {
    decoders,
    decodeHcaCalls: [],
    createDecoder(keyHex) {
      const d = {
        keyHex,
        pushes: [],
        freed: 0,
        behavior: null,
        push(bytes) {
          d.pushes.push(bytes)
          if (d.behavior?.onPush)
            return d.behavior.onPush(bytes)
          return { init_segment: new Uint8Array([1, 2, 3]), clusters: [new Uint8Array([4, 5, 6])], audio_pcm_chunks: [] }
        },
        finish() {
          return d.behavior?.onFinish?.() ?? { clusters: [new Uint8Array([7, 8, 9])], audio_pcm_chunks: [] }
        },
        free() {
          d.freed++
        },
      }
      decoders.push(d)
      return d
    },
    decodeHca(bytes, keyHex) {
      const wasm = this
      wasm.decodeHcaCalls.push({ length: bytes.length, keyHex })
      if (this.hcaShouldFail)
        return new Uint8Array(0)
      return makeWav({ channels: 2, sampleRate: 48000, samplesPerChannel: 64 })
    },
    hcaShouldFail: false,
  }
}

function defaultIo() {
  return {
    parseManifestCalls: [],
    downloadChunksCalls: [],
    manifestsByCall: [],
    async parseManifest(url, cacheKey) {
      this.parseManifestCalls.push({ url, cacheKey })
      return this.manifestsByCall.shift() ?? { files: [] }
    },
    async downloadChunks(chunks, prefix, signal, cb) {
      this.downloadChunksCalls.push({ chunks: chunks.length, prefix })
      for (let i = 0; i < chunks.length; i++) {
        if (signal?.aborted)
          return
        await cb(this.chunkBytes ?? new Uint8Array(64), i, chunks.length)
      }
    },
    chunkBytes: null,
  }
}

function makeProps(overrides = {}) {
  return {
    filename: 'test.usm',
    keyEntry: MASK_STR,
    directDownloadUrl: 'https://autopatchcn.yuanshen.com/test.usm',
    bestChunkVersion: null,
    gameId: 'hk4e',
    filePath: 'VideoAssets/StandaloneWindows64/test.usm',
    contentVersion: '5.0.0',
    expectedMd5: null,
    expectedSize: null,
    ...overrides,
  }
}

/**
 * 组装一次独立的播放器运行环境。
 * handlers 为 fetch 路由（按顺序匹配）。
 */
async function setupPlayer(t, { props: propOverrides, handlers = [], setupExtra } = {}) {
  setActivePinia(createPinia())
  const wasm = defaultWasm()
  const io = defaultIo()
  const fetchMock = createFetchMock(handlers)
  globalThis.__USM_TEST__.wasm = wasm
  globalThis.__USM_TEST__.io = io
  globalThis.__USM_TEST__.importMetaEnv = { VITE_API_BASE: API_BASE }
  globalThis.__USM_TEST__.mediaSourceSupported = () => true
  globalThis.__USM_TEST__.activeFetch = fetchMock

  const scope = effectScope()
  const video = makeVideoStub()
  const videoRef = { value: video }
  const props = makeProps(propOverrides)
  const player = scope.run(() => useUsmPlayer(props, videoRef))

  t.after(() => {
    try {
      player.cleanupPlayback()
    }
    catch {}
    scope.stop()
  })

  if (setupExtra)
    setupExtra({ wasm, io, video, fetchMock })
  return { player, video, wasm, io, fetchMock, props }
}

async function waitFor(cond, timeoutMs = 3000, label = '条件') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond())
      return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`等待超时: ${label}`)
}

function netPaths(fetchMock) {
  return fetchMock.calls.map(c => new URL(c.url).pathname)
}

test('VP9 服务端路径：usm-webm 出画面 + usm-proxy 拉 4 通道加密 ADX 音频', async (t) => {
  const audioUsm = makeUsmWithAudio({ channels: [0, 1, 2, 3], adxKeyHex: MASK_STR })
  const { player, video, fetchMock } = await setupPlayer(t, {
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => bytesResponse(new Uint8Array([1, 2, 3, 4])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(audioUsm) },
    ],
  })

  await player.startStreaming()

  assert.equal(player.phase.value, 'playing')
  assert.equal(player.progressLabel.value, '加载完成')
  assert.equal(player.progress.value, 100)
  assert.match(video.src, /^blob:usm-test-/)
  assert.deepEqual([...player.audioChannelList.value].sort(), [0, 1, 2, 3])
  assert.match(player.audioStatusText.value, /^音频通道 \d+/)
  assert.doesNotMatch(player.audioStatusText.value, /加载中/)

  const paths = netPaths(fetchMock)
  assert.deepEqual(paths, ['/api/usm-detect', '/api/usm-webm', '/api/usm-proxy'])
  assert.equal(fetchMock.calls[1].params.audio, '0')
})

test('VP9 服务端无音轨文件：状态收敛为「未找到可用音轨」而非卡在加载中', async (t) => {
  const noAudio = makeUsmWithAudio({ channels: [], videoMagic: 'vp9' })
  const { player, fetchMock } = await setupPlayer(t, {
    props: { gameId: 'nap', keyEntry: { aes: AES_KEY } },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => bytesResponse(new Uint8Array([1, 2, 3])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(noAudio) },
    ],
  })

  await player.startStreaming()
  assert.equal(player.phase.value, 'playing')
  assert.deepEqual(player.audioChannelList.value, [])
  assert.equal(player.audioStatusText.value, '未找到可用音轨')
  assert.deepEqual(netPaths(fetchMock), ['/api/usm-detect', '/api/usm-webm', '/api/usm-proxy'])
})

test('回归：hkrpg H.264 无 @SFA 音轨时状态不卡在「加载音频中...」（本次修复）', async (t) => {
  const noSfa = makeUsmWithAudio({ channels: [], videoMagic: 'h264' })
  assert.equal(parseUsmChunks(noSfa).filter(c => c.type === '@SFA').length, 0)

  const { player, fetchMock } = await setupPlayer(t, {
    props: { gameId: 'hkrpg', keyEntry: MASK_STR },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'h264' }) },
      { match: '/api/usm-mp4', handle: () => bytesResponse(new Uint8Array([0, 0, 0, 24])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(noSfa) },
    ],
  })

  await player.startStreaming()
  assert.equal(player.phase.value, 'playing')
  assert.equal(player.audioChannelList.value.length, 0)
  assert.equal(player.audioStatusText.value, '未找到可用音轨')
  assert.deepEqual(netPaths(fetchMock), ['/api/usm-detect', '/api/usm-mp4', '/api/usm-proxy'])
})

test('hkrpg H.264 明文 4 通道 ADX：全部加载且自动选择默认语言通道', async (t) => {
  const plainAdx = makeUsmWithAudio({ channels: [0, 1, 2, 3] })
  const { player } = await setupPlayer(t, {
    props: { gameId: 'hkrpg', keyEntry: PLAIN_KEY },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'h264' }) },
      { match: '/api/usm-mp4', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(plainAdx) },
    ],
  })

  await player.startStreaming()
  assert.deepEqual([...player.audioChannelList.value].sort(), [0, 1, 2, 3])
  assert.match(player.audioStatusText.value, /^音频通道 /)
  assert.equal(player.currentChannel.value, 0) // 默认 zh-cn → index 0
})

test('hkrpg H.264 非零 mask 字符串 ADX 解密正确（音频掩码透传）', async (t) => {
  const encrypted = makeUsmWithAudio({ channels: [0, 2], adxKeyHex: MASK_STR })
  const { player } = await setupPlayer(t, {
    props: { gameId: 'hkrpg', keyEntry: MASK_STR },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'h264' }) },
      { match: '/api/usm-mp4', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(encrypted) },
    ],
  })

  await player.startStreaming()
  assert.deepEqual([...player.audioChannelList.value].sort(), [0, 2])
  assert.notEqual(player.audioStatusText.value, '音频加载失败')
  assert.doesNotMatch(player.audioStatusText.value, /加载中/)
})

test('hkrpg H.264 音频代理请求失败：进入「音频加载失败」而不影响视频播放', async (t) => {
  const { player } = await setupPlayer(t, {
    props: { gameId: 'hkrpg' },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'h264' }) },
      { match: '/api/usm-mp4', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => new Response('proxy down', { status: 502 }) },
    ],
  })

  await player.startStreaming()
  assert.equal(player.phase.value, 'playing')
  assert.equal(player.audioStatusText.value, '音频加载失败')
})

test('音频掩码字节级语义：零值 {mask} 对象按掩码解、{aes} 不误用 aes 作掩码、明文不加密', async () => {
  // 让加密区覆盖 ADX 帧数据 (0x140 之后)
  const base = new Uint8Array(0x200)
  base.set(makeAdx({ channels: 1 }), 0)
  const keyHex = '0102030405060708'
  const encBytes = encryptAdx(base, keyHex)
  const makeChunks = body => parseUsmChunks(makeUsmChunk('@SFA', body, { chno: 0 }))

  // 非零 mask 加密后，同 key 解回原文；全零字符串不解密（结果保持密文）
  const decWithMask = await extractAdxFromChunks(makeChunks(encBytes), 0, keyHex, true, false)
  assert.deepEqual(decWithMask, base)
  const noDecrypt = await extractAdxFromChunks(makeChunks(encBytes), 0, PLAIN_KEY, true, false)
  assert.deepEqual(noDecrypt, encBytes)
  assert.notDeepEqual(noDecrypt, base)

  // 零值 { mask: '0000000000000000' } 对象：key=0 但仍需按 maskZero 解密
  const zeroKeyEnc = encryptAdx(base, PLAIN_KEY)
  const zeroMaskOn = await extractAdxFromChunks(makeChunks(zeroKeyEnc), 0, PLAIN_KEY, true, true)
  assert.deepEqual(zeroMaskOn, base)
  const zeroMaskOff = await extractAdxFromChunks(makeChunks(zeroKeyEnc), 0, PLAIN_KEY, true, false)
  assert.deepEqual(zeroMaskOff, zeroKeyEnc)
})

test('hyg 零值 {mask} 对象走 VP9 服务端音频路径时正确解出零掩码 ADX', async (t) => {
  const base = new Uint8Array(0x200)
  base.set(makeAdx({ channels: 2 }), 0)
  const enc = encryptAdx(base, PLAIN_KEY)
  const usm = concatBytes([
    makeUsmChunk('@SFA', enc, { chno: 0 }),
    makeUsmChunk('@SFA', enc, { chno: 1 }),
  ])
  const { player } = await setupPlayer(t, {
    props: { gameId: 'hyg', keyEntry: { mask: PLAIN_KEY } },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(usm) },
    ],
  })

  await player.startStreaming()
  // 若零掩码未被解开，decodeAdx 读到的 header 仍是明文但帧数据乱，不会报错；
  // 因此用 extractAdxFromChunks 精确断言 + 这里验证通道加载成功且文案收敛
  assert.deepEqual([...player.audioChannelList.value].sort(), [0, 1])
  assert.doesNotMatch(player.audioStatusText.value, /加载中/)
})

test('{aes, audio} 条目：HCA 音轨使用 audio keycode 而非 aes 或掩码', async (t) => {
  const hcaUsm = makeUsmWithAudio({ channels: [0, 1], audioCodec: 'hca' })
  const { player, wasm } = await setupPlayer(t, {
    props: { keyEntry: { aes: AES_KEY, audio: AUDIO_KEY } },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(hcaUsm) },
    ],
  })

  await player.startStreaming()
  assert.deepEqual([...player.audioChannelList.value].sort(), [0, 1])
  assert.ok(wasm.decodeHcaCalls.length >= 2)
  for (const c of wasm.decodeHcaCalls)
    assert.equal(c.keyHex, AUDIO_KEY)
})

test('mask 字符串条目遇到 HCA 音轨时以 mask 字符串作为 HCA keycode；全零明文 key 跳过 HCA', async (t) => {
  const hcaUsm = makeUsmWithAudio({ channels: [0], audioCodec: 'hca' })
  const a = await setupPlayer(t, {
    props: { keyEntry: MASK_STR },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(hcaUsm) },
    ],
  })
  await a.player.startStreaming()
  assert.ok(a.wasm.decodeHcaCalls.length > 0)
  assert.equal(a.wasm.decodeHcaCalls[0].keyHex, MASK_STR)

  // 全零明文 key：不拿全零当 HCA keycode，也不乱调 decodeHca
  a.wasm.decodeHcaCalls.length = 0
  const b = await setupPlayer(t, {
    props: { keyEntry: PLAIN_KEY },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(hcaUsm) },
    ],
  })
  await b.player.startStreaming()
  assert.equal(b.wasm.decodeHcaCalls.length, 0)
  assert.deepEqual(b.player.audioChannelList.value, [])
  assert.equal(b.player.audioStatusText.value, '未找到可用音轨')
})

test('{aes} 条目（无 audio）：音频不走 XOR 掩码，HCA 无 keycode 时安全跳过', async (t) => {
  // 混合：chno0 是未加密 ADX（用 aes hex 当 XOR key 会解出乱码甚至失败，但 header 在 0x140 前不变；
  // 用 extractAdxFromChunks 精确验证 keyHex 传 0 之外，这里验证 HCA chno1 因缺 audioKey 被跳过）
  const plainAdx = makeAdx({ channels: 2 })
  const padded = new Uint8Array(0x200)
  padded.set(plainAdx, 0)
  const hca = new Uint8Array(0x200)
  hca[0] = 0xC8
  hca[1] = 0xC3
  const usm = concatBytes([
    makeUsmChunk('@SFA', padded, { chno: 0 }),
    makeUsmChunk('@SFA', hca, { chno: 1 }),
  ])

  const { player, wasm } = await setupPlayer(t, {
    props: { keyEntry: { aes: AES_KEY } },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(usm) },
    ],
  })
  await player.startStreaming()
  assert.deepEqual(player.audioChannelList.value, [0])
  assert.equal(wasm.decodeHcaCalls.length, 0) // 缺少 audioKey，抛错被该通道 catch 跳过
})

test('MPEG-1（含 hyg）走 usm-mp4，非 hkrpg 不发起后台音频请求', async (t) => {
  const { player, video, fetchMock } = await setupPlayer(t, {
    props: { gameId: 'hyg', keyEntry: { mask: PLAIN_KEY } },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'mpeg1' }) },
      { match: '/api/usm-mp4', handle: () => bytesResponse(new Uint8Array([0, 0, 1, 0xB3])) },
    ],
  })

  await player.startStreaming()
  assert.equal(player.phase.value, 'playing')
  assert.equal(player.progressLabel.value, '加载完成')
  assert.match(video.src, /^blob:/)
  assert.deepEqual(netPaths(fetchMock), ['/api/usm-detect', '/api/usm-mp4'])
  assert.equal(player.audioStatusText.value, '')
})

function chunkInfoManifest({ id = 'm1', path, size = 4096, checksum = 'abcd' }) {
  return {
    matching_field: 'game',
    manifest: { id, uncompressed_size: 100 },
    manifest_download: { url_prefix: 'https://cdn.example/', url_suffix: '.zst' },
    chunk_download: { url_prefix: 'https://cdn.example/chunks/', url_suffix: '.zst' },
    _parsed: {
      files: [{ path, size, checksum, chunks: [{ offset: 0, size: 1024 }] }],
    },
  }
}

function setupChunkRoutes(filePath, { expectedMd5, expectedSize, format, chunkMagic }) {
  const m = chunkInfoManifest({ path: filePath, size: expectedSize ?? 4096, checksum: expectedMd5 ?? 'abcd' })
  const { _parsed, ...wireManifest } = m
  const payload = new Uint8Array(64)
  if (chunkMagic === 'vp9')
    payload.set([0x44, 0x4B, 0x49, 0x46], 0)
  else if (chunkMagic === 'h264')
    payload.set([0, 0, 0, 1], 0)
  else if (chunkMagic === 'mpeg1')
    payload.set([0, 0, 1, 0xB3], 0)
  const usmChunk = makeUsmChunk('@SFV', payload, { chno: 0 })

  return {
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format }) },
      { match: '/chunk/', handle: () => jsonResponse({ retcode: 0, data: { tag: '5.0.0', manifests: [wireManifest] } }) },
      { match: '/api/usm-webm', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-mp4', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(makeUsmWithAudio({ channels: [] })) },
    ],
    setupExtra: ({ io }) => {
      io.manifestsByCall.push(_parsed)
      io.chunkBytes = usmChunk
    },
  }
}

test('usm-detect 不可用时回退 chunk 首块探测：识别 VP9 / H.264 / MPEG-1 magic', async (t) => {
  const propsBase = { bestChunkVersion: '5.0.0', expectedSize: 4096, expectedMd5: 'abcd' }

  for (const [magic, expectedEndpoint, expectedFormat] of [
    ['vp9', '/api/usm-webm', 'vp9'],
    ['h264', '/api/usm-mp4', 'h264'],
    ['mpeg1', '/api/usm-mp4', 'mpeg1'],
  ]) {
    const built = setupChunkRoutes('VideoAssets/StandaloneWindows64/test.usm', { ...propsBase, format: null, chunkMagic: magic })
    const { player, fetchMock, io } = await setupPlayer(t, { props: propsBase, ...built })
    await player.startStreaming()
    assert.equal(player.phase.value, 'playing')
    assert.ok(netPaths(fetchMock).includes(expectedEndpoint), `${magic} 应走 ${expectedEndpoint}，实际 ${netPaths(fetchMock)}`)
    assert.equal(io.parseManifestCalls.length, 1)
    assert.equal(expectedFormat, magic)
  }
})

test('chunk 首块探测严格匹配 path/size/md5：md5 不符不当作本文件', async (t) => {
  const built = setupChunkRoutes('VideoAssets/StandaloneWindows64/test.usm', {
    expectedSize: 4096,
    expectedMd5: 'deadbeef',
    format: null,
    chunkMagic: 'h264',
  })
  // 传入了不匹配的 expectedMd5，manifest 里的 checksum 是 abcd → 不命中，回退流式 VP9
  const { player, fetchMock } = await setupPlayer(t, {
    props: { bestChunkVersion: '5.0.0', expectedSize: 4096, expectedMd5: '0000feed' },
    ...built,
  })
  await player.startStreaming()
  assert.ok(!netPaths(fetchMock).includes('/api/usm-mp4'), 'md5 不匹配时不应误判为 h264 走 usm-mp4')
  assert.equal(player.phase.value, 'playing') // 最终由 wasm 流式完成
})

test('服务端 VP9 失败自动回退 wasm 流式：MSE 出流、PCM 音频调度、dec.free 释放', async (t) => {
  const pcm = new Uint8Array(480 * 2 * 2) // 10ms 48kHz 2ch
  const { player, wasm } = await setupPlayer(t, {
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => new Response('转码服务不可用', { status: 503 }) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(new Uint8Array(256).fill(1)) },
    ],
    setupExtra: ({ wasm }) => {
      const origCreate = wasm.createDecoder.bind(wasm)
      wasm.createDecoder = (keyHex) => {
        const d = origCreate(keyHex)
        d.behavior = {
          onPush: () => ({
            init_segment: new Uint8Array([1]),
            clusters: [new Uint8Array([2])],
            audio_pcm_chunks: [
              { channel: 0, pcm_i16_bytes: pcm, channel_count: 2, sample_rate: 48000 },
              { channel: 1, pcm_i16_bytes: pcm, channel_count: 2, sample_rate: 48000 },
            ],
          }),
        }
        return d
      }
    },
  })

  await player.startStreaming()
  assert.equal(player.phase.value, 'playing')
  assert.equal(player.progressLabel.value, '加载完成')
  assert.equal(wasm.decoders.length, 1)
  assert.equal(wasm.decoders[0].keyHex, MASK_STR)
  assert.equal(wasm.decoders[0].pushes.length, 1)
  assert.equal(wasm.decoders[0].freed, 1, 'decoder 必须 free() 恰好一次')
  assert.deepEqual([...player.audioChannelList.value].sort(), [0, 1])
  assert.match(player.audioStatusText.value, /音频通道 0/)
})

test('wasm 流式解码中途抛错：进入 error 态且 finally 仍释放 decoder', async (t) => {
  const { player, wasm } = await setupPlayer(t, {
    props: { directDownloadUrl: null, bestChunkVersion: null },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: null }) },
      { match: '/api/usm-webm', handle: () => new Response('fail', { status: 500 }) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(new Uint8Array(64)) },
    ],
    setupExtra: ({ wasm }) => {
      const origCreate = wasm.createDecoder.bind(wasm)
      wasm.createDecoder = (keyHex) => {
        const d = origCreate(keyHex)
        d.behavior = {
          onPush: () => { throw new Error('wasm decode failed') },
        }
        return d
      }
    },
  })

  await player.startStreaming()
  assert.equal(player.phase.value, 'error')
  assert.match(player.errorMsg.value, /wasm decode failed/)
  assert.equal(wasm.decoders[0].freed, 1)
})

test('MP4 转换失败剥离前缀并进入 error 态，retryPlayback 清理旧 URL 后恢复播放', async (t) => {
  let mp4Ok = false
  const { player, fetchMock } = await setupPlayer(t, {
    props: { gameId: 'hkrpg' },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'h264' }) },
      { match: '/api/usm-mp4', handle: () => mp4Ok ? bytesResponse(new Uint8Array([1, 2])) : new Response('USM 转换失败: ffmpeg 退出码 1', { status: 500 }) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(makeUsmWithAudio({ channels: [0] })) },
    ],
  })

  await player.startStreaming()
  assert.equal(player.phase.value, 'error')
  assert.equal(player.errorMsg.value, 'ffmpeg 退出码 1')
  assert.equal(player.showHelp.value, false)

  mp4Ok = true
  await player.retryPlayback()
  await waitFor(() => player.phase.value === 'playing', 3000, '重试后进入 playing')

  assert.equal(player.errorMsg.value, '')
  assert.equal(player.progressLabel.value, '加载完成')
  assert.equal(player.audioStatusText.value.startsWith('音频通道'), true)
  const mp4Calls = fetchMock.calls.filter(c => new URL(c.url).pathname === '/api/usm-mp4')
  assert.equal(mp4Calls.length, 2)
})

test('流式播放中途 cleanupPlayback：abort 生效、URL 回收、decoder 释放且不抛错', async (t) => {
  let cancelled = false
  const stream = new ReadableStream({
    pull(controller) {
      // 每 10ms 推一小块（宏任务让步），直到取消时停止并 close
      return new Promise((resolve) => {
        setTimeout(() => {
          if (cancelled) {
            try {
              controller.close()
            }
            catch {}
          }
          else {
            try {
              controller.enqueue(new Uint8Array(64).fill(7))
            }
            catch {}
          }
          resolve()
        }, 10)
      })
    },
    cancel() {
      cancelled = true
    },
  })

  const { player, wasm } = await setupPlayer(t, {
    props: { directDownloadUrl: null, bestChunkVersion: null },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => new Response('x', { status: 500 }) },
      {
        match: '/api/usm-proxy',
        handle: (_url, init) => {
          init.signal?.addEventListener('abort', () => {
            cancelled = true
            stream.cancel().catch(() => {})
          }, { once: true })
          return new Response(stream, { status: 200, headers: { 'Content-Length': '999999' } })
        },
      },
    ],
  })

  const running = player.startStreaming()
  await waitFor(() => wasm.decoders[0]?.pushes.length >= 1, 2000, 'decoder 收到首块数据')
  player.cleanupPlayback()
  await running
  assert.equal(cancelled, true, '流应收到取消')
  assert.ok(wasm.decoders[0].pushes.length < 100, 'abort 后不应继续推流')
  assert.equal(wasm.decoders[0].freed, 1, '中途 abort 也必须释放 decoder')
  assert.ok(globalThis.__USM_TEST__.urls.revokedUrls.length >= 1, '应 revoke 已创建的 object URL')
})

test('代理流前失败且存在 bestChunkVersion：回退浏览器 chunk 流式并释放 decoder', async (t) => {
  const filePath = 'VideoAssets/StandaloneWindows64/test.usm'
  const m = chunkInfoManifest({ path: filePath })
  const { _parsed, ...wireManifest } = m
  const { player, wasm, io } = await setupPlayer(t, {
    props: { bestChunkVersion: '5.0.0' },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => new Response('x', { status: 500 }) },
      { match: '/api/usm-proxy', handle: () => new Response('Bad Gateway', { status: 502 }) },
      { match: '/chunk/', handle: () => jsonResponse({ retcode: 0, data: { tag: '5.0.0', manifests: [wireManifest] } }) },
    ],
    setupExtra: ({ io }) => {
      io.manifestsByCall.push(_parsed, _parsed)
      io.chunkBytes = new Uint8Array(128).fill(3)
    },
  })

  await player.startStreaming()
  assert.equal(player.phase.value, 'playing')
  assert.ok(io.downloadChunksCalls.length >= 1, '应触发 chunk 下载回退')
  assert.ok(wasm.decoders[0].pushes.length >= 1)
  assert.equal(wasm.decoders[0].freed, 1)
})

test('浏览器不支持 WebM VP9 MediaSource：直接报可读错误且不创建 decoder', async (t) => {
  const { player, wasm } = await setupPlayer(t, {
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'vp9' }) },
      { match: '/api/usm-webm', handle: () => new Response('x', { status: 500 }) },
    ],
    setupExtra: () => {
      globalThis.__USM_TEST__.mediaSourceSupported = () => false
    },
  })

  await player.startStreaming()
  assert.equal(player.phase.value, 'error')
  assert.match(player.errorMsg.value, /不支持 WebM VP9/)
  assert.equal(wasm.decoders.length, 0)
})

test('mediaParams 透传 game_dir、content_version、expected_md5/expected_size 与 bestChunkVersion', async (t) => {
  globalThis.localStorage.setItem('game_dir_hkrpg', 'E:/Games/Star Rail Game')
  t.after(() => globalThis.localStorage.removeItem('game_dir_hkrpg'))

  const { player, fetchMock } = await setupPlayer(t, {
    props: {
      gameId: 'hkrpg',
      directDownloadUrl: 'https://autopatchcn.bhsr.com/x.usm',
      bestChunkVersion: '4.7.0',
      contentVersion: '4.6.0',
      expectedMd5: '0123456789abcdef0123456789abcdef',
      expectedSize: 123456,
    },
    handlers: [
      { match: '/api/usm-detect', handle: () => jsonResponse({ format: 'h264' }) },
      { match: '/api/usm-mp4', handle: () => bytesResponse(new Uint8Array([1])) },
      { match: '/api/usm-proxy', handle: () => bytesResponse(makeUsmWithAudio({ channels: [] })) },
    ],
  })

  await player.startStreaming()
  assert.equal(fetchMock.calls.length, 3)
  for (const call of fetchMock.calls) {
    assert.equal(call.params.game, 'hkrpg')
    assert.equal(call.params.game_dir, 'E:/Games/Star Rail Game')
    assert.equal(call.params.url, 'https://autopatchcn.bhsr.com/x.usm')
    assert.equal(call.params.version, '4.7.0')
    assert.equal(call.params.content_version, '4.6.0')
    assert.equal(call.params.expected_md5, '0123456789abcdef0123456789abcdef')
    assert.equal(call.params.expected_size, '123456')
  }
})

test('实例隔离：两个并发 useUsmPlayer 的 phase / 通道列表 / 状态文案互不污染', async (t) => {
  const noAudio = makeUsmWithAudio({ channels: [] })
  const fourCh = makeUsmWithAudio({ channels: [0, 1, 2, 3], adxKeyHex: MASK_STR })
  const sharedFetch = createFetchMock([
    { match: u => u.includes('game=hkrpg') && u.includes('usm-detect'), handle: () => jsonResponse({ format: 'h264' }) },
    { match: u => u.includes('game=hkrpg') && u.includes('usm-mp4'), handle: () => bytesResponse(new Uint8Array([1])) },
    { match: u => u.includes('game=hkrpg') && u.includes('usm-proxy'), handle: () => bytesResponse(noAudio) },
    { match: u => u.includes('game=hk4e') && u.includes('usm-detect'), handle: () => jsonResponse({ format: 'vp9' }) },
    { match: u => u.includes('game=hk4e') && u.includes('usm-webm'), handle: () => bytesResponse(new Uint8Array([1])) },
    { match: u => u.includes('game=hk4e') && u.includes('usm-proxy'), handle: () => bytesResponse(fourCh) },
  ])

  const { player: pA } = await setupPlayer(t, {
    props: { gameId: 'hkrpg', filePath: 'a.usm' },
    handlers: [],
  })
  // setupPlayer 每次会重置 activeFetch，两者都创建后统一绑定共享路由
  const { player: pB } = await setupPlayer(t, {
    props: { gameId: 'hk4e', filePath: 'b.usm', keyEntry: MASK_STR },
    handlers: [],
  })
  globalThis.__USM_TEST__.activeFetch = sharedFetch

  await Promise.all([pA.startStreaming(), pB.startStreaming()])
  assert.equal(pA.phase.value, 'playing')
  assert.equal(pB.phase.value, 'playing')
  assert.deepEqual(pA.audioChannelList.value, [])
  assert.equal(pA.audioStatusText.value, '未找到可用音轨')
  assert.deepEqual([...pB.audioChannelList.value].sort(), [0, 1, 2, 3])
  assert.match(pB.audioStatusText.value, /^音频通道 /)
  assert.notEqual(pA.audioChannelList.value, pB.audioChannelList.value)
})
