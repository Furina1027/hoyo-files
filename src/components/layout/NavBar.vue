<script setup lang="ts">
import type DropdownSelect from '@/components/DropdownSelect.vue'
import { GameList, PageList } from '@/constants/core'

const route = useRoute()
const router = useRouter()

const currentGameId = computed(() => (route.params.gameId as string) ?? null)
const currentPageId = computed(() => (route.params.pageId as string) ?? null)

const currentGame = computed(() => GameList.find(g => g.id === currentGameId.value))
const availablePages = computed(() =>
  PageList.filter(p => currentGame.value?.pages.includes(p.id)),
)

const isSettingsPage = computed(() => route.path === '/settings')

const gameDropdownRef = ref<InstanceType<typeof DropdownSelect> | null>(null)
const pageDropdownRef = ref<InstanceType<typeof DropdownSelect> | null>(null)

function selectGame(gameId: string | null) {
  if (gameId)
    router.push(`/${gameId}/${currentPageId.value || 'home'}`)
}

function selectPage(pageId: string | null) {
  if (pageId && currentGameId.value)
    router.push(`/${currentGameId.value}/${pageId}`)
}
</script>

<template>
  <header>
    <div class="sticky top-0 z-40 flex h-12 items-center gap-2 border-b border-gray-200 bg-white/90 px-3 backdrop-blur-sm dark:border-gray-700 dark:bg-gray-900/90">
      <DropdownSelect
        ref="gameDropdownRef"
        :model-value="currentGameId"
        :options="GameList.map(g => ({ value: g.id, label: g.name }))"
        placeholder="选择游戏"
        @update:model-value="selectGame"
        @open="pageDropdownRef?.close()"
      >
        <template #trigger="{ label }">
          <img
            v-show="currentGame"
            :src="`/images/icon/${currentGameId}.png`"
            class="h-4 w-4 rounded"
            :alt="currentGame?.name"
          >
          <span>{{ label }}</span>
        </template>
        <template #option="{ option }">
          <img :src="`/images/icon/${option.value}.png`" class="h-5 w-5 rounded" :alt="option.label">
          {{ option.label }}
        </template>
      </DropdownSelect>

      <template v-if="!isSettingsPage">
        <span class="text-gray-300 dark:text-gray-600">/</span>

        <DropdownSelect
          ref="pageDropdownRef"
          :model-value="currentPageId"
          :options="availablePages.map(p => ({ value: p.id, label: p.name }))"
          placeholder="选择页面"
          @update:model-value="selectPage"
          @open="gameDropdownRef?.close()"
        />
      </template>

      <div class="flex-1" />

      <ThemeToggleButton compact />
      <DownloadToggleButton compact />
      <SettingsButton compact />
    </div>
  </header>
</template>
