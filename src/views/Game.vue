<script setup lang="ts">
import type { Component } from 'vue'
import PageLoading from '@/components/PageLoading.vue'
import { DEFAULT_PAGE_ID, GameList, PAGE_COMPONENT_MAP } from '@/constants/core'

const route = useRoute()
const router = useRouter()

const gameId = computed(() => route.params.gameId as string)
const pageId = computed(() => route.params.pageId as string)

const currentGame = computed(() => GameList.find(g => g.id === gameId.value))

watch([gameId, pageId], ([gId, pId]) => {
  const game = GameList.find(g => g.id === gId)
  // 不存在的游戏保持原样, 由模板展示“游戏不存在”, 不再重定向到无效地址
  if (!game)
    return
  if (!PAGE_COMPONENT_MAP[pId] || !game.pages.includes(pId)) {
    router.replace(`/${gId}/${DEFAULT_PAGE_ID}`)
  }
}, { immediate: true })

const CurrentPage = computed(() => {
  if (!currentGame.value)
    return null
  const loader = PAGE_COMPONENT_MAP[pageId.value]
  return loader
    ? defineAsyncComponent({
        loader: loader as () => Promise<Component>,
        loadingComponent: PageLoading,
        delay: 0,
      })
    : null
})
</script>

<template>
  <div
    v-if="!currentGame"
    class="flex h-full flex-col items-center justify-center gap-3 text-gray-500"
  >
    <LucideCircleX class="h-8 w-8" />
    <span>游戏不存在</span>
    <button
      type="button"
      class="rounded-md border border-gray-300 px-3 py-1 text-xs transition-colors hover:bg-gray-100 dark:border-gray-600 dark:hover:bg-gray-800"
      @click="router.replace('/')"
    >
      返回首页
    </button>
  </div>
  <component :is="CurrentPage" v-else-if="CurrentPage" class="h-full w-full" />
  <div v-else class="flex h-full items-center justify-center text-gray-500">
    <span>页面不存在</span>
  </div>
</template>
