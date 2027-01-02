import type { GameFileRecord } from '@/types'

export interface MergeDiffFilesOptions {
  version: string
  otherVersion: string | null
  activeLangs: Iterable<string>
  hasAudioList: (version: string, lang: string) => boolean
}

/**
 * 合并主文件清单与激活语言的语音包清单 (版本对比用)。
 * 两个版本都加载了该语言才合并: 只有一侧有数据时, 语音包文件会被误判成
 * 新增/删除 (对比的其实是同一批文件在两个版本里的差异)。
 */
export function mergeDiffFiles(
  mainFiles: GameFileRecord[],
  audioLists: Record<string, GameFileRecord[]>,
  options: MergeDiffFilesOptions,
): GameFileRecord[] {
  const { version, otherVersion, activeLangs, hasAudioList } = options
  const merged = [...mainFiles]
  for (const lang of activeLangs) {
    if (!hasAudioList(version, lang) || !otherVersion || !hasAudioList(otherVersion, lang))
      continue
    const list = audioLists[lang]
    if (list)
      merged.push(...list)
  }
  return merged
}
