<script setup lang="ts">
import { useToast } from '@/composables/useToast'

const { toasts, dismiss } = useToast()

const TYPE_CLASSES: Record<string, string> = {
  success: 'border-green-200 bg-green-50 text-green-700 dark:border-green-800/60 dark:bg-green-900/30 dark:text-green-300',
  error: 'border-red-200 bg-red-50 text-red-700 dark:border-red-800/60 dark:bg-red-900/30 dark:text-red-300',
  info: 'border-gray-200 bg-white text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200',
}
</script>

<template>
  <Teleport to="body">
    <div
      class="pointer-events-none fixed bottom-4 right-4 z-[100] flex w-80 max-w-[calc(100vw-2rem)] flex-col items-end gap-2"
      role="status"
      aria-live="polite"
    >
      <div
        v-for="toast in toasts"
        :key="toast.id"
        class="pointer-events-auto flex w-full items-start gap-2 rounded-lg border px-3 py-2 text-xs shadow-lg"
        :class="TYPE_CLASSES[toast.type] ?? TYPE_CLASSES.info"
      >
        <LucideCheckCircle2 v-if="toast.type === 'success'" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <LucideAlertCircle v-else-if="toast.type === 'error'" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <LucideInfo v-else class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span class="min-w-0 flex-1 break-words leading-5">{{ toast.message }}</span>
        <button
          type="button"
          class="shrink-0 rounded p-0.5 opacity-70 hover:opacity-100"
          aria-label="关闭提示"
          @click="dismiss(toast.id)"
        >
          <LucideX class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  </Teleport>
</template>
