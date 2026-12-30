// P1-13 ~ P1-23、P1-28、P1-29 与 P2-11 ~ P2-16、P2-23 ~ P2-30 行为与静态回归自检。
// 运行：node deploy/check-p1c.mjs
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const abs = rel => pathToFileURL(path.join(ROOT, rel)).href
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')

let pass = 0, fail = 0
const check = (n, c, d) => {
  if (c) { pass++; console.log('PASS ' + n) }
  else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')) }
}
const fnBody = (src, head, next = '\n') => {
  const i = src.indexOf(head)
  if (i < 0) return ''
  const j = src.indexOf(next, i + head.length)
  return src.slice(i, j < 0 ? undefined : j)
}

// ---- 纯函数行为：P2-23 负库存确认预检保留入库符号 ----
const { previewConfirmNegativeOH } = await import(abs('src/core/negative.js'))
const bal = [{ sku_id: 1, loc_id: 2, oh_i: 10000, sku_name: '苹果', loc_name: '成品仓', unit: '件' }]
const negRkd = previewConfirmNegativeOH({
  doc_type: 'RKD', loc_id: 2, lines: [{ sku_id: 1, loc_id: 2, qty_i: -20000 }]
}, bal)
check('P2-23 负数入库确认预检：不能取绝对值，确认后 OH 实际减少仍报负库存',
  negRkd.length === 1 && negRkd[0].before_i === 10000 && negRkd[0].after_i === -10000,
  JSON.stringify(negRkd))
const posRkd = previewConfirmNegativeOH({
  doc_type: 'RKD', loc_id: 2, lines: [{ sku_id: 1, loc_id: 2, qty_i: 5000 }]
}, bal)
check('P2-23 正数入库确认预检：补平/增加不误报', posRkd.length === 0)
const negCkd = previewConfirmNegativeOH({
  doc_type: 'CKD', loc_id: 2, lines: [{ sku_id: 1, loc_id: 2, qty_i: 20000 }]
}, bal)
check('P2-23 出库确认不动 OH：当前 OH 为正不报', negCkd.length === 0)

// ---- 纯函数行为：P2-28 CSV/粘贴整文状态机 & 分隔符扫描 ----
const { textToMatrix, normalizeMasterImport } = await import(abs('src/core/excel.js'))
const csv = '编码,名称\r\nA,"第一行\n第二行 ""带引号"""\r\nB,普通'
const m1 = textToMatrix(csv)
check('P2-28 CSV 引号内换行与 "" 转义：不拆成多行',
  m1.length === 3 && m1[1][0] === 'A' && m1[1][1] === '第一行\n第二行 "带引号"' && m1[2][1] === '普通',
  JSON.stringify(m1))
const m2 = textToMatrix('基础资料导入表\n编码,名称\nS-01,苹果\nS-02,雪梨')
check('P2-28 首行标题无逗号：扫描后续记录识别逗号分隔',
  m2.length === 4 && m2[1].join('|') === '编码|名称' && m2[2].join('|') === 'S-01|苹果',
  JSON.stringify(m2))
const tsv = '编码\t名称\nA\t"多行\n名称"\nB\t普通'
const m3 = textToMatrix(tsv)
check('P2-28 TSV 引号内换行：按制表符解析且单元格保留换行',
  m3.length === 3 && m3[1][1] === '多行\n名称', JSON.stringify(m3))
const m4 = textToMatrix('编码,名称\n\nA,苹果\n')
check('P2-28 空行不产出记录，末尾换行不产生空行', m4.length === 2 && m4[1][1] === '苹果', JSON.stringify(m4))

// ---- 纯函数行为：P2-29 基础资料类别大小写不敏感 ----
const catState = { categories: [{ id: 1, code: 'CAT-A', name: 'Fruit' }], skus: [], partners: [], customers: [], suppliers: [], locations: [] }
const norm = normalizeMasterImport('skus', [
  { __row: 2, 编码: 'S1', 名称: '苹果', 最小销售单元: '件', 所属类别: 'cat-a' },
  { __row: 3, 编码: 'S2', 名称: '梨', 最小销售单元: '件', 所属类别: 'FRUIT' }
], catState)
check('P2-29 类别编码/名称匹配大小写不敏感',
  norm.errors.length === 0 && norm.items.length === 2 &&
  norm.items[0].category_id === 'CAT-A' && norm.items[1].category_id === 'CAT-A',
  JSON.stringify({ errors: norm.errors, items: norm.items }))

// ---- 纯函数行为：P2-15 日报 todayKey 基准 ----
const { buildDailyReport } = await import(abs('src/core/dailyReport.js'))
const reportBase = (todayKey) => buildDailyReport({
  dateKey: '2026-12-15', todayKey, documents: [], monitorRows: [], balanceRows: [], skus: [],
  combos: [], locations: [], customers: [], drivers: []
})
check('P2-15 buildDailyReport 接受 todayKey 作为 isToday 基准',
  reportBase('2026-12-15').isToday === true && reportBase('2026-12-16').isToday === false)

// ---- 纯函数行为：P1-23 / P2-16 新口令本地规则 ----
const { checkNewPin } = await import(abs('src/core/pinPolicy.js'))
check('P1-23 新口令本地预检：长度 / 重复字符 / 等于账号名',
  checkNewPin('12345678', 'admin') === '' &&
  checkNewPin('1234567', 'admin') !== '' &&
  checkNewPin('aaaaaaaa', 'admin') !== '' &&
  checkNewPin('AdminUser', 'adminuser') !== '')
check('P1-23 新口令预检：允许正常 8 位以上口令', checkNewPin('Wms#2026x', 'admin') === '')

// ---- 纯函数行为：P1-28 日报表格压缩 & P2-25 倍率兜底 ----
const img = await import(abs('src/core/dailyReportImage.js'))
const measure = (s, f) => String(s).length * (String(f).includes('bold') ? 20 : 16)
const longName = '超长商品名称'.repeat(16)
const longSpec = '规格参数说明'.repeat(16)
const report = {
  dateLabel: '2026年12月15日 星期二', generatedLabel: '2026-12-15 10:00', isToday: true,
  shipmentGroups: [], shipmentCount: 0, pending: [], shortages: [],
  stock: [{ name: longName, spec: longSpec, oh: { base: '1' }, oh_i: 10000, so: { base: '0' }, so_i: 0, total: { base: '1' }, total_i: 10000 }],
  scope: { comboName: '日常点数', locName: '成品仓', comboFound: true, locFound: true }
}
const layout = img.recordDailyReport(report, measure)
const PAD = 44, INNER = 1080 - PAD * 2
const frames = layout.ops.filter(o => o.t === 'frame')
const heads = layout.ops.filter(o => o.t === 'rect' && o.fill === img.REPORT_COLORS.head)
check('P1-28 长名称/长规格：版心不超画布，表框右边界不越界',
  layout.width <= 1080 && frames.length >= 3 &&
  frames.every(o => o.x >= PAD && o.x + o.w <= layout.width - PAD && o.w === INNER) &&
  heads.every(o => o.x + o.w <= layout.width - PAD),
  JSON.stringify(frames.map(o => [o.x, o.w])))
check('P1-28 列宽超出时收缩并截断长文本（省略号），不向右溢出',
  layout.ops.some(o => o.t === 'text' && String(o.text).includes('…')))
check('P1-28 表头/表框版心与画布宽度一致，最右列不超出表框',
  layout.width === PAD * 2 + INNER &&
  frames.every(o => o.x + o.w === layout.width - PAD))
check('P2-25 桌面最小倍率仍超限时可由 pickScale 判出（不再只返回 1 后硬画）',
  img.pickScale({ width: 1080, height: 40000 }, 2, img.DESKTOP_CANVAS_LIMITS) === 1 &&
  img.pickScale({ width: 5000, height: 100 }, 4, img.MOBILE_CANVAS_LIMITS) <= 0.75)
const prevDoc = globalThis.document
globalThis.document = { createElement: () => ({ getContext: () => ({ set font (_) {}, measureText: s => ({ width: String(s).length * 8 }) }) }) }
let minErr = ''
try {
  const manyRows = Array.from({ length: 1200 }, (_, i) => ({
    name: `商品${i}`, spec: '规格', oh: { base: '1' }, oh_i: 10000, so: { base: '0' }, so_i: 0, total: { base: '1' }, total_i: 10000
  }))
  img.dailyReportDataUrl({ ...report, stock: manyRows }, 1, img.DESKTOP_CANVAS_LIMITS)
} catch (e) { minErr = e.message || String(e) }
finally { globalThis.document = prevDoc }
check('P2-25 桌面预览最小倍率仍超限：明确提示商品过多/筛选分批', /商品过多/.test(minErr), minErr)

// ---- 源码结构与接线断言 ----
const appStore = read('src/stores/useApp.js')
const appApi = read('src/api/index.js')
const appVue = read('src/App.vue')
const mApp = read('src/mobile/MobileApp.vue')
const mCss = read('src/mobile.css')
const stockQ = read('src/views/StockQuery.vue')
const mStock = read('src/mobile/MobileStock.vue')
const docsVue = read('src/views/Documents.vue')
const assetsVue = read('src/views/Assets.vue')
const stocktakes = read('src/views/Stocktakes.vue')
const periods = read('src/views/Periods.vue')
const periodClose = read('src/views/PeriodClose.vue')
const reportDlg = read('src/components/DailyReportDialog.vue')
const combo = read('src/components/ComboSelect.vue')
const useReport = read('src/composables/useDailyReport.js')
const mReport = read('src/mobile/MobileDailyReport.vue')
const mDocs = read('src/mobile/MobileDocs.vue')
const mDocCreate = read('src/mobile/MobileDocCreate.vue')
const docLines = read('src/components/DocDetailLines.vue')
const importPanel = read('src/components/MasterImportPanel.vue')

check('P1-13 写后刷新失败：检查 refresh 返回值并明确提示已保存但刷新失败',
  /const refreshed = await actions\.refresh\(\)/.test(appStore) &&
  /操作已保存，但界面刷新失败/.test(appStore))
check('P1-14 请求超时/取消：timedFetch 带 AbortController、30s/上传/备份各自超时',
  /REQUEST_TIMEOUT_MS = 30000/.test(appApi) && /UPLOAD_TIMEOUT_MS = 120000/.test(appApi) &&
  /BACKUP_TIMEOUT_MS = 300000/.test(appApi) && /new AbortController\(\)/.test(appApi) &&
  /err\.code = 'TIMEOUT'/.test(appApi) && /err\.code = 'ABORTED'/.test(appApi))
check('P1-14 init 取消与 epoch 丢弃迟到响应；busy 丢弃点击给轻提示',
  /let initEpoch = 0/.test(appStore) && /const epoch = \+\+initEpoch/.test(appStore) &&
  /probeCtrl\.abort\(\)/.test(appStore) && /refreshCtrl\.abort\(\)/.test(appStore) &&
  /if \(epoch !== initEpoch\) return/.test(appStore) &&
  /上一个操作还在处理中，请稍候/.test(appStore))
check('P1-15 StockQuery/MobileStock 请求序号与上下文快照',
  /let querySeq = 0/.test(stockQ) && /const seq = \+\+querySeq/.test(stockQ) &&
  /if \(seq !== querySeq\) return/.test(stockQ) && /const ctx = \{/.test(stockQ) &&
  /queryLedgerSummary\(\{[\s\S]{0,120}\.\.\.ctx\.b/.test(stockQ) &&
  /let balanceSeq = 0/.test(mStock) && /let ledgerSeq = 0/.test(mStock) &&
  /ledgerViewSummary\.value = ctx\.summary/.test(mStock))
check('P1-16 Documents 同时监听 docDetail/route，并 onActivated 补展开',
  /watch\(\(\) => \[state\.docDetail, state\.route\]/.test(docsVue) &&
  /route !== 'documents'/.test(docsVue) && /onActivated\(/.test(docsVue) &&
  /state\.docDetail\) return/.test(docsVue))
check('P1-17 Documents 对比弹窗 Esc/关闭/路由/卸载统一收口',
  /if \(diffDialog\.value\) resolveDiff\(false\)/.test(docsVue) &&
  /if \(diffDialog\.value\) \{\s*\n\s*e\.preventDefault\(\)\s*\n\s*e\.stopPropagation\(\)\s*\n\s*resolveDiff\(false\)/.test(docsVue) &&
  /@keydown\.esc\.stop\.prevent="resolveDiff\(false\)"/.test(docsVue) &&
  /onUnmounted\([\s\S]{0,160}resolveDiff\(false\)/.test(docsVue))
check('P1-18 Assets 筛选变化清空勾选；加载有并发序号；dataVersion/onActivated 复查',
  /watch\(\(\) => \[view\.mode, view\.kw, view\.cat, view\.status\], \(\) => \{ selectedIds\.value = \[\] \}\)/.test(assetsVue) &&
  /let loadSeq = 0/.test(assetsVue) && /if \(seq !== loadSeq\) return/.test(assetsVue) &&
  /watch\(\(\) => state\.dataVersion/.test(assetsVue) && /onActivated\(/.test(assetsVue))
check('P2-12 Assets 客户下拉：点击外部与 Esc 关闭，并清理监听',
  /const custWrap = ref\(null\)/.test(assetsVue) && /pointerdown/.test(assetsVue) &&
  /onCustEsc/.test(assetsVue) && /stopPropagation\(\)/.test(assetsVue) &&
  /removeEventListener\('pointerdown', onCustOutside, true\)/.test(assetsVue) &&
  /ref="custWrap"/.test(assetsVue))
check('P1-19 日报层级常规 modal 且 Esc 不误关；ComboSelect 阻止冒泡',
  /\.report-mask \{[^}]*z-index: var\(--z-modal-mask\)/.test(reportDlg) &&
  /\.report-box \{[^}]*z-index: calc\(var\(--z-modal-mask\) \+ 1\)/.test(reportDlg) &&
  /if \(e\.key !== 'Escape' \|\| e\.defaultPrevented\) return/.test(reportDlg) &&
  /ComboSelect\.vue/.test(reportDlg) &&
  /e\.preventDefault\(\); e\.stopPropagation\(\); close\(\)/.test(combo))
check('P1-20 手机库存导出：复用画布限值与 pickScale，校验 dataURL/字节/Blob 非空',
  /MOBILE_CANVAS_LIMITS, pickScale/.test(mStock) &&
  /if \(!fits\(MOBILE_CANVAS_LIMITS\.min\)\) throw/.test(mStock) &&
  mStock.includes('!/^data:image\\/png;base64,/') &&
  /if \(!encoded\) throw/.test(mStock) && /if \(!bin\.length\) throw/.test(mStock) &&
  /if \(!bytes\.length \|\| blob\.size <= 0\) throw/.test(mStock))
check('P1-21 盘点切库位脏检查确认；结账/转期二次确认',
  /async function select \(locId\)/.test(stocktakes) && /if \(changed\.value\)/.test(stocktakes) &&
  /保存并切换/.test(stocktakes) && /放弃并切换/.test(stocktakes) &&
  /async function saveCounted \(\)[\s\S]{0,1200}return !!ok/.test(stocktakes) &&
  /async function checkout \(\)/.test(periodClose) && /已确认盘点单/.test(periodClose) &&
  /async function transfer \(d\)/.test(periodClose) && /重新施加/.test(periodClose) &&
  /data-period-module="current"/.test(periods) && /data-period-module="history"/.test(periods) &&
  /data-period-module="opening"/.test(periods) && !/async function checkout/.test(periods))
check('P1-22 手机端余额/流水/单据长列表分页加载更多',
  /const LIST_BATCH = 50/.test(mStock) && /shownBalanceRows/.test(mStock) &&
  /hasMoreBalance/.test(mStock) && /shownLedgerRows/.test(mStock) && /hasMoreLedger/.test(mStock) &&
  /const DOC_BATCH = 50/.test(mDocs) && /shownDocs/.test(mDocs) && /hasMoreDocs/.test(mDocs) &&
  /加载更多/.test(mStock) && /加载更多/.test(mDocs))
check('P1-23 手机登录/改密防连点与本地口令校验；手机错误文案样式已补',
  /const loggingIn = ref\(false\)/.test(mApp) && /if \(loggingIn\.value\) return/.test(mApp) &&
  /const changingPin = ref\(false\)/.test(mApp) && /if \(changingPin\.value\) return/.test(mApp) &&
  /checkNewPin\(newPin\.value/.test(mApp) && /\.m-login \.field-error/.test(mCss))
check('P2-16 桌面改密防连点并在表单内保留错误',
  /const changingPin = ref\(false\)/.test(appVue) && /if \(changingPin\.value\) return/.test(appVue) &&
  /opts\.onError\(msg\)/.test(appStore) &&
  /onError: msg => \{ changePinError\.value = msg \}/.test(appVue) &&
  /:disabled="changingPin"/.test(appVue))
check('P1-29 手机返回键：初始历史补齐页签状态，缺失回退总览',
  /history\.replaceState\(\{ \.\.\.\(history\.state \|\| \{\}\), mTab: activeTab\.value \}, ''\)/.test(mApp) &&
  /activeTab\.value = \(k && TABS\.some\(t => t\.key === k\)\) \? k : 'overview'/.test(mApp))
check('P2-11 App 深链：ready+user 后再 syncHash，init 后也补一次',
  /watch\(\(\) => \[state\.ready, state\.user\?\.id, state\.mustChangePin\], \(\) => \{/.test(appVue) &&
  /if \(state\.ready && state\.user && !state\.mustChangePin\) syncHash\(\)/.test(appVue) &&
  /await actions\.init\(\)[\s\S]{0,180}syncHash\(\)/.test(appVue))
check('P2-13 Documents 新建/切类型后空白表单同步基线，避免误报脏',
  /function openCreate \(\) \{\s*\n\s*resetForm\(\)\s*\n\s*formBaseline\.value = JSON\.stringify\(form\)/.test(docsVue) &&
  /JSON\.stringify\(form\) === JSON\.stringify\(blankFormState\(form\.doc_type\)\)[\s\S]{0,80}formBaseline\.value = JSON\.stringify\(form\)/.test(docsVue))
check('P2-14 StockQuery 分页夹取且查询失败只提示一次',
  /watch\(balancePageCount, n => \{ if \(balancePage\.value > n\) balancePage\.value = n \}\)/.test(stockQ) &&
  /watch\(ledgerPageCount, n => \{ if \(ledgerPage\.value > n\) ledgerPage\.value = n \}\)/.test(stockQ) &&
  /queryLedger\(\{[\s\S]{0,250}onError: e => \{ err = e \}/.test(stockQ) &&
  /loadLedgerSummary[\s\S]{0,600}onError: e => \{ err = e \}/.test(stockQ))
check('P2-15 日报 today 响应式取自 server_time，并传入 buildDailyReport',
  /const today = computed\(\(\) => \{[\s\S]{0,120}currentBusinessDateKey\(state\.server_time \|\| undefined\)/.test(useReport) &&
  /todayKey: today\.value/.test(useReport) &&
  /const baseToday = todayKey \|\| shanghaiDateKey\(\)/.test(read('src/core/dailyReport.js')))
check('P2-24 手机两份图片：关闭查看器后第二张不自动重开，改用代次判断并提示',
  /viewerEpoch/.test(mReport) && /epoch !== viewerEpoch \|\| !viewerList\.value\.length/.test(mReport) &&
  /第二张「今日出货详情」已生成/.test(mReport))
check('P2-25 日报导出/预览最小倍率错误与 dataURL 校验；预览传安全 limits',
  /商品过多，请筛选或分批导出/.test(read('src/core/dailyReportImage.js')) &&
  /const lim = previewOpts\?\.limits \|\| DESKTOP_CANVAS_LIMITS/.test(useReport) &&
  /previewUrl\.value = dailyReportDataUrl\(report\.value, previewOpts\?\.scale \?\? 1, lim, previewSection\.value\)/.test(useReport) &&
  /exportPng \(\{ scale = 2, limits = null, section = 'all' \} = \{\}\)/.test(useReport))
check('P2-26 导出文件名/日期统一业务时区 UTC+8',
  /const balanceGeneratedAt = ref\(''\)/.test(mStock) &&
  /balanceGeneratedAt\.value = out\.generated_at \|\| businessNowIso\(\)/.test(mStock) &&
  /const stamp = businessDateKey\(generatedAt\)/.test(mStock) &&
  /businessNowIso/.test(importPanel) && /businessDateKey/.test(importPanel) &&
  /businessDateKey/.test(appApi) && /businessFileStamp/.test(appApi) &&
  !/new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/.test(mStock) &&
  !/new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/.test(importPanel))
check('P2-27 手机建单快照包含手输库位/往来单位文本',
  /const snapshot = \(\) => JSON\.stringify\(\{/.test(mDocCreate) &&
  /locText: locText\.value/.test(mDocCreate) && /partnerText: partnerText\.value/.test(mDocCreate))
check('P2-30 盘点未录实盘数差异显示「—」而非 0（手机与桌面同口径）',
  /l\.counted_qty_i == null \? '—' : fmtNum\(\(l\.counted_qty_i - l\.book_qty_i\) \/ 10000\)/.test(mDocs) &&
  /l\.counted_qty_i == null \? '—' : fmtNum\(\(l\.counted_qty_i - l\.book_qty_i\) \/ 10000\)/.test(docLines))

// ---- 2026-12-17 评审 3 个 P1 回归 ----
{
  const scImg = read('src/core/stockCheckImage.js')
  const drImg = read('src/core/dailyReportImage.js')
  const permVue = read('src/views/Permissions.vue')
  const nginxCfg = read('deploy/nginx.conf')
  check('评审P1-1 盘点核对表图片导出：复用画布限值 pickScale/scaleFits，且校验 toDataURL 与空字节',
    /export const scaleFits = \(layout, scale, limits = \{\}\) =>/.test(drImg) &&
    /import \{ pickScale, scaleFits, DESKTOP_CANVAS_LIMITS, MOBILE_CANVAS_LIMITS \} from '\.\/dailyReportImage\.js'/.test(scImg) &&
    /if \(!scaleFits\(box, base, limits\)\)/.test(scImg) &&
    /dataUrl = canvas\.toDataURL\('image\/png'\)/.test(scImg) &&
    scImg.includes('^data:image\\/png;base64,') &&
    /if \(!bytes\.length\) throw new Error\('图片生成失败：导出内容为空'\)/.test(scImg))
  check('评审P1-2 权限页：不写死人名与过期机制，不宣称观察者可下载备份 / 读审计日志',
    !/需求方/.test(permVue) && !/内存 token/.test(permVue) && !/下载备份/.test(permVue) &&
    !/观察者改用/.test(permVue) && !/独立只读会话/.test(permVue) &&
    /仅管理员可见可用/.test(permVue) && /SHA-256/.test(permVue))
  check('评审P1-3 Nginx：301 用配置内 $server_name 而非 Host 头，补齐 HSTS / CSP / Permissions-Policy',
    !/return 301 https:\/\/\$host\$request_uri;/.test(nginxCfg) &&
    /return 301 https:\/\/\$server_name\$request_uri;/.test(nginxCfg) &&
    /add_header Strict-Transport-Security "max-age=31536000" always;/.test(nginxCfg) &&
    /add_header Content-Security-Policy "[^"]*object-src 'none'/.test(nginxCfg) &&
    /add_header Permissions-Policy/.test(nginxCfg))
}

// ---- 2026-12-17 评审 13 条 P2 回归 ----
{
  const stripC = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const apiJs = read('server/api.js')
  const apiCode = stripC(apiJs)
  const dbJs = read('server/db.js')
  const bakJs = read('server/backup.js')
  const assetJs = read('server/asset.js')
  const pickVue = read('src/views/PickLists.vue')
  const assetsVue = read('src/views/Assets.vue')
  const mAssetsVue = read('src/mobile/MobileAssets.vue')
  const gitignore = read('.gitignore')
  const { redactUrl } = await import(abs('server/redact.js'))
  const { abbrOfName } = await import(abs('src/core/assetNo.js'))
  const { validCalendarDate, shanghaiDay } = await import(abs('server/domain.js'))

  check('评审P2 新-1 withTx：ROLLBACK 失败不覆盖原始错误，并把错误传给 release 销毁坏连接',
    /catch \(e\) \{\s*\n\s*failure = e\s*\n[\s\S]{0,300}try \{\s*\n\s*await client\.query\('ROLLBACK'\)\s*\n\s*\} catch \(rbErr\)/.test(dbJs) &&
    /client\.release\(failure \|\| undefined\)/.test(dbJs) &&
    !/await client\.query\('ROLLBACK'\)\s*\n\s*throw e\s*\n\s*\} finally \{\s*\n\s*client\.release\(\)/.test(dbJs))

  check('评审P2 新-2 查询参数校验：at / from / to 非法返回 400，PDD 导入死分支已删除',
    /function optionalTimeParam \(value, label\)/.test(apiJs) &&
    /optionalTimeParam\(url\.searchParams\.get\('at'\), '查询时间点 at'\)/.test(apiJs) &&
    /const fromIso = optionalTimeParam\(q\.get\('from'\), '开始时间 from'\)/.test(apiJs) &&
    /const from = optionalTimeParam\(q\.get\('from'\), '开始时间 from'\) \|\| ''/.test(apiJs) &&
    !/盘点单缺少有效的库位/.test(apiJs))

  check('评审P2 新-3 会话上限：签发后清理同账号最久未用的会话',
    /MAX_SESSIONS_PER_USER = 8/.test(apiJs) &&
    /await pruneUserSessions\(session\)/.test(apiJs) &&
    /DELETE FROM sessions WHERE token_hash = \? AND user_id = \?/.test(apiJs))

  check('评审P2 新-4 updateDraft：未传 note 时保留原备注，不再清空',
    /const note = body\.note !== undefined \? String\(body\.note\) : \(d\.note \?\? ''\)/.test(apiJs))

  check('评审P2 新-5 资产页 today 用上海自然日（computed + server_time），不再用 UTC toISOString 切片',
    !/new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/.test(assetsVue) &&
    !/new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/.test(mAssetsVue) &&
    /const today = computed\(\(\) => currentBusinessDateKey\(state\.server_time \|\| undefined\)\)/.test(assetsVue) &&
    /const today = \(\) => currentBusinessDateKey\(state\.server_time \|\| undefined\)/.test(mAssetsVue) &&
    /currentBusinessDateKey/.test(assetsVue) && /currentBusinessDateKey/.test(mAssetsVue))

  check('评审P2 新-6 合并拣货导出文件名用上海自然日，不再用 UTC toISOString 切片',
    !/new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/.test(pickVue) &&
    /const generatedAt = businessNowIso\(\)/.test(pickVue) &&
    /const stamp = businessDateKey\(generatedAt\)/.test(pickVue) &&
    !/d0\.getMonth|d\.getMonth|new Date\(\)/.test(pickVue))

  check('评审P2 新-7 名称缩写单份实现：server/asset.js 与两个资产页统一引用 src/core/assetNo.js',
    /from '\.\.\/src\/core\/assetNo\.js'/.test(assetJs) && !/PY_BOUNDS/.test(assetJs) &&
    /import \{ abbrOfName \} from '\.\.\/core\/assetNo\.js'/.test(assetsVue) &&
    /import \{ abbrOfName \} from '\.\.\/core\/assetNo\.js'/.test(mAssetsVue) &&
    !/abbrPreview|PY_BOUNDS/.test(assetsVue) && !/abbrPreview|PY_BOUNDS/.test(mAssetsVue) &&
    abbrOfName('笔记本电脑') === 'BJB' && abbrOfName('A1测试') === 'A1C' && abbrOfName('') === '')

  check('评审P2 遗-1 updateSku：已有单据/流水/期初/库存时拒绝改单位与换算比例',
    /const ratioBefore = Number\(row\.pack_ratio \?\? 1\) \|\| 1/.test(apiJs) &&
    /EXISTS \(SELECT 1 FROM stock_balance WHERE sku_id = \? AND \(po_i <> 0 OR oh_i <> 0 OR so_i <> 0\)\) AS has_balance/.test(apiJs) &&
    /不能修改最小销售单元、作业单元或换算比例/.test(apiJs))

  check('评审P2 遗-2 购入日期：真实日历校验 + 默认取上海自然日',
    /const acquiredAt = String\(body\.acquiredAt \|\| shanghaiDay\(nowIso\(\)\)\)\.slice\(0, 10\)/.test(assetJs) &&
    /if \(!validCalendarDate\(acquiredAt\)\)/.test(assetJs) &&
    !/nowIso\(\)\.slice\(0, 10\)/.test(assetJs) &&
    validCalendarDate('2026-12-17') && !validCalendarDate('2026-02-30') && !validCalendarDate('2026-13-01') &&
    shanghaiDay('2026-12-16T16:30:00.000Z') === '2026-12-17' && shanghaiDay('2026-12-16T15:59:59.000Z') === '2026-12-16')

  check('评审P2 遗-3 中转页：URL 挡住 // 与反斜杠，写操作仅管理员或 tier2',
    /!url\.startsWith\('\/\/'\) && !url\.includes\('\\\\'\)/.test(apiJs) &&
    /if \(!\(user\.role === 'admin' \|\| user\.tier === 'tier2'\)\) \{/.test(apiJs))

  check('评审P2 遗-4 公开口令路由 /api/auth/verify-admin 已整体下线',
    !/verify-admin|verifyAdmin/.test(apiCode) &&
    /const publicPath = path === '\/api\/login'\s*\n/.test(apiJs))

  check('评审P2 遗-5 / 独-P2-1 redactUrl：仅保留协议主机库名，查询串/用户信息全部丢弃；非法连接串不吐原文',
    redactUrl('postgresql://wms:secret@db/wms?opt=a@b') === 'postgresql://db/wms' &&
    redactUrl('postgresql://wms:se/cret@db/wms') === 'postgresql://***' &&
    redactUrl('postgres://u:p@h:5432/d') === 'postgres://h:5432/d' &&
    redactUrl('postgresql://wms@db/wms') === 'postgresql://db/wms' &&
    redactUrl('postgresql://db/wms?password=topsecret&sslmode=require') === 'postgresql://db/wms')

  check('评审P2 遗-6 sessionAlive 拒绝待改密会话；pg_dump 失败清理半成品；.gitignore 覆盖本地目录与 dist',
    /export async function sessionAlive \(token\) \{\s*\n\s*if \(!token\) return false\s*\n\s*const found = await findSession\(token\)\s*\n[\s\S]{0,200}!found\.session\.must_change_pin/.test(apiJs) &&
    /try \{\s*\n\s*await execFileAsync\('pg_dump', \['-Fc', '-f', dest, \.\.\.connArgs\], \{ env, timeout: 120000 \}\)\s*\n\s*\} catch \(e\) \{\s*\n[\s\S]{0,200}fs\.unlinkSync\(dest\)/.test(bakJs) &&
    ['backups/', 'demo/', 'demo-assets/', 'demo-assets*/', 'dist/', '.workbuddy/', '.idea/', '.vscode/', '.env', '.env.*'].every(p => gitignore.split(/\r?\n/).includes(p)))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
