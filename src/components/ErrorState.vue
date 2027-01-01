<script setup lang="ts">
withDefaults(defineProps<{
  message?: string
  retryLabel?: string
  onRetry?: () => void
}>(), {
  message: '加载失败',
  retryLabel: '重试',
})
</script>

<template>
  <div role="alert" class="flex flex-1 flex-col items-center justify-center gap-2 text-red-500">
    <LucideAlertCircle class="h-6 w-6" />
    <span class="text-sm">{{ message }}</span>
    <button
      v-if="onRetry"
      type="button"
      class="rounded-md border border-red-300 px-3 py-1 text-xs transition-colors hover:bg-red-50 dark:border-red-700 dark:hover:bg-red-900/20"
      @click="onRetry"
    >
      {{ retryLabel }}
    </button>
  </div>
</template>
