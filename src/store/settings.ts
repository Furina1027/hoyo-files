import { defineStore } from 'pinia'

export type Theme = 'device' | 'light' | 'dark'
export type UsmAudioLang = 'zh-cn' | 'en-us' | 'ja-jp' | 'ko-kr'
export type MkvExportLang = 'all' | UsmAudioLang
export type MkvAudioCodec = 'flac' | 'aac'

export const useSettings = defineStore('settings', () => {
  const theme = ref<Theme>('device')
  const usmPlayerVolume = ref(0.5)
  const usmDefaultAudioLang = ref<UsmAudioLang>('zh-cn')
  const mkvExportLang = ref<MkvExportLang>('all')
  const mkvAudioCodec = ref<MkvAudioCodec>('flac')

  const isDark = ref(false)
  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')

  function updateIsDark() {
    isDark.value = theme.value === 'device' ? mediaQuery.matches : theme.value === 'dark'
  }

  function applyTheme() {
    document.documentElement.classList.toggle('dark', isDark.value)
  }

  function onSystemChange() {
    if (theme.value === 'device') {
      updateIsDark()
      applyTheme()
    }
  }

  let themeListenerBound = false

  function initTheme() {
    updateIsDark()
    applyTheme()
    // 监听只挂一次: App 重挂载时重复 addEventListener 会让系统主题变化回调叠加
    if (!themeListenerBound) {
      mediaQuery.addEventListener('change', onSystemChange)
      themeListenerBound = true
    }
  }

  function setTheme(t: Theme) {
    theme.value = t
    updateIsDark()
    applyTheme()
  }

  // 三态循环: 跟随设备 → 亮色 → 暗色, 侧栏提示文案才能与状态一致
  function cycleTheme() {
    const order: Theme[] = ['device', 'light', 'dark']
    const next = order[(order.indexOf(theme.value) + 1) % order.length]
    setTheme(next)
  }

  return { theme, isDark, usmPlayerVolume, usmDefaultAudioLang, mkvExportLang, mkvAudioCodec, initTheme, setTheme, cycleTheme }
}, {
  persist: {
    pick: ['theme', 'usmPlayerVolume', 'usmDefaultAudioLang', 'mkvExportLang', 'mkvAudioCodec'],
  },
})
