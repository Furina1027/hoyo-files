import type { QueryClient } from '@tanstack/vue-query'
import type { ComputedRef } from 'vue'
import type { GameFileRecord } from '@/types'
import { computed, reactive } from 'vue'

const revisions = reactive(new Map<string, number>())

export function useGameDataRevision(gameId: ComputedRef<string>) {
  return computed(() => revisions.get(gameId.value) ?? 0)
}

// 文件清单的进程内 LRU: 单份清单上千行 JSON.parse, 来回切版本/对比两个版本
// 都会重复拉取。只缓存成功结果; 命中时返回同一数组引用 —— 上游的合并/排序
// 依赖这份引用稳定性 (见 Files.vue mergedFiles 的注释)。
// 缓存放在本模块而非 files.ts: invalidateGameData 是唯一的失效点; 且
// node --test 会直接加载本文件, 本模块必须保持零本地依赖 (不 import 其它 src 文件)。
const FILE_LIST_CACHE_LIMIT = 12
const fileListCache = new Map<string, GameFileRecord[]>()

/** 服务端改写数据 (invalidateGameData) 后, 对应游戏的清单缓存全部作废 */
export function clearFileListCache(gameId?: string) {
  if (gameId === undefined) {
    fileListCache.clear()
    return
  }
  for (const key of fileListCache.keys()) {
    if (key.startsWith(`${gameId}:`))
      fileListCache.delete(key)
  }
}

/** 命中返回缓存数组并把该 key 提为最近使用, 未命中返回 null */
export function lookupFileList(key: string): GameFileRecord[] | null {
  const cached = fileListCache.get(key)
  if (!cached)
    return null
  // 删了重插, 让 Map 的插入序反映最近使用, 淘汰时才真的是"最久未用"
  fileListCache.delete(key)
  fileListCache.set(key, cached)
  return cached
}

export function storeFileList(key: string, list: GameFileRecord[]) {
  fileListCache.set(key, list)
  if (fileListCache.size > FILE_LIST_CACHE_LIMIT) {
    const oldest = fileListCache.keys().next().value
    if (oldest !== undefined)
      fileListCache.delete(oldest)
  }
}

export async function invalidateGameData(client: QueryClient, game: string) {
  const keys = ['game-versions', 'chunk-info', 'usm-history', 'predownload-summary', 'predownload-dir']
  await Promise.all(keys.map(key => client.invalidateQueries({ queryKey: [key, game] })))
  // 服务端已改写清单数据: 进程内文件清单缓存作废, 否则刷新后还会拿到旧清单
  clearFileListCache(game)
  revisions.set(game, (revisions.get(game) ?? 0) + 1)
}
