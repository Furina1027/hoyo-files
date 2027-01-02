import type { Ref } from 'vue'
import { onScopeDispose, ref, watch } from 'vue'

/**
 * 输入框防抖镜像: 源 ref 变化 delay ms 后才写入返回值, 避免每敲一个键都做全量过滤/排序。
 * 定时器随组件作用域销毁清理。
 */
export function useDebouncedRef<T>(source: Ref<T>, delay = 150): Ref<T> {
  const debounced = ref<T>(source.value) as Ref<T>
  let timer: ReturnType<typeof setTimeout> | null = null

  watch(source, (val) => {
    if (timer)
      clearTimeout(timer)
    timer = setTimeout(() => {
      debounced.value = val
      timer = null
    }, delay)
  })

  onScopeDispose(() => {
    if (timer)
      clearTimeout(timer)
  })

  return debounced
}
