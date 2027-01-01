<script setup lang="ts">
import type { PredownloadDirData, PredownloadSummary } from '@/api/predownload'
import { useQueryClient } from '@tanstack/vue-query'
import { invalidateGameData } from '@/api/files'
import { usePredownloadDir, usePredownloadSummary } from '@/api/predownload'
import VirtualRows from '@/components/VirtualRows.vue'
import { API_BASE } from '@/constants/core'
import { downloadChunks } from '@/utils/chunk'
import { createDownloadSink } from '@/utils/downloadFile'
import { formatBytes } from '@/utils/file'
import { compareSemver } from '@/utils/semver'

const route = useRoute()
const gameId = computed(() => route.params.gameId as string)
const queryClient = useQueryClient()

const summaryQuery = usePredownloadSummary(gameId)
const refreshing = ref(false)
const refreshError = ref<string | null>(null)
const refreshResult = ref<string | null>(null)

const summary = computed<PredownloadSummary | null>(() => summaryQuery.data.value ?? null)

const activeTag = ref<string | null>(null)
const searchQuery = ref('')
const changeTypeFilter = ref<'added' | 'modified' | 'deleted' | null>(null)
const currentPath = ref<string[]>([])
const searchOffset = ref(0)

// 「更新前版本」可选项, 按 semver 降序 (最新在前)。
// payload 里的 tags 顺序来自官方 manifest 中 patch 条目的出现次序 (refresh.mjs
// 里 Object.keys(diffs)), 那是外部数据决定的 incidental 顺序, 不能依赖 ——
// 之前这里取 tags.at(-1) 当默认值, 在 tags 本就降序的 hk4e/nap 上会选中最旧的
// 那个 (预下载 7.1 时默认 6.7 而非 7.0)。
const sortedTags = computed(() =>
  summary.value ? [...summary.value.tags].sort((a, b) => compareSemver(b, a)) : [],
)

watch(summary, (value) => {
  if (!value) {
    activeTag.value = null
    return
  }
  if (!activeTag.value || !value.tags.includes(activeTag.value))
    activeTag.value = sortedTags.value[0] ?? null
}, { immediate: true })

watch([gameId, activeTag, searchQuery, changeTypeFilter], () => {
  currentPath.value = []
  searchOffset.value = 0
})

const dirQuery = usePredownloadDir(gameId, activeTag, currentPath, searchQuery, changeTypeFilter, searchOffset)
const dirData = computed(() => dirQuery.data.value)

async function handleRefresh() {
  const game = gameId.value
  refreshing.value = true
  refreshError.value = null
  refreshResult.value = null
  try {
    const res = await fetch(`${API_BASE}/api/refresh/${game}`, { method: 'POST' })
    const data = await res.json()
    if (res.ok)
      await invalidateGameData(queryClient, game)
    if (game !== gameId.value)
      return
    if (data.error)
      refreshError.value = data.error
    else if (data.predownload?.error)
      refreshError.value = data.predownload.error
    else
      refreshResult.value = data.predownload?.tag ? `已更新为预下载 ${data.predownload.tag}` : '已刷新 (当前无预下载)'
  }
  catch (err) {
    refreshError.value = (err as Error).message
  }
  finally {
    refreshing.value = false
  }
}

const activeStats = computed(() => {
  if (!summary.value || !activeTag.value)
    return null
  return summary.value.stats[activeTag.value] ?? null
})

const TYPE_META: Record<string, { label: string, badge: string }> = {
  added: { label: '新增', badge: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300' },
  modified: { label: '修改', badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  deleted: { label: '删除', badge: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
}

const filterOptions: { value: 'added' | 'modified' | 'deleted' | null, label: string, color: string }[] = [
  { value: null, label: '全部', color: '' },
  { value: 'added', label: '新增', color: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300' },
  { value: 'modified', label: '修改', color: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  { value: 'deleted', label: '删除', color: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
]

const visibleDirs = computed(() => {
  const dirs = dirData.value?.dirs ?? []
  if (!changeTypeFilter.value)
    return dirs
  return dirs.filter(d => d[changeTypeFilter.value!] > 0)
})

const visibleFiles = computed(() => {
  const files = dirData.value?.files ?? []
  if (!changeTypeFilter.value)
    return files
  return files.filter(f => f.type === changeTypeFilter.value)
})

// 目录在前、文件在后合成一份交给虚拟列表; 大目录可能上千行, 全量渲染会把滚动拖卡
const browseRows = computed(() => [
  ...visibleDirs.value.map(dir => ({ key: `d:${dir.name}`, kind: 'dir' as const, dir })),
  ...visibleFiles.value.map(file => ({ key: `f:${file.file}`, kind: 'file' as const, file })),
])

// ---- 选中文件 (详情面板, 与文件列表页一致) ----

const selectedFile = ref<(PredownloadDirData['files'][number]) | null>(null)

function selectFile(file: PredownloadDirData['files'][number]) {
  selectedFile.value = selectedFile.value?.file === file.file ? null : file
}

watch([gameId, activeTag, searchQuery, changeTypeFilter, currentPath, searchOffset], () => {
  selectedFile.value = null
  clearSelection()
})

function getFilename(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}

// ---- 批量选择 ----

const selectedFiles = ref<Set<string>>(new Set())
const selectedDirs = ref<Set<string>>(new Set())

const selectedCount = computed(() => selectedFiles.value.size + selectedDirs.value.size)
const selectedSize = computed(() => {
  let total = 0
  const files = dirData.value?.files ?? []
  const fileById = new Map(files.map(f => [f.file, f]))
  for (const f of selectedFiles.value)
    total += fileById.get(f)?.size ?? 0
  // 目录选中: 累加当前视图可见目录的累计大小 (服务器端会精确计算)
  const dirs = dirData.value?.dirs ?? []
  for (const d of dirs) {
    if (selectedDirs.value.has([...currentPath.value, d.name].join('/')))
      total += d.download_size ?? d.size
  }
  return total
})

function toggleFile(file: string) {
  if (!visibleFiles.value.some(item => item.file === file && item.type !== 'deleted'))
    return
  const next = new Set(selectedFiles.value)
  if (next.has(file))
    next.delete(file)
  else
    next.add(file)
  selectedFiles.value = next
}

function toggleDir(name: string) {
  if (!visibleDirs.value.some(dir => dir.name === name && dir.added + dir.modified > 0))
    return
  const key = [...currentPath.value, name].join('/')
  const next = new Set(selectedDirs.value)
  if (next.has(key))
    next.delete(key)
  else
    next.add(key)
  selectedDirs.value = next
}

function toggleAllVisible() {
  const fnext = new Set(selectedFiles.value)
  const dnext = new Set(selectedDirs.value)
  const visibleFilesList = visibleFiles.value.filter(file => file.type !== 'deleted')
  const visibleDirsList = visibleDirs.value.filter(dir => dir.added + dir.modified > 0)
  // 全部选中时点击 → 全不选; 否则全部选中
  const allSelected = visibleFilesList.every(f => fnext.has(f.file))
    && visibleDirsList.every(d => dnext.has([...currentPath.value, d.name].join('/')))
  if (allSelected) {
    for (const f of visibleFilesList)
      fnext.delete(f.file)
    for (const d of visibleDirsList)
      dnext.delete([...currentPath.value, d.name].join('/'))
  }
  else {
    for (const f of visibleFilesList)
      fnext.add(f.file)
    for (const d of visibleDirsList)
      dnext.add([...currentPath.value, d.name].join('/'))
  }
  selectedFiles.value = fnext
  selectedDirs.value = dnext
}

function clearSelection() {
  selectedFiles.value = new Set()
  selectedDirs.value = new Set()
}

// ---- 下载 ----

const downloading = ref(false)
const downloadResult = ref<{ ok: number, failed: number, skipped: number, outputDir?: string, errors: { file: string, error: string }[] } | null>(null)
const downloadProgress = ref<{ processed: number, total: number, current: string, kind: string, status: string, error?: string } | null>(null)
const singleDownloading = ref<Set<string>>(new Set())
const downloadControllers = new Set<AbortController>()

function abortDownloads() {
  for (const controller of downloadControllers)
    controller.abort()
  downloadControllers.clear()
}

watch(gameId, abortDownloads)
onBeforeUnmount(abortDownloads)

function gameDir() {
  return localStorage.getItem(`game_dir_${gameId.value}`) || ''
}

function downloadContext() {
  return { game: gameId.value, tag: activeTag.value, buildId: summary.value?.build_id, gameDirectory: gameDir() }
}

/** 单文件下载: 优先浏览器端 chunk 直下 (与文件列表页相同, 无需本地客户端文件) */
async function handleSingleDownload(filePath: string) {
  const filename = filePath.slice(filePath.lastIndexOf('/') + 1)
  const context = downloadContext()
  const controller = new AbortController()
  downloadControllers.add(controller)
  const next = new Set(singleDownloading.value)
  next.add(filePath)
  singleDownloading.value = next
  try {
    let info: { chunks: { id: string, offset: number, compressed_size: number, uncompressed_size: number, compressed_md5: string, uncompressed_md5: string }[], url_prefix: string, url_suffix?: string, size: number, md5: string } | null = null
    try {
      const params = new URLSearchParams({ file: filePath, tag: context.tag ?? '', build_id: context.buildId ?? '' })
      const res = await fetch(`${API_BASE}/api/predownload-chunkinfo/${context.game}?${params}`, { signal: controller.signal })
      if (res.ok)
        info = await res.json()
    }
    catch { /* 回退服务器下载 */ }
    controller.signal.throwIfAborted()

    if (info?.chunks && info.url_prefix && info.md5) {
      // 浏览器端直下 (与文件列表页相同); 失败 (如沙箱无法访问 CDN) 则回退服务器下载
      const sink = await createDownloadSink(filename, 'application/octet-stream', info.size)
      try {
        const chunks = [...info.chunks].sort((a, b) => a.offset - b.offset)
        await downloadChunks(
          chunks.map(c => ({ id: c.id, checksum: c.uncompressed_md5, compressedChecksum: c.compressed_md5, offset: c.offset, compressedSize: c.compressed_size, uncompressedSize: c.uncompressed_size })),
          info.url_prefix,
          controller.signal,
          bytes => sink.write(bytes),
          { size: info.size, checksum: info.md5, urlSuffix: info.url_suffix },
        )
        controller.signal.throwIfAborted()
        await sink.finish(controller.signal)
        downloadResult.value = { ok: 1, failed: 0, skipped: 0, errors: [] }
      }
      catch {
        await sink.abort()
        controller.signal.throwIfAborted()
        await handleDownload([filePath], null, filePath, null, context)
      }
    }
    else {
      // 目标版本 chunk 数据不可用 → 服务器 diff 重建
      await handleDownload([filePath], null, filePath, null, context)
    }
  }
  catch (err) {
    if (!controller.signal.aborted)
      downloadResult.value = { ok: 0, failed: 1, skipped: 0, errors: [{ file: filePath, error: (err as Error).message }] }
  }
  finally {
    downloadControllers.delete(controller)
    const next2 = new Set(singleDownloading.value)
    next2.delete(filePath)
    singleDownloading.value = next2
  }
}

/** 批量下载选中项: 服务器统一处理 (chunk 直下 + diff 回退, 与"下载全部"一致) */
async function handleDownloadSelected() {
  const files = [...selectedFiles.value]
  const dirs = [...selectedDirs.value]
  if (files.length === 0 && dirs.length === 0)
    return
  const kind = changeTypeFilter.value
  if (kind === 'deleted')
    return
  await handleDownload(files.length ? files : null, dirs.length ? dirs : null, `选中 (${files.length + dirs.length})`, kind)
}

async function handleDownload(files: string[] | null, dirs: string[] | null, label: string, kinds?: string | null, context = downloadContext()) {
  const controller = new AbortController()
  downloadControllers.add(controller)
  downloading.value = true
  downloadResult.value = null
  downloadProgress.value = null
  try {
    const res = await fetch(`${API_BASE}/api/predownload-download/${context.game}`, {
      method: 'POST',
      // 不带 Content-Type: 保持简单请求, 避免 CORS preflight (IAB 沙箱 preflight 会挂起)
      body: JSON.stringify({ files, dirs, kinds: kinds ?? null, tag: context.tag, build_id: context.buildId, game_dir: context.gameDirectory || null }),
      signal: controller.signal,
    })
    if (!res.ok)
      throw new Error((await res.text()) || `HTTP ${res.status}`)

    // 服务器以 NDJSON 流式返回进度; 每行: {type:'progress'|'done'|'error', ...}
    const reader = res.body?.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let done: { ok?: { skipped?: boolean }[], failed?: { file: string, error: string }[], output_dir?: string } | null = null
    let streamError: string | null = null

    if (reader) {
      for (;;) {
        const { done: finished, value } = await reader.read()
        if (finished)
          break
        buffer += decoder.decode(value, { stream: true })
        let nl = buffer.indexOf('\n')
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim()
          buffer = buffer.slice(nl + 1)
          nl = buffer.indexOf('\n')
          if (!line)
            continue
          try {
            const msg = JSON.parse(line)
            if (msg.type === 'progress') {
              downloadProgress.value = {
                processed: msg.processed,
                total: msg.total,
                current: msg.current,
                kind: msg.kind,
                status: msg.status,
                error: msg.error,
              }
            }
            else if (msg.type === 'done') {
              done = msg
            }
            else if (msg.type === 'error') {
              streamError = msg.error
            }
          }
          catch { /* 忽略坏行 */ }
        }
      }
    }

    if (streamError)
      throw new Error(streamError)
    if (!done)
      throw new Error('下载响应提前结束，未收到最终结果')
    const doneResult = done ?? {}
    downloadResult.value = {
      ok: (doneResult.ok?.length ?? 0),
      failed: (doneResult.failed?.length ?? 0),
      skipped: (doneResult.ok?.filter(x => x.skipped).length ?? 0),
      outputDir: doneResult.output_dir,
      errors: doneResult.failed ?? [],
    }
  }
  catch (err) {
    if (!controller.signal.aborted)
      downloadResult.value = { ok: 0, failed: 1, skipped: 0, errors: [{ file: label, error: (err as Error).message }] }
  }
  finally {
    downloadControllers.delete(controller)
    downloading.value = false
  }
}
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden">
    <div
      v-if="summaryQuery.isPending.value"
      class="flex h-full items-center justify-center text-gray-400 dark:text-gray-500"
    >
      <LucideLoader2 class="mr-2 h-5 w-5 animate-spin" />
      <span>加载预下载数据...</span>
    </div>

    <div
      v-else-if="summaryQuery.isError.value"
      class="flex h-full items-center justify-center text-red-500"
    >
      <LucideAlertCircle class="mr-2 h-5 w-5" />
      <span>预下载数据加载失败: {{ summaryQuery.error.value?.message }}</span>
    </div>

    <div
      v-else-if="!summary"
      class="flex h-full flex-col items-center justify-center gap-3 text-gray-400 dark:text-gray-500"
    >
      <div class="flex items-center">
        <LucideCloudDownload class="mr-2 h-5 w-5" />
        <span>暂无预下载数据</span>
      </div>
      <button
        class="flex items-center gap-1.5 rounded-md border border-blue-200 px-3 py-1.5 text-sm font-medium text-blue-600 transition-colors hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-blue-800/50 dark:text-blue-400 dark:hover:bg-blue-900/20"
        :disabled="refreshing"
        @click="handleRefresh"
      >
        <LucideLoader2 v-if="refreshing" class="h-3.5 w-3.5 animate-spin" />
        <LucideRefreshCw v-else class="h-3.5 w-3.5" />
        {{ refreshing ? '刷新中...' : '从官方接口刷新' }}
      </button>
      <p v-if="refreshError" class="text-xs text-red-500">
        {{ refreshError }}
      </p>
    </div>

    <template v-else>
      <!-- 顶部信息条 -->
      <div class="shrink-0 border-b border-gray-200 bg-white px-4 py-3 dark:border-gray-700 dark:bg-gray-900">
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span class="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-3 py-1 text-sm font-medium text-blue-700 dark:bg-blue-900/30 dark:text-blue-300">
            <LucideCloudDownload class="h-3.5 w-3.5" />
            预下载 {{ summary.predownload_version }}
          </span>
          <span class="text-sm text-gray-600 dark:text-gray-300">
            基于当前版本
            <span class="font-mono font-semibold">{{ summary.current_version }}</span>
          </span>
          <span v-if="summary.build_id" class="font-mono text-xs text-gray-400 dark:text-gray-500">
            build: {{ summary.build_id }}
          </span>
          <span v-if="summary.generated_at" class="text-xs text-gray-400 dark:text-gray-500">
            生成于 {{ new Date(summary.generated_at).toLocaleString() }}
          </span>
          <span class="ml-auto flex items-center gap-2">
            <span v-if="refreshResult" class="text-xs text-green-600 dark:text-green-400">{{ refreshResult }}</span>
            <span v-if="refreshError" class="text-xs text-red-500">{{ refreshError }}</span>
            <button
              class="flex items-center gap-1 rounded-md border border-blue-200 px-2.5 py-1 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-blue-800/50 dark:text-blue-400 dark:hover:bg-blue-900/20"
              :disabled="refreshing"
              @click="handleRefresh"
            >
              <LucideLoader2 v-if="refreshing" class="h-3 w-3 animate-spin" />
              <LucideRefreshCw v-else class="h-3 w-3" />
              {{ refreshing ? '刷新中...' : '刷新数据' }}
            </button>
          </span>
        </div>

        <!-- 旧版本 tag 切换 -->
        <div v-if="sortedTags.length > 1" class="mt-2.5 flex flex-wrap items-center gap-1.5">
          <span class="text-xs text-gray-400 dark:text-gray-500">更新前版本:</span>
          <button
            v-for="tag in sortedTags"
            :key="tag"
            class="rounded-full px-2.5 py-0.5 font-mono text-xs font-medium transition-colors"
            :class="activeTag === tag
              ? 'bg-blue-600 text-white'
              : 'bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
            @click="activeTag = tag"
          >
            {{ tag }}
          </button>
        </div>

        <!-- 统计 + 下载全部 -->
        <div v-if="activeStats" class="mt-3 flex flex-wrap items-end gap-3">
          <div class="grid flex-1 grid-cols-3 gap-3 sm:max-w-lg">
            <div class="rounded-lg border border-green-200 bg-green-50 px-3 py-2 dark:border-green-700/50 dark:bg-green-900/20">
              <p class="text-xs text-green-600 dark:text-green-400">
                新增文件
              </p>
              <p class="mt-0.5 text-lg font-bold text-green-700 dark:text-green-300">
                {{ activeStats.added }}
                <span class="text-xs font-normal opacity-70">{{ formatBytes(activeStats.added_size) }}</span>
              </p>
            </div>
            <div class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 dark:border-amber-700/50 dark:bg-amber-900/20">
              <p class="text-xs text-amber-600 dark:text-amber-400">
                修改文件
              </p>
              <p class="mt-0.5 text-lg font-bold text-amber-700 dark:text-amber-300">
                {{ activeStats.modified }}
                <span class="text-xs font-normal opacity-70">{{ formatBytes(activeStats.modified_size) }}</span>
              </p>
            </div>
            <div class="rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-700/50 dark:bg-red-900/20">
              <p class="text-xs text-red-600 dark:text-red-400">
                删除文件
              </p>
              <p class="mt-0.5 text-lg font-bold text-red-700 dark:text-red-300">
                {{ activeStats.deleted }}
                <span class="text-xs font-normal opacity-70">{{ formatBytes(activeStats.deleted_size) }}</span>
              </p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2 pb-0.5">
            <span v-if="!gameDir()" class="text-[11px] text-amber-500">
              目标版本无 chunk 数据时, 修改文件需配置游戏安装路径
            </span>
            <button
              class="flex items-center gap-1.5 rounded-md bg-green-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-green-500 disabled:cursor-not-allowed disabled:opacity-50"
              :disabled="downloading || activeStats.added === 0"
              @click="handleDownload(null, null, '新增', 'added')"
            >
              <LucideLoader2 v-if="downloading" class="h-3.5 w-3.5 animate-spin" />
              <LucideDownload v-else class="h-3.5 w-3.5" />
              下载新增 ({{ activeStats.added }})
            </button>
            <button
              class="flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-50"
              :disabled="downloading || activeStats.modified === 0"
              @click="handleDownload(null, null, '修改', 'modified')"
            >
              <LucideLoader2 v-if="downloading" class="h-3.5 w-3.5 animate-spin" />
              <LucideDownload v-else class="h-3.5 w-3.5" />
              下载修改 ({{ activeStats.modified }})
            </button>
            <button
              class="flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
              :disabled="downloading || (activeStats.added + activeStats.modified) === 0"
              @click="handleDownload(null, null, '新增+修改', 'added,modified')"
            >
              <LucideLoader2 v-if="downloading" class="h-3.5 w-3.5 animate-spin" />
              <LucideDownload v-else class="h-3.5 w-3.5" />
              下载全部 ({{ activeStats.added + activeStats.modified }})
            </button>
          </div>
        </div>

        <!-- 选中条 -->
        <div v-if="selectedCount > 0" class="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-blue-50 px-3 py-1.5 dark:bg-blue-900/20">
          <LucideCheckSquare class="h-4 w-4 text-blue-600 dark:text-blue-400" />
          <span class="text-xs font-medium text-blue-700 dark:text-blue-300">
            已选 {{ selectedCount }} 项
            <span v-if="selectedSize > 0" class="opacity-70">({{ formatBytes(selectedSize) }})</span>
          </span>
          <button
            class="flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="downloading"
            @click="handleDownloadSelected()"
          >
            <LucideLoader2 v-if="downloading" class="h-3 w-3 animate-spin" />
            <LucideDownload v-else class="h-3 w-3" />
            下载选中
          </button>
          <button
            class="rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-600 transition-colors hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
            :disabled="downloading"
            @click="clearSelection()"
          >
            清空选择
          </button>
        </div>

        <!-- 下载进度 -->
        <div v-if="downloadProgress" class="mt-2 rounded-md bg-gray-50 px-3 py-2 dark:bg-gray-900/50">
          <div class="flex items-center justify-between text-xs text-gray-600 dark:text-gray-400">
            <span>
              已下载 {{ downloadProgress.processed }} / {{ downloadProgress.total }} 个文件
            </span>
            <span class="font-mono">
              {{ downloadProgress.total > 0 ? Math.round(downloadProgress.processed / downloadProgress.total * 100) : 0 }}%
            </span>
          </div>
          <div class="mt-1.5 h-1.5 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
            <div
              class="h-full rounded-full bg-blue-500 transition-all duration-200"
              :style="{ width: `${downloadProgress.total > 0 ? Math.round(downloadProgress.processed / downloadProgress.total * 100) : 0}%` }"
            />
          </div>
          <div class="mt-1 flex items-center gap-2 text-[11px] text-gray-400 dark:text-gray-500">
            <LucideLoader2 class="h-3 w-3 animate-spin" />
            <span class="min-w-0 flex-1 truncate">
              <span :class="downloadProgress.kind === 'added' ? 'text-green-600 dark:text-green-400' : 'text-amber-600 dark:text-amber-400'">
                {{ downloadProgress.kind === 'added' ? '新增' : '修改' }}
              </span>
              {{ downloadProgress.current }}
            </span>
            <span v-if="downloadProgress.status === 'failed'" class="shrink-0 text-red-500">
              失败: {{ downloadProgress.error }}
            </span>
            <span v-else-if="downloadProgress.status === 'skipped'" class="shrink-0 text-gray-400">
              已存在
            </span>
          </div>
        </div>

        <!-- 下载结果 -->
        <div v-if="downloadResult" class="mt-2 rounded-md bg-gray-50 px-3 py-2 text-xs dark:bg-gray-900/50">
          <p class="text-gray-600 dark:text-gray-400">
            下载完成: 成功 {{ downloadResult.ok }} / 失败 {{ downloadResult.failed }}
            <template v-if="downloadResult.skipped">
              (已存在 {{ downloadResult.skipped }})
            </template>
          </p>
          <p v-if="downloadResult.outputDir" class="mt-1 break-all text-gray-500 dark:text-gray-400">
            保存目录 {{ downloadResult.outputDir }}
          </p>
          <p v-for="err in downloadResult.errors.slice(0, 5)" :key="err.file" class="mt-0.5 text-red-500">
            {{ err.file }}: {{ err.error }}
          </p>
          <p v-if="downloadResult.errors.length > 5" class="mt-0.5 text-gray-400">
            另有 {{ downloadResult.errors.length - 5 }} 个失败未显示
          </p>
        </div>
      </div>

      <!-- 搜索与筛选 -->
      <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-gray-200 bg-white px-4 py-2.5 dark:border-gray-700 dark:bg-gray-900">
        <div class="relative">
          <LucideSearch class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
          <input
            v-model="searchQuery"
            type="text"
            placeholder="搜索文件路径..."
            class="w-64 rounded-md border border-gray-300 bg-white py-1.5 pl-8 pr-3 text-sm text-gray-700 focus:border-blue-500 focus:outline-none dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200"
          >
        </div>
        <div class="flex items-center gap-1">
          <button
            v-for="opt in filterOptions"
            :key="opt.label"
            class="rounded-full px-2.5 py-1 text-xs font-medium transition-colors"
            :class="changeTypeFilter === opt.value
              ? 'bg-gray-800 text-white dark:bg-gray-200 dark:text-gray-900'
              : (opt.color || 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400 dark:hover:bg-gray-700')"
            @click="changeTypeFilter = opt.value"
          >
            {{ opt.label }}
          </button>
        </div>
        <span class="ml-auto text-xs text-gray-400 dark:text-gray-500">
          <template v-if="searchQuery.trim() && dirData?.total != null">共 {{ dirData.total }} 项 · 第 {{ Math.floor(searchOffset / 300) + 1 }} 页</template>
          <template v-else>共 {{ visibleDirs.length + visibleFiles.length }} 项</template>
        </span>
        <button
          v-if="visibleDirs.some(dir => dir.added + dir.modified > 0) || visibleFiles.some(file => file.type !== 'deleted')"
          class="rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-600 transition-colors hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
          :disabled="downloading"
          @click="toggleAllVisible()"
        >
          全选当前
        </button>
        <template v-if="searchQuery.trim() && dirData?.total != null">
          <button class="rounded border px-2 py-1 text-xs disabled:opacity-40" :disabled="downloading || searchOffset === 0" @click="searchOffset = Math.max(0, searchOffset - 300)">
            上一页
          </button>
          <button class="rounded border px-2 py-1 text-xs disabled:opacity-40" :disabled="downloading || !dirData.truncated" @click="searchOffset += 300">
            下一页
          </button>
        </template>
      </div>

      <!-- 目录浏览 -->
      <div class="flex min-h-0 flex-1 overflow-hidden">
        <div class="flex min-w-0 flex-1 flex-col border-r border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900">
          <div
            v-if="dirQuery.isPending.value"
            class="flex h-full items-center justify-center text-gray-400 dark:text-gray-500"
          >
            <LucideLoader2 class="mr-2 h-4 w-4 animate-spin" />
            <span>加载中...</span>
          </div>
          <div
            v-else-if="dirQuery.isError.value"
            class="flex h-full flex-col items-center justify-center gap-2 text-red-500"
          >
            <LucideAlertCircle class="h-6 w-6" />
            <span class="text-sm">目录加载失败</span>
            <button
              class="rounded-md border border-red-300 px-3 py-1 text-xs hover:bg-red-50 dark:border-red-700 dark:hover:bg-red-900/20"
              @click="dirQuery.refetch()"
            >
              重试
            </button>
          </div>
          <div v-else-if="visibleDirs.length === 0 && visibleFiles.length === 0" class="flex h-full items-center justify-center text-gray-400 dark:text-gray-500">
            <LucideFileSearch class="mr-2 h-5 w-5" />
            <span>没有匹配的文件</span>
          </div>
          <template v-else>
            <!-- 面包屑 -->
            <div v-if="!searchQuery.trim()" class="flex shrink-0 items-center gap-1 border-b border-gray-100 bg-gray-50 px-4 py-1.5 text-xs dark:border-gray-800 dark:bg-gray-850">
              <button
                class="font-medium text-gray-600 transition-colors hover:text-blue-500 dark:text-gray-300"
                :class="currentPath.length === 0 ? 'cursor-default text-blue-500' : ''"
                @click="currentPath = []"
              >
                根目录
              </button>
              <template v-for="(part, i) in currentPath" :key="i">
                <LucideChevronRight class="h-3 w-3 text-gray-400" />
                <button
                  class="font-medium text-gray-600 transition-colors hover:text-blue-500 dark:text-gray-300"
                  :class="i === currentPath.length - 1 ? 'cursor-default text-blue-500' : ''"
                  @click="currentPath = currentPath.slice(0, i + 1)"
                >
                  {{ part }}
                </button>
              </template>
            </div>

            <VirtualRows :items="browseRows" :item-key="row => row.key" :row-height="40">
              <template #default="{ item: row }">
                <!-- 目录行 -->
                <div
                  v-if="row.kind === 'dir'"
                  class="flex h-full cursor-pointer items-center gap-2 border-b border-gray-100 px-3 hover:bg-gray-50 dark:border-gray-800 dark:hover:bg-gray-800/60"
                  :class="selectedDirs.has([...currentPath, row.dir.name].join('/')) ? 'bg-blue-50 dark:bg-blue-900/20' : ''"
                  @click="currentPath = [...currentPath, row.dir.name]"
                >
                  <input
                    type="checkbox"
                    class="h-3.5 w-3.5 shrink-0 cursor-pointer accent-blue-600"
                    :checked="selectedDirs.has([...currentPath, row.dir.name].join('/'))"
                    :disabled="row.dir.added + row.dir.modified === 0"
                    @click.stop="toggleDir(row.dir.name)"
                  >
                  <LucideFolder class="h-4 w-4 shrink-0 text-yellow-400" />
                  <span class="text-sm font-medium text-gray-700 dark:text-gray-200">
                    {{ row.dir.name }}
                  </span>
                  <div class="ml-1 flex items-center gap-1.5 text-xs">
                    <span v-if="row.dir.added" class="text-green-600 dark:text-green-400">+{{ row.dir.added }}</span>
                    <span v-if="row.dir.modified" class="text-amber-600 dark:text-amber-400">~{{ row.dir.modified }}</span>
                    <span v-if="row.dir.deleted" class="text-red-500 dark:text-red-400">-{{ row.dir.deleted }}</span>
                  </div>
                  <span class="ml-auto shrink-0 text-xs text-gray-400 dark:text-gray-500">
                    {{ formatBytes(row.dir.size) }}
                  </span>
                </div>

                <!-- 文件行: 点击查看详情; 复选框批量选择 -->
                <div
                  v-else
                  class="flex h-full cursor-pointer items-center gap-2 border-b border-gray-100 px-3 hover:bg-gray-50 dark:border-gray-800 dark:hover:bg-gray-800/60"
                  :class="(selectedFile?.file === row.file.file || selectedFiles.has(row.file.file)) ? 'bg-blue-50 dark:bg-blue-900/20' : ''"
                  @click="selectFile(row.file)"
                >
                  <input
                    type="checkbox"
                    class="h-3.5 w-3.5 shrink-0 cursor-pointer accent-blue-600"
                    :checked="selectedFiles.has(row.file.file)"
                    :disabled="row.file.type === 'deleted'"
                    @click.stop="toggleFile(row.file.file)"
                  >
                  <LucideFile class="h-4 w-4 shrink-0 text-gray-400" />
                  <span
                    class="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                    :class="TYPE_META[row.file.type].badge"
                  >
                    {{ TYPE_META[row.file.type].label }}
                  </span>
                  <span class="min-w-0 flex-1 truncate text-sm text-gray-700 dark:text-gray-200">
                    {{ searchQuery.trim() ? row.file.file : getFilename(row.file.file) }}
                  </span>
                  <span class="ml-auto shrink-0 text-xs text-gray-400 dark:text-gray-500">
                    {{ formatBytes(row.file.size) }}
                  </span>
                </div>
              </template>
            </VirtualRows>
          </template>
        </div>

        <!-- 文件详情面板 (与文件列表页一致) -->
        <div
          v-if="selectedFile"
          class="fixed inset-0 z-50 flex flex-col border-l border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800 md:relative md:inset-auto md:z-auto md:w-80 md:shrink-0 md:dark:bg-gray-800/30"
        >
          <div class="flex items-center justify-between border-b border-gray-200 px-3 py-2 dark:border-gray-700">
            <div class="flex items-center gap-2">
              <span class="text-xs font-medium text-gray-600 dark:text-gray-300">文件详情</span>
              <span
                class="rounded px-1.5 py-0.5 text-[10px] font-medium"
                :class="TYPE_META[selectedFile.type].badge"
              >
                {{ TYPE_META[selectedFile.type].label }}
              </span>
            </div>
            <button
              class="rounded p-0.5 text-gray-400 hover:text-gray-600 focus:outline-none dark:hover:text-gray-200"
              @click="selectedFile = null"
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
                  {{ selectedFile.file }}
                </p>
              </div>

              <div>
                <p class="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">
                  大小
                </p>
                <p class="text-sm font-semibold text-gray-800 dark:text-gray-100">
                  {{ formatBytes(selectedFile.size) }}
                </p>
                <p class="text-xs text-gray-400 dark:text-gray-500">
                  {{ selectedFile.size.toLocaleString() }} 字节
                </p>
              </div>

              <div>
                <p class="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">
                  MD5
                </p>
                <p class="break-all font-mono text-xs text-gray-700 dark:text-gray-200">
                  {{ selectedFile.md5 || '-' }}
                </p>
              </div>

              <div v-if="selectedFile.type === 'modified' && selectedFile.original_file">
                <p class="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">
                  原文件
                </p>
                <p class="break-all text-xs text-gray-700 dark:text-gray-200">
                  {{ selectedFile.original_file }}
                </p>
                <p class="mt-0.5 text-xs text-gray-400 dark:text-gray-500">
                  {{ formatBytes(selectedFile.original_size ?? null) }}
                </p>
              </div>

              <div v-if="selectedFile.type !== 'deleted'" class="flex flex-col gap-2 pt-1">
                <button
                  class="flex items-center justify-center gap-1.5 rounded-md bg-blue-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-600 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 dark:bg-blue-600 dark:hover:bg-blue-700"
                  :disabled="downloading || singleDownloading.has(selectedFile.file)"
                  @click="handleSingleDownload(selectedFile.file)"
                >
                  <LucideLoader2 v-if="singleDownloading.has(selectedFile.file)" class="h-3.5 w-3.5 animate-spin" />
                  <LucideDownload v-else class="h-3.5 w-3.5" />
                  {{ singleDownloading.has(selectedFile.file) ? '下载中...' : '下载文件' }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
