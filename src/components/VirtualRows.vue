<script setup lang="ts" generic="T">
import { virtualRange } from '@/utils/virtualRange'

const props = defineProps<{
  items: T[]
  itemKey: (item: T) => string
  rowHeight: number
}>()

defineSlots<{
  default: (props: { item: T }) => any
}>()

const viewport = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportHeight = ref(400)
const range = computed(() => virtualRange(props.items.length, scrollTop.value, viewportHeight.value, props.rowHeight))
const visible = computed(() => props.items.slice(range.value.start, range.value.end))
let observer: ResizeObserver | undefined

function updateViewport() {
  if (viewport.value) {
    viewportHeight.value = viewport.value.clientHeight
    scrollTop.value = viewport.value.scrollTop
  }
}

onMounted(() => {
  updateViewport()
  if (viewport.value) {
    observer = new ResizeObserver(updateViewport)
    observer.observe(viewport.value)
  }
})
onBeforeUnmount(() => observer?.disconnect())

watch(() => props.items, () => {
  scrollTop.value = 0
  if (viewport.value)
    viewport.value.scrollTop = 0
})
</script>

<template>
  <div ref="viewport" class="min-h-0 flex-1 overflow-y-auto" @scroll.passive="updateViewport">
    <div aria-hidden="true" :style="{ height: `${range.before}px` }" />
    <div v-for="item in visible" :key="itemKey(item)" :style="{ height: `${rowHeight}px` }">
      <slot :item="item" />
    </div>
    <div aria-hidden="true" :style="{ height: `${range.after}px` }" />
  </div>
</template>
