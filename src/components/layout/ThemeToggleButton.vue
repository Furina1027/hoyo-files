<script setup lang="ts">
import { useSettings } from '@/store/settings'

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false })

const settings = useSettings()
const themeLabel = computed(() => settings.theme === 'device' ? '跟随设备' : settings.theme === 'light' ? '亮色' : '暗色')
</script>

<template>
  <button
    type="button"
    class="group relative flex items-center justify-center transition-colors"
    :class="compact
      ? 'h-8 w-8 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800'
      : 'h-10 w-10 rounded-xl text-gray-500 hover:bg-gray-200 hover:text-gray-800 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-100'"
    :title="compact ? `切换主题模式（当前：${themeLabel}）` : undefined"
    :aria-label="`切换主题模式（当前：${themeLabel}）`"
    @click="settings.cycleTheme()"
  >
    <LucideSun v-if="!settings.isDark" :class="compact ? 'h-4.5 w-4.5' : 'h-5 w-5'" />
    <LucideMoon v-else :class="compact ? 'h-4.5 w-4.5' : 'h-5 w-5'" />
    <span
      v-if="!compact"
      class="pointer-events-none absolute left-full ml-2 whitespace-nowrap rounded-md bg-gray-800 px-2 py-1 text-xs text-white opacity-0 shadow-lg transition-opacity group-hover:opacity-100 dark:bg-gray-700"
    >
      {{ themeLabel }}
    </span>
  </button>
</template>
