<script setup lang="ts">
export interface SelectOption {
  value: string | null
  label: string
}

const props = withDefaults(defineProps<{
  modelValue: string | null
  options: SelectOption[]
  placeholder?: string
}>(), {
  placeholder: '请选择',
})

const emit = defineEmits<{
  'update:modelValue': [value: string | null]
  'open': []
}>()

const show = ref(false)
const triggerRef = ref<HTMLButtonElement | null>(null)
const listRef = ref<HTMLUListElement | null>(null)
const filterInputRef = ref<HTMLInputElement | null>(null)
const filterQuery = ref('')
const activeIndex = ref(-1)

// 版本下拉动辄五六十项, 只靠滚很长; 超过 8 项时在列表顶部提供过滤输入
const filterable = computed(() => props.options.length > 8)

const filteredOptions = computed(() => {
  const q = filterQuery.value.trim().toLowerCase()
  if (!q)
    return props.options
  return props.options.filter(o => o.label.toLowerCase().includes(q))
})

const selectedLabel = computed(() =>
  props.options.find(o => o.value === props.modelValue)?.label ?? props.placeholder,
)

function optionButtons(): HTMLElement[] {
  return [...(listRef.value?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])]
}

function focusOption(index: number) {
  const buttons = optionButtons()
  if (!buttons.length)
    return
  const clamped = Math.min(Math.max(0, index), buttons.length - 1)
  activeIndex.value = clamped
  const button = buttons[clamped]
  button.focus()
  button.scrollIntoView({ block: 'nearest' })
}

function moveActive(step: number) {
  const count = filteredOptions.value.length
  if (!count)
    return
  const start = activeIndex.value < 0 ? (step > 0 ? -1 : 0) : activeIndex.value
  const next = (start + step + count) % count
  focusOption(next)
}

function scrollSelectedIntoView() {
  listRef.value?.querySelector<HTMLElement>('[data-selected]')?.scrollIntoView({ block: 'nearest' })
}

function open() {
  if (show.value)
    return
  show.value = true
  filterQuery.value = ''
  emit('open')
  const selectedIdx = props.options.findIndex(o => o.value === props.modelValue)
  activeIndex.value = selectedIdx >= 0 ? selectedIdx : 0
  nextTick(() => {
    if (filterable.value) {
      filterInputRef.value?.focus()
      return
    }
    scrollSelectedIntoView()
    const target = listRef.value?.querySelector<HTMLElement>('[data-selected]')
    if (target)
      target.focus()
    else
      focusOption(0)
  })
}

function close(refocus = false) {
  if (!show.value)
    return
  show.value = false
  filterQuery.value = ''
  activeIndex.value = -1
  if (refocus)
    triggerRef.value?.focus()
}

function toggle() {
  if (show.value)
    close(true)
  else
    open()
}

function select(val: string | null) {
  emit('update:modelValue', val)
  close(true)
}

function onTriggerKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    if (!show.value)
      open()
    else
      moveActive(event.key === 'ArrowDown' ? 1 : -1)
  }
  else if (event.key === 'Escape' && show.value) {
    event.preventDefault()
    event.stopPropagation()
    close()
  }
}

function onFilterKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    // 焦点还在过滤框: 先落到当前高亮项, 再由列表接管后续方向键
    const target = activeIndex.value >= 0
      ? activeIndex.value
      : (event.key === 'ArrowDown' ? 0 : filteredOptions.value.length - 1)
    focusOption(target)
  }
  else if (event.key === 'Enter') {
    event.preventDefault()
    const opt = filteredOptions.value[activeIndex.value] ?? filteredOptions.value[0]
    if (opt)
      select(opt.value)
  }
  else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close(true)
  }
  else if (event.key === 'Tab') {
    close()
  }
}

function onListKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveActive(1)
  }
  else if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveActive(-1)
  }
  else if (event.key === 'Home') {
    event.preventDefault()
    focusOption(0)
  }
  else if (event.key === 'End') {
    event.preventDefault()
    focusOption(filteredOptions.value.length - 1)
  }
  else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close(true)
  }
  else if (event.key === 'Tab') {
    close()
  }
}

watch(filterQuery, () => {
  activeIndex.value = filteredOptions.value.length ? 0 : -1
})

defineExpose({ close: () => close() })
</script>

<template>
  <div class="relative">
    <button
      ref="triggerRef"
      type="button"
      class="flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 focus:outline-none dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
      aria-haspopup="listbox"
      :aria-expanded="show"
      @click="toggle"
      @keydown="onTriggerKeydown"
    >
      <slot name="trigger" :label="selectedLabel" :value="modelValue">
        {{ selectedLabel }}
      </slot>
      <LucideChevronDown class="h-3.5 w-3.5 shrink-0 text-gray-400 transition-transform" :class="show ? 'rotate-180' : ''" />
    </button>

    <div v-if="show" class="fixed inset-0 z-30" @click="close(true)" />

    <Transition name="dropdown">
      <div
        v-show="show"
        class="absolute left-0 top-full z-50 mt-1 min-w-max rounded-xl border border-gray-200 bg-white py-1 shadow-lg dark:border-gray-600 dark:bg-gray-800"
      >
        <div v-if="filterable" class="border-b border-gray-100 px-1.5 pb-1.5 pt-1 dark:border-gray-700">
          <input
            ref="filterInputRef"
            v-model="filterQuery"
            type="text"
            placeholder="筛选..."
            class="w-full min-w-40 rounded-md border border-gray-200 bg-white px-2 py-1 text-sm text-gray-700 placeholder-gray-400 focus:border-blue-400 focus:outline-none dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200"
            @keydown="onFilterKeydown"
          >
        </div>
        <ul
          ref="listRef"
          role="listbox"
          class="max-h-72 overflow-y-auto"
          @keydown="onListKeydown"
        >
          <li v-for="(opt, i) in filteredOptions" :key="String(opt.value)" role="presentation">
            <button
              type="button"
              role="option"
              class="flex w-full items-center gap-2 px-3 py-2 text-sm transition-colors focus:outline-none"
              :class="[
                modelValue === opt.value
                  ? 'text-blue-600 dark:text-blue-400'
                  : 'text-gray-700 hover:bg-gray-50 dark:text-gray-200 dark:hover:bg-gray-700',
                activeIndex === i && modelValue !== opt.value ? 'bg-gray-50 dark:bg-gray-700' : '',
              ]"
              :aria-selected="modelValue === opt.value"
              :data-selected="modelValue === opt.value ? '' : undefined"
              @click="select(opt.value)"
            >
              <slot name="option" :option="opt" :is-selected="modelValue === opt.value">
                {{ opt.label }}
              </slot>
            </button>
          </li>
          <li v-if="filteredOptions.length === 0" class="px-3 py-2 text-sm text-gray-400 dark:text-gray-500">
            无匹配项
          </li>
        </ul>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.dropdown-enter-active,
.dropdown-leave-active {
  transition: opacity 0.1s ease, transform 0.1s ease;
}
.dropdown-enter-from,
.dropdown-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
</style>
