<script setup lang="ts">
import { useDownload } from '@/store/download'

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false })

const download = useDownload()
</script>

<template>
  <button
    type="button"
    class="group relative flex items-center justify-center transition-colors"
    :class="[
      compact
        ? 'h-8 w-8 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800'
        : 'h-10 w-10 rounded-xl text-gray-500 hover:bg-gray-200 hover:text-gray-800 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-100',
      !compact && download.isListOpen ? 'bg-gray-200 text-gray-800 dark:bg-gray-700 dark:text-gray-100' : '',
    ]"
    title="下载列表"
    aria-label="下载列表"
    @click="download.toggleList()"
  >
    <LucideDownload :class="compact ? 'h-4.5 w-4.5' : 'h-5 w-5'" />
    <span
      v-if="download.activeCount > 0"
      class="absolute -right-0.5 -top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-blue-500 text-[10px] font-bold text-white"
    >{{ download.activeCount }}</span>
    <span
      v-if="!compact"
      class="pointer-events-none absolute left-full ml-2 whitespace-nowrap rounded-md bg-gray-800 px-2 py-1 text-xs text-white opacity-0 shadow-lg transition-opacity group-hover:opacity-100 dark:bg-gray-700"
    >
      下载列表
    </span>
  </button>
</template>
