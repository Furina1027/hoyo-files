import { computed, ref } from 'vue'
import { API_BASE } from '@/constants/core'

/**
 * 运行模式探测: 进程内只探测一次 `${API_BASE}/api/games`。
 * - server: 本地数据服务器可达 (完整功能: 数据刷新/预下载落盘/USM 代理与导出)
 * - static: 纯静态部署 (GitHub Pages 等), 仅静态数据 + 浏览器直连 CDN
 *   (chunk 下载与 USM 播放需 HeaderEditor 扩展注入 CORS 规则, 见 HelpModal)
 */
export type ServerMode = 'checking' | 'server' | 'static'

const mode = ref<ServerMode>('checking')
let started = false

async function probe() {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 4000)
    const res = await fetch(`${API_BASE}/api/games`, { signal: controller.signal })
    clearTimeout(timer)
    mode.value = res.ok ? 'server' : 'static'
  }
  catch {
    mode.value = 'static'
  }
}

export function useServerMode() {
  if (!started) {
    started = true
    void probe()
  }
  return {
    mode,
    isServer: computed(() => mode.value === 'server'),
    isStatic: computed(() => mode.value === 'static'),
  }
}
