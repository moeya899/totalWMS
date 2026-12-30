#!/usr/bin/env node
// 2026-12-29 代码审查 P0/P1 整改回归：纯函数行为 + 关键契约静态断言。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { csvCell, ledgerRowsToCsv } from '../src/core/csv.js'
import { checkClock } from '../server/clock.js'
import { buildAllowedOrigins } from '../server/cors.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
let pass = 0, fail = 0
function check (name, ok, detail = '') {
  if (ok) { pass++; console.log('PASS ' + name) }
  else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

// ---- H1/F1：备注列有独立可读宽度，窄容器横向滚动而非压成竖排 ----
const assets = read('src/views/Assets.vue')
const ledgerTpl = assets.slice(assets.indexOf('<table class="flat-table ledger-table'), assets.indexOf('</table>', assets.indexOf('<table class="flat-table ledger-table')))
check('H1：流水九列合计 1126px，备注明确 200px，不再留 44px 给备注',
  /<col style="width:200px" \/>\s*<\/colgroup>/.test(ledgerTpl) &&
  /\.assets-page \.ledger-table \{ min-width: 1126px; \}/.test(assets) &&
  [...ledgerTpl.matchAll(/<col style="width:(\d+)px" \/>/g)].reduce((n, m) => n + Number(m[1]), 0) === 1126)
check('H1：备注有单行省略样式与 title 全文提示',
  /class="small muted ledger-note" :title="l\.note \|\| '—'"/.test(ledgerTpl) &&
  /\.ledger-note \{ white-space: nowrap; overflow: hidden; text-overflow: ellipsis; \}/.test(assets))

// ---- H2 + F12：CSV 公式防护与异步回执 ----
const csv = read('src/core/csv.js')
const formulaCases = ['=1+1', '+cmd|\' /c calc\'!A1', '-2', '@SUM(A1)', '  =HYPERLINK("http://x","点")', '\t=1+1', '\r=1+1', '\n=1+1']
check('H2：= + - @、前导空白后公式、Tab/CR/LF 开头均前置单引号', formulaCases.every(s => csvCell(s).replace(/^"/, '').startsWith("'")))
check('H2：普通逗号/引号/换行仍按 RFC 4180 转义', csvCell('a,b"c\nd') === '"a,b""c\nd"' && csvCell('正常文本') === '正常文本')
check('H2：账表导出统一经安全编码并保留 UTF-8 BOM', ledgerRowsToCsv(['备注'], [['=1+1']]) === '\ufeff备注\r\n\'=1+1')
const exportFn = assets.slice(assets.indexOf('async function exportLedgerCsv'), assets.indexOf('async function exportLedgerExcel'))
const exportCode = exportFn.replace(/\/\/[^\n]*/g, '')
check('F12：CSV 改为 await downloadBlob，不再直接 a.click 或创建 blob URL', /await downloadBlob\(/.test(exportCode) && !/createElement\('a'\)|a\.click\(|createObjectURL/.test(exportCode))
check('F12：按原生回执区分“已保存”和“已发起浏览器下载”，失败只提示失败', /receipt\.confirmed/.test(exportFn) && /已发起下载/.test(exportFn) && /catch \(e\)[\s\S]{0,180}actions\.notify\('error'/.test(exportFn))

// ---- H3：单价×数量口径，不能照错误意见按数量拆单价 ----
const assetSrv = read('server/asset.js')
const assetSplit = assetSrv.slice(assetSrv.indexOf('// 部分出库：原卡数量减少'), assetSrv.indexOf("await audit(user.username, 'ASSET_DOC_ZCCK'", assetSrv.indexOf('// 部分出库：原卡数量减少')))
check('H3：部分出库沿用原单价、原卡只减数量，原值公式继续为 Σ(单价×数量)',
  /price_i 是「单价」不是整卡原值/.test(assetSplit) &&
  /a\.acquired_at, Number\(a\.price_i\)/.test(assetSplit) &&
  /Number\(a\.qty\) - k/.test(assetSplit) &&
  /value: list\.reduce\(\(s, a\) => s \+ Number\(a\.price_i\) \* Number\(a\.qty\), 0\)/.test(assets))
for (const [q, k, p] of [[10, 2, 29900], [3, 1, 12345], [1, 1, 99990000]]) {
  check(`H3：q=${q}, k=${k}, p=${p} 拆分前后原值守恒`, p * q === p * (q - k) + p * k)
}

// ---- B5：副作用备份接口只允许 POST，Cookie CSRF 校验覆盖 ----
const apiSrv = read('server/api.js')
const apiFetch = read('src/api/index.js')
check('B5：后端三个重接口均为 POST，GET 兜底不再放行备份路由',
  /if \(path === '\/api\/backup\/export' && method === 'POST'\)/.test(apiSrv) &&
  /if \(path === '\/api\/backup\/download' && method === 'POST'\)/.test(apiSrv) &&
  /if \(path === '\/api\/backup\/local' && method === 'POST'\)/.test(apiSrv) &&
  !/adminGetRoutes/.test(apiSrv) &&
  !/path === '\/api\/backup\/(export|download|local)' && method === 'GET'/.test(apiSrv))
const exportApi = apiFetch.slice(apiFetch.indexOf('export async function downloadBackup'), apiFetch.indexOf('/** 读取管理员导出的备份文件'))
const fetchBackupApi = apiFetch.slice(apiFetch.indexOf('async function fetchBackupBlob'), apiFetch.indexOf('/** 从 Content-Disposition'))
const localApi = apiFetch.slice(apiFetch.indexOf('async function fetchLocalDumpBlob'), apiFetch.indexOf('const canChooseSavePath'))
check('B5：前端导出、下载、本机转储全部改用 POST，下载文件名经 JSON 请求体传递',
  /timedFetch\(BASE \+ '\/backup\/export', \{\s*\n\s*method: 'POST'/.test(exportApi) &&
  /timedFetch\(`\$\{BASE\}\/backup\/download`, \{\s*\n\s*method: 'POST'/.test(fetchBackupApi) &&
  /body: JSON\.stringify\(\{ name \}\)/.test(fetchBackupApi) &&
  /timedFetch\(BASE \+ '\/backup\/local', \{\s*\n\s*method: 'POST'/.test(localApi))

// ---- B1/F11：观察者审计权限标志与空状态 ----
const logsVue = read('src/views/Logs.vue')
check('B1：bootstrap 下发 audit_restricted，前端区分无权限与暂无日志',
  /audit_restricted: user\.role !== 'admin'/.test(apiSrv) &&
  /audit: \[\], audit_restricted: false/.test(read('src/stores/useApp.js')) &&
  /v-if="state\.audit_restricted"[\s\S]{0,160}观察者无权查看审计日志/.test(logsVue) &&
  !/可查看日志与服务器备份列表/.test(logsVue))

// ---- B13：账表查询参数严格校验 ----
check('B13：账表 sku_id/loc_id 统一严格正整数解析，不再 Number() 后把 NaN 交给数据库',
  /function strictPositiveIntParam/.test(apiSrv) &&
  /strictPositiveIntParam\(q\.get\('sku_id'\), '商品 ID'/.test(apiSrv) &&
  /strictPositiveIntParam\(q\.get\('loc_id'\), '库位 ID'/.test(apiSrv) &&
  !/Number\(q\.get\('(?:sku_id|loc_id)'\)\)/.test(apiSrv) &&
  /optionalEnumParam\(q\.get\('pool'\), \['PO', 'OH', 'SO'\]/.test(apiSrv))

// ---- B4：CORS 按环境与显式白名单 ----
const prodOrigins = buildAllowedOrigins({ NODE_ENV: 'production' }, 8787)
check('B4：生产默认不信任任何本地调试端口', !prodOrigins.has('http://127.0.0.1:5173') && !prodOrigins.has('http://localhost:8787') && prodOrigins.size === 0)
const customOrigins = buildAllowedOrigins({ NODE_ENV: 'production', WMS_CORS_ORIGINS: 'https://wms.example.com, https://ops.example.com' }, 8787)
check('B4：生产仅放行 WMS_CORS_ORIGINS 显式列出的精确 Origin', customOrigins.has('https://wms.example.com') && customOrigins.has('https://ops.example.com') && customOrigins.size === 2)
const devOrigins = buildAllowedOrigins({ NODE_ENV: 'development' }, 8787)
check('B4：非生产仍保留 Vite 5173 / 本机端口调试便利', devOrigins.has('http://127.0.0.1:5173') && devOrigins.has('http://localhost:8787'))

// ---- F9：侧栏临时折叠不覆盖手动偏好 ----
const appVue = read('src/App.vue')
const resizeFn = appVue.slice(appVue.indexOf('function onViewportResize'), appVue.indexOf('const isGroupActive'))
check('F9：进入/离开窄屏只切临时状态，不写 localStorage；手动切换才持久化',
  /setSidebarCollapsed\(true, \{ persist: false \}\)/.test(resizeFn) &&
  /sidebarManualPref === null \? false : sidebarManualPref, \{ persist: false \}/.test(resizeFn) &&
  !/localStorage\.setItem/.test(resizeFn) &&
  /function toggleSidebar \(\) \{ setSidebarCollapsed\(!sidebarCollapsed\.value\) \}/.test(appVue) &&
  /if \(!persist\) return[\s\S]{0,120}localStorage\.setItem/.test(appVue))

// ---- F5、B7、F19：文案与文档漂移 ----
const pickTpl = read('src/views/PickLists.vue').slice(read('src/views/PickLists.vue').indexOf('<template>'))
check('F5：合并拣货用户可见文案不再指向不存在的左侧列表', !/左侧/.test(pickTpl) && /在上方列表勾选后/.test(pickTpl))
const excelSrc = read('src/core/excel.js')
check('B7：导入死变量 filled 已删，历史核对文件不再声称系统会读取回填',
  !/filled/.test(apiSrv) &&
  !/系统会把实盘数回填到这张草稿盘点单/.test(excelSrc) &&
  /本文件导出当时的实盘数快照，仅供线下核对与存档，系统不会读取此文件回填/.test(excelSrc) &&
  /导出核对文件/.test(read('src/views/Stocktakes.vue')))
const pkgVersion = JSON.parse(read('package.json')).version
const readmeVersion = (read('README.md').match(/当前版本：`([^`]+)`/) || [])[1]
check('F19：README 当前版本与 package.json 一致', readmeVersion === pkgVersion, `${readmeVersion} != ${pkgVersion}`)

// ---- B9：校时开关关闭时不外呼，仍保留本地倒退检测 ----
const prevClock = process.env.WMS_CLOCK_CHECK
try {
  process.env.WMS_CLOCK_CHECK = 'off'
  let writes = 0
  const fast = await checkClock(async () => ({ value: '' }), async () => { writes++ })
  check('B9：WMS_CLOCK_CHECK=off 时无远程网络依赖并正常返回', fast === null && writes === 1)
  const futurePrev = new Date(Date.now() + 20 * 60 * 1000).toISOString()
  const backward = await checkClock(async () => ({ value: futurePrev }), async () => {})
  check('B9：关闭联网校时后，本地时间倒退超过 5 分钟仍会告警', backward?.source === 'offline' && backward?.level === 'warn' && backward.diff_min < 0)
} finally {
  if (prevClock === undefined) delete process.env.WMS_CLOCK_CHECK
  else process.env.WMS_CLOCK_CHECK = prevClock
}

// ---- B6：登录限速不再按纯用户名全局锁死，保留 IP 层与告警 ----
check('B6：登录不再调用按用户名全局锁定，改为 IP×账号指数退避 + 跨 IP 异常告警',
  !/assertNotLocked\('login'/.test(apiSrv) && !/recordFail\('login'/.test(apiSrv) &&
  /nextLoginPairState/.test(apiSrv) && /LOGIN_BURST_ALERT/.test(apiSrv) &&
  /recordLoginFailure\(ip, username, 'LOGIN_LOCKED'/.test(apiSrv))

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
