import type { QueryClient } from '@tanstack/vue-query'
import type { ComputedRef } from 'vue'
import { computed, reactive } from 'vue'

const revisions = reactive(new Map<string, number>())

export function useGameDataRevision(gameId: ComputedRef<string>) {
  return computed(() => revisions.get(gameId.value) ?? 0)
}

export async function invalidateGameData(client: QueryClient, game: string) {
  const keys = ['game-versions', 'chunk-info', 'usm-history', 'predownload-summary', 'predownload-dir']
  await Promise.all(keys.map(key => client.invalidateQueries({ queryKey: [key, game] })))
  revisions.set(game, (revisions.get(game) ?? 0) + 1)
}
