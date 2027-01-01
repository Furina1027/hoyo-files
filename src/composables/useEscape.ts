import type { MaybeRefOrGetter } from 'vue'
import { onScopeDispose, toValue, watch } from 'vue'

/**
 * 按「激活顺序」管理 Esc 的归属: 只有最上层的浮层/面板响应, 不会一次关掉多层。
 * 不能用模块级单例状态判断谁在最上层 —— 页面常驻的组件(如 App 根部的下载列表)
 * 比后来打开的弹窗先挂载, 按挂载顺序排会误让底层先消费 Esc。
 * enabled 为假时不入栈, 面板/弹窗打开时才进入栈顶。
 */
interface EscapeEntry {
  handler: () => void
  enabled: () => boolean
}

const stack: EscapeEntry[] = []
let listening = false

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing)
    return
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].enabled()) {
      event.preventDefault()
      stack[i].handler()
      return
    }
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

export function useEscape(handler: () => void, enabled: MaybeRefOrGetter<boolean> = true) {
  const entry: EscapeEntry = {
    handler: () => handler(),
    enabled: () => !!toValue(enabled),
  }
  let active = false

  function activate() {
    if (active)
      return
    active = true
    entry.handler = () => handler()
    stack.push(entry)
    ensureListener()
  }

  function deactivate() {
    if (!active)
      return
    active = false
    const index = stack.lastIndexOf(entry)
    if (index >= 0)
      stack.splice(index, 1)
    removeListenerIfIdle()
  }

  watch(() => !!toValue(enabled), (on) => {
    if (on)
      activate()
    else
      deactivate()
  }, { immediate: true })

  onScopeDispose(deactivate)
}
