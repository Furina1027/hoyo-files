import type { ChunkManifest, GameFileRecord, VersionData } from '@/types'
import { useQuery } from '@tanstack/vue-query'
import { API_BASE } from '@/constants/core'
import { lookupFileList, storeFileList } from './gameData'

export { invalidateGameData, useGameDataRevision } from './gameData'

export interface ChunkInfoResponse {
  build_id: string
  tag: string
  manifests: ChunkManifest[]
}

export function useGameVersions(gameId: ComputedRef<string>) {
  return useQuery({
    queryKey: computed(() => ['game-versions', gameId.value]),
    queryFn: async ({ queryKey, signal }) => {
      const res = await fetch(`${API_BASE}/${queryKey[1]}_versions.json`, { signal })
      if (!res.ok)
        throw new Error(`Failed to fetch versions: ${res.status}`)
      return res.json() as Promise<Record<string, VersionData>>
    },
    staleTime: 5 * 60 * 1000,
  })
}

export function useChunkInfo(gameId: ComputedRef<string>, version: ComputedRef<string | null>) {
  return useQuery({
    queryKey: computed(() => ['chunk-info', gameId.value, version.value]),
    queryFn: ({ queryKey, signal }) => fetchChunkInfo(queryKey[1]!, queryKey[2]!, signal),
    enabled: computed(() => !!version.value),
    staleTime: 5 * 60 * 1000,
  })
}

export async function fetchChunkInfo(gameId: string, version: string, signal?: AbortSignal): Promise<ChunkInfoResponse> {
  const res = await fetch(`${API_BASE}/chunk/${gameId}_${version}.json`, { signal })
  if (!res.ok)
    throw new Error(`Failed to fetch chunk info: ${res.status}`)
  const json = await res.json() as { retcode: number, data: ChunkInfoResponse }
  if (!json.data || json.data.tag !== version || !Array.isArray(json.data.manifests))
    throw new Error(`Chunk 构建快照与请求版本 ${version} 不匹配`)
  return json.data
}

export async function fetchFileList(gameId: string, version: string, filename: string, signal?: AbortSignal): Promise<GameFileRecord[]> {
  const key = `${gameId}:${version}:${filename}`
  const cached = lookupFileList(key)
  if (cached)
    return cached
  const res = await fetch(`${API_BASE}/${gameId}/${version}/${filename}`, { signal })
  if (!res.ok)
    throw new Error(`Failed to fetch file list: ${res.status}`)
  const text = await res.text()
  const list = text
    .split('\n')
    .filter(line => line.trim())
    .map(line => JSON.parse(line) as GameFileRecord)
  storeFileList(key, list)
  return list
}
