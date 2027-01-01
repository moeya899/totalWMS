// WMS Night readability + restrained workspace regression.
// The final presentation layer is src/wms-system.css / wms-system-mobile.css.
// Legacy theme files remain as compatibility fallbacks but decorative KPI color
// rotation and oversized surfaces are forbidden in the effective system.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const tokens = read('src/tokens.css')
const night = read('src/gemini-night.css')
const mnight = read('src/gemini-night-mobile.css')
const day = read('src/gemini-light.css')
const mday = read('src/gemini-light-mobile.css')
const wms = read('src/wms-system.css')
const wmsm = read('src/wms-system-mobile.css')
const app = read('src/App.vue')
const main = read('src/main.js')
const html = read('index.html')
const dashboard = read('src/views/Dashboard.vue')
const overview = read('src/mobile/MobileOverview.vue')
const assetsMobile = read('src/mobile/MobileAssets.vue')
let passed = 0, failed = 0
function check (name, ok) { if (ok) { passed++; console.log('  PASS ' + name) } else { failed++; console.log('  FAIL ' + name) } }
console.log('=== WMS Night 可读性 / 克制作业面回归 ===')

const palette = { primary: '#7ab8ff', 'on-primary': '#061122', link: '#8ab4f8', canvas: '#0b1426', surface: '#14223b', 'surface-chip': '#1d3152', ink: '#f1f6ff', 'ink-muted': '#b8c9e2', green: '#4ade80', red: '#ff8b98', amber: '#fbbf24' }
for (const [name, hex] of Object.entries(palette)) check(`深色基础令牌 --gem-${name} = ${hex}（兼容旧层）`, new RegExp(`--gem-${name}:\\s*${hex}\\b`, 'i').test(tokens))
check('默认暗色 color-scheme，画布与表面不再近白', /color-scheme:\s*dark/.test(tokens) && /color-scheme:\s*dark/.test(night) && /color-scheme:\s*dark/.test(wms))
check('保留本地 Google Sans Flex / OFL，不退回外网字体', /@font-face[\s\S]{0,500}font-family:\s*'Google Sans Flex'/.test(tokens) && fs.existsSync(path.join(ROOT, 'public/fonts/google-sans-flex-latin.woff2')) && fs.existsSync(path.join(ROOT, 'public/fonts/GoogleSansFlex-OFL.txt')))
check('最终样式加载顺序：既有 Gemini 层 → 品牌登录 → 统一 WMS 系统层', /gemini-light\.css'\)\s*\n\s*await import\('\.\/virtuosa-login\.css'\)\s*\n\s*await import\('\.\/wms-system\.css'\)/.test(main) && /virtuosa-login-mobile\.css'\)\s*\n\s*await import\('\.\/wms-system-mobile\.css'\)/.test(main))
check('浏览器主题色保持深墨蓝 #0b1426', /name="theme-color" content="#0b1426"/.test(html))

check('壳层：墨蓝画布、纯色面板与 1px 结构边线，取消装饰渐变与光晕', /--wms-bg: #0b1322/.test(wms) && /\.shell \.main\s*\{[\s\S]{0,160}background-image: none/.test(wms) && /\.shell > \.sidebar\s*\{[\s\S]{0,180}border-right: 1px solid var\(--wms-border\)/.test(wms))
check('标题层级：26px 业务标题取代 43px 展示标题，取消发光竖条', /\.page-head h2\s*\{[\s\S]{0,420}font-size: 26px/.test(wms) && /\.page-head h2::before \{ display: none; content: none; \}/.test(wms))
check('导航激活态为浅底 + 左侧强调线，不再与主按钮共用渐变', /nav a\.active,[\s\S]{0,180}background: var\(--wms-accent-soft\)[\s\S]{0,200}box-shadow: inset 3px 0 0 var\(--wms-accent\)/.test(wms) && !/nav a\.active[\s\S]{0,220}var\(--night-grad\)/.test(wms))
check('主按钮为单一实心强调色，次级/危险按钮降权，不存在发光胶囊', /\.btn\.primary,[\s\S]{0,260}background: var\(--wms-accent\)[\s\S]{0,160}box-shadow: none/.test(wms) && /\.btn\.danger,[\s\S]{0,240}background: transparent/.test(wms))
check('登录品牌页保持独立表达，不被工作区去装饰规则误伤', /\.auth-hero/.test(read('src/virtuosa-login.css')) && !/\.auth-hero/.test(wms) && /class="auth-stage"/.test(app))

check('工作台取消 326px 品牌 Hero，首屏头部改为紧凑工作台标题', !/dashboard-hero|库存清楚，节奏从容/.test(dashboard) && /class="wb-head"/.test(dashboard) && /\.wb-title h1\s*\{[\s\S]{0,220}font-size: 26px/.test(wms))
check('真实告警先于中性 KPI 出现在工作台 DOM 中', dashboard.indexOf('id="wb-stock-alerts"') > 0 && dashboard.indexOf('id="wb-stock-alerts"') < dashboard.indexOf('wb-kpis'))
check('工作台主按钮为「查看库存不足」，每日报告降为次级按钮', /class="btn primary"[^>]*>查看库存不足/.test(dashboard) && /class="btn wb-report"[^>]*>生成每日报告/.test(dashboard))
check('KPI 改为中性紧凑指标带：默认表面无渐变、无色相轮换、异常才着色', /\.wb-kpis \.stat \{ min-height: 76px/.test(wms) && /:class="\{ 'is-warning': poolIssue > 0 \}"/.test(dashboard) && /:class="\{ 'is-danger': negRows > 0 \}"/.test(dashboard) && !/nth-child\((?:6n|4n)\+/.test(night + day + mnight + mday + wms + wmsm))
check('旧统计卡渐变/光晕已从主题层移除，统计基础样式为实色', /\.stat, \.grid\.stats \.stat\s*\{[\s\S]{0,420}background: #13223a;[\s\S]{0,160}box-shadow: none/.test(night) && /html\[data-theme="light"\] \.stat, html\[data-theme="light"\] \.grid\.stats \.stat\s*\{[\s\S]{0,180}background: #ffffff/.test(day))
check('移动总览仅在数量 > 0 时动态启用 warn / bad，0 值保持中性', /:class="\{ warn: alertRows\.length > 0, 'is-clickable'/.test(overview) && /:class="\{ bad: negativeRows\.length > 0, 'is-clickable'/.test(overview) && !/class="m-stat (?:warn|bad)"/.test(overview))
check('移动统计卡与日报入口改为中性实色/普通入口行，不再整卡粉彩或极光', /\.m-stat, \.ma-stat\s*\{[\s\S]{0,260}background: #13223a;[\s\S]{0,160}box-shadow: none/.test(mnight) && /\.m-dr-entry\s*\{[\s\S]{0,420}background: var\(--wms-surface-2\);[\s\S]{0,160}background-image: none/.test(wmsm))

check('作业卡片：32px 圆角与渐变阴影改为 8px、纯色表面、无投影', /body \.shell \.card\s*\{[\s\S]{0,240}background: var\(--wms-surface\);[\s\S]{0,120}border-radius: 8px;[\s\S]{0,60}box-shadow: none/.test(wms))
check('表格：表头 12px、单元格 13px、内边距收紧，使用结构边线而非卡片套圆角', /body \.shell thead th,[\s\S]{0,300}font-size: 12px;[\s\S]{0,260}white-space: nowrap/.test(wms) && /body \.shell tbody td,[\s\S]{0,320}padding: 8px 11px;/.test(wms))
check('表单：桌面输入框/下拉 6px、38px 高；浮层 12px 圆角，不再全胶囊', /body \.shell input\[type="text"\],[\s\S]{0,1000}min-height: 38px;[\s\S]{0,450}border-radius: 6px;/.test(wms) && /html\[data-theme\] body \.center-dialog,[\s\S]{0,360}border-radius: 12px;/.test(wms))
check('新建单据改为 960px 自适应高度，明细区内嵌改平面分区（radius 0）', /\.doc-editor-dialog \{ --dialog-w: 960px; height: auto;/.test(wms) && /\.doc-editor-dialog \.card\s*\{[\s\S]{0,260}border-radius: 0;/.test(wms) && /class="field-inline-hint"/.test(read('src/views/Documents.vue')))
check('主次操作：库存查询只留「查询」主按钮，导出合为次级下拉；资产合并为中性分段', /<details class="row-more header-more">/.test(read('src/views/StockQuery.vue')) && !/btn primary[^>]*>导出查询结果/.test(read('src/views/StockQuery.vue')) && /class="view-switch"/.test(read('src/views/Assets.vue')) && !/:class="\{ primary: view\.mode/.test(read('src/views/Assets.vue')))
check('账号列表每行只在最右侧保留 1 个「编辑」按钮，其余操作全部收进编辑对话框', /class="btn small edit-btn"/.test(read('src/views/Accounts.vue')) && !/class="row-more"/.test(read('src/views/Accounts.vue')) && !/class="row-menu-item"/.test(read('src/views/Accounts.vue')) && !/class="ops-row"/.test(read('src/views/Accounts.vue')))

check('关期阻塞项按原因分组、可折叠、可直达盘点/查询，结账按钮与原因同屏', /groupClosingBlockers/.test(read('src/views/PeriodClose.vue')) && /class="blocker-groups"/.test(read('src/views/PeriodClose.vue')) && /class="period-close-foot"/.test(read('src/views/PeriodClose.vue')) && /\.shell \.grid\.two \{ align-items: start; \}/.test(wms))
check('盘点工作台将「单据未结清 / 库存未清零」拆成结构化分组与表格', /blockCount/.test(read('src/views/Stocktakes.vue')) && /class="blocker-detail-table"/.test(read('src/views/Stocktakes.vue')) && /stocktake-cta-row/.test(read('src/views/Stocktakes.vue')))
check('移动资产总览默认折叠、仅损坏>0/待维修>0动态着色，列表与搜索前置', /<details class="ma-stats-panel">/.test(assetsMobile) && /:class="\{ bad: stats\.damaged > 0 \}"/.test(assetsMobile) && /:class="\{ warn: stats\.repair > 0 \}"/.test(assetsMobile) && /summary>数据概览/.test(assetsMobile))
check('移动库存首次激活自动加载默认余额，标签选中为浅底边线，不冒充主按钮', /if \(balanceData\.value === null && !balanceLoading\.value\) void runBalanceQuery\(\)/.test(read('src/mobile/MobileStock.vue')) && /\.m-pill\.active,[\s\S]{0,220}background: var\(--wms-accent-soft\)/.test(wmsm))
check('移动单据卡减高减色：类型中性、日期去秒去重复，目标高度 96–120px 实拍验收', /class="m-card tap m-doc-card"/.test(read('src/mobile/MobileDocs.vue')) && /m-doc-meta/.test(read('src/mobile/MobileDocs.vue')) && !/class="m-tag" :class="ageClass/.test(read('src/mobile/MobileDocs.vue')))
check('移动开单隐藏全局 Tab、关键保存规则直显、保存条 sticky', /\.m-shell:has\(\.m-dc\) \.m-tabbar \{ display: none; \}/.test(wmsm) && /class="m-dc-rule"/.test(read('src/mobile/MobileDocCreate.vue')) && /class="m-dc-savebar"/.test(read('src/mobile/MobileDocCreate.vue')))
check('移动登录短屏适配：<=720px 高度压缩品牌头图与标题，保证 CTA 在 667px 首屏内', /@media \(max-height: 720px\)/.test(wmsm) && /\.m-login \.m-login-hero \{[\s\S]{0,120}height: 154px/.test(wmsm) && /\.m-login \.m-btn-login \{ min-height: 46px/.test(wmsm))

check('日志审计要点业务化、技术字段折叠，时间/操作人单行显示', /auditSummary/.test(read('src/views/Logs.vue')) && /prettyDetail/.test(read('src/views/Logs.vue')) && /class="audit-table"/.test(read('src/views/Logs.vue')) && /\.audit-table td:nth-child\(2\)/.test(wms))
check('只读的日报/图片导出预览仍保持白底纸面产物，弹窗壳已统一为 12px 圆角', /background:\s*#fff;/.test(read('src/components/DailyReportDialog.vue')) && /border-radius: 12px/.test(read('src/components/DailyReportDialog.vue')) && /border-radius: 12px/.test(read('src/components/StockCheckExportModal.vue')))

// Redundant chrome removal + copyright relocation retained from the brand pass.
check('已删除全站顶部标语 div（让每一件库存… / Operations in sync）', !/class="promo-banner"/.test(app) && !/让每一件库存，都有迹可循/.test(app) && !/Operations in sync/.test(app))
check('已删除整块页面底部站点页脚 DOM；登录页备案 icp 不属于站点页脚', !/site-footer|footer-inner|footer-bottom|footer-brand|footer-col|footer-status/.test(app))
check('侧栏底栏：版权行与口号已移除，只留安卓下载 + 开源两枚同款窄按钮；角色标识移到右上角；收起态隐藏按钮文字',
  !/side-foot-note/.test(app) && !/side-foot-copy/.test(app) && !/© \{\{ currentYear \}\} VIRTUOSA/.test(app) &&
  /class="apk-dl side-link"/.test(app) && /class="repo-link side-link"/.test(app) && /代码已开源<\/span>/.test(app) &&
  /github\.com\/moeya899\/totalWMS/.test(app) &&
  /\.side-foot \.side-link-list\s*\{[^}]*flex-direction:\s*column;/.test(wms) &&
  /\.side-foot \.side-link-list\s*\{[^}]*width:\s*150px;/.test(wms) &&
  /\.shell\.sidebar-collapsed > \.sidebar \.side-link-text\s*\{\s*display:\s*none;\s*\}/.test(wms) &&
  /class="user-role"[^>]*>\{\{ isAdmin \? '管理员 · 全部权限' : '观察者 · 仅只读' \}\}<\/span>\s*<button class="btn danger small"[^>]*>退出<\/button>/.test(app))

const mark = fs.readFileSync(path.join(ROOT, 'src/assets/logo-mark.png'))
const fav = fs.readFileSync(path.join(ROOT, 'src/assets/favicon.png'))
const isPng = b => b.length > 1000 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG'
check('新 Logo：三端采用指定品牌插画的高清位图（512×512 PNG），旧音符矢量已退役', isPng(mark) && mark.readUInt32BE(16) === 512 && mark.readUInt32BE(20) === 512 && !fs.existsSync(path.join(ROOT, 'src/assets/logo-mark.svg')))
check('Favicon 同步为新插画的 RGBA 圆角 PNG（128×128），不再引用旧 SVG', isPng(fav) && fav.readUInt32BE(16) === 128 && fav.readUInt32BE(20) === 128 && fav[25] === 6 && /type="image\/png" href="\/src\/assets\/favicon\.png"/.test(html))
check('App / 移动登录 / 移动我的共享 PNG logo-mark.png', /import logoUrl from '\.\/assets\/logo-mark\.png'/.test(app) && /import logoUrl from '\.\.\/assets\/logo-mark\.png'/.test(read('src/mobile/MobileApp.vue')) && /import logoUrl from '\.\.\/assets\/logo-mark\.png'/.test(read('src/mobile/MobileMine.vue')))

console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
if (failed) process.exit(1)
