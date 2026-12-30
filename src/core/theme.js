// 本地配色偏好：深色（Gemini Night，默认）与浅色（Gemini Daylight）。
// 仅影响前端颜色令牌与浏览器主题色，不提交后端、不触发数据刷新。
import { ref, watch } from 'vue'

const KEY = 'wms_color_mode'
let started = false

function readPreference () {
  try { return localStorage.getItem(KEY) === 'light' ? 'light' : 'dark' } catch { return 'dark' }
}

export const colorMode = ref(readPreference())

function apply (mode) {
  if (typeof document === 'undefined') return
  const light = mode === 'light'
  const root = document.documentElement
  root.dataset.theme = light ? 'light' : 'dark'
  root.style.colorScheme = light ? 'light' : 'dark'
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', light ? '#eef3fb' : '#0b1426')
}

export function initTheme () {
  apply(colorMode.value)
  if (started) return colorMode
  started = true
  watch(colorMode, mode => {
    apply(mode)
    try { localStorage.setItem(KEY, mode) } catch {}
  })
  return colorMode
}

export function toggleColorMode () {
  colorMode.value = colorMode.value === 'light' ? 'dark' : 'light'
}
