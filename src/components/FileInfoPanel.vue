<script setup lang="ts">
import type { GameFileRecord } from '@/types'
import { useCopy } from '@/composables/useCopy'
import { formatBytes } from '@/utils/file'

interface Props {
  file: GameFileRecord
  title?: string
  downloadUrl?: string | null
  hasChunk?: boolean
  version?: string | null
  boxed?: boolean
}

withDefaults(defineProps<Props>(), {
  title: '',
  downloadUrl: null,
  hasChunk: false,
  version: null,
  boxed: false,
})

const emit = defineEmits<{
  downloadChunkFile: [payload: { file: GameFileRecord, version: string }]
}>()

const { copy, copied, failed } = useCopy()

function getFilename(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}
</script>

<template>
  <div :class="boxed ? 'space-y-3 rounded-lg border border-gray-200 bg-white p-3 dark:border-gray-700 dark:bg-gray-800' : 'space-y-3'">
    <div v-if="title" class="flex items-center justify-between gap-2">
      <span class="text-xs font-medium text-gray-500 dark:text-gray-400">{{ title }}</span>
    </div>

    <div>
      <p class="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">
        大小
      </p>
      <p class="text-sm font-semibold text-gray-800 dark:text-gray-100">
        {{ formatBytes(file.fileSize) }}
      </p>
      <p class="text-xs text-gray-400 dark:text-gray-500">
        {{ file.fileSize.toLocaleString() }} 字节
      </p>
    </div>

    <div>
      <div class="mb-1 flex items-center justify-between gap-2">
        <p class="text-xs font-medium text-gray-500 dark:text-gray-400">
          MD5
        </p>
        <button
          type="button"
          class="shrink-0 rounded px-1 py-0.5 text-[10px] text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
          :title="failed === 'md5' ? '复制失败' : '复制 MD5'"
          @click="copy(file.md5, 'md5')"
        >
          {{ copied === 'md5' ? '已复制' : failed === 'md5' ? '复制失败' : '复制' }}
        </button>
      </div>
      <p class="break-all font-mono text-xs text-gray-700 dark:text-gray-200">
        {{ file.md5 }}
      </p>
    </div>

    <div v-if="file.hash">
      <div class="mb-1 flex items-center justify-between gap-2">
        <p class="text-xs font-medium text-gray-500 dark:text-gray-400">
          xxHash64
        </p>
        <button
          type="button"
          class="shrink-0 rounded px-1 py-0.5 text-[10px] text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
          :title="failed === 'hash' ? '复制失败' : '复制 xxHash64'"
          @click="copy(file.hash, 'hash')"
        >
          {{ copied === 'hash' ? '已复制' : failed === 'hash' ? '复制失败' : '复制' }}
        </button>
      </div>
      <p class="break-all font-mono text-xs text-gray-700 dark:text-gray-200">
        {{ file.hash }}
      </p>
    </div>

    <div v-if="downloadUrl || (hasChunk && version)" class="flex flex-col gap-2">
      <a
        v-if="downloadUrl"
        :href="downloadUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="flex items-center justify-center gap-1.5 rounded-md bg-green-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-600 focus:outline-none dark:bg-green-600 dark:hover:bg-green-700"
        :download="getFilename(file.remoteName)"
      >
        <LucideDownload class="h-3.5 w-3.5" />
        直链下载
      </a>
      <button
        v-if="hasChunk && version"
        class="flex items-center justify-center gap-1.5 rounded-md bg-purple-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-purple-600 focus:outline-none dark:bg-purple-600 dark:hover:bg-purple-700"
        @click="emit('downloadChunkFile', { file, version })"
      >
        <LucideBoxes class="h-3.5 w-3.5" />
        通过 Chunk 下载
      </button>
    </div>
  </div>
</template>
