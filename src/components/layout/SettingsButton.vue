<script setup lang="ts">
withDefaults(defineProps<{ compact?: boolean }>(), { compact: false })

const route = useRoute()
const router = useRouter()
</script>

<template>
  <button
    type="button"
    class="group relative flex items-center justify-center transition-colors"
    :class="compact
      ? [
        'h-8 w-8 rounded-lg',
        route.path === '/settings'
          ? 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-100'
          : 'text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-800',
      ]
      : [
        'h-10 w-10 rounded-xl text-gray-500 hover:bg-gray-200 hover:text-gray-800 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-100',
        route.path === '/settings' ? 'bg-gray-200 text-gray-800 dark:bg-gray-700 dark:text-gray-100' : '',
      ]"
    title="设置"
    aria-label="设置"
    @click="router.push('/settings')"
  >
    <LucideSettings :class="compact ? 'h-4.5 w-4.5' : 'h-5 w-5'" />
    <span
      v-if="!compact"
      class="pointer-events-none absolute left-full ml-2 whitespace-nowrap rounded-md bg-gray-800 px-2 py-1 text-xs text-white opacity-0 shadow-lg transition-opacity group-hover:opacity-100 dark:bg-gray-700"
    >
      设置
    </span>
  </button>
</template>
