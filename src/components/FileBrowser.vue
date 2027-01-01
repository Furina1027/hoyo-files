<script setup lang="ts">
import type { FileBrowserAudioOption, FileBrowserSource, GameFileRecord } from '@/types'
import VirtualRows from '@/components/VirtualRows.vue'
import { useEscape } from '@/composables/useEscape'
import { formatBytes, highlightText } from '@/utils/file'

type ChangeType = 'added' | 'changed' | 'deleted' | 'unchanged'

interface BrowserFileItem {
  remoteName: string
  sourceA: GameFileRecord | null
  sourceB: GameFileRecord | null
  changeType: ChangeType
}

interface DiffFolderStats {
  added: number
  changed: number
  deleted: number
  sizeDelta: number
}

interface FileInfoPanelItem {
  key: string
  file: GameFileRecord
  version: string
  downloadUrl: string | null
  hasChunk: boolean
}

interface Props {
  sourceA: FileBrowserSource
  sourceB?: FileBrowserSource | null
}

const props = defineProps<Props>()

const emit = defineEmits<{
  load: []
  toggleAudio: [lang: string]
  downloadChunkFile: [payload: { file: GameFileRecord, version: string }]
}>()

const currentPath = ref<string[]>([])
const changeTypeFilter = ref<Exclude<ChangeType, 'unchanged'> | null>(null)
const selectedFilePath = ref<string | null>(null)
// diff 模式下默认隐藏未变更文件, 只看差异
const hideUnchanged = ref(true)

useEscape(() => {
  selectedFilePath.value = null
}, () => selectedFilePath.value !== null)

const searchInputRef = ref<HTMLInputElement | null>(null)

function scrollFocusedIntoView(event: FocusEvent) {
  (event.currentTarget as HTMLElement | null)?.scrollIntoView({ block: 'nearest' })
}

const sourceA = computed(() => props.sourceA)
const sourceB = computed(() => props.sourceB ?? null)
const isDiffMode = computed(() => !!props.sourceB)
const audioOptions = computed<FileBrowserAudioOption[]>(() => props.sourceA.audioOptions ?? props.sourceB?.audioOptions ?? [])
const isLoading = computed(() => props.sourceA.isLoading || !!props.sourceB?.isLoading)
const error = computed(() => props.sourceA.error || props.sourceB?.error || null)

// files 经这层 computed 解引用: sourceA 对象在父组件里每次状态变化都会重建,
// 但其中的 files 数组引用是稳定的 (父组件单独缓存了合并结果)。browserFiles
// /currentDirItems 只依赖数组引用, 不会因 loading 等状态翻转而全量重排。
const filesA = computed(() => props.sourceA.files)
const filesB = computed(() => props.sourceB?.files ?? [])

const searchQuery = ref('')
// 搜索防抖: 上万条文件的全量过滤每敲一个键跑一遍很浪费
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

function clearSearch() {
  searchQuery.value = ''
  nextTick(() => searchInputRef.value?.focus())
}

// 只在"数据集真的换了"时重置浏览状态。
// 只依赖 version(数据集身份): 切版本一定会命中; 而增删语音包、重新加载同版本
// 只是 files 数组内容变化, 不再把目录弹回根、清空搜索框、关掉详情面板。
// 语音包增删后的选中/目录修正由下面 watch(browserFiles) 负责。
watch(
  [() => props.sourceA.version, () => props.sourceB?.version ?? null],
  () => {
    currentPath.value = []
    searchQuery.value = ''
    debouncedQuery.value = ''
    changeTypeFilter.value = null
    selectedFilePath.value = null
  },
)

const browserFiles = computed<BrowserFileItem[]>(() => {
  if (!isDiffMode.value) {
    return [...filesA.value]
      .sort((a, b) => a.remoteName.localeCompare(b.remoteName))
      .map(file => ({
        remoteName: file.remoteName,
        sourceA: file,
        sourceB: null,
        changeType: 'unchanged' as const,
      }))
  }

  const sourceB = props.sourceB
  if (!sourceB)
    return []

  const mapA = new Map(filesA.value.map(file => [file.remoteName, file]))
  const mapB = new Map(filesB.value.map(file => [file.remoteName, file]))
  const result: BrowserFileItem[] = []

  for (const [remoteName, fileA] of mapA) {
    const fileB = mapB.get(remoteName)
    if (!fileB) {
      result.push({ remoteName, sourceA: fileA, sourceB: null, changeType: 'deleted' })
      continue
    }

    result.push({
      remoteName,
      sourceA: fileA,
      sourceB: fileB,
      changeType: fileA.md5 === fileB.md5 ? 'unchanged' : 'changed',
    })
  }

  for (const [remoteName, fileB] of mapB) {
    if (!mapA.has(remoteName))
      result.push({ remoteName, sourceA: null, sourceB: fileB, changeType: 'added' })
  }

  return result.sort((a, b) => a.remoteName.localeCompare(b.remoteName))
})

const browserFileMap = computed(() => new Map(browserFiles.value.map(file => [file.remoteName, file])))

// 选中项按路径派生, 不缓存对象: files 重新加载后详情面板始终对应列表里的最新记录,
// 选中的文件消失(如关掉语音包)时自动失效。
const selectedFile = computed(() => {
  const path = selectedFilePath.value
  return path ? browserFileMap.value.get(path) ?? null : null
})

watch(browserFiles, (files) => {
  if (!selectedFile.value)
    selectedFilePath.value = null

  // 关闭语音包后, 回退到仍有文件的最近一级目录。
  let path = currentPath.value
  while (path.length) {
    const prefix = `${path.join('/')}/`
    if (files.some(file => file.remoteName.startsWith(prefix)))
      break
    path = path.slice(0, -1)
  }
  currentPath.value = path
})

const fileStats = computed(() => {
  if (isDiffMode.value || !filesA.value.length)
    return null

  return {
    count: filesA.value.length,
    totalSize: filesA.value.reduce((sum, file) => sum + file.fileSize, 0),
  }
})

const diffStats = computed(() => {
  if (!isDiffMode.value)
    return null

  let added = 0
  let changed = 0
  let deleted = 0
  let totalSizeA = 0
  let totalSizeB = 0

  for (const file of browserFiles.value) {
    totalSizeA += file.sourceA?.fileSize ?? 0
    totalSizeB += file.sourceB?.fileSize ?? 0

    if (file.changeType === 'added')
      added++
    else if (file.changeType === 'changed')
      changed++
    else if (file.changeType === 'deleted')
      deleted++
  }

  return {
    added,
    changed,
    deleted,
    totalSizeA,
    totalSizeB,
    sizeDiff: totalSizeB - totalSizeA,
  }
})

function enterFolder(name: string) {
  currentPath.value = [...currentPath.value, name]
  selectedFilePath.value = null
}

function navigateTo(index: number) {
  currentPath.value = currentPath.value.slice(0, index)
  selectedFilePath.value = null
}

function selectFile(file: BrowserFileItem) {
  selectedFilePath.value = selectedFilePath.value === file.remoteName ? null : file.remoteName
}

function getFilename(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}

function getFileDisplaySize(file: BrowserFileItem) {
  if (!isDiffMode.value)
    return formatBytes(file.sourceA?.fileSize ?? 0)
  if (file.changeType === 'added')
    return `+${formatBytes(file.sourceB?.fileSize ?? 0)}`
  if (file.changeType === 'deleted')
    return `-${formatBytes(file.sourceA?.fileSize ?? 0)}`
  if (file.changeType === 'changed')
    return `${formatBytes(file.sourceA?.fileSize ?? 0)} → ${formatBytes(file.sourceB?.fileSize ?? 0)}`
  return formatBytes(file.sourceB?.fileSize ?? file.sourceA?.fileSize ?? 0)
}

function getFileColor(changeType: ChangeType) {
  if (changeType === 'added')
    return 'text-green-600 dark:text-green-400'
  if (changeType === 'changed')
    return 'text-blue-600 dark:text-blue-400'
  if (changeType === 'deleted')
    return 'text-red-600 dark:text-red-400'
  return 'text-gray-700 dark:text-gray-200'
}

function getChangeLabel(changeType: ChangeType) {
  if (changeType === 'added')
    return '新增'
  if (changeType === 'changed')
    return '变更'
  if (changeType === 'deleted')
    return '删除'
  return '未变更'
}

function getChangeBadgeClass(changeType: ChangeType) {
  if (changeType === 'added')
    return 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
  if (changeType === 'changed')
    return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400'
  if (changeType === 'deleted')
    return 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'
  return 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
}

function getFolderColor(stats: DiffFolderStats) {
  const total = stats.added + stats.changed + stats.deleted
  if (total === 0)
    return 'text-gray-700 dark:text-gray-200'
  if (stats.deleted === 0 && stats.changed === 0)
    return 'text-green-600 dark:text-green-400'
  if (stats.added === 0 && stats.changed === 0)
    return 'text-red-600 dark:text-red-400'
  return 'text-blue-600 dark:text-blue-400'
}

interface DirectoryNode {
  folders: Set<string>
  files: BrowserFileItem[]
  totalSize: number
  diffStats: DiffFolderStats
}

// 每条文件只更新它的祖先目录，不再对每个文件夹反复扫描完整列表。
const directoryIndex = computed(() => {
  const nodes = new Map<string, DirectoryNode>()
  function nodeFor(path: string) {
    let node = nodes.get(path)
    if (!node) {
      node = { folders: new Set(), files: [], totalSize: 0, diffStats: { added: 0, changed: 0, deleted: 0, sizeDelta: 0 } }
      nodes.set(path, node)
    }
    return node
  }
  for (const file of browserFiles.value) {
    const segments = file.remoteName.split('/')
    let directory = ''
    for (const segment of segments.slice(0, -1)) {
      const parent = nodeFor(directory)
      parent.folders.add(segment)
      directory = directory ? `${directory}/${segment}` : segment
      const node = nodeFor(directory)
      node.totalSize += file.sourceA?.fileSize ?? 0
      const stats = node.diffStats
      if (file.changeType === 'added')
        stats.added++
      else if (file.changeType === 'changed')
        stats.changed++
      else if (file.changeType === 'deleted')
        stats.deleted++
      if (file.changeType !== 'unchanged')
        stats.sizeDelta += (file.sourceB?.fileSize ?? 0) - (file.sourceA?.fileSize ?? 0)
    }
    nodeFor(directory).files.push(file)
  }
  return nodes
})

const currentDirItems = computed(() => {
  const directory = currentPath.value.join('/')
  const node = directoryIndex.value.get(directory)
  const prefix = directory ? `${directory}/` : ''
  const filter = changeTypeFilter.value
  const folders = [...(node?.folders ?? [])].sort((a, b) => a.localeCompare(b)).flatMap((name) => {
    const child = directoryIndex.value.get(prefix + name)!
    if (isDiffMode.value && filter && !child.diffStats[filter])
      return []
    if (isDiffMode.value && hideUnchanged.value && child.diffStats.added + child.diffStats.changed + child.diffStats.deleted === 0)
      return []
    return [{ name, normalStats: isDiffMode.value ? null : { directObjectCount: child.files.length + child.folders.size, totalSize: child.totalSize }, diffStats: isDiffMode.value ? child.diffStats : null }]
  })
  const files = (node?.files ?? []).filter((file) => {
    if (isDiffMode.value && filter && file.changeType !== filter)
      return false
    if (isDiffMode.value && hideUnchanged.value && file.changeType === 'unchanged')
      return false
    return true
  })
  return { folders, files }
})

const directoryRows = computed(() => [
  ...currentDirItems.value.folders.map(folder => ({ key: `dir-${folder.name}`, folder, file: null })),
  ...currentDirItems.value.files.map(file => ({ key: `file-${file.remoteName}`, folder: null, file })),
])

const shouldUseFlatList = computed(() => {
  return !!debouncedQuery.value.trim() || !!(isDiffMode.value && changeTypeFilter.value)
})

const flatResults = computed<BrowserFileItem[]>(() => {
  const query = debouncedQuery.value.trim().toLowerCase()
  if (!shouldUseFlatList.value)
    return []

  return browserFiles.value.filter((file) => {
    if (isDiffMode.value && changeTypeFilter.value && file.changeType !== changeTypeFilter.value)
      return false
    if (isDiffMode.value && hideUnchanged.value && file.changeType === 'unchanged')
      return false
    if (!query)
      return true
    return file.remoteName.toLowerCase().includes(query)
  })
})

function getFileDownloadUrl(source: FileBrowserSource | null | undefined, file: GameFileRecord | null) {
  if (!source?.decompressedPath || !file)
    return null
  const prefix = source.decompressedPath.endsWith('/') ? source.decompressedPath : `${source.decompressedPath}/`
  return `${prefix}${file.remoteName}`
}

const selectedSourceA = computed(() => selectedFile.value?.sourceA ?? null)
const selectedSourceB = computed(() => selectedFile.value?.sourceB ?? null)
const fileDownloadUrlA = computed(() => getFileDownloadUrl(sourceA.value, selectedSourceA.value))
const fileDownloadUrlB = computed(() => getFileDownloadUrl(sourceB.value, selectedSourceB.value))
const diffFileInfoPanels = computed<FileInfoPanelItem[]>(() => {
  const items: FileInfoPanelItem[] = []

  if (selectedSourceA.value) {
    items.push({
      key: 'sourceA',
      file: selectedSourceA.value,
      version: sourceA.value.version,
      downloadUrl: fileDownloadUrlA.value,
      hasChunk: sourceA.value.hasChunk,
    })
  }

  if (sourceB.value && selectedSourceB.value) {
    items.push({
      key: 'sourceB',
      file: selectedSourceB.value,
      version: sourceB.value.version,
      downloadUrl: fileDownloadUrlB.value,
      hasChunk: sourceB.value.hasChunk,
    })
  }

  return items
})
</script>

<template>
  <div class="flex min-h-0 flex-1 overflow-hidden">
    <div class="flex min-w-0 flex-1 flex-col border-r border-gray-200 dark:border-gray-700">
      <div class="flex shrink-0 items-center gap-2 border-b border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-800/50">
        <div class="relative flex-1">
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
        <template v-if="audioOptions.length">
          <div class="h-4 w-px bg-gray-200 dark:bg-gray-700" />
          <button
            v-for="option in audioOptions"
            :key="option.lang"
            class="flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition-colors focus:outline-none"
            :class="option.active
              ? 'border-blue-400 bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400'
              : 'border-gray-200 bg-white text-gray-500 hover:border-gray-300 hover:text-gray-700 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-400 dark:hover:text-gray-200'"
            :disabled="option.loading"
            :aria-pressed="option.active"
            @click="emit('toggleAudio', option.lang)"
          >
            <LucideLoader2 v-if="option.loading" class="h-3 w-3 animate-spin" />
            <LucideMusic v-else class="h-3 w-3" />
            {{ option.label }}
          </button>
        </template>
      </div>

      <div
        v-if="isDiffMode && diffStats"
        class="flex shrink-0 flex-wrap items-center gap-3 border-b border-gray-200 bg-white px-3 py-2 dark:border-gray-700 dark:bg-gray-900"
      >
        <span class="text-xs text-gray-500 dark:text-gray-400">
          {{ sourceA.version }} → {{ sourceB?.version }}
        </span>
        <button
          class="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors focus:outline-none"
          :class="changeTypeFilter === 'added'
            ? 'bg-green-500 text-white dark:bg-green-600'
            : 'bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/30 dark:text-green-400 dark:hover:bg-green-900/50'"
          @click="changeTypeFilter = changeTypeFilter === 'added' ? null : 'added'"
        >
          <LucidePlus class="h-3 w-3" />新增 {{ diffStats.added }}
        </button>
        <button
          class="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors focus:outline-none"
          :class="changeTypeFilter === 'changed'
            ? 'bg-blue-500 text-white dark:bg-blue-600'
            : 'bg-blue-100 text-blue-700 hover:bg-blue-200 dark:bg-blue-900/30 dark:text-blue-400 dark:hover:bg-blue-900/50'"
          @click="changeTypeFilter = changeTypeFilter === 'changed' ? null : 'changed'"
        >
          <LucideRefreshCw class="h-3 w-3" />变更 {{ diffStats.changed }}
        </button>
        <button
          class="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors focus:outline-none"
          :class="changeTypeFilter === 'deleted'
            ? 'bg-red-500 text-white dark:bg-red-600'
            : 'bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-900/30 dark:text-red-400 dark:hover:bg-red-900/50'"
          @click="changeTypeFilter = changeTypeFilter === 'deleted' ? null : 'deleted'"
        >
          <LucideTrash2 class="h-3 w-3" />删除 {{ diffStats.deleted }}
        </button>
        <button
          type="button"
          class="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors focus:outline-none"
          :class="hideUnchanged
            ? 'bg-gray-800 text-white dark:bg-gray-200 dark:text-gray-900'
            : 'bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
          :aria-pressed="hideUnchanged"
          @click="hideUnchanged = !hideUnchanged"
        >
          隐藏未变更
        </button>
        <div class="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
          <span class="text-gray-400 dark:text-gray-500">{{ formatBytes(diffStats.totalSizeA) }}</span>
          <LucideArrowRight class="h-3 w-3 shrink-0" />
          <span>{{ formatBytes(diffStats.totalSizeB) }}</span>
          <span
            class="font-medium"
            :class="diffStats.sizeDiff > 0
              ? 'text-green-600 dark:text-green-400'
              : diffStats.sizeDiff < 0
                ? 'text-red-500 dark:text-red-400'
                : 'text-gray-400 dark:text-gray-500'"
          >
            {{ diffStats.sizeDiff > 0 ? '+' : diffStats.sizeDiff < 0 ? '-' : '' }}{{ formatBytes(Math.abs(diffStats.sizeDiff)) }}
          </span>
        </div>
      </div>

      <div
        v-if="!isDiffMode && fileStats"
        class="flex shrink-0 items-center gap-4 border-b border-gray-200 bg-white px-3 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-900/50"
      >
        <div class="flex items-center gap-1.5">
          <LucideFiles class="h-3.5 w-3.5 text-blue-500" />
          <span class="text-gray-500 dark:text-gray-400">文件总数</span>
          <span class="font-semibold text-gray-800 dark:text-gray-100">{{ fileStats.count.toLocaleString() }}</span>
        </div>
        <div class="flex items-center gap-1.5">
          <LucideHardDrive class="h-3.5 w-3.5 text-green-500" />
          <span class="text-gray-500 dark:text-gray-400">总大小</span>
          <span class="font-semibold text-gray-800 dark:text-gray-100">{{ formatBytes(fileStats.totalSize) }}</span>
        </div>
      </div>

      <div
        v-if="isLoading"
        class="flex flex-1 items-center justify-center text-gray-400 dark:text-gray-500"
      >
        <LucideLoader2 class="mr-2 h-5 w-5 animate-spin" />
        <span>{{ isDiffMode ? '加载对比文件列表...' : '加载文件列表...' }}</span>
      </div>

      <ErrorState
        v-else-if="error"
        :message="isDiffMode ? '文件对比加载失败' : '文件列表加载失败'"
        :on-retry="() => emit('load')"
      />

      <template v-else-if="browserFiles.length">
        <template v-if="shouldUseFlatList">
          <div class="shrink-0 border-b border-gray-200 px-3 py-1.5 text-xs text-gray-400 dark:border-gray-700 dark:text-gray-500">
            {{ searchQuery.trim() ? '找到' : '筛选到' }} {{ flatResults.length.toLocaleString() }} 个文件
          </div>
          <VirtualRows v-if="flatResults.length" :items="flatResults" :item-key="file => file.remoteName" :row-height="40">
            <template #default="{ item: file }">
              <div
                role="button"
                tabindex="0"
                class="flex h-full cursor-pointer items-center gap-2 border-b border-gray-100 px-3 py-2 text-sm hover:bg-gray-50 focus-visible:bg-gray-50 dark:border-gray-800 dark:hover:bg-gray-800/60"
                :class="selectedFile?.remoteName === file.remoteName ? 'bg-blue-50 dark:bg-blue-900/20' : ''"
                @click="selectFile(file)"
                @keydown.enter.prevent="selectFile(file)"
                @keydown.space.prevent="selectFile(file)"
                @focus="scrollFocusedIntoView"
              >
                <LucideFile class="h-4 w-4 shrink-0 text-gray-400" />
                <span class="min-w-0 truncate text-xs" :title="file.remoteName" :class="getFileColor(file.changeType)" v-html="highlightText(file.remoteName, searchQuery)" />
                <span class="ml-auto shrink-0 text-xs text-gray-400 dark:text-gray-500">{{ getFileDisplaySize(file) }}</span>
              </div>
            </template>
          </VirtualRows>
          <div v-else class="py-8 text-center text-sm text-gray-400 dark:text-gray-500">
            无匹配文件
          </div>
        </template>

        <template v-else>
          <div class="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-gray-200 px-3 py-1.5 dark:border-gray-700">
            <button
              class="shrink-0 text-xs text-blue-500 hover:underline focus:outline-none dark:text-blue-400"
              @click="navigateTo(0)"
            >
              根目录
            </button>
            <template v-for="(seg, i) in currentPath" :key="i">
              <LucideChevronRight class="h-3 w-3 shrink-0 text-gray-400" />
              <button
                class="shrink-0 text-xs text-blue-500 hover:underline focus:outline-none dark:text-blue-400"
                :class="i === currentPath.length - 1 ? 'pointer-events-none text-gray-600 dark:text-gray-300' : ''"
                @click="navigateTo(i + 1)"
              >
                {{ seg }}
              </button>
            </template>
          </div>

          <VirtualRows v-if="directoryRows.length" :items="directoryRows" :item-key="row => row.key" :row-height="40">
            <template #default="{ item: row }">
              <div
                v-if="row.folder"
                role="button"
                tabindex="0"
                class="flex h-full cursor-pointer items-center gap-2 border-b border-gray-100 px-3 py-2 hover:bg-gray-50 focus-visible:bg-gray-50 dark:border-gray-800 dark:hover:bg-gray-800/60"
                @click="enterFolder(row.folder.name)"
                @keydown.enter.prevent="enterFolder(row.folder.name)"
                @keydown.space.prevent="enterFolder(row.folder.name)"
                @focus="scrollFocusedIntoView"
              >
                <LucideFolder class="h-4 w-4 shrink-0 text-yellow-400" />
                <span
                  class="text-sm"
                  :class="row.folder.diffStats ? `font-medium ${getFolderColor(row.folder.diffStats)}` : 'text-gray-700 dark:text-gray-200'"
                >
                  {{ row.folder.name }}
                </span>
                <span v-if="row.folder.normalStats" class="text-xs text-gray-500 dark:text-gray-400">{{ row.folder.normalStats.directObjectCount }}</span>
                <div v-if="row.folder.diffStats" class="ml-1 flex items-center gap-1.5 text-xs">
                  <span v-if="row.folder.diffStats.added > 0" class="text-green-600 dark:text-green-400">+{{ row.folder.diffStats.added }}</span>
                  <span v-if="row.folder.diffStats.changed > 0" class="text-blue-500 dark:text-blue-400">~{{ row.folder.diffStats.changed }}</span>
                  <span v-if="row.folder.diffStats.deleted > 0" class="text-red-500 dark:text-red-400">-{{ row.folder.diffStats.deleted }}</span>
                </div>
                <span
                  class="ml-auto shrink-0 text-xs"
                  :class="row.folder.diffStats
                    ? row.folder.diffStats.sizeDelta > 0
                      ? 'font-medium text-green-600 dark:text-green-400'
                      : row.folder.diffStats.sizeDelta < 0
                        ? 'font-medium text-red-500 dark:text-red-400'
                        : 'text-gray-400 dark:text-gray-500'
                    : 'text-gray-400 dark:text-gray-500'"
                >
                  <template v-if="row.folder.normalStats">
                    {{ formatBytes(row.folder.normalStats.totalSize) }}
                  </template>
                  <template v-else-if="row.folder.diffStats && row.folder.diffStats.sizeDelta !== 0">
                    {{ row.folder.diffStats.sizeDelta > 0 ? '+' : '-' }}{{ formatBytes(Math.abs(row.folder.diffStats.sizeDelta)) }}
                  </template>
                  <template v-else>-</template>
                </span>
              </div>

              <div
                v-else-if="row.file"
                role="button"
                tabindex="0"
                class="flex h-full cursor-pointer items-center gap-2 border-b border-gray-100 px-3 py-2 hover:bg-gray-50 focus-visible:bg-gray-50 dark:border-gray-800 dark:hover:bg-gray-800/60"
                :class="selectedFile?.remoteName === row.file.remoteName ? 'bg-blue-50 dark:bg-blue-900/20' : ''"
                @click="selectFile(row.file)"
                @keydown.enter.prevent="selectFile(row.file)"
                @keydown.space.prevent="selectFile(row.file)"
                @focus="scrollFocusedIntoView"
              >
                <LucideFile class="h-4 w-4 shrink-0 text-gray-400" />
                <div class="min-w-0 flex-1">
                  <span class="min-w-0 truncate text-sm" :class="getFileColor(row.file.changeType)">
                    {{ getFilename(row.file.remoteName) }}
                  </span>
                </div>
                <span class="ml-auto shrink-0 text-xs text-gray-400 dark:text-gray-500">{{ getFileDisplaySize(row.file) }}</span>
              </div>
            </template>
          </VirtualRows>
          <div
            v-else
            class="py-8 text-center text-sm text-gray-400 dark:text-gray-500"
          >
            此目录为空
          </div>
        </template>
      </template>

      <div
        v-else
        class="flex flex-1 flex-col items-center justify-center gap-3 text-gray-400 dark:text-gray-500"
      >
        <LucideFiles class="h-8 w-8" />
        <p class="text-sm">
          {{ isDiffMode ? '暂无可对比文件' : '尚未加载文件列表' }}
        </p>
        <button
          class="flex items-center gap-1.5 rounded-lg bg-blue-500 px-4 py-2 text-sm text-white hover:bg-blue-600 focus:outline-none dark:bg-blue-600 dark:hover:bg-blue-700"
          @click="emit('load')"
        >
          <LucideDownload class="h-4 w-4" />
          {{ isDiffMode ? '重新加载对比' : '加载文件列表' }}
        </button>
      </div>
    </div>

    <div
      v-if="selectedFile"
      class="fixed inset-0 z-50 flex flex-col border-l border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800 lg:relative lg:inset-auto lg:z-auto lg:w-80 lg:shrink-0 lg:dark:bg-gray-800/30"
    >
      <div class="flex items-center justify-between border-b border-gray-200 px-3 py-2 dark:border-gray-700">
        <div class="flex items-center gap-2">
          <span class="text-xs font-medium text-gray-600 dark:text-gray-300">文件详情</span>
          <span
            v-if="isDiffMode"
            class="rounded px-1.5 py-0.5 text-[10px] font-medium"
            :class="getChangeBadgeClass(selectedFile.changeType)"
          >
            {{ getChangeLabel(selectedFile.changeType) }}
          </span>
        </div>
        <button
          class="rounded p-0.5 text-gray-400 hover:text-gray-600 focus:outline-none dark:hover:text-gray-200"
          aria-label="关闭详情"
          @click="selectedFilePath = null"
        >
          <LucideX class="h-4 w-4" />
        </button>
      </div>
      <div class="min-h-0 flex-1 overflow-y-auto p-3">
        <div class="space-y-3">
          <div>
            <p class="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">
              文件路径
            </p>
            <p class="break-all text-xs text-gray-700 dark:text-gray-200">
              {{ selectedFile.remoteName }}
            </p>
          </div>

          <template v-if="!isDiffMode && selectedSourceA">
            <FileInfoPanel
              :file="selectedSourceA"
              :download-url="fileDownloadUrlA"
              :has-chunk="sourceA.hasChunk"
              :version="sourceA.version"
              @download-chunk-file="emit('downloadChunkFile', $event)"
            />
          </template>

          <template v-else>
            <FileInfoPanel
              v-for="panel in diffFileInfoPanels"
              :key="panel.key"
              :file="panel.file"
              :title="`版本 ${panel.version}`"
              :download-url="panel.downloadUrl"
              :has-chunk="panel.hasChunk"
              :version="panel.version"
              boxed
              @download-chunk-file="emit('downloadChunkFile', $event)"
            />
          </template>
        </div>
      </div>
    </div>
  </div>
</template>
