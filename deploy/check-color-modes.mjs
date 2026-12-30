// Dual color modes: unified WMS semantic tokens (dark default + light mapping).
// Appearance is an explicit, local-only control; brand logos stay non-interactive.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const theme = read('src/core/theme.js')
const main = read('src/main.js')
const app = read('src/App.vue')
const mapp = read('src/mobile/MobileApp.vue')
const mmine = read('src/mobile/MobileMine.vue')
const tokens = read('src/tokens.css')
const night = read('src/gemini-night.css')
const day = read('src/gemini-light.css')
const mnight = read('src/gemini-night-mobile.css')
const mday = read('src/gemini-light-mobile.css')
const wms = read('src/wms-system.css')
const wmsMobile = read('src/wms-system-mobile.css')
const stockExport = read('src/components/StockCheckExportModal.vue')
const report = read('src/components/DailyReportDialog.vue')
let passed = 0, failed = 0
function check (name, ok) { if (ok) { passed++; console.log('  PASS ' + name) } else { failed++; console.log('  FAIL ' + name) } }
console.log('=== WMS 双配色模式 / 显式外观开关回归 ===')

check('外观偏好仅保存在本地 localStorage 的 wms_color_mode，未调用接口/后端', /KEY = 'wms_color_mode'/.test(theme) && /localStorage\.getItem\(KEY\)/.test(theme) && /localStorage\.setItem\(KEY, mode\)/.test(theme) && !/fetch\(|\/api\/|request\(/.test(theme))
check('默认深色；只有显式保存 light 才进入浅色', /localStorage\.getItem\(KEY\) === 'light' \? 'light' : 'dark'/.test(theme))
check('切换只改 html[data-theme]、color-scheme 与 theme-color，不刷新业务数据', /root\.dataset\.theme = light \? 'light' : 'dark'/.test(theme) && /root\.style\.colorScheme = light \? 'light' : 'dark'/.test(theme) && /#eef3fb' : '#0b1426'/.test(theme) && /colorMode\.value = colorMode\.value === 'light' \? 'dark' : 'light'/.test(theme))
check('应用挂载前初始化主题，避免进入浅色时先闪深色', /import \{ initTheme \} from '\.\/core\/theme\.js'/.test(main) && /initTheme\(\)/.test(main) && main.indexOf('initTheme()') < main.indexOf('async function start'))
check('最后加载统一 WMS 系统层：桌面/移动都在既有主题层之后', /virtuosa-login\.css'\)\s*\n\s*await import\('\.\/wms-system\.css'\)/.test(main) && /virtuosa-login-mobile\.css'\)\s*\n\s*await import\('\.\/wms-system-mobile\.css'\)/.test(main))

check('桌面端提供显式「外观」按钮，LOGO 不再承担主题切换', /class="appearance-toggle"[^>]*@click="toggleColorMode"/.test(app) &&
  (app.match(/@click="toggleColorMode"/g) || []).length === 1 && !/class="logo"[^>]*role="button"/.test(app) && !/tabindex="0"[^>]*@click="toggleColorMode"/.test(app))
check('移动端顶栏提供显式「外观」按钮，登录/顶栏/我的 LOGO 均静态展示', /class="m-appearance-btn"[^>]*@click="toggleColorMode"/.test(mapp) &&
  (mapp.match(/@click="toggleColorMode"/g) || []).length === 1 && !/role="button"/.test(mapp) && !/toggleColorMode|role="button"/.test(mmine))
check('按钮提示随当前模式变化，新系统层为外观按钮提供焦点/悬停样式', /外观：当前浅色模式，切换到深色模式/.test(app) && /外观：当前深色模式，切换到浅色模式/.test(app) && /\.appearance-toggle:hover/.test(wms) && /\.m-appearance-btn:active/.test(wmsMobile))

check('深色 Token：墨蓝画布、分层表面、亮字与单一品牌强调色', /--wms-bg: #0b1322/.test(wms) && /--wms-surface: #111c30/.test(wms) && /--wms-text: #edf3fc/.test(wms) && /--wms-accent: #7ab8ff/.test(wms))
check('浅色 Token：冷灰画布 + 白面 + 深墨字 + 深钴蓝强调色（只映射变量）', /--wms-bg: #f2f5f9/.test(wms) && /--wms-surface: #ffffff/.test(wms) && /--wms-text: #172033/.test(wms) && /--wms-accent: #1d4ed8/.test(wms) && (() => { const block = wms.match(/html\[data-theme="light"\]\s*\{([^}]*)\}/)?.[1] || ''; return block.length > 100 && !/border-radius|padding|margin|width|height|display|position/.test(block) })())
check('语义色：成功/警告/危险为独立 Token，移动端与桌面端共用命名', /--wms-success: #4ade80/.test(wms) && /--wms-warning: #fbbf24/.test(wms) && /--wms-danger: #ff8b98/.test(wms) && /--wms-success: #4ade80/.test(wmsMobile) && /--wms-danger: #b42318/.test(wmsMobile))
check('KPI 不再按 nth-child 轮播六色/四色；所有统计默认中性、仅异常态着色', !/nth-child\((?:6n|4n)\+/.test(night + day + mnight + mday + wms + wmsMobile) && !/--stat-accent|--stat-aura|--m-accent|--m-aura/.test(wms + wmsMobile) && /\.stat\.is-warning|\.stat\.is-danger/.test(night))
check('主操作使用实心强调色，不再用渐变/发光胶囊', /\.btn\.primary[\s\S]{0,220}background: var\(--wms-accent\)/.test(wms) && /\.m-btn\.primary[\s\S]{0,200}background: var\(--wms-accent\)/.test(wmsMobile) && !/gradient/.test(wms))
check('几何阶梯收敛为 4/6/8/12/16px，新系统层不再出现 9999px 胶囊', /--radius-xs: 4px/.test(tokens) && /--radius-sm: 6px/.test(tokens) && /--radius: 8px/.test(tokens) && /--radius-lg: 12px/.test(tokens) && /--radius-xl: 16px/.test(tokens) && !/9999px/.test(wms + wmsMobile))
check('浅色模式不再用整卡粉彩或高饱和渐变覆盖作业面', !/(background:\s*linear-gradient\(155deg, #dff3ff|nth-child\((?:6n|4n)\+)/.test(day + mday + night + mnight) && /--wms-surface: #ffffff/.test(wms) && /\.m-shell \.m-card \{[\s\S]{0,220}background: var\(--wms-surface\)/.test(wmsMobile) && /\.stat, \.grid\.stats \.stat\s*\{[\s\S]{0,220}background: #13223a/.test(night))
check('Teleport 弹窗同样消费语义 Token：盘点导出/日报/确认框圆角 12px、按钮矩形 6px', /\.sc-modal\s*\{[\s\S]{0,420}background: var\(--wms-surface, #14223b\)[\s\S]{0,160}border-radius: 12px/.test(stockExport) && /\.report-box\s*\{[\s\S]{0,320}background: var\(--wms-surface, #111c30\)[\s\S]{0,160}border-radius: 12px/.test(report) && /html\[data-theme\] body \.confirm-box \.btn\.danger\s*\{[\s\S]{0,140}background: var\(--wms-danger\)/.test(wms))
check('深浅主题共用同一套组件几何和层级规则，主题切换不改布局', /--radius-xs: 4px/.test(tokens) && !/html\[data-theme="light"\][^{]*\{[^}]*border-radius/.test(wms) && !/html\[data-theme="light"\][^{]*\{[^}]*(?:display|position|padding|margin|width|height)\s*:/.test(wmsMobile))

console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
if (failed) process.exit(1)
