import { ref } from 'vue'

export type ToastType = 'success' | 'error' | 'info'

export interface ToastItem {
  id: number
  message: string
  type: ToastType
}

const toasts = ref<ToastItem[]>([])
let nextId = 1

export function useToast() {
  function dismiss(id: number) {
    toasts.value = toasts.value.filter(t => t.id !== id)
  }

  function show(message: string, type: ToastType = 'info', duration = 3000) {
    const id = nextId++
    toasts.value = [...toasts.value, { id, message, type }]
    if (duration > 0) {
      setTimeout(dismiss, duration, id)
    }
    return id
  }

  return { toasts, show, dismiss }
}
