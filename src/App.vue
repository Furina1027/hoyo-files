<script setup lang="ts">
import { useSettings } from '@/store/settings'

const route = useRoute()
const settings = useSettings()
const appError = ref<string | null>(null)

onMounted(() => {
  settings.initTheme()
  window.addEventListener('keydown', onGlobalKeydown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
})

const isGameView = computed(() => route.name === 'Game')

// 路由切换时清掉上一次的渲染错误, 避免错误兜底一直挡住新页面
watch(() => route.fullPath, () => {
  appError.value = null
})

// 子组件渲染/生命周期抛错时兜底, 不再整页白屏
onErrorCaptured((err) => {
  console.error('[app] 页面渲染出错:', err)
  appError.value = err instanceof Error ? err.message : String(err)
  return false
})

function reloadPage() {
  location.reload()
}

function isEditable(target: EventTarget | null) {
  if (!(target instanceof HTMLElement))
    return false
  return target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
}

/** `/` 或 Ctrl/Cmd+K 聚焦当前页面的搜索框 (各页搜索框带 data-search-input) */
function onGlobalKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || isEditable(event.target))
    return
  const isSlash = event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey
  const isCmdK = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k'
  if (!isSlash && !isCmdK)
    return
  const input = document.querySelector<HTMLInputElement>('input[data-search-input]')
  if (!input)
    return
  event.preventDefault()
  input.focus()
  input.select()
}
</script>

<template>
  <div class="flex h-screen flex-col overflow-hidden bg-gray-50 text-gray-900 dark:bg-gray-900 dark:text-gray-100">
    <NavBar class="md:hidden" />

    <div class="flex flex-1 overflow-hidden">
      <SideGameList class="hidden md:flex" />

      <SidePageList v-if="isGameView" class="hidden md:flex" />

      <main class="flex-1 overflow-auto">
        <div
          v-if="appError"
          role="alert"
          class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <LucideTriangleAlert class="h-8 w-8 text-red-500" />
          <p class="text-sm font-medium text-red-600 dark:text-red-400">
            页面出错：{{ appError }}
          </p>
          <button
            type="button"
            class="rounded-md bg-blue-500 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-blue-600"
            @click="reloadPage"
          >
            重新加载
          </button>
        </div>
        <RouterView v-else />
      </main>
    </div>

    <DownloadList />
    <ToastHost />
  </div>
</template>
