import type { UsmKeyEntry } from './usm_demux'

export type UsmKeyMap = Record<string, UsmKeyEntry>
export type UsmVersionKeyMap = Record<string, Record<string, UsmKeyEntry>>

export interface UsmKeyLibrary {
  keys?: UsmKeyMap | null
  pathKeys?: UsmKeyMap | null
  versionKeys?: UsmVersionKeyMap | null
}

function stripExtension(file: string): string {
  return file.replace(/\\/g, '/').replace(/\.usm$/i, '')
}

function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference)
      return difference
  }
  return 0
}

function validKey(key: unknown): key is UsmKeyEntry {
  if (typeof key === 'string')
    return /^[\da-f]{16}$/i.test(key)
  if (!key || typeof key !== 'object')
    return false
  if ('mask' in key)
    return typeof key.mask === 'string' && /^[\da-f]{16}$/i.test(key.mask)
  return 'aes' in key && typeof key.aes === 'string' && /^[\da-f]{32}$/i.test(key.aes)
}

/** 路径专属密钥优先；版本密钥按生效版本匹配，未知旧版本不猜测最新密钥。 */
export function selectUsmKey(library: UsmKeyLibrary, file: string, version?: string | null): UsmKeyEntry | null {
  const normalized = stripExtension(file)
  const lower = normalized.toLowerCase()
  const pathMatches = Object.entries(library.pathKeys ?? {}).filter(([key, entry]) => {
    const candidate = stripExtension(key).toLowerCase()
    return validKey(entry) && (lower === candidate || lower.endsWith(`/${candidate}`))
  })
  pathMatches.sort((a, b) => b[0].length - a[0].length)
  if (pathMatches.length)
    return pathMatches[0][1]

  const base = normalized.split('/').at(-1) ?? ''
  const versionKeys = library.versionKeys?.[base]
  if (version && versionKeys && /^\d+\.\d+\.\d+$/.test(version)) {
    const applicable = Object.keys(versionKeys)
      .filter(key => /^\d+\.\d+\.\d+$/.test(key) && compareVersions(key, version) <= 0)
      .sort(compareVersions)
      .at(-1)
    const entry = applicable ? versionKeys[applicable] : null
    return validKey(entry) ? entry : null
  }
  const entry = library.keys?.[base]
  return validKey(entry) ? entry : null
}
