<script setup lang="ts">
import { useSettings } from '@/store/settings'

const route = useRoute()
const settings = useSettings()

onMounted(() => {
  settings.initTheme()
  window.addEventListener('keydown', onGlobalKeydown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
})

const isGameView = computed(() => route.name === 'Game')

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
        <RouterView />
      </main>
    </div>

    <DownloadList />
  </div>
</template>
