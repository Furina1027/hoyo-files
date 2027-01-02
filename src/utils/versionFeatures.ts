import type { VersionData } from '@/types'

/** 该版本是否仍通过压缩包 (整包或分卷) 分发 */
export function hasPackageData(vd: VersionData | null | undefined): boolean {
  return !!(vd?.game?.full || vd?.game?.segments?.length)
}

/**
 * 从升序版本列表与版本数据推导「从哪个版本起停止使用压缩包分发」。
 * 最新版本仍有压缩包、或历史上从未分发过压缩包 (如星布谷地) 时返回 null。
 */
export function findFirstChunkOnlyVersion(
  versions: Record<string, VersionData> | null | undefined,
  sortedVersionsAsc: string[],
): string | null {
  if (!versions || sortedVersionsAsc.length === 0)
    return null
  const latest = sortedVersionsAsc[sortedVersionsAsc.length - 1]
  if (!latest || hasPackageData(versions[latest]))
    return null
  if (!sortedVersionsAsc.some(ver => hasPackageData(versions[ver])))
    return null
  for (const ver of sortedVersionsAsc) {
    if (!hasPackageData(versions[ver]))
      return ver
  }
  return null
}
