#!/usr/bin/env node
// P2/P3 纯函数/静态契约回归（HTTP/真库部分见 check-p2p3-http.mjs）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { offsiteOptionsFromEnv } from '../server/backup-offsite.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
let pass = 0, fail = 0
const check = (n, ok, d = '') => { if (ok) { pass++; console.log('PASS ' + n) } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')) } }

// ---- B2/B3：查询扩展性 ----
const api = read('server/api.js')
const netFn = api.slice(api.indexOf('async function queryLedgerNet'), api.indexOf('/** 变动流水'))
check('B2：历史查询按200张单据分批、每批按 id keyset 1000 行分页，边读边折叠', /LEDGER_NET_DOC_BATCH = 200/.test(api) && /LEDGER_NET_ROW_BATCH = 1000/.test(api) && /foldNetLedgerGroups\(folded, page\)/.test(netFn) && /AND l\.id > \?/.test(netFn) && /LIMIT \?/.test(netFn) && !/const hist = await all/.test(netFn))
check('B2：不再在内存保存每组历史 rows[]，并返回 total/returned/limit/truncated', /g = \{ status: r\.doc_status, net: 0, entry: null, latest: null \}/.test(api) && !/g\.rows\.push/.test(api) && /total,\s*\n\s*returned: rows\.length,\s*\n\s*limit: 5000,\s*\n\s*truncated:/.test(netFn))
check('B3：库存接口支持 nonzero/limit/offset，总数与截断标记独立于当前页', /const nonzero = nonzeroRaw === '1'/.test(api) && /limit > 5000/.test(api) && /total: matched, returned: rows\.length, limit, offset, nonzero/.test(api) && /truncated: offset \+ rows\.length < matched/.test(api))
const stockVue = read('src/views/StockQuery.vue')
check('B3：库存页默认只看非零、按模式传 nonzero，并取消表格内滚（每页30）', /visibility: 'nonzero'/.test(stockVue) && /if \(filters\.visibility !== 'all'\) params\.nonzero = 1/.test(stockVue) && /const BALANCE_PAGE_SIZE = 30/.test(stockVue) && /const LEDGER_PAGE_SIZE = 30/.test(stockVue) && !/style="max-height:560px"/.test(stockVue) && /stock-query-table-body/.test(stockVue))

// ---- F2/F3/F4/F7：表格规范与滚动 ----
const wmsCss = read('src/wms-system.css')
const assetsVue = read('src/views/Assets.vue')
check('F2：资产分组/账号/商品类别表使用内容感知列宽而非全部等宽', /width:30%/.test(assetsVue) && /width:34%/.test(assetsVue) && /width:23%/.test(read('src/views/Accounts.vue')) && /<colgroup><col style="width:72px"/.test(read('src/views/Masters.vue')))
check('F3：最终皮肤对 th.num/td.num 强制右对齐 + tabular-nums，资产分组不再左对齐', /table td\.num,[\s\S]{0,100}table th\.num \{ text-align: right; font-variant-numeric: tabular-nums; \}/.test(wmsCss) && /group-table tbody tr\.group-row > td\.num \{ text-align: right;/.test(assetsVue) && !/asset-group-table tbody tr\.group-row > td\.num \{ text-align: left/.test(assetsVue))
check('F4：表内滚动统一吸顶表头；日志审计/流水可整页展开', /stock-query-table-body > table > thead > tr > th \{ position: sticky; top: 0;/.test(wmsCss) && /toggleAuditExpanded/.test(read('src/views/Logs.vue')) && /toggleLedgerExpanded/.test(read('src/views/Logs.vue')) && /auditExpanded \? null : \{ maxHeight: '360px' \}/.test(read('src/views/Logs.vue')))
const docs = read('src/views/Documents.vue')
check('F7：单据支持20/50/100每页、表头与表尾双分页，不再固定50', /DOC_PAGE_SIZES = \[20, 50, 100\]/.test(docs) && /v-model\.number="docPageSize"/.test(docs) && (docs.match(/class="doc-list-toolbar"/g) || []).length === 1 && /docPageCount/.test(docs) && !/const DOC_PAGE_SIZE = 50/.test(docs))
check('F7：分页 watcher 在 docs 初始化之后注册，避免 setup 立即求值落入 TDZ（单据录入曾整页消失）', docs.indexOf('const docs = computed') < docs.indexOf('watch(docPageCount') && docs.indexOf('const docs = computed') < docs.indexOf('watch(docPageSize'))
const masters = read('src/views/Masters.vue')
check('F8：新增类别表单移到表格上方，导入入口收进卡片标题行', masters.indexOf('新增类别</button>') < masters.indexOf('<table ref="catTableRef">') && /importOpen \? '收起导入面板' : '展开导入面板'[^<]*<\/button>[\s\S]{0,420}MasterImportPanel/.test(masters) && !/padding-bottom:6px/.test(masters))

// ---- B14：复核队列产品化（HTTP 另测真实数据库） ----
check('B14：独立复核队列表 + 一次性存量标记，不改历史资产四维', /CREATE TABLE IF NOT EXISTS asset_inspection_reviews/.test(read('server/schema.postgres.sql')) && /ensureAssetReviewQueue/.test(read('server/asset-schema.js')) && /asset_perf_review_v1/.test(read('server/asset-schema.js')) && /ASSET_INSPECTION_REVIEW/.test(read('server/asset.js')))
check('B14：桌面/移动待复核徽标、管理员填依据确认、编辑更正自动消除', /性能待复核/.test(assetsVue) && /confirmInspectionReview/.test(assetsVue) && /reviewAssetInspection/.test(read('src/api/index.js')) && /perfMobileText/.test(read('src/mobile/MobileAssets.vue')) && /编辑属性时更正结论/.test(read('server/asset.js')))

// ---- F17/F18/F13/F14：共享字典、死代码、无障碍、深链 ----
const desktop = assetsVue, mobile = read('src/mobile/MobileAssets.vue'), dict = read('src/core/assetDicts.js')
check('F17：桌面与移动均从 assetDicts 共享 PERF/OUT_REASONS/DOC_LABEL，删除各自副本', /from '\.\.\/core\/assetDicts\.js'/.test(desktop) && /from '\.\.\/core\/assetDicts\.js'/.test(mobile) && /ASSET_PERF_UI/.test(dict) && !/const PERF = \{/.test(desktop) && !/const PERF = \{/.test(mobile) && !/const OUT_REASONS = \[/.test(desktop) && !/const OUT_REASONS = \[/.test(mobile))
const app = read('src/App.vue'), store = read('src/stores/useApp.js')
check('F18：删除 state.toast 通道与恒等 visibleNav，通知只走统一模态队列', !/state\.toast|toast: null|visibleNav/.test(app) && !/state\.toast|toast: null|visibleNav/.test(store))
check('F13：库存告警 chip 与挂起横幅改为原生 button；焦点陷阱覆盖完整可聚焦控件', /<button v-if="state\.monitor_alert_count"[^>]*class="tag tag-amber alert-chip"/.test(app) && /<button v-if="state\.suspended_count"[^>]*class="suspend-banner"/.test(app) && /select:not\(\[disabled\]\), textarea:not\(\[disabled\]\), a\[href\]/.test(app) && /getClientRects\(\)\.length > 0/.test(app))
const mobileApp = read('src/mobile/MobileApp.vue')
check('F14：移动端支持 #docs/#documents/#tab 深链、hashchange/popstate 同步与历史状态', /MOBILE_TAB_ALIASES = \{ documents: 'docs'/.test(mobileApp) && /function writeMobileHistory/.test(mobileApp) && /url\.hash = key/.test(mobileApp) && /addEventListener\('hashchange', onTabPop\)/.test(mobileApp) && /mobileTabFromLocation\(history\.state\)/.test(mobileApp))

// ---- B10/B11/Android/文档 ----
const off = read('server/backup-offsite.js')
check('B10：新增 JSON argv 直启（shell:false），超时按进程树 taskkill /T /F 或 POSIX 进程组', /WMS_OFFSITE_UPLOAD_ARGV_JSON/.test(off) && /shell: false/.test(off) && /taskkill/.test(off) && /'\/T', '\/F'/.test(off) && /process\.kill\(-child\.pid/.test(off) && /uploadArgv/.test(off) && /WMS_OFFSITE_UPLOAD_ARGV_JSON/.test(deployRead('backup-offsite.mjs')))
const parsed = offsiteOptionsFromEnv({ BACKUP_DIR: path.join(ROOT, 'backups'), WMS_OFFSITE_UPLOAD_ARGV_JSON: '["/usr/bin/echo","ok"]' })
check('B10：argv 环境解析为字符串数组，值中空格/元字符不经过 shell 再解释', Array.isArray(parsed.uploadArgv) && parsed.uploadArgv.length === 2 && parsed.uploadArgv[1] === 'ok')
let badArgv = ''
try { offsiteOptionsFromEnv({ WMS_OFFSITE_UPLOAD_ARGV_JSON: '{"x":1}' }) } catch (e) { badArgv = e.code || e.message }
check('B10：非法 argv JSON 明确拒绝', badArgv === 'CONFIG_INVALID', badArgv)
const db = read('server/db.js')
check('B11：单号锁改为显式(类型,UTC秒)两参数 advisory lock，移除31哈希', /761_100 \+ typeKey, second/.test(db) && /const typeKey = \{ RKD: 1, CKD: 2/.test(db) && !/h \* 31 \+ c\.charCodeAt/.test(db))
const androidRel = '../warehouse-cloud-android/app/src/main/java/com/warehousecloud/wms/MainActivity.java'
const android = fs.existsSync(path.join(ROOT, androidRel)) ? fs.readFileSync(path.join(ROOT, androidRel), 'utf8') : ''
check('Android A2/A3/A4/A5：渲染进程丢失处理、文件回调销毁清理、关闭 content/debug', /onRenderProcessGone\(WebView view, RenderProcessGoneDetail detail\)/.test(android) && /s\.setAllowContentAccess\(false\)/.test(android) && /setWebContentsDebuggingEnabled\(false\)/.test(android) && /fileCallback\.onReceiveValue\(null\)/.test(android.slice(android.indexOf('onSaveInstanceState'), android.indexOf('onPause'))))
const readme = read('README.md')
check('文档：README 记录 WMS_OFFSITE_UPLOAD_ARGV_JSON 推荐方式', /WMS_OFFSITE_UPLOAD_ARGV_JSON/.test(readme) && /直接 spawn/.test(readme))

function deployRead (name) { return read('deploy/' + name) }
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
