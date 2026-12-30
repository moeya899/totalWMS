import { createApp } from 'vue'
import { ensureExportFonts } from './core/exportTheme.js'
import { initTheme } from './core/theme.js'

// 在挂载前应用已保存的配色，避免先闪一下另一种模式。
initTheme()

// 设备分流：手机进精简移动版，桌面进原版。
// 两套视图层完全独立、样式互不污染，但共用 src/api、src/core、src/stores——
// 业务规则（三池守恒、负库存、确认校验）永远只有一份，不存在两套实现漂移。
//
// 强制切换：网址加 ?mobile=1 看移动版，?desktop=1 看桌面版（手机上应急用）。
const q = new URLSearchParams(location.search)
const forceMobile = q.get('mobile') === '1'
const forceDesktop = q.get('desktop') === '1'
const uaMobile = /Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(navigator.userAgent || '')
const narrow = Math.min(window.innerWidth, window.screen?.width || 9999) <= 768
const isMobile = forceMobile || (!forceDesktop && (uaMobile || narrow))

async function start () {
  if (isMobile) {
    await import('./mobile.css')
    await import('./mistral-mobile.css')
    await import('./gemini-mobile.css')
    await import('./gemini-night-mobile.css')
    await import('./gemini-light-mobile.css')
    await import('./virtuosa-login-mobile.css')
    await import('./wms-system-mobile.css')
    await import('./mobile-picking.css')
    const { default: App } = await import('./mobile/MobileApp.vue')
    createApp(App).mount('#app')
    ensureExportFonts()
  } else {
    // 先加载基础布局，再叠加 Mistral 基础皮肤与 Gemini 设计层，保证覆盖顺序稳定。
    await import('./styles.css')
    await import('./mistral.css')
    await import('./gemini.css')
    await import('./gemini-night.css')
    await import('./gemini-light.css')
    await import('./virtuosa-login.css')
    await import('./wms-system.css')
    const { default: App } = await import('./App.vue')
    createApp(App).mount('#app')
    // 预热导出图片使用的衬线 / 斜体 / 界面字重，避免首次导出落在回退字体上。
    ensureExportFonts()
  }
}
start()
