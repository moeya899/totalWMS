#!/usr/bin/env node
// v1.0.68 UI 收尾回归：红色警示弹窗边界 / 确认按钮按压态 / 可收起侧栏。无数据库、无外网。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
let pass = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('PASS ' + name) } else { console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')); process.exitCode = 1 }
}
const app = read('src/App.vue')
const icon = read('src/components/NavIcon.vue')
const css = read('src/mistral.css')
const legacyCss = read('src/styles.css')

// ---------- 红色警示弹窗 ----------
const redRule = css.match(/\.confirm-box\.red-bg\s*\{([^}]*)\}/)
check('红底弹窗外沿零描边：border:0 / border-radius:16px / 红底白字，规则位于通用与 warning 弹窗规则之后',
  redRule && /border:\s*0\s*;/.test(redRule[1]) && !/border-top/.test(redRule[1]) &&
  /border-radius:\s*16px/.test(redRule[1]) && /background:\s*#b42318/.test(redRule[1]) && /color:\s*#fff/.test(redRule[1]) &&
  css.indexOf('.confirm-box.red-bg {') > css.indexOf('.confirm-box.warning {') &&
  css.indexOf('.confirm-box.red-bg {') > css.indexOf('.confirm-box {') &&
  !/\.confirm-box\.red-bg\s*\{[^}]*border(?:-top)?:\s*[1-9]/.test(css))
check('旧样式表不再保留会覆盖 mistral 的红色弹窗重复定义',
  !/\.confirm-box\.red-bg\s*\{/.test(legacyCss))
const confirmBase = css.match(/\.confirm-box\.red-bg \.confirm-foot \.btn\.primary,\s*\.confirm-box\.red-bg \.confirm-foot \.btn\.danger\s*\{([^}]*)\}/)
const confirmHover = css.match(/\.confirm-box\.red-bg \.confirm-foot \.btn\.primary:hover:not\(:disabled\),\s*\.confirm-box\.red-bg \.confirm-foot \.btn\.danger:hover:not\(:disabled\)\s*\{([^}]*)\}/)
const confirmActive = css.match(/\.confirm-box\.red-bg \.confirm-foot \.btn\.primary:active:not\(:disabled\),\s*\.confirm-box\.red-bg \.confirm-foot \.btn\.danger:active:not\(:disabled\)\s*\{([^}]*)\}/)
const hex = s => (s || '').match(/#[0-9a-fA-F]{6}/)?.[0]
const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16))
const lum = h => { const [r, g, b] = rgb(h).map(v => { const c = v / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4 }); return .2126 * r + .7152 * g + .0722 * b }
check('确认按钮三态都显式声明底色与文字色（不被后加载皮肤覆盖）',
  !!(confirmBase && confirmHover && confirmActive) &&
  /background:\s*#fff7f0/.test(confirmBase[1]) && /color:\s*#8f1d14/.test(confirmBase[1]) &&
  /background:\s*#ffe0d0/.test(confirmHover[1]) && /color:\s*#7a160d/.test(confirmHover[1]) &&
  /background:\s*#ffc4a8/.test(confirmActive[1]) && /color:\s*#5f0f08/.test(confirmActive[1]))
{
  const n = hex(confirmBase?.[1]), h = hex(confirmHover?.[1]), a = hex(confirmActive?.[1])
  check('确认按钮底色亮度：常态 > 悬停 > 按下（越按越深，不会变浅）',
    !!n && !!h && !!a && lum(n) > lum(h) && lum(h) > lum(a),
    JSON.stringify({ normal: n && lum(n), hover: h && lum(h), active: a && lum(a) }))
}

// ---------- 可收起侧栏 ----------
check('App：宽屏默认展开、<1280 自动收起，并保留 localStorage 记忆开关（wms_sidebar_collapsed）',
  /const SIDEBAR_PREF_KEY = 'wms_sidebar_collapsed'/.test(app) &&
  /return typeof window !== 'undefined' && window\.innerWidth < 1280/.test(app) &&
  /const sidebarCollapsed = ref\(typeof window !== 'undefined' && window\.innerWidth < 1280 \? true : readSidebarCollapsed\(\)\)/.test(app) &&
  /function onViewportResize \(\)/.test(app) &&
  /window\.addEventListener\('resize', onViewportResize\)/.test(app) &&
  /if \(saved === '0'\) return false\s*\n\s*if \(saved === '1'\) return true\s*\n\s*\} catch \{\}/.test(app) &&
  /localStorage\.setItem\(SIDEBAR_PREF_KEY, sidebarCollapsed\.value \? '1' : '0'\)/.test(app))
check('App：根节点绑定 sidebar-collapsed；品牌区有展开/收起按钮（aria-expanded + title）',
  /<div v-else class="shell" :class="\{ 'sidebar-collapsed': sidebarCollapsed \}">/.test(app) &&
  /<button type="button" class="sidebar-toggle"[^>]*:aria-expanded="!sidebarCollapsed"[^>]*@click="toggleSidebar"/.test(app))
check('App：每个一级导航都有图标 + 完整 label + 短标签；收起态父分组按当前路由高亮',
  /short: '工作台'/.test(app) && /short: '单据'/.test(app) && /short: '库存'/.test(app) && /short: '盘点'/.test(app) &&
  /short: '资产'/.test(app) && /short: '基础'/.test(app) && /short: '高级'/.test(app) &&
  /<span class="nav-short" aria-hidden="true">\{\{ n\.short \|\| n\.label \}\}<\/span>/.test(app) &&
  /const isGroupActive = n => !!n\.children && n\.children\.some\(c => c\.key === state\.route\)/.test(app) &&
  /\(sidebarCollapsed && isGroupActive\(n\)\)/.test(app))
check('App：收起态点分组先展开侧栏并打开该分组，不误跳子页；子菜单仅展开且非收起时渲染',
  /if \(sidebarCollapsed\.value\) \{ setSidebarCollapsed\(false\); expanded\.value = n\.key; return \}/.test(app) &&
  /v-if="n\.children && !sidebarCollapsed && expanded === n\.key"/.test(app))
check('图标：资产管理 / 基础资料 / 高级功能 使用各自独立图标，不再全部堆叠同一个 layers',
  /name === 'box'/.test(icon) && /name === 'book'/.test(icon) && /name === 'sliders'/.test(icon) &&
  /short: '资产', icon: 'box'/.test(app) && /short: '基础', icon: 'book'/.test(app) && /short: '高级', icon: 'sliders'/.test(app))
check('样式：展开 232px / 收起 78px；壳层用 --sidebar-w 驱动宽度并可过渡',
  /\.shell\s*\{\s*--sidebar-w:\s*232px;\s*\}/.test(css) &&
  /\.shell\.sidebar-collapsed\s*\{\s*--sidebar-w:\s*78px;\s*\}/.test(css) &&
  /\.shell > \.sidebar \{\s*width: var\(--sidebar-w\);\s*flex: 0 0 var\(--sidebar-w\);/.test(css) &&
  /transition: width \.22s ease, flex-basis \.22s ease/.test(css))
check('样式：收起态竖排图标 + 短标签、隐藏完整标签/箭头/子菜单；分组激活沿用深色底',
  /\.shell\.sidebar-collapsed > \.sidebar nav a \{[\s\S]{0,260}flex-direction: column; justify-content: center; gap: 4px;/.test(css) &&
  /\.shell\.sidebar-collapsed > \.sidebar \.nav-label,\s*\.shell\.sidebar-collapsed > \.sidebar \.nav-caret,\s*\.shell\.sidebar-collapsed > \.sidebar \.nav-children \{ display: none !important; \}/.test(css) &&
  /\.shell\.sidebar-collapsed > \.sidebar \.nav-short \{\s*display: block;/.test(css) &&
  /\.shell\.sidebar-collapsed > \.sidebar nav a\.active \{[\s\S]{0,200}background: var\(--ink\); color: var\(--on-dark\)/.test(css))
check('样式：旧的 ≤1024px 强制隐藏标签的规则已移除（由 JS 收起态接管，用户仍可手动展开）',
  !/\.brand-copy, \.nav-label, \.nav-caret, \.role-chip, \.side-foot-note \{ display: none !important; \}/.test(css) &&
  !/@media \(max-width: 1024px\) \{\s*\.sidebar \{ width: 68px;/.test(css))

console.log(`\n${pass} passed, failures: ${process.exitCode ? 1 : 0}`)
