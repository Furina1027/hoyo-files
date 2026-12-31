export async function loadScopedManifests<T>(
  cache: Map<string, T[]>,
  game: string,
  version: string,
  signal: AbortSignal,
  currentGame: () => string,
  fetchInfo: (game: string, version: string, signal: AbortSignal) => Promise<{ manifests: T[] }>,
): Promise<T[] | null> {
  if (signal.aborted || currentGame() !== game)
    return null
  const key = `${game}:${version}`
  const cached = cache.get(key)
  if (cached)
    return cached
  const result = await fetchInfo(game, version, signal)
  if (signal.aborted || currentGame() !== game)
    return null
  cache.set(key, result.manifests)
  return result.manifests
}
