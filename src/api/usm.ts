import type { FileRecord } from '@/types'
import { useQuery } from '@tanstack/vue-query'
import { API_BASE } from '@/constants/core'

export function useUsmHistory(gameId: ComputedRef<string>) {
  return useQuery({
    queryKey: computed(() => ['usm-history', gameId.value]),
    queryFn: async ({ queryKey, signal }) => {
      const res = await fetch(`${API_BASE}/usm/${queryKey[1]}_history.json`, { signal })
      if (!res.ok)
        throw new Error(`Failed to fetch history: ${res.status}`)
      return res.json() as Promise<Record<string, FileRecord>>
    },
    staleTime: 5 * 60 * 1000,
  })
}
