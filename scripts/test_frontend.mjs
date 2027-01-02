import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { effectScope, ref } from 'vue'
import { clearFileListCache, lookupFileList, storeFileList } from '../src/api/gameData.ts'
import { useDebouncedRef } from '../src/composables/useDebouncedRef.ts'
import { useLatestRequest } from '../src/composables/useLatestRequest.ts'
import { buildDirectoryIndex } from '../src/utils/directoryIndex.ts'
import { mergeDiffFiles } from '../src/utils/fileMerge.ts'
import { compareSemver, sortVersions } from '../src/utils/semver.ts'
import { findFirstChunkOnlyVersion, hasPackageData } from '../src/utils/versionFeatures.ts'
import { virtualRange } from '../src/utils/virtualRange.ts'

// gameData.ts 是零本地依赖模块, Node 可直接 import (勿给它加 src 内 import, 见 HANDOFF §5.4)

test('file list LRU: same-reference hits, recency-based eviction and per-game invalidation', () => {
  clearFileListCache()

  const hit = [{ remoteName: 'hit' }]
  storeFileList('g1:1.0.0:pkg_version', hit)
  // 命中返回同一数组引用 (上游排序/合并依赖引用稳定性), 缺失返回 null
  assert.equal(lookupFileList('g1:1.0.0:pkg_version'), hit)
  assert.equal(lookupFileList('g1:9.9.9:pkg_version'), null)

  // 塞到容量边缘 (上限 12): 11 条 g2 + 已有的 g1 = 12 条
  for (let i = 0; i < 11; i++)
    storeFileList(`g2:v${i}:pkg_version`, [{ n: i }])
  // lookup 即触碰: g1 从最旧提为最新, 超限淘汰时才不会误删
  assert.equal(lookupFileList('g1:1.0.0:pkg_version'), hit)

  // 超限: 淘汰插入序最旧的 g2:v0, 触碰过的 g1 保留且引用不变
  storeFileList('g2:v11:pkg_version', [{ n: 11 }])
  assert.equal(lookupFileList('g2:v0:pkg_version'), null)
  assert.ok(lookupFileList('g2:v1:pkg_version'))
  assert.equal(lookupFileList('g1:1.0.0:pkg_version'), hit)

  // 按游戏失效: 只清 g2 前缀, 别的游戏的缓存保留
  clearFileListCache('g2')
  assert.equal(lookupFileList('g2:v1:pkg_version'), null)
  assert.equal(lookupFileList('g1:1.0.0:pkg_version'), hit)

  // 全清
  clearFileListCache()
  assert.equal(lookupFileList('g1:1.0.0:pkg_version'), null)
})

test('semver: numeric comparison and sorting', () => {
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0)
  assert.equal(compareSemver('1.2', '1.2.0'), 0)
  assert.ok(compareSemver('1.10.0', '1.9.9') > 0)
  assert.ok(compareSemver('0.9.0', '1.0.0') < 0)
  assert.deepEqual(
    sortVersions(['1.10.0', '1.2.0', '1.10.1', '2.0.0', '1.2']),
    ['1.2.0', '1.2', '1.10.0', '1.10.1', '2.0.0'],
  )
})

test('virtualRange: fixed row height window and boundary clamping', () => {
  assert.deepEqual(
    virtualRange(1000, 4000, 400, 40, 2),
    { start: 98, end: 112, before: 3920, after: 35520 },
  )
  // 滚动到末尾: 以 totalHeight - height 为上限
  assert.deepEqual(virtualRange(10, 99999, 200, 40, 0), { start: 5, end: 10, before: 200, after: 0 })
  assert.deepEqual(virtualRange(0, 100, 300, 40, 8), { start: 0, end: 0, before: 0, after: 0 })
})

test('useLatestRequest: only the last request wins and the previous one is aborted', async () => {
  const latest = useLatestRequest()
  let stopped = false
  const first = latest.run(async (signal) => {
    signal.addEventListener('abort', () => { stopped = true })
    await delay(60)
    return 'first'
  })
  await delay(5)
  const second = latest.run(async () => {
    await delay(10)
    return 'second'
  })
  assert.equal(await second, 'second')
  assert.equal(await first, undefined)
  assert.equal(stopped, true)

  const stale = latest.begin()
  assert.equal(latest.isCurrent(stale), true)
  latest.begin()
  assert.equal(latest.isCurrent(stale), false)
})

test('useDebouncedRef: debounces typing and cancels pending timer on scope dispose', async () => {
  const scope = effectScope()
  let source
  let debounced
  scope.run(() => {
    source = ref('a')
    debounced = useDebouncedRef(source, 30)
  })
  assert.equal(debounced.value, 'a')
  source.value = 'ab'
  await delay(10)
  source.value = 'abc'
  assert.equal(debounced.value, 'a')
  await delay(60)
  assert.equal(debounced.value, 'abc')

  source.value = 'late'
  scope.stop()
  await delay(60)
  assert.equal(debounced.value, 'abc')
})

test('mergeDiffFiles: merges audio only when both versions have the language loaded', () => {
  const main = [{ remoteName: 'a' }]
  const audio = {
    'zh-cn': [{ remoteName: 'voice/a' }],
    'en-us': [{ remoteName: 'voice/b' }],
  }
  const make = (version, otherVersion, activeLangs, loaded) => mergeDiffFiles(main, audio, {
    version,
    otherVersion,
    activeLangs,
    hasAudioList: (ver, lang) => loaded.includes(`${ver}:${lang}`),
  })

  assert.deepEqual(
    make('1.0', '2.0', ['zh-cn'], ['1.0:zh-cn', '2.0:zh-cn']).map(f => f.remoteName),
    ['a', 'voice/a'],
  )
  // 只有一侧加载了 en-us → 不合并, 否则语音包文件会被误判为新增/删除
  assert.deepEqual(
    make('1.0', '2.0', ['zh-cn', 'en-us'], ['1.0:zh-cn', '2.0:zh-cn', '1.0:en-us']).map(f => f.remoteName),
    ['a', 'voice/a'],
  )
  // 没有对比的另一侧版本 → 不合并
  assert.deepEqual(
    make('1.0', null, ['zh-cn'], ['1.0:zh-cn']).map(f => f.remoteName),
    ['a'],
  )
  // 不修改传入的主列表
  assert.equal(main.length, 1)
})

test('buildDirectoryIndex: ancestor folder stats, totals and sizeDelta', () => {
  const files = [
    { remoteName: 'dir/a.bin', changeType: 'changed', sourceA: { fileSize: 100 }, sourceB: { fileSize: 150 } },
    { remoteName: 'dir/sub/b.bin', changeType: 'added', sourceA: null, sourceB: { fileSize: 50 } },
    { remoteName: 'dir/c.bin', changeType: 'deleted', sourceA: { fileSize: 20 }, sourceB: null },
    { remoteName: 'root.txt', changeType: 'unchanged', sourceA: { fileSize: 10 }, sourceB: { fileSize: 10 } },
  ]
  const index = buildDirectoryIndex(files)

  const root = index.get('')
  assert.deepEqual([...root.folders], ['dir'])
  assert.deepEqual(root.files.map(f => f.remoteName), ['root.txt'])

  const dir = index.get('dir')
  assert.deepEqual([...dir.folders], ['sub'])
  assert.deepEqual(dir.files.map(f => f.remoteName), ['dir/a.bin', 'dir/c.bin'])
  assert.equal(dir.totalSize, 120)
  assert.deepEqual(dir.diffStats, { added: 1, changed: 1, deleted: 1, sizeDelta: 80 })

  const sub = index.get('dir/sub')
  assert.equal(sub.totalSize, 0)
  assert.deepEqual(sub.diffStats, { added: 1, changed: 0, deleted: 0, sizeDelta: 50 })
})

test('findFirstChunkOnlyVersion: derives the first version without packages from data', () => {
  const withPkg = (hasPkg) => hasPkg
    ? { game: { full: { name: 'a', url: '', size: 1, checksum: '' } }, voice: {}, update: {}, decompressed_path: null, chunk: null }
    : { game: {}, voice: {}, update: {}, decompressed_path: null, chunk: null }

  assert.equal(hasPackageData(withPkg(true)), true)
  assert.equal(hasPackageData(withPkg(false)), false)
  assert.equal(
    findFirstChunkOnlyVersion({ '1.0': withPkg(true), '2.0': withPkg(false), '3.0': withPkg(false) }, ['1.0', '2.0', '3.0']),
    '2.0',
  )
  // 最新版本仍有压缩包 → 不提示停止使用压缩包
  assert.equal(findFirstChunkOnlyVersion({ '1.0': withPkg(true), '2.0': withPkg(true) }, ['1.0', '2.0']), null)
  // 从未分发过压缩包 → 不提示
  assert.equal(findFirstChunkOnlyVersion({ '1.0': withPkg(false) }, ['1.0']), null)
  assert.equal(findFirstChunkOnlyVersion(null, []), null)
})
