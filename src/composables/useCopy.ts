import { onScopeDispose, ref } from 'vue'
import { useToast } from '@/composables/useToast'

/**
 * 统一复制入口: navigator.clipboard 在非安全上下文/无权限时会抛错或静默失败,
 * 这里兜底到 execCommand('copy'), 并给出成功/失败状态供按钮显示反馈。
 * key 用于同页面多处复制按钮各自维护反馈 (最近一次复制的 key)。
 */
function fallbackCopy(text: string): boolean {
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  }
  catch {
    ok = false
  }
  document.body.removeChild(textarea)
  return ok
}

export function useCopy(duration = 2000) {
  const copied = ref<string | null>(null)
  const failed = ref<string | null>(null)
  const toast = useToast()
  let timer: ReturnType<typeof setTimeout> | null = null

  function clearTimer() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  function flash(key: string, ok: boolean) {
    clearTimer()
    copied.value = ok ? key : null
    failed.value = ok ? null : key
    timer = setTimeout(() => {
      copied.value = null
      failed.value = null
      timer = null
    }, duration)
  }

  async function copy(text: string, key = 'default'): Promise<boolean> {
    let ok = false
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        ok = true
      }
    }
    catch {
      ok = false
    }
    if (!ok)
      ok = fallbackCopy(text)
    flash(key, ok)
    if (!ok)
      toast.show('复制失败，请检查浏览器剪贴板权限', 'error')
    return ok
  }

  onScopeDispose(clearTimer)

  return { copy, copied, failed }
}
