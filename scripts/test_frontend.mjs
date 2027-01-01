import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearFileListCache, lookupFileList, storeFileList } from '../src/api/gameData.ts'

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
