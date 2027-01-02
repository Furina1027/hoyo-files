<script setup lang="ts">
import type { UsmPlayerProps } from '@/composables/player/useUsmPlayer'
import { useUsmPlayer } from '@/composables/player/useUsmPlayer'
import { useDialogFocus } from '@/composables/useDialogFocus'
import { useEscape } from '@/composables/useEscape'

const props = defineProps<UsmPlayerProps>()
const emit = defineEmits<{ close: [] }>()

const videoRef = ref<HTMLVideoElement | null>(null)
const dialogRef = ref<HTMLElement | null>(null)

const {
  phase,
  errorMsg,
  progress,
  showHelp,
  progressLabel,
  audioChannelList,
  currentChannel,
  audioStatusText,
  audioVolume,
  getChannelLabel,
  switchChannel,
  startStreaming,
  retryPlayback,
  cleanupPlayback,
} = useUsmPlayer(props, videoRef)

function handleClose() {
  cleanupPlayback()
  emit('close')
}

useEscape(handleClose)
useDialogFocus(dialogRef)

onMounted(() => startStreaming())
onUnmounted(cleanupPlayback)
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div class="absolute inset-0 bg-black/70" @click="handleClose" />
      <div
        ref="dialogRef"
        role="dialog"
        aria-modal="true"
        aria-label="USM 视频播放器"
        tabindex="-1"
        class="relative flex w-full max-w-3xl flex-col rounded-2xl border border-gray-200 bg-white shadow-2xl dark:border-gray-700 dark:bg-gray-900"
      >
        <div class="flex items-center gap-2 border-b border-gray-200 px-5 py-3 dark:border-gray-700">
          <LucideFileVideo class="h-4 w-4 shrink-0 text-blue-500" />
          <span class="min-w-0 flex-1 truncate text-sm font-semibold text-gray-800 dark:text-gray-100">{{ filename }}</span>
          <button
            class="shrink-0 rounded-md p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
            aria-label="关闭播放器"
            title="关闭"
            @click="handleClose"
          >
            <LucideX class="h-4 w-4" />
          </button>
        </div>

        <div class="p-4">
          <div
            v-if="phase === 'error'"
            class="flex flex-col items-center gap-2 py-12 text-red-500"
          >
            <LucideAlertCircle class="h-8 w-8" />
            <p class="text-sm">
              {{ errorMsg }}
            </p>
            <button
              type="button"
              class="mt-2 flex items-center gap-1.5 rounded-md bg-blue-500 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-600"
              @click="retryPlayback()"
            >
              <LucideRotateCcw class="h-3.5 w-3.5" />
              重试
            </button>
            <button
              class="mt-1 text-xs text-blue-500 hover:text-blue-600"
              @click="showHelp = true"
            >
              出现 Failed to fetch？点击查看帮助
            </button>
          </div>

          <template v-else>
            <div class="relative overflow-hidden rounded-lg bg-black">
              <video
                ref="videoRef"
                controls
                autoplay
                class="max-h-[60vh] w-full"
              />
              <div
                v-if="phase === 'init' || (phase === 'buffering' && progress === 0)"
                class="absolute inset-0 flex items-center justify-center bg-black/60"
              >
                <LucideLoader2 class="h-8 w-8 animate-spin text-white" />
              </div>
            </div>

            <div class="mt-3 space-y-1.5">
              <div class="h-1.5 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
                <div
                  class="h-full rounded-full bg-blue-500 transition-all duration-300"
                  :style="{ width: `${progress}%` }"
                />
              </div>
              <div class="flex items-center justify-between text-xs text-gray-500">
                <span>{{ progressLabel || '正在初始化...' }}</span>
                <span>{{ progress }}%</span>
              </div>
              <div v-if="audioChannelList.length > 0" class="flex items-center gap-2 flex-wrap pt-0.5">
                <span class="text-xs text-gray-500">音频通道</span>
                <button
                  v-for="ch in audioChannelList"
                  :key="ch"
                  class="rounded px-2 py-0.5 text-xs font-medium transition-colors"
                  :class="currentChannel === ch
                    ? 'bg-blue-500 text-white dark:bg-blue-600'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'"
                  @click="switchChannel(ch)"
                >
                  {{ getChannelLabel(ch) }}
                </button>
                <div class="ml-auto flex items-center gap-2">
                  <span class="shrink-0 text-xs text-gray-500">音量</span>
                  <input
                    v-model.number="audioVolume"
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    class="h-1 w-24 cursor-pointer accent-blue-500"
                  >
                  <span class="w-8 text-right text-xs text-gray-500">{{ Math.round(audioVolume * 100) }}%</span>
                </div>
              </div>
              <div v-if="audioStatusText" class="text-xs text-gray-500">
                {{ audioStatusText }}
              </div>
              <details class="text-xs text-orange-400 dark:text-orange-500">
                <summary class="cursor-pointer select-none">
                  播放提示
                </summary>
                <p class="mt-1">
                  浏览器存在较为严格的视频缓冲限制，拖动进度条后视频有概率出现播放中断或卡顿
                </p>
              </details>
            </div>
          </template>
        </div>
      </div>
    </div>
  </Teleport>

  <HelpModal v-if="showHelp" @close="showHelp = false" />
</template>
