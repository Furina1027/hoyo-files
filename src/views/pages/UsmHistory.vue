<script setup lang="ts">
import type { GameFileRecord, VersionEntry } from '@/types'
import type { UsmKeyEntry } from '@/utils/usm_demux'
import type { UsmKeyMap, UsmVersionKeyMap } from '@/utils/usmKey'
import { fetchChunkInfo, useGameVersions } from '@/api/files'
import { useUsmHistory } from '@/api/usm'
import VirtualRows from '@/components/VirtualRows.vue'
import { useCopy } from '@/composables/useCopy'
import { useEscape } from '@/composables/useEscape'
import { API_BASE, GameList } from '@/constants/core'
import { useDownload } from '@/store/download'
import { useSettings } from '@/store/settings'
import { formatBytes, highlightText } from '@/utils/file'
import { compareSemver, sortVersions } from '@/utils/semver'
import { selectUsmKey } from '@/utils/usmKey'

const route = useRoute()
const gameId = computed(() => route.params.gameId as string)

const usmDecodeEnabled = computed(() => {
  const game = GameList.find(g => g.id === gameId.value)
  return game?.features?.includes('usm-decode') ?? false
})

const usmKeyMap = ref<UsmKeyMap | null>(null)
// 按路径的 key 覆盖表: 绝区零有同名但内容不同的视频, keys.json 只能按文件名存一把
const usmPathKeyMap = ref<UsmKeyMap | null>(null)
const usmVersionKeyMap = ref<UsmVersionKeyMap | null>(null)

// 切游戏时旧的 in-flight 响应会后到并覆盖 usmKeyMap。拿错 key 是静默的:
// findUsmKeyForPath 会用别的游戏的 key 去解密, 结果是满屏雪花, 没有任何报错。
// 所以这里记下请求属于哪个游戏, 回来时校验。
watch(gameId, async (_, __, onCleanup) => {
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  usmKeyMap.value = null
  usmPathKeyMap.value = null
  usmVersionKeyMap.value = null
  if (!usmDecodeEnabled.value)
    return
  const gid = gameId.value
  async function load(suffix: string) {
    try {
      const response = await fetch(`${API_BASE}/usm/${gid}_${suffix}.json`, { signal: controller.signal })
      return response.ok ? await response.json() : null
    }
    catch { return null }
  }
  const [keys, paths, versions] = await Promise.all([load('keys'), load('keys_by_path'), load('keys_versions')])
  if (controller.signal.aborted || gid !== gameId.value)
    return
  usmKeyMap.value = keys
  usmPathKeyMap.value = paths?.keys ?? paths
  usmVersionKeyMap.value = versions
}, { immediate: true })

/** 取 key: 先按路径命中覆盖表, 再退回按文件名 —— 同名文件必须靠路径区分 */
function findUsmKeyForPath(filePath: string, version?: string): UsmKeyEntry | null {
  return selectUsmKey({ keys: usmKeyMap.value, pathKeys: usmPathKeyMap.value, versionKeys: usmVersionKeyMap.value }, filePath, version)
}

interface ProcessedFile {
  path: string
  filename: string
  state: 'AVAILABLE' | 'DELETED'
  addedVersion: string
  deletedVersion: string | null
  currentVersion: string | null
  latestSize: number | null
  versionCount: number
  versions: VersionEntry[]
}

type ChangeType = 'added' | 'changed' | 'deleted'

interface DisplayFile extends ProcessedFile {
  changeType?: ChangeType
  versionSize?: number | null
  previousSize?: number | null
}

const versionsQuery = useGameVersions(gameId)
const historyQuery = useUsmHistory(gameId)

const sortedVersionList = computed<string[]>(() => {
  if (!versionsQuery.data.value)
    return []
  return sortVersions(Object.keys(versionsQuery.data.value))
})

const sortedVersionListDesc = computed<string[]>(() => [...sortedVersionList.value].reverse())

const latestVersion = computed(() => sortedVersionList.value[sortedVersionList.value.length - 1] ?? null)

const allFiles = computed<ProcessedFile[]>(() => {
  if (!historyQuery.data.value)
    return []

  return Object.entries(historyQuery.data.value).map(([path, record]) => {
    const versions = record.versions ?? []
    const sortedVers = [...versions].sort((a, b) => compareSemver(a.version, b.version))

    const firstAvail = sortedVers.find(v => v.state === 'AVAILABLE')
    const addedVersion = firstAvail?.version ?? sortedVers[0]?.version ?? '?'

    const deletedEntry = sortedVers.filter(v => v.state === 'DELETED').at(-1)
    const deletedVersion = record.state === 'DELETED' ? (deletedEntry?.version ?? null) : null

    const latestAvail = [...sortedVers].reverse().find(v => v.state === 'AVAILABLE')
    const currentVersion = latestAvail?.version ?? null

    const displayCurrentVersion = currentVersion && currentVersion !== addedVersion ? currentVersion : null

    return {
      path,
      filename: record.filename,
      state: record.state as 'AVAILABLE' | 'DELETED',
      addedVersion,
      deletedVersion,
      currentVersion: displayCurrentVersion,
      latestSize: latestAvail?.size ?? null,
      versionCount: sortedVers.filter(v => v.state === 'AVAILABLE').length,
      versions: sortedVers,
    } satisfies ProcessedFile
  })
})

const allFilesTotalSize = computed(() => {
  return allFiles.value.reduce((sum, file) => {
    return sum + (file.latestSize ?? 0)
  }, 0)
})

const selectedVersion = ref<string | null>(null)
const selectedFilePath = ref<string | null>(null)
// 选中项按路径派生, 不缓存对象: 更新历史后 allFiles 会产出全新对象, 缓存对象会让
// 详情面板继续显示刷新前的版本历史。
const selectedFile = computed<ProcessedFile | null>(() => {
  const path = selectedFilePath.value
  return path ? allFiles.value.find(file => file.path === path) ?? null : null
})

const changeTypeFilter = ref<ChangeType | null>(null)

const usmRefreshing = ref(false)
const usmRefreshResult = ref<string | null>(null)

/** 对比最新两个版本的 pkg_version 清单, 更新 USM 历史 (新增/删除/修改) */
async function handleRefreshUsmHistory() {
  usmRefreshing.value = true
  usmRefreshResult.value = null
  try {
    const res = await fetch(`${API_BASE}/api/refresh-usm-history/${gameId.value}`, { method: 'POST' })
    const data = await res.json()
    if (data.error)
      throw new Error(data.error)
    usmRefreshResult.value = `已更新: ${data.version} (对比 ${data.prev}) 新增 ${data.added} · 删除 ${data.deleted} · 修改 ${data.changed}`
    await historyQuery.refetch()
  }
  catch (err) {
    usmRefreshResult.value = `更新失败: ${(err as Error).message}`
  }
  finally {
    usmRefreshing.value = false
    setTimeout(() => {
      usmRefreshResult.value = null
    }, 6000)
  }
}

watch(gameId, () => {
  selectedVersion.value = null
  selectedFilePath.value = null
  changeTypeFilter.value = null
})

watch(selectedVersion, () => {
  changeTypeFilter.value = null
})

const filteredFiles = computed<DisplayFile[]>(() => {
  const files = allFiles.value
  const ver = selectedVersion.value
  if (!ver)
    return files

  const result: DisplayFile[] = []
  for (const file of files) {
    const entryAtVer = file.versions.find(v => v.version === ver)
    if (!entryAtVer)
      continue

    let changeType: ChangeType
    if (entryAtVer.state === 'DELETED') {
      changeType = 'deleted'
    }
    else {
      const hasEarlierAvailable = file.versions.some(
        v => v.state === 'AVAILABLE' && compareSemver(v.version, ver) < 0,
      )
      changeType = hasEarlierAvailable ? 'changed' : 'added'
    }

    const previousEntry = file.versions
      .filter(v => v.state === 'AVAILABLE' && compareSemver(v.version, ver) < 0)
      .at(-1)

    result.push({
      ...file,
      changeType,
      versionSize: entryAtVer.state === 'AVAILABLE' ? entryAtVer.size : null,
      previousSize: previousEntry?.size ?? null,
    })
  }
  return result
})

const versionStats = computed(() => {
  if (!selectedVersion.value)
    return null
  const ver = selectedVersion.value
  const changedFiles = filteredFiles.value

  let totalSizeBefore = 0
  let totalSizeAfter = 0
  for (const file of allFiles.value) {
    const beforeEntry = file.versions
      .filter(v => compareSemver(v.version, ver) < 0)
      .at(-1)
    if (beforeEntry?.state === 'AVAILABLE')
      totalSizeBefore += beforeEntry.size ?? 0

    const atEntry = file.versions
      .filter(v => compareSemver(v.version, ver) <= 0)
      .at(-1)
    if (atEntry?.state === 'AVAILABLE')
      totalSizeAfter += atEntry.size ?? 0
  }

  return {
    added: changedFiles.filter(f => f.changeType === 'added').length,
    changed: changedFiles.filter(f => f.changeType === 'changed').length,
    deleted: changedFiles.filter(f => f.changeType === 'deleted').length,
    totalSizeBefore,
    totalSizeAfter,
    sizeDiff: totalSizeAfter - totalSizeBefore,
  }
})

const latestVersionStats = computed(() => {
  const lv = latestVersion.value
  if (!lv || !allFiles.value.length)
    return { count: 0, totalSize: 0 }

  const inLatest = allFiles.value.filter((f) => {
    const relevant = f.versions.filter(v => compareSemver(v.version, lv) <= 0)
    if (relevant.length === 0)
      return false
    return relevant.at(-1)!.state === 'AVAILABLE'
  })

  const totalSize = inLatest.reduce((sum, f) => {
    const relevant = f.versions.filter(v => compareSemver(v.version, lv) <= 0)
    const latest = relevant.filter(v => v.state === 'AVAILABLE').at(-1)
    return sum + (latest?.size ?? 0)
  }, 0)

  return { count: inLatest.length, totalSize }
})

const searchQuery = ref('')
const searchInputRef = ref<HTMLInputElement | null>(null)
const { copy, copied, failed } = useCopy()

function clearSearch() {
  searchQuery.value = ''
  nextTick(() => searchInputRef.value?.focus())
}
// 搜索防抖: 两千多条记录的全量过滤+排序每敲一个键跑一遍, 输入会被拖卡
const debouncedQuery = ref('')
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null
watch(searchQuery, (val) => {
  if (searchDebounceTimer)
    clearTimeout(searchDebounceTimer)
  searchDebounceTimer = setTimeout(() => {
    debouncedQuery.value = val
  }, 150)
})
onScopeDispose(() => {
  if (searchDebounceTimer)
    clearTimeout(searchDebounceTimer)
})
const sortMode = ref<'name-asc' | 'name-desc' | 'version-asc' | 'version-desc'>('name-asc')

// 状态筛选 chip: 可播放 / 仅本地(CDN 已下架) / 已删除
const playableOnly = ref(false)
const localOnly = ref(false)
const deletedOnly = ref(false)

const sortOptions = [
  { value: 'name-asc', label: '文件名升序' },
  { value: 'name-desc', label: '文件名降序' },
  { value: 'version-asc', label: '加入版本升序' },
  { value: 'version-desc', label: '加入版本降序' },
]

const displayFiles = computed<DisplayFile[]>(() => {
  const q = debouncedQuery.value.trim().toLowerCase()
  let files = filteredFiles.value
  if (q) {
    files = files.filter(f =>
      f.filename.toLowerCase().includes(q) || f.path.toLowerCase().includes(q),
    )
  }
  if (changeTypeFilter.value) {
    files = files.filter(f => f.changeType === changeTypeFilter.value)
  }
  if (sortMode.value === 'version-asc') {
    return [...files].sort((a, b) => {
      const vCmp = compareSemver(a.addedVersion, b.addedVersion)
      if (vCmp !== 0)
        return vCmp
      return a.filename.localeCompare(b.filename)
    })
  }
  if (sortMode.value === 'version-desc') {
    return [...files].sort((a, b) => {
      const vCmp = compareSemver(b.addedVersion, a.addedVersion)
      if (vCmp !== 0)
        return vCmp
      return a.filename.localeCompare(b.filename)
    })
  }
  if (sortMode.value === 'name-desc')
    return [...files].sort((a, b) => b.filename.localeCompare(a.filename))
  return [...files].sort((a, b) => a.filename.localeCompare(b.filename))
})

function getEntryCandidates(
  fileVersions: VersionEntry[],
  entryVersion: string,
  availableVersions: string[],
  allGameVersions: string[],
): string[] {
  const idx = availableVersions.indexOf(entryVersion)
  const nextAvailChange = idx >= 0 && idx + 1 < availableVersions.length
    ? availableVersions[idx + 1]
    : null
  const nextDeletion = fileVersions
    .filter(v => v.state === 'DELETED' && compareSemver(v.version, entryVersion) > 0)
    .map(v => v.version)
    .sort(compareSemver)[0] ?? null
  const nextChange = [nextAvailChange, nextDeletion]
    .filter((v): v is string => v !== null)
    .sort(compareSemver)[0] ?? null

  return allGameVersions.filter((gv) => {
    if (compareSemver(gv, entryVersion) < 0)
      return false
    if (nextChange && compareSemver(gv, nextChange) >= 0)
      return false
    return true
  })
}

const selectedFileVersions = computed(() => {
  if (!selectedFile.value)
    return []

  const vData = versionsQuery.data.value ?? {}
  const allGameVersions = sortedVersionList.value
  const fileVersions = selectedFile.value.versions

  const availableVersions = fileVersions
    .filter(v => v.state === 'AVAILABLE')
    .map(v => v.version)
    .sort(compareSemver)

  let firstAvailSeen = false
  return fileVersions.map((entry) => {
    let label: string
    if (entry.state === 'DELETED') {
      label = '删除'
    }
    else if (!firstAvailSeen) {
      firstAvailSeen = true
      label = '新增'
    }
    else {
      label = '变更'
    }

    let directDownloadUrl: string | null = null
    let bestLinkVersion: string | null = null
    let bestChunkVersion: string | null = null

    if (entry.state === 'AVAILABLE') {
      const candidates = getEntryCandidates(fileVersions, entry.version, availableVersions, allGameVersions)
      for (let i = candidates.length - 1; i >= 0; i--) {
        const gv = candidates[i]
        if (!directDownloadUrl && vData[gv]?.decompressed_path) {
          bestLinkVersion = gv
          directDownloadUrl = `${vData[gv].decompressed_path!.replace(/\/$/, '')}/${selectedFile.value!.path}`
        }
        if (!bestChunkVersion && vData[gv]?.chunk)
          bestChunkVersion = gv
        if (directDownloadUrl && bestChunkVersion)
          break
      }
    }

    return { ...entry, label, bestLinkVersion, directDownloadUrl, bestChunkVersion }
  })
})

function selectFile(file: ProcessedFile) {
  selectedFilePath.value = selectedFilePath.value === file.path ? null : file.path
}

const download = useDownload()
const settings = useSettings()

const chunkLoadingVersion = ref<string | null>(null)

/** CDN 侧取得到字节的文件集合。
 *  原来模板里每行都调 hasCdnResource (内部多次 compareSemver filter+sort),
 *  2500+ 行每次渲染就是几十万次比较; 预计算成 Set 后每行只查一次哈希。 */
const cdnAvailableSet = computed<Set<string>>(() => {
  const set = new Set<string>()
  const vData = versionsQuery.data.value ?? {}
  const allGameVersions = sortedVersionList.value
  for (const file of allFiles.value) {
    const availableVersions = file.versions
      .filter(v => v.state === 'AVAILABLE')
      .map(v => v.version)
      .sort(compareSemver)
    const ok = file.versions.some((entry) => {
      if (entry.state !== 'AVAILABLE')
        return false
      const candidates = getEntryCandidates(file.versions, entry.version, availableVersions, allGameVersions)
      return candidates.some(gv => vData[gv]?.decompressed_path || vData[gv]?.chunk)
    })
    if (ok)
      set.add(file.path)
  }
  return set
})

/** 该文件在 CDN 侧是否取得到字节（任一「存在过」的版本能落到 直链 或 chunk） */
function hasCdnResource(file: ProcessedFile): boolean {
  return cdnAvailableSet.value.has(file.path)
}

/** 本地游戏目录里存在的 USM 路径（CDN 已下架时的回退来源） */
const localUsmPaths = ref<Set<string>>(new Set())
/** 本地命中的来源信息（仅用于展示） */
const localUsmInfo = ref<Record<string, { path: string, source: string, size: number | null }>>({})
let localProbe: AbortController | null = null
onScopeDispose(() => localProbe?.abort())

function getLocalGameDir(game: string): string | null {
  try {
    return localStorage.getItem(`game_dir_${game}`) || null
  }
  catch {
    return null
  }
}

/**
 * 对「CDN 取不到字节」的文件回退查本地游戏目录。
 * 定位交给数据服务器（Persistent 热更 → StreamingAssets → 递归兜底），
 * 顺序与播放/导出时真正取字节的顺序完全一致，避免「判定能播、实际取不到」。
 * 纯静态部署没有该接口，请求失败即静默保持原判定。
 */
async function refreshLocalUsm() {
  localProbe?.abort()
  const controller = new AbortController()
  localProbe = controller
  localUsmPaths.value = new Set()
  localUsmInfo.value = {}
  const files = allFiles.value
  if (!usmDecodeEnabled.value || !files.length)
    return
  const pending = files
    .filter(f => findUsmKeyForPath(f.path) && !hasCdnResource(f))
    .map(f => f.path)
  if (!pending.length) {
    localUsmPaths.value = new Set()
    localUsmInfo.value = {}
    return
  }
  // 同上: 记下属于哪个游戏。切游戏后旧响应回来会把上一个游戏的路径写进
  // localUsmPaths, 于是当前游戏的文件被误标成"可播放·本地", 点播放必然失败。
  const gid = gameId.value
  try {
    const res = await fetch(`${API_BASE}/api/usm-local-files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ game: gid, game_dir: getLocalGameDir(gid), files: pending }),
      signal: controller.signal,
    })
    if (!res.ok)
      return
    const data = await res.json() as {
      found?: Record<string, { path: string, source: string, size: number | null }>
    }
    if (controller.signal.aborted || gid !== gameId.value)
      return
    const found = data.found ?? {}
    localUsmPaths.value = new Set(Object.keys(found))
    localUsmInfo.value = found
  }
  catch { /* 静态部署 / 服务器不可达: 保持「CDN 不可用即不可播放」 */ }
}

watch([allFiles, () => versionsQuery.data.value, gameId, usmKeyMap, usmPathKeyMap, usmVersionKeyMap], () => {
  refreshLocalUsm()
})

const playableSet = computed<Set<string>>(() => {
  const set = new Set<string>()

  for (const file of allFiles.value) {
    // 无 key 的不显示可播放; 有 key (全零=明文 / 非零=加密) 均可播放
    // 按 path 判定: 同名不同内容的视频各自取自己的 key
    if (!findUsmKeyForPath(file.path))
      continue
    // CDN 取不到时, 本地游戏目录里有也能播 (服务器取字节时会优先读本地)
    if (hasCdnResource(file) || localUsmPaths.value.has(file.path))
      set.add(file.path)
  }
  return set
})

function isFilePlayable(file: ProcessedFile): boolean {
  return playableSet.value.has(file.path)
}

/** CDN 侧已下架、只能靠本地游戏文件播放 */
function isLocalOnly(file: ProcessedFile): boolean {
  return localUsmPaths.value.has(file.path) && !hasCdnResource(file)
}

// displayFiles 只做搜索/排序; 状态筛选依赖后文计算的 playableSet/localUsmPaths, 单独串一层
const listedFiles = computed(() => displayFiles.value.filter((file) => {
  if (playableOnly.value && !isFilePlayable(file))
    return false
  if (localOnly.value && !isLocalOnly(file))
    return false
  if (deletedOnly.value && file.state !== 'DELETED')
    return false
  return true
}))

function clearSelectedFile() {
  selectedFilePath.value = null
}

function scrollFocusedIntoView(event: FocusEvent) {
  (event.currentTarget as HTMLElement | null)?.scrollIntoView({ block: 'nearest' })
}

function retryLoad() {
  void versionsQuery.refetch()
  void historyQuery.refetch()
}

useEscape(clearSelectedFile, () => selectedFilePath.value !== null)

function localSourceOf(file: ProcessedFile) {
  return localUsmInfo.value[file.path] ?? null
}

interface PlayerState {
  filename: string
  keyEntry: UsmKeyEntry
  directDownloadUrl: string | null
  bestChunkVersion: string | null
  gameId: string
  filePath: string
  /** 本地游戏目录已确认存在（CDN 侧可能已下架） */
  localAvailable: boolean
  contentVersion: string
  expectedMd5: string | null
  expectedSize: number | null
}

const playerState = ref<PlayerState | null>(null)

function onDirectDownload(url: string, filename: string) {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
}

async function onChunkDownload(chunkVersion: string, entryVersion: string) {
  if (!selectedFile.value || chunkLoadingVersion.value)
    return
  const game = gameId.value
  const selected = selectedFile.value
  const entry = selected.versions.find(v => v.version === entryVersion)
  if (!entry)
    return
  chunkLoadingVersion.value = chunkVersion
  try {
    const { manifests } = await fetchChunkInfo(game, chunkVersion)
    const file: GameFileRecord = {
      remoteName: selected.path,
      md5: entry.md5 ?? '',
      fileSize: entry.size ?? 0,
    }
    download.addChunkFileTask(file, manifests, game, chunkVersion)
    download.openList()
  }
  catch {}
  finally {
    chunkLoadingVersion.value = null
  }
}

function getEntryKey(filePath: string, version: string): UsmKeyEntry | null {
  return findUsmKeyForPath(filePath, version)
}

interface MediaEntry extends VersionEntry {
  directDownloadUrl: string | null
  bestChunkVersion: string | null
}

function localMatchesEntry(file: ProcessedFile, entry: VersionEntry) {
  const info = localSourceOf(file)
  return !!info && (entry.size == null || info.size === entry.size)
}

function onPlay(
  entry: MediaEntry,
) {
  if (!selectedFile.value)
    return
  // key 全零=明文, 非零=加密; 播放按钮只对有 key 的文件显示
  const keyEntry = getEntryKey(selectedFile.value.path, entry.version)
  if (!keyEntry)
    return
  playerState.value = {
    filename: selectedFile.value.filename,
    keyEntry,
    directDownloadUrl: entry.directDownloadUrl,
    bestChunkVersion: entry.bestChunkVersion,
    gameId: gameId.value,
    filePath: selectedFile.value.path,
    // CDN 已下架但本地游戏目录里有: 播放器据此继续尝试服务器端的本地回退
    localAvailable: localMatchesEntry(selectedFile.value, entry),
    contentVersion: entry.version,
    expectedMd5: entry.md5,
    expectedSize: entry.size,
  }
}

function onExportMkv(
  entry: MediaEntry,
) {
  if (!selectedFile.value)
    return
  const keyEntry = getEntryKey(selectedFile.value.path, entry.version)
  if (!keyEntry)
    return
  const prefLang = settings.mkvExportLang
  const gameAudioLangs = GameList.find(g => g.id === gameId.value)?.audioLangs ?? []
  const prefIdx = prefLang === 'all' ? -1 : gameAudioLangs.indexOf(prefLang)
  const chIndex = prefIdx >= 0 ? prefIdx : undefined
  download.addUsmMkvExportTask({
    filename: selectedFile.value.filename,
    filePath: selectedFile.value.path,
    keyEntry,
    directDownloadUrl: entry.directDownloadUrl,
    bestChunkVersion: entry.bestChunkVersion,
    contentVersion: entry.version,
    expectedMd5: entry.md5,
    expectedSize: entry.size,
    gameId: gameId.value,
    audioCodec: settings.mkvAudioCodec,
    chIndex,
  })
  download.openList()
}
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden">
    <div
      v-if="versionsQuery.isPending.value || historyQuery.isPending.value"
      class="flex h-full items-center justify-center text-gray-400 dark:text-gray-500"
    >
      <LucideLoader2 class="mr-2 h-5 w-5 animate-spin" />
      <span>加载中...</span>
    </div>

    <ErrorState
      v-else-if="versionsQuery.isError.value || historyQuery.isError.value"
      message="数据加载失败，请重试"
      :on-retry="retryLoad"
    />

    <template v-else>
      <div class="flex shrink-0 items-center gap-6 border-b border-gray-200 bg-white px-4 py-3 dark:border-gray-700 dark:bg-gray-900">
        <div class="flex items-center gap-1.5">
          <span class="text-xs text-gray-500 dark:text-gray-400">最新版本</span>
          <span class="text-sm font-semibold text-gray-800 dark:text-gray-100">{{ latestVersion ?? '-' }}</span>
        </div>
        <div class="flex items-center gap-1.5">
          <LucideFileVideo class="h-4 w-4 text-blue-500" />
          <span class="text-xs text-gray-500 dark:text-gray-400">文件总数</span>
          <span class="text-sm font-semibold text-gray-800 dark:text-gray-100">{{ latestVersionStats.count.toLocaleString() }} / {{ allFiles.length.toLocaleString() }}</span>
        </div>
        <div class="flex items-center gap-1.5">
          <LucideHardDrive class="h-4 w-4 text-green-500" />
          <span class="text-xs text-gray-500 dark:text-gray-400">总大小</span>
          <span class="text-sm font-semibold text-gray-800 dark:text-gray-100">{{ formatBytes(latestVersionStats.totalSize) }} / {{ formatBytes(allFilesTotalSize) }}</span>
        </div>
        <div class="ml-auto flex items-center gap-2 text-xs text-gray-400 dark:text-gray-500">
          <button
            class="flex items-center gap-1 rounded-md border border-blue-200 px-2 py-1 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-blue-800/50 dark:text-blue-400 dark:hover:bg-blue-900/20"
            :disabled="usmRefreshing"
            @click="handleRefreshUsmHistory"
          >
            <LucideLoader2 v-if="usmRefreshing" class="h-3 w-3 animate-spin" />
            <LucideRefreshCw v-else class="h-3 w-3" />
            {{ usmRefreshing ? '更新中...' : '更新历史' }}
          </button>
          <span v-if="usmRefreshResult" :class="usmRefreshResult.startsWith('更新失败') ? 'text-red-500' : 'text-green-600 dark:text-green-400'">
            {{ usmRefreshResult }}
          </span>
          <span>共 {{ allFiles.length.toLocaleString() }} 条记录</span>
        </div>
      </div>

      <div class="flex min-h-0 flex-1 overflow-hidden">
        <div class="flex min-w-0 flex-1 flex-col border-r border-gray-200 dark:border-gray-700">
          <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/50">
            <div class="relative min-w-40 flex-1">
              <LucideSearch class="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
              <input
                ref="searchInputRef"
                v-model="searchQuery"
                type="text"
                placeholder="搜索文件"
                data-search-input
                class="w-full rounded-lg border border-gray-200 bg-white py-1.5 pl-7 pr-8 text-sm text-gray-700 placeholder-gray-400 focus:border-blue-400 focus:outline-none dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:placeholder-gray-500"
              >
              <button
                v-if="searchQuery"
                type="button"
                class="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                aria-label="清空搜索"
                title="清空搜索"
                @click="clearSearch()"
              >
                <LucideX class="h-3.5 w-3.5" />
              </button>
            </div>
            <DropdownSelect
              v-model="selectedVersion"
              :options="[{ value: null, label: '全部版本' }, ...sortedVersionListDesc.map(ver => ({ value: ver, label: ver }))]"
            />
            <DropdownSelect
              v-model="sortMode"
              :options="sortOptions"
            />
            <div class="flex shrink-0 items-center gap-1">
              <button
                type="button"
                class="rounded-full px-2 py-0.5 text-xs font-medium transition-colors"
                :class="playableOnly
                  ? 'bg-gray-800 text-white dark:bg-gray-200 dark:text-gray-900'
                  : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400 dark:hover:bg-gray-700'"
                :aria-pressed="playableOnly"
                @click="playableOnly = !playableOnly"
              >
                可播放
              </button>
              <button
                type="button"
                class="rounded-full px-2 py-0.5 text-xs font-medium transition-colors"
                :class="localOnly
                  ? 'bg-gray-800 text-white dark:bg-gray-200 dark:text-gray-900'
                  : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400 dark:hover:bg-gray-700'"
                :aria-pressed="localOnly"
                @click="localOnly = !localOnly"
              >
                仅本地
              </button>
              <button
                type="button"
                class="rounded-full px-2 py-0.5 text-xs font-medium transition-colors"
                :class="deletedOnly
                  ? 'bg-gray-800 text-white dark:bg-gray-200 dark:text-gray-900'
                  : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400 dark:hover:bg-gray-700'"
                :aria-pressed="deletedOnly"
                @click="deletedOnly = !deletedOnly"
              >
                已删除
              </button>
            </div>
            <span class="shrink-0 text-xs text-gray-400 dark:text-gray-500">{{ listedFiles.length.toLocaleString() }} 条记录</span>
          </div>

          <div
            v-if="versionStats"
            class="flex shrink-0 items-center gap-3 border-b border-gray-200 bg-white px-3 py-2 dark:border-gray-700 dark:bg-gray-900"
          >
            <span class="text-xs text-gray-500 dark:text-gray-400">
              版本
              <span class="font-semibold text-gray-700 dark:text-gray-200">{{ selectedVersion }}</span>
            </span>
            <button
              class="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors focus:outline-none"
              :class="changeTypeFilter === 'added'
                ? 'bg-green-500 text-white dark:bg-green-600'
                : 'bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/30 dark:text-green-400 dark:hover:bg-green-900/50'"
              @click="changeTypeFilter = changeTypeFilter === 'added' ? null : 'added'"
            >
              <LucidePlus class="h-3 w-3" />新增 {{ versionStats.added }}
            </button>
            <button
              class="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors focus:outline-none"
              :class="changeTypeFilter === 'changed'
                ? 'bg-blue-500 text-white dark:bg-blue-600'
                : 'bg-blue-100 text-blue-700 hover:bg-blue-200 dark:bg-blue-900/30 dark:text-blue-400 dark:hover:bg-blue-900/50'"
              @click="changeTypeFilter = changeTypeFilter === 'changed' ? null : 'changed'"
            >
              <LucideRefreshCw class="h-3 w-3" />变更 {{ versionStats.changed }}
            </button>
            <button
              class="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors focus:outline-none"
              :class="changeTypeFilter === 'deleted'
                ? 'bg-red-500 text-white dark:bg-red-600'
                : 'bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-900/30 dark:text-red-400 dark:hover:bg-red-900/50'"
              @click="changeTypeFilter = changeTypeFilter === 'deleted' ? null : 'deleted'"
            >
              <LucideTrash2 class="h-3 w-3" />删除 {{ versionStats.deleted }}
            </button>
            <div class="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
              <span class="text-gray-400 dark:text-gray-500">{{ formatBytes(versionStats.totalSizeBefore) }}</span>
              <LucideArrowRight class="h-3 w-3 shrink-0" />
              <span>{{ formatBytes(versionStats.totalSizeAfter) }}</span>
              <span
                class="font-medium"
                :class="versionStats.sizeDiff > 0
                  ? 'text-green-600 dark:text-green-400'
                  : versionStats.sizeDiff < 0
                    ? 'text-red-500 dark:text-red-400'
                    : 'text-gray-400 dark:text-gray-500'"
              >
                {{ versionStats.sizeDiff > 0 ? '+' : versionStats.sizeDiff < 0 ? '-' : '' }}{{ formatBytes(Math.abs(versionStats.sizeDiff)) }}
              </span>
            </div>
          </div>

          <!-- 虚拟列表: 绝区零 2726 行全量渲染会把滚动和搜索拖卡; 行高固定 64px (h-16) -->
          <div
            v-if="listedFiles.length === 0"
            class="flex flex-1 items-center justify-center text-gray-400 dark:text-gray-500"
          >
            <span class="text-sm">无匹配文件</span>
          </div>
          <VirtualRows
            v-else
            :items="listedFiles"
            :item-key="file => file.path"
            :row-height="64"
          >
            <template #default="{ item: file }">
              <div
                role="button"
                tabindex="0"
                class="flex h-full w-full cursor-pointer items-center gap-3 border-b border-gray-100 px-3 text-left transition-colors hover:bg-gray-100 focus-visible:bg-gray-100 dark:border-gray-800 dark:hover:bg-gray-800/50"
                :class="selectedFile?.path === file.path ? 'bg-blue-100! dark:bg-blue-900/20!' : ''"
                @click="selectFile(file)"
                @keydown.enter.prevent="selectFile(file)"
                @keydown.space.prevent="selectFile(file)"
                @focus="scrollFocusedIntoView"
              >
                <LucideFileVideo class="h-4 w-4 shrink-0 text-blue-400" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-1.5 truncate">
                    <template v-if="file.changeType">
                      <span v-if="file.changeType === 'added'" class="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium leading-none bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400">新增</span>
                      <span v-else-if="file.changeType === 'changed'" class="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium leading-none bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">变更</span>
                      <span v-else class="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium leading-none bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400">删除</span>
                    </template>

                    <span
                      class="truncate text-sm font-medium"
                      :class="file.changeType === 'added'
                        ? 'text-green-700 dark:text-green-400'
                        : file.changeType === 'changed'
                          ? 'text-blue-700 dark:text-blue-400'
                          : file.changeType === 'deleted' || file.state === 'DELETED'
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-gray-800 dark:text-gray-100'"
                      v-html="highlightText(file.filename, debouncedQuery)"
                    />
                    <span
                      v-if="!file.changeType && file.state === 'DELETED'"
                      class="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium leading-none bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400"
                    >已删除</span>
                    <span
                      v-if="isFilePlayable(file)"
                      class="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium leading-none bg-green-100 text-green-600 dark:bg-green-900/30 dark:text-green-400"
                    >{{ isLocalOnly(file) ? '可播放·本地' : '可播放' }}</span>
                  </div>
                  <div class="mt-0.5 flex items-center gap-x-3 overflow-hidden whitespace-nowrap text-xs text-gray-500 dark:text-gray-400">
                    <span v-if="file.changeType" class="flex shrink-0 items-center">
                      <template v-if="file.changeType === 'changed'">
                        <span
                          v-if="file.versionSize != null && file.previousSize != null"
                          class="font-medium"
                          :class="file.versionSize - file.previousSize > 0
                            ? 'text-green-600 dark:text-green-400'
                            : file.versionSize - file.previousSize < 0
                              ? 'text-red-500 dark:text-red-400'
                              : 'text-gray-400 dark:text-gray-500'"
                        >
                          {{ file.versionSize - file.previousSize > 0 ? '+' : file.versionSize - file.previousSize < 0 ? '-' : '=' }}{{ formatBytes(Math.abs(file.versionSize - file.previousSize)) }}
                        </span>
                      </template>
                      <template v-else-if="file.changeType === 'added'">
                        <span v-if="file.versionSize != null" class="font-medium text-green-600 dark:text-green-400">+{{ formatBytes(file.versionSize) }}</span>
                      </template>
                      <template v-else-if="file.changeType === 'deleted'">
                        <span v-if="file.previousSize != null" class="font-medium text-red-500 dark:text-red-400">-{{ formatBytes(file.previousSize) }}</span>
                      </template>
                    </span>
                    <span v-if="!file.changeType" class="w-17 shrink-0">{{ formatBytes(file.latestSize) }}</span>
                    <span class="ml-auto shrink-0">加入 <span class="text-green-600 dark:text-green-400">{{ file.addedVersion }}</span></span>
                    <span v-if="file.deletedVersion" class="shrink-0">删除 <span class="text-red-500 dark:text-red-400">{{ file.deletedVersion }}</span></span>
                    <span v-if="file.currentVersion" class="shrink-0">最新 <span class="text-blue-500 dark:text-blue-400">{{ file.currentVersion }}</span></span>
                    <span class="shrink-0">版本数 {{ file.versionCount }}</span>
                  </div>
                </div>
              </div>
            </template>
          </VirtualRows>
        </div>

        <div
          class="flex flex-col bg-white dark:bg-gray-900"
          :class="selectedFile
            ? 'fixed inset-0 z-50 lg:relative lg:inset-auto lg:z-auto lg:w-96 lg:shrink-0'
            : 'hidden lg:flex lg:w-96 lg:shrink-0'"
        >
          <div
            v-if="!selectedFile"
            class="flex h-full items-center justify-center text-gray-300 dark:text-gray-600"
          >
            <div class="flex flex-col items-center gap-2">
              <LucideMousePointer2 class="h-8 w-8" />
              <span class="text-sm">选择左侧文件查看详情</span>
            </div>
          </div>

          <template v-else>
            <div class="border-b border-gray-200 px-4 py-3 dark:border-gray-700">
              <div class="flex items-start gap-2">
                <LucideFileVideo class="mt-0.5 h-5 w-5 shrink-0 text-blue-500" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-1.5">
                    <p class="truncate text-sm font-semibold text-gray-800 dark:text-gray-100">
                      {{ selectedFile.filename }}
                    </p>
                    <span
                      v-if="selectedFile.state === 'DELETED'"
                      class="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400"
                    >已删除</span>
                  </div>
                  <div class="mt-1 flex items-start gap-1">
                    <p class="min-w-0 flex-1 break-all text-[11px] text-gray-400 dark:text-gray-500">
                      {{ selectedFile.path }}
                    </p>
                    <button
                      type="button"
                      class="shrink-0 rounded px-1 py-0.5 text-[10px] text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
                      :title="failed === 'path' ? '复制失败' : '复制路径'"
                      @click="copy(selectedFile.path, 'path')"
                    >
                      {{ copied === 'path' ? '已复制' : failed === 'path' ? '复制失败' : '复制' }}
                    </button>
                  </div>
                </div>
                <button
                  class="ml-auto shrink-0 rounded p-0.5 text-gray-400 hover:text-gray-600 focus:outline-none dark:hover:text-gray-200 lg:hidden"
                  aria-label="关闭详情"
                  @click="selectedFilePath = null"
                >
                  <LucideX class="h-4 w-4" />
                </button>
              </div>
            </div>

            <div class="flex-1 overflow-y-auto px-4 py-3">
              <p class="mb-2 text-xs font-medium text-gray-500 uppercase tracking-wide dark:text-gray-400">
                版本历史（{{ selectedFile.versionCount }} 条）
              </p>
              <div class="space-y-2">
                <div
                  v-for="entry in selectedFileVersions"
                  :key="entry.version"
                  class="rounded-lg border p-3"
                  :class="entry.label === '删除'
                    ? 'border-red-200 bg-red-50 dark:border-red-800/50 dark:bg-red-900/10'
                    : 'border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800/50'"
                >
                  <div class="flex items-center justify-between">
                    <span class="text-sm font-semibold" :class="entry.label === '删除' ? 'text-red-600 dark:text-red-400' : 'text-blue-600 dark:text-blue-400'">v{{ entry.version }}</span>
                    <span
                      class="rounded px-1.5 py-0.5 text-[10px] font-medium"
                      :class="entry.label === '新增'
                        ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
                        : entry.label === '变更'
                          ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400'
                          : 'bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400'"
                    >{{ entry.label }}</span>
                  </div>
                  <template v-if="entry.label !== '删除'">
                    <div class="mt-1.5 space-y-1">
                      <div class="flex items-center justify-between">
                        <span class="text-xs text-gray-500 dark:text-gray-400">大小</span>
                        <span class="text-xs font-medium text-gray-700 dark:text-gray-300">{{ formatBytes(entry.size) }}</span>
                      </div>
                      <div v-if="entry.md5" class="flex items-center justify-between gap-2">
                        <span class="shrink-0 text-xs text-gray-500 dark:text-gray-400">MD5</span>
                        <span class="flex min-w-0 items-center gap-1">
                          <span class="truncate font-mono text-xs text-gray-500 dark:text-gray-400">{{ entry.md5 }}</span>
                          <button
                            type="button"
                            class="shrink-0 rounded px-1 py-0.5 text-[10px] text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
                            :title="failed === `md5-${entry.version}` ? '复制失败' : '复制 MD5'"
                            @click="copy(entry.md5, `md5-${entry.version}`)"
                          >
                            {{ copied === `md5-${entry.version}` ? '已复制' : failed === `md5-${entry.version}` ? '失败' : '复制' }}
                          </button>
                        </span>
                      </div>
                    </div>
                    <div class="mt-2 flex flex-wrap gap-1.5">
                      <span
                        v-if="!entry.directDownloadUrl && !entry.bestChunkVersion && !localMatchesEntry(selectedFile!, entry)"
                        class="text-xs text-gray-400 dark:text-gray-500"
                      >
                        无可用资源
                      </span>
                      <template v-else>
                        <span
                          v-if="!entry.directDownloadUrl && !entry.bestChunkVersion"
                          class="text-xs text-gray-500 dark:text-gray-400"
                        >
                          CDN 无可用直链或 Chunk，尝试本地游戏文件（播放前校验版本）
                        </span>
                        <button
                          v-if="entry.directDownloadUrl"
                          class="inline-flex items-center gap-1 rounded-md bg-blue-50 px-2 py-1 text-xs font-medium text-blue-600 hover:bg-blue-100 dark:bg-blue-900/20 dark:text-blue-400 dark:hover:bg-blue-900/40"
                          @click="onDirectDownload(entry.directDownloadUrl, selectedFile!.filename)"
                        >
                          <LucideLink class="h-3 w-3" />
                          直链下载
                        </button>
                        <button
                          v-if="entry.bestChunkVersion"
                          class="inline-flex items-center gap-1 rounded-md bg-purple-50 px-2 py-1 text-xs font-medium text-purple-600 hover:bg-purple-100 disabled:opacity-50 dark:bg-purple-900/20 dark:text-purple-400 dark:hover:bg-purple-900/40"
                          :disabled="chunkLoadingVersion === entry.bestChunkVersion"
                          @click="onChunkDownload(entry.bestChunkVersion, entry.version)"
                        >
                          <LucideBoxes class="h-3 w-3" />
                          {{ chunkLoadingVersion === entry.bestChunkVersion ? '加载中...' : '通过 Chunk 下载' }}
                        </button>
                        <button
                          v-if="getEntryKey(selectedFile!.path, entry.version)"
                          class="inline-flex items-center gap-1 rounded-md bg-green-50 px-2 py-1 text-xs font-medium text-green-600 hover:bg-green-100 dark:bg-green-900/20 dark:text-green-400 dark:hover:bg-green-900/40"
                          @click="onPlay(entry)"
                        >
                          <LucidePlay class="h-3 w-3" />
                          在线播放
                        </button>
                        <button
                          v-if="getEntryKey(selectedFile!.path, entry.version)"
                          class="inline-flex items-center gap-1 rounded-md bg-orange-50 px-2 py-1 text-xs font-medium text-orange-600 hover:bg-orange-100 dark:bg-orange-900/20 dark:text-orange-400 dark:hover:bg-orange-900/40"
                          @click="onExportMkv(entry)"
                        >
                          <LucideDownload class="h-3 w-3" />
                          导出 MKV
                        </button>
                      </template>
                    </div>
                  </template>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>
    </template>
  </div>

  <UsmPlayerModal
    v-if="playerState"
    :filename="playerState.filename"
    :key-entry="playerState.keyEntry"
    :direct-download-url="playerState.directDownloadUrl"
    :best-chunk-version="playerState.bestChunkVersion"
    :local-available="playerState.localAvailable"
    :content-version="playerState.contentVersion"
    :expected-md5="playerState.expectedMd5"
    :expected-size="playerState.expectedSize"
    :game-id="playerState.gameId"
    :file-path="playerState.filePath"
    @close="playerState = null"
  />
</template>
