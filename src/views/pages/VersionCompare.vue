<script setup lang="ts">
import type { ChunkManifest, FileBrowserSource, GameFileRecord, VersionData } from '@/types'
import { fetchChunkInfo, fetchFileList, useGameDataRevision, useGameVersions } from '@/api/files'
import { useToast } from '@/composables/useToast'
import { AUDIO_LANG_FILES, AUDIO_LANG_LABELS, GameList } from '@/constants/core'
import { useDownload } from '@/store/download'
import { loadScopedManifests } from '@/utils/scopedManifests'
import { sortVersions } from '@/utils/semver'

const route = useRoute()
const gameId = computed(() => route.params.gameId as string)
const download = useDownload()
const toast = useToast()

const versionsQuery = useGameVersions(gameId)
const dataRevision = useGameDataRevision(gameId)

const sortedVersionListDesc = computed<string[]>(() => {
  if (!versionsQuery.data.value)
    return []
  return [...sortVersions(Object.keys(versionsQuery.data.value))].reverse()
})

const latestVersion = computed(() => sortedVersionListDesc.value[0] ?? null)

const diffVersionA = ref<string | null>(null)
const diffVersionB = ref<string | null>(null)
const activeAudioLangs = ref<Set<string>>(new Set())
// 每个语言一个请求令牌: 并发切换时只有最后一次请求能改 loading / 回滚状态,
// 用 ref<Set> 拷贝会被后完成的旧请求覆盖。
const loadingAudioLangs = reactive(new Map<string, symbol>())

const diffVersionMainFileLists = ref<Record<string, GameFileRecord[]>>({})
const diffAudioFileLists = ref<Record<string, Record<string, GameFileRecord[]>>>({})
const loadingDiffVersions = ref<Set<string>>(new Set())
const diffVersionErrors = ref<Record<string, string | null>>({})
const chunkManifestCache = new Map<string, ChunkManifest[]>()
const chunkDownloadError = ref<string | null>(null)
const diffVersionLoadTasks = new Map<string, Promise<void>>()
const diffAudioLoadTasks = new Map<string, Promise<void>>()
// 切游戏时中止在途的文件列表请求: 只清 Map 不够, 旧游戏的响应回来照样会写。
let fileListController = new AbortController()

onScopeDispose(() => fileListController.abort())

interface VersionTag {
  label: string
  color: string
}

function getVersionTags(vd: VersionData, simp: boolean = false): VersionTag[] {
  const tags: VersionTag[] = []
  if (vd.game?.full || vd.game?.segments?.length)
    tags.push({ label: '游戏包', color: 'blue' })
  if (Object.keys(vd.update ?? {}).length > 0)
    tags.push({ label: '更新包', color: 'amber' })
  if (vd.chunk)
    tags.push({ label: simp ? 'Chunk' : '包含Chunk数据', color: 'purple' })
  if (vd.decompressed_path)
    tags.push({ label: simp ? '直链下载' : '支持直链下载文件', color: 'green' })
  return tags
}

const versionTagsMap = computed<Map<string, VersionTag[]>>(() => {
  const map = new Map<string, VersionTag[]>()
  const data = versionsQuery.data.value
  if (!data)
    return map
  for (const [ver, vd] of Object.entries(data))
    map.set(ver, getVersionTags(vd, true))
  return map
})

function resetDiffState() {
  fileListController.abort()
  fileListController = new AbortController()
  diffVersionMainFileLists.value = {}
  diffAudioFileLists.value = {}
  loadingDiffVersions.value = new Set()
  diffVersionErrors.value = {}
  chunkManifestCache.clear()
  chunkDownloadError.value = null
  diffVersionLoadTasks.clear()
  diffAudioLoadTasks.clear()
}

function initDiffVersions() {
  const versions = sortedVersionListDesc.value
  if (versions.length < 2)
    return
  diffVersionB.value = versions[0]
  diffVersionA.value = versions[1]
}

// gameId 与 latestVersion 合并监听: 切游戏时即使新旧游戏的最新版本号相同
// (如都有 1.0.0), 也能重新初始化对比版本, 不会停在空白页。
watch([gameId, latestVersion], ([game, version], previous) => {
  const previousGame = previous?.[0]
  if (previousGame && game !== previousGame) {
    diffVersionA.value = null
    diffVersionB.value = null
    activeAudioLangs.value = new Set()
    loadingAudioLangs.clear()
    resetDiffState()
  }
  if (version && (!diffVersionA.value || !diffVersionB.value))
    initDiffVersions()
}, { immediate: true })

const isSameVersion = computed(() => !!diffVersionA.value && diffVersionA.value === diffVersionB.value)

const supportedAudioLangs = computed(() => {
  const game = GameList.find(g => g.id === gameId.value)
  return game?.audioLangs ?? []
})

const browserAudioOptions = computed(() => {
  return supportedAudioLangs.value.map(lang => ({
    lang,
    label: AUDIO_LANG_LABELS[lang] ?? lang,
    active: activeAudioLangs.value.has(lang),
    loading: loadingAudioLangs.has(lang),
  }))
})

function hasDiffMainFileList(version: string) {
  return Object.hasOwn(diffVersionMainFileLists.value, version)
}

function hasDiffAudioFileList(version: string, lang: string) {
  return diffAudioFileLists.value[version]?.[lang] !== undefined
}

function mergeFiles(
  mainFiles: GameFileRecord[],
  audioLists: Record<string, GameFileRecord[]>,
  version: string,
) {
  const merged = [...mainFiles]
  const otherVersion = version === diffVersionA.value ? diffVersionB.value : diffVersionA.value
  for (const lang of activeAudioLangs.value) {
    // 两个版本都加载了该语言才合并: 只有一侧有数据时, 语音包文件会被误判成
    // 新增/删除 (对比的其实是同一批文件在两个版本里的差异)。
    if (!hasDiffAudioFileList(version, lang) || !otherVersion || !hasDiffAudioFileList(otherVersion, lang))
      continue
    const list = audioLists[lang]
    if (list)
      merged.push(...list)
  }
  return merged
}

async function loadDiffVersionFileList(version: string, force: boolean = false) {
  if (!force && hasDiffMainFileList(version))
    return

  const pendingTask = diffVersionLoadTasks.get(version)
  if (pendingTask)
    return pendingTask

  const { signal } = fileListController
  const task = (async () => {
    // 记下这次请求属于哪个游戏。切游戏后 resetDiffState() 会 abort,
    // 已经 in-flight 的请求回来照样会写 —— 而三个游戏都有 1.0.0 / 4.5.0
    // 这类相同版本号, 命中 hasDiffMainFileList 检查后就会拿上一个游戏的
    // 文件列表当对比结果。
    const gid = gameId.value
    const nextLoading = new Set(loadingDiffVersions.value)
    nextLoading.add(version)
    loadingDiffVersions.value = nextLoading
    diffVersionErrors.value = { ...diffVersionErrors.value, [version]: null }

    try {
      const fileList = await fetchFileList(gid, version, 'pkg_version', signal)
      if (signal.aborted || gid !== gameId.value)
        return
      diffVersionMainFileLists.value = {
        ...diffVersionMainFileLists.value,
        [version]: fileList,
      }
    }
    catch (e) {
      if (signal.aborted || gid !== gameId.value)
        return
      diffVersionErrors.value = {
        ...diffVersionErrors.value,
        [version]: (e as Error).message,
      }
    }
    finally {
      if (!signal.aborted) {
        const loading = new Set(loadingDiffVersions.value)
        loading.delete(version)
        loadingDiffVersions.value = loading
        diffVersionLoadTasks.delete(version)
      }
    }
  })()

  diffVersionLoadTasks.set(version, task)
  await task
}

async function ensureDiffAudioFileList(version: string, lang: string, force: boolean = false) {
  if (!force && hasDiffAudioFileList(version, lang))
    return

  const taskKey = `${version}:${lang}`
  const pendingTask = diffAudioLoadTasks.get(taskKey)
  if (pendingTask)
    return pendingTask

  const { signal } = fileListController
  const task = (async () => {
    const list = await fetchFileList(gameId.value, version, AUDIO_LANG_FILES[lang], signal)
    if (signal.aborted)
      return
    diffAudioFileLists.value = {
      ...diffAudioFileLists.value,
      [version]: {
        ...(diffAudioFileLists.value[version] ?? {}),
        [lang]: list,
      },
    }
  })()

  diffAudioLoadTasks.set(taskKey, task)

  try {
    await task
  }
  finally {
    if (!signal.aborted)
      diffAudioLoadTasks.delete(taskKey)
  }
}

async function loadDiffAudioLang(lang: string, force: boolean = false) {
  const a = diffVersionA.value
  const b = diffVersionB.value
  if (!a || !b)
    return

  const request = Symbol(lang)
  loadingAudioLangs.set(lang, request)
  const results = await Promise.allSettled(
    [...new Set([a, b])].map(version => ensureDiffAudioFileList(version, lang, force)),
  )
  // 期间又切了语言/版本: 这次请求的结果不再负责 UI 状态。
  if (loadingAudioLangs.get(lang) !== request)
    return
  loadingAudioLangs.delete(lang)
  if (results.some(result => result.status === 'rejected')) {
    const next = new Set(activeAudioLangs.value)
    next.delete(lang)
    activeAudioLangs.value = next
  }
}

async function loadDiffSources(force: boolean = false) {
  const signal = fileListController.signal
  const versions = [...new Set([diffVersionA.value, diffVersionB.value].filter(Boolean) as string[])]
  if (versions.length < 2)
    return

  await Promise.all(versions.map(version => loadDiffVersionFileList(version, force)))

  if (signal.aborted)
    return

  await Promise.all([...activeAudioLangs.value].map(lang => loadDiffAudioLang(lang, force)))
}

function toggleAudioLang(lang: string) {
  if (loadingAudioLangs.has(lang))
    return

  const active = new Set(activeAudioLangs.value)
  if (active.has(lang)) {
    active.delete(lang)
    activeAudioLangs.value = active
    return
  }

  active.add(lang)
  activeAudioLangs.value = active
  loadDiffAudioLang(lang)
}

watch([diffVersionA, diffVersionB], ([vA, vB], [oldA, oldB]) => {
  if (vA === oldA && vB === oldB)
    return
  if (vA && vB)
    loadDiffSources()
}, { immediate: true })

watch(dataRevision, () => {
  loadingAudioLangs.clear()
  resetDiffState()
  if (!sortedVersionListDesc.value.includes(diffVersionA.value ?? '') || !sortedVersionListDesc.value.includes(diffVersionB.value ?? ''))
    initDiffVersions()
  void loadDiffSources()
})

async function onDownloadChunkFile(payload: { file: GameFileRecord, version: string }) {
  const game = gameId.value
  const signal = fileListController.signal
  chunkDownloadError.value = null
  try {
    const manifests = await loadScopedManifests(chunkManifestCache, game, payload.version, signal, () => gameId.value, fetchChunkInfo)
    if (!manifests || signal.aborted || gameId.value !== game)
      return
    download.addChunkFileTask(payload.file, manifests, game, payload.version)
    download.openList()
  }
  catch (error) {
    if (!signal.aborted && gameId.value === game) {
      chunkDownloadError.value = (error as Error).message
      toast.show(`创建下载任务失败: ${(error as Error).message}`, 'error')
    }
  }
}

// 文件合并结果单独缓存: buildDiffSource 依赖 loadingDiffVersions, loading 每翻转
// 一次都会重建 source 对象; 合并若在 buildDiffSource 里就地做, files 数组引用
// 跟着变, FileBrowser 里上万条文件的全量排序和两个 Map 就被拖着重算一遍。
// (同 Files.vue 的 mergedFiles)
const mergedFilesA = computed(() => mergeFiles(
  diffVersionMainFileLists.value[diffVersionA.value ?? ''] ?? [],
  diffAudioFileLists.value[diffVersionA.value ?? ''] ?? {},
  diffVersionA.value ?? '',
))

const mergedFilesB = computed(() => mergeFiles(
  diffVersionMainFileLists.value[diffVersionB.value ?? ''] ?? [],
  diffAudioFileLists.value[diffVersionB.value ?? ''] ?? {},
  diffVersionB.value ?? '',
))

function buildDiffSource(version: string | null, files: GameFileRecord[]): FileBrowserSource | null {
  if (!version)
    return null
  const versionInfo = versionsQuery.data.value?.[version] ?? null
  return {
    version,
    files,
    isLoading: loadingDiffVersions.value.has(version),
    error: diffVersionErrors.value[version] ?? null,
    decompressedPath: versionInfo?.decompressed_path ?? null,
    hasChunk: !!versionInfo?.chunk,
    audioOptions: browserAudioOptions.value,
  }
}

const diffSourceA = computed(() => buildDiffSource(diffVersionA.value, mergedFilesA.value))
const diffSourceB = computed(() => buildDiffSource(diffVersionB.value, mergedFilesB.value))

function swapDiffVersions() {
  const temp = diffVersionA.value
  diffVersionA.value = diffVersionB.value
  diffVersionB.value = temp
}

function onBrowserLoad() {
  loadDiffSources(true)
}
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden">
    <div
      v-if="versionsQuery.isPending.value"
      aria-live="polite"
      class="flex h-full items-center justify-center text-gray-500"
    >
      <LucideLoader2 class="mr-2 h-5 w-5 animate-spin" />
      <span>加载版本列表...</span>
    </div>

    <ErrorState
      v-else-if="versionsQuery.isError.value"
      message="版本列表加载失败"
      :on-retry="() => versionsQuery.refetch()"
    />

    <template v-else-if="sortedVersionListDesc.length >= 2">
      <div class="shrink-0 border-b border-gray-200 bg-white px-4 py-3 dark:border-gray-700 dark:bg-gray-900">
        <div class="flex flex-wrap items-center gap-2">
          <span class="shrink-0 text-xs text-gray-500 dark:text-gray-400">基于</span>
          <DropdownSelect
            v-model="diffVersionA"
            :options="sortedVersionListDesc.map(ver => ({ value: ver, label: ver }))"
            placeholder="选择版本"
          >
            <template #trigger="{ label }">
              <span class="font-mono">{{ label }}</span>
            </template>
            <template #option="{ option }">
              <span class="mr-2 font-medium font-mono">{{ option.label }}</span>
              <TagBadge
                v-for="tag in versionTagsMap.get(option.value!)"
                :key="tag.label"
                :label="tag.label"
                :color="tag.color"
              />
            </template>
          </DropdownSelect>

          <span class="shrink-0 text-xs text-gray-500 dark:text-gray-400">对比</span>
          <DropdownSelect
            v-model="diffVersionB"
            :options="sortedVersionListDesc.map(ver => ({ value: ver, label: ver }))"
            placeholder="选择版本"
          >
            <template #trigger="{ label }">
              <span class="font-mono">{{ label }}</span>
            </template>
            <template #option="{ option }">
              <span class="mr-2 font-medium font-mono">{{ option.label }}</span>
              <TagBadge
                v-for="tag in versionTagsMap.get(option.value!)"
                :key="tag.label"
                :label="tag.label"
                :color="tag.color"
              />
            </template>
          </DropdownSelect>

          <button
            class="rounded-md border border-gray-200 bg-gray-50 p-1.5 text-gray-500 transition-colors hover:bg-gray-100 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-400 dark:hover:bg-gray-600"
            title="互换版本"
            aria-label="互换版本"
            @click="swapDiffVersions"
          >
            <LucideArrowLeftRight class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <p v-if="chunkDownloadError" role="alert" class="shrink-0 px-4 py-2 text-xs text-red-500">
        {{ chunkDownloadError }}
      </p>

      <div
        v-if="isSameVersion"
        class="flex min-h-0 flex-1 items-center justify-center text-gray-500"
      >
        <LucideFiles class="mr-2 h-5 w-5" />
        <span>请选择两个不同的版本进行对比</span>
      </div>

      <FileBrowser
        v-else-if="diffSourceA && diffSourceB"
        :key="gameId"
        :source-a="diffSourceA"
        :source-b="diffSourceB"
        @load="onBrowserLoad"
        @toggle-audio="toggleAudioLang"
        @download-chunk-file="onDownloadChunkFile"
      />
    </template>

    <div
      v-else
      class="flex h-full items-center justify-center text-gray-500"
    >
      <LucideFiles class="mr-2 h-5 w-5" />
      <span>至少需要两个版本才能进行文件对比</span>
    </div>
  </div>
</template>
