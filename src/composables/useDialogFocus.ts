import type { MaybeRefOrGetter, Ref } from 'vue'
import { nextTick, onScopeDispose, toValue, watch } from 'vue'

interface DialogEntry {
  container: () => HTMLElement | null
  previous: HTMLElement | null
}

const stack: DialogEntry[] = []
let listening = false

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    .filter(el => el.getClientRects().length > 0)
}

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Tab' || stack.length === 0)
    return
  const top = stack[stack.length - 1]
  const container = top.container()
  if (!container)
    return
  const items = focusableIn(container)
  if (items.length === 0) {
    event.preventDefault()
    container.focus()
    return
  }
  const active = document.activeElement
  const index = active instanceof HTMLElement ? items.indexOf(active) : -1
  if (event.shiftKey) {
    if (index <= 0) {
      event.preventDefault()
      items[items.length - 1].focus()
    }
  }
  else if (index === -1 || index === items.length - 1) {
    event.preventDefault()
    items[0].focus()
  }
}

function ensureListener() {
  if (listening)
    return
  document.addEventListener('keydown', onKeydown)
  listening = true
}

function removeListenerIfIdle() {
  if (listening && stack.length === 0) {
    document.removeEventListener('keydown', onKeydown)
    listening = false
  }
}

/**
 * 弹窗焦点管理: 打开时记录来源并聚焦弹窗内首个可交互元素, Tab 在弹窗内循环,
 * 关闭/卸载时把焦点归还给打开它的元素。多个弹窗按激活顺序入栈, 只有最上层参与
 * Tab 绑定与焦点归还 (与 useEscape 一致)。
 */
export function useDialogFocus(container: Ref<HTMLElement | null>, enabled: MaybeRefOrGetter<boolean> = true) {
  const entry: DialogEntry = {
    container: () => container.value,
    previous: null,
  }
  let active = false

  function activate() {
    if (active)
      return
    active = true
    entry.previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    entry.container = () => container.value
    stack.push(entry)
    ensureListener()
    nextTick(() => {
      const root = container.value
      if (!root)
        return
      const focusables = focusableIn(root)
      if (focusables.length)
        focusables[0].focus()
      else
        root.focus()
    })
  }

  function deactivate() {
    if (!active)
      return
    active = false
    const index = stack.lastIndexOf(entry)
    if (index >= 0)
      stack.splice(index, 1)
    removeListenerIfIdle()
    const previous = entry.previous
    entry.previous = null
    if (previous && previous.isConnected)
      nextTick(() => previous.focus())
  }

  watch(() => !!toValue(enabled), (on) => {
    if (on)
      activate()
    else
      deactivate()
  }, { immediate: true })

  onScopeDispose(deactivate)
}
