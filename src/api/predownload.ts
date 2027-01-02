import type { PredownloadDiffEntry, PredownloadTagDiff } from '@/types'
import { keepPreviousData, useQuery } from '@tanstack/vue-query'
import { API_BASE } from '@/constants/core'

export interface PredownloadSummary {
  game: string
  current_version: string
  predownload_version: string
  build_id: string
  generated_at: string
  tags: string[]
  stats: Record<string, PredownloadTagDiff['stats']>
}

export interface PredownloadDirData {
  /** 客户端附加: 本份结果所属目录 (keepPreviousData 期间区分展示中的数据属于哪个目录) */
  dir?: string
  dirs: { name: string, added: number, modified: number, deleted: number, size: number, download_size?: number }[]
  files: (PredownloadDiffEntry & { type: 'added' | 'modified' | 'deleted' })[]
  truncated?: boolean
  total?: number
  offset?: number
  limit?: number
}

const FETCH_TIMEOUT = 30_000

/** IAB 沙箱的 fetch 在响应体较大时(实测 >~200KB)会挂起; 这里只请求小响应, 无需 XHR */
async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT)]) })
  if (res.status === 404)
    return null
  if (!res.ok)
    throw new Error(`HTTP ${res.status}`)
  return await res.json()
}

export function usePredownloadSummary(gameId: ComputedRef<string>) {
  return useQuery({
    queryKey: computed(() => ['predownload-summary', gameId.value]),
    queryFn: ({ queryKey, signal }) => fetchJson(`${API_BASE}/api/predownload-summary/${queryKey[1]}`, signal) as Promise<PredownloadSummary | null>,
    staleTime: 60 * 1000,
    // 默认重试 3 次 (2/4/8s) 失败要等 ~16s 才出错误态
    retry: 1,
  })
}

export function usePredownloadDir(gameId: ComputedRef<string>, tag: Ref<string | null>, dir: Ref<string[]>, query: Ref<string>, kind: Ref<string | null>, offset: Ref<number>) {
  return useQuery({
    queryKey: computed(() => ['predownload-dir', gameId.value, tag.value, dir.value.join('/'), query.value, kind.value, offset.value] as const),
    enabled: computed(() => !!tag.value),
    queryFn: async ({ queryKey, signal }) => {
      const [, game, baseTag, directory, search, changeKind, start] = queryKey
      const params = new URLSearchParams()
      if (baseTag)
        params.set('tag', baseTag)
      if (directory)
        params.set('dir', directory)
      if (search.trim())
        params.set('q', search.trim())
      if (changeKind)
        params.set('kind', changeKind)
      params.set('offset', String(start))
      const data = await fetchJson(`${API_BASE}/api/predownload/${game}?${params}`, signal) as PredownloadDirData | null
      return data ? { ...data, dir: directory } : data
    },
    // 切目录时保留旧列表并显示加载态, 不再整块闪成"加载中"
    placeholderData: keepPreviousData,
    staleTime: 60 * 1000,
    retry: 1,
  })
}
