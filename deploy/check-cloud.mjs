// 云端版静态自检：本机无 PG 时也能验证代码改造是否完整。
// 检查项：语法、驱动替换、await 完整性、SQL 方言残留、schema 一致性、部署文件齐备。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runDiffChecks } from './check-diff.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
let ok = 0, fail = 0
const check = (name, cond, extra = '') => {
  if (cond) { ok++; console.log('  PASS  ' + name + (extra ? ' — ' + extra : '')) }
  else { fail++; console.log('  FAIL  ' + name + (extra ? ' — ' + extra : '')) }
}
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
// 部署方自选内容页（tier2 中转页的落地内容）不入库：文件存在才校验，缺失只跳过、不报错。
const readIfExists = rel => (fs.existsSync(path.join(ROOT, rel)) ? read(rel) : null)
const skip = name => console.log('  SKIP  ' + name + ' — 部署方自选内容页未入库（public/ 下无此文件）')

console.log('=== 云端版静态自检 ===\n')

// 1. 语法检查
for (const f of ['server/db.js', 'server/api.js', 'server/domain.js', 'server/index.js', 'server/backup.js',
  'server/redact.js', 'server/http-guard.js', 'server/pin-policy.js', 'server/instance-state.js', 'server/asset-schema.js',
  'deploy/diag-login.mjs', 'deploy/reset-pin.mjs']) {
  try { execFileSync(process.execPath, ['--check', path.join(ROOT, f)], { stdio: 'pipe' }); check(`语法 ${f}`, true) }
  catch (e) { check(`语法 ${f}`, false, String(e.stderr || e).slice(0, 120)) }
}

// 2. 驱动替换彻底
const stripComments = s => s.split('\n').filter(l => !/^\s*(\/\/|\*|--|\/\*)/.test(l)).join('\n')
const db = read('server/db.js')
const dbCode = stripComments(db)
check('db.js 使用 pg 而非 node:sqlite', /from 'pg'/.test(dbCode) && !/node:sqlite/.test(dbCode))
check('db.js 无 SQLite 文件操作', !/VACUUM|sqlite_master|PRAGMA|DatabaseSync/.test(dbCode))
check('db.js 保留核心业务规则',
  /流水只 INSERT/.test(db) && /allow_negative_stock/.test(db) &&
  /suspend_reverse/.test(db) && /void_reverse/.test(db))

// 3. api.js 异步完整
const api = read('server/api.js')
check('api.js 已从 backup.js 导入备份函数', /from '\.\/backup\.js'/.test(api))
check('api.js 无 SQLite 专有 INSERT OR IGNORE 语法',
  !/INSERT OR IGNORE/.test(api), '应由 ON CONFLICT DO NOTHING 替代')
check('db.js 已把 INSERT OR IGNORE 转为 PG 语法',
  /ON CONFLICT/.test(db) && !/INSERT OR IGNORE/.test(db))
check('api.js 关键路径已 await',
  /await nextDocNo/.test(api) && /await applyLedger/.test(api) &&
  /await reverseNetEntries/.test(api) && /await assertConvertBalanced/.test(api))
const awaitAudit = execFileSync(process.execPath,
  [path.join(ROOT, 'deploy/audit-async-calls.mjs'), path.join(ROOT, 'server/api.js')], { encoding: 'utf8' })
check('所有异步函数调用点均已 await', /未 await 0 处/.test(awaitAudit))

// await 优先级陷阱：db.js 改成 async 后，await fn(...).chain 会把链式操作作用在 Promise 上，
// 运行时报 TypeError（登录成功后 bootstrap 500）。必须写成 (await fn(...)).chain。
// 三种变体都出现过：all(...).map / all(...)[0].c / run(...).lastInsertRowid，且可能跨行。
let danger = []
for (const fn of ['all', 'get', 'run']) {
  const needle = 'await ' + fn + '('
  let i = 0
  while (true) {
    const j = api.indexOf(needle, i)
    if (j < 0) break
    let depth = 0, k = j + needle.length - 1, quote = null
    for (; k < api.length; k++) {
      const c = api[k]
      if (quote) { if (c === '\\') { k++; continue } if (c === quote) quote = null; continue }
      if (c === "'" || c === '"' || c === '`') { quote = c; continue }
      if (c === '(') depth++
      else if (c === ')' && --depth === 0) break
    }
    const after = api.slice(k + 1).trimStart()
    // `?.` 与 `.` 一样是成员访问：`await get(...)?.m` = await (Promise?.m) = undefined，静默失效。
    // 旧正则只认 . 和 [ ，漏了 ?. —— 6 处 sort_order 恒为 1 就是这么漏过自检的。
    const chained = /^(\?\.?|\.|\[)/.test(after)
    // 包裹必须是「表达式分组括号」（= ( / return ( / , (），不能是函数名括号（Number( 等）。
    // 否则 `Number(await run(...).lastInsertRowid)` 会被误判为已包裹，实际是 NaN 的源头。
    const prev = api.slice(0, j).trimEnd()
    const wrapped = /(^|[=,(]|return)\s*\(\s*$/.test(prev) && !/\w+\s*\(\s*$/.test(prev)
    if (chained && !wrapped) danger.push(`L${api.slice(0, j).split('\n').length} ${fn} -> ${after.slice(0, 18)}`)
    i = k + 1
  }
}
check('await 后链式调用优先级全部正确（.map / [0] / .lastInsertRowid）',
  danger.length === 0, danger.length ? danger.join(', ') : '')

// 云端把 lineView/comboView 从同步改成 async（本地版是同步），
// 调用点必须 Promise.all(...map(fn))，否则每条明细都是未展开的 Promise → 详情显示 #undefined。
const asyncMappers = ['lineView', 'comboView']
let unmapped = []
for (const fn of asyncMappers) {
  const isAsync = new RegExp('async function ' + fn + '\\b').test(api)
  if (!isAsync) continue
  let i = 0
  while (true) {
    const j = api.indexOf('.map(' + fn + ')', i)
    if (j < 0) break
    // 从 .map 往回找最近的 Promise.all( ——中间可能隔着 (await all(...)) 的括号，
    // 只要这一行/这段里有 Promise.all 且其后没有别的 .map 收尾就认为已包裹。
    const lineStart = api.lastIndexOf('\n', j) + 1
    const lineText = api.slice(lineStart, j)
    if (!lineText.includes('Promise.all(')) {
      unmapped.push(`L${api.slice(0, j).split('\n').length} ${fn}`)
    }
    i = j + 1
  }
}
check('async 映射函数（lineView/comboView）的 .map 均已 Promise.all',
  unmapped.length === 0, unmapped.length ? unmapped.join(', ') : '')

// schema 提前读取：下面的布尔列检查要从 PG schema 自动取名单，不能靠人记。
const schema = read('server/schema.postgres.sql')
const schemaCode = stripComments(schema)

// 从 PG schema 解析全部 BOOLEAN 列（含 BOOL 别名），去重。schema 加新布尔列时检查自动覆盖。
const boolCols = [...new Set(
  [...schemaCode.matchAll(/^\s*[a-z_][a-z0-9_]*\s+\b(?:BOOLEAN|BOOL)\b/gim)]
    .map(m => m[0].trim().split(/\s+/)[0])
)].sort()
const boolNames = boolCols.join('|')
check('PG schema 可解析出 BOOLEAN 列', boolCols.length > 0, '共 ' + boolCols.length + ' 列: ' + boolCols.join(', '))

// PG 强类型：SQLite 里布尔列写 1 会被宽松接受，PG 的 BOOLEAN 列拒绝整数。
// 所有 INSERT 的布尔列字面量必须是 true/false。
const boolInteger = [...api.matchAll(/INSERT INTO[^\n]*?VALUES\s*\([^)]*?,1,[^)]*?\)/g)]
  .filter(m => boolCols.length > 0 && new RegExp(`\\b(${boolNames})\\b`).test(m[0]))
check('INSERT 布尔列未硬编码整数 1', boolInteger.length === 0,
  boolInteger.length ? boolInteger.map(m => m[0].slice(0, 60)).join(' | ') : '')

// PG 强类型：COALESCE 各分支类型必须一致。SQLite 版 auto_generated 是 INTEGER，
// 云端是 BOOLEAN；照搬 COALESCE(bool, 0) 会触发 SQLSTATE 42804（新建盘点单后
// bootstrap 500、进不去系统）。名单来自 schema，凡布尔列都不许与整数 0/1 做 COALESCE 或比较。
const boolAsInt = boolCols.length
  ? [...api.matchAll(new RegExp(
      `COALESCE\\s*\\(\\s*(?:\\w+\\.)?\\s*(${boolNames})\\s*,\\s*[01]\\s*\\)` +
      `|\\b(${boolNames})\\s*(?:=|<>|!=)\\s*[01]\\b`, 'g'))]
  : ['<schema 未解析出布尔列，检查失效>']
check('布尔列未与整数 0/1 做 COALESCE/比较', boolAsInt.length === 0,
  boolAsInt.length ? boolAsInt.map(m => String(m)).join(' | ') : '')

// 无 id 表不能补 RETURNING id：meta(key) / sku_parents / stock_balance / stock_monitor。
// clock.js 每次 bootstrap 都往 meta 写 last_seen_at，这个 bug 会让登录后 bootstrap 500。
check('prepareExec 对无 id 表跳过 RETURNING id',
  /TABLES_WITHOUT_ID/.test(db) &&
  /meta/.test(db) && /sku_parents/.test(db) && /stock_balance/.test(db) && /stock_monitor/.test(db) &&
  /isInsert && !hasReturning && !noId/.test(db))
// clock.js 的 get/run 是 async：必须 await 才能让 catch 接住 rejected Promise。
const clock = read('server/clock.js')
check('checkClock 对 async get/run 使用 await（否则 unhandled rejection 干掉进程）',
  /await get\(/.test(clock) && /await run\(/.test(clock))

// 4. SQL 方言：schema 无 SQLite 残留
check('PG schema 无 SQLite 语法', !/AUTOINCREMENT|INTEGER PRIMARY KEY|PRAGMA/.test(schemaCode))
// 表清单不再手抄一份「必须有这 N 张」：手抄的清单和 DDL 各写一遍，加表时只会改 DDL，
// 清单永远跟不上，于是新表既不在名单里也不会报错（原先写「17 张表」，drivers 加进来后
// 这条仍在通过 —— 因为它只检查名单里那 17 个名字存在，从不检查"还有没有别的表"）。
// 现在改成正向 + 反向两头夹：
//   ① 名单里的关键表必须真的建出来（防止改表名/漏建）
//   ② DDL 里若出现名单外的表，必须显式列进 EXTRA_TABLES —— 加表就得来登记一次，
//      不登记这条会失败并点名，逼人确认「这张表是故意的」。
//      v1.0.27 新增 drivers 就是靠这个机制登记的。
const PG_TABLES = ['meta', 'categories', 'partners', 'drivers', 'skus', 'sku_parents', 'sku_photos', 'sku_change_log', 'locations', 'users', 'periods',
  'period_opening', 'period_anchors', 'documents', 'doc_lines', 'stock_ledger', 'stock_balance',
  'stock_monitor', 'product_combo', 'audit_log',
  'asset_categories', 'asset_items', 'asset_item_photos', 'assets', 'asset_docs', 'asset_doc_lines', 'asset_ledger', 'asset_changes', 'asset_photos', 'asset_seq',
  'asset_stocktakes', 'asset_stocktake_lines', 'asset_inspection_reviews',
  'sessions', 'portal_items']
const missingPg = PG_TABLES.filter(t => !new RegExp('CREATE TABLE IF NOT EXISTS ' + t + '\\b').test(schema))
check('PG schema 建出全部关键表（名单见 PG_TABLES）', missingPg.length === 0,
  `缺失：${missingPg.join(',')}`)
{
  // 从 DDL 里反解实际建了哪些表，用来看有没有名单外的漏网之鱼
  const declaredInDdl = [...schema.replace(/--[^\n]*/g, '')
    .matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?["']?([A-Za-z_][A-Za-z0-9_]*)["']?/gi)]
    .map(m => m[1].toLowerCase())
  const unknown = [...new Set(declaredInDdl)].filter(t => !PG_TABLES.includes(t))
  check('PG schema 没有未登记的建表（新表要加进 PG_TABLES）', unknown.length === 0,
    `未登记：${unknown.join(',')}`)
}

// 5. 第三批：SQLite 老方案整体退场，仅保留 PostgreSQL；迁移=备份/恢复或新环境建库
check('旧 SQLite→PG 脚本、旧 SQLite DDL 与 npm migrate 入口已彻底删除',
  !fs.existsSync(path.join(ROOT, 'deploy/migrate-sqlite-to-pg.mjs')) &&
  !fs.existsSync(path.join(ROOT, 'server/schema.sqlite.sql')) &&
  JSON.parse(read('package.json')).scripts.migrate === undefined)

// 6. 会话一致性：云端后端与前端必须说同一种 401 语言
const appApi = read('src/api/index.js')
const appStore = read('src/stores/useApp.js')
const appVue = read('src/App.vue')
const appCss = read('src/styles.css') + read('src/tokens.css')
// 手机端是独立页面与独立样式表：备案 / 登录页文案的断言必须两端各查一遍，否则只改桌面会漏。
const mobileVue = read('src/mobile/MobileApp.vue')
const mobileCss = read('src/mobile.css')
check('auth() 区分两种会话错误码',
  /SESSION_MISSING/.test(api) && /SESSION_EXPIRED/.test(api) &&
  /tokenFrom \(headers\)/.test(api))
check('session-status 探针在 auth() 之前拦截且不续期',
  /if \(path === '\/api\/auth\/session-status' && method === 'GET'\) return sessionStatus\(req\.headers\)/.test(api) &&
  api.indexOf("'/api/auth/session-status'") < api.indexOf('await auth(req.headers)'),
  '探针若走 auth() 会把 30 分钟锁悄悄拆掉')
check('前端识别错误码且有锁屏续登',
  /data\?\.code/.test(appApi) && /sessionStatus/.test(appApi) &&
  /sessionLock/.test(appStore) && /async sessionLogin/.test(appStore) &&
  /async checkSession/.test(appStore))
check('前端每 15 秒探测会话', /15000/.test(appVue))
// v1.0.5 起换成「自然有机」配色（需求方 2026-12-01 选定）：
// 米白底 + 浅米侧边栏 + 橄榄绿主操作；旧锤子风格的 #f4f2ed/#9c6b3f 不应再出现。
check('前端为自然有机配色（米白底 + 浅米侧栏 + 橄榄绿主操作）',
  /--bg: #faf6f1/.test(appCss) && /--brand: #f3ece1/.test(appCss) &&
  /--accent: #5e7a45/.test(appCss) && !/#f4f2ed|#9c6b3f|#2b2a27/.test(appCss) &&
  fs.existsSync(path.join(ROOT, 'src/components/NavIcon.vue')))

// 层级契约：下拉面板必须高于抽屉/弹窗（否则在抽屉里点不开），又低于锁屏。
// 2026-12-12 曾把下拉设为 100、抽屉设为 202，导致单据录入页选不了单据类型与主库位。
const zOf = k => {
  const m = read('src/tokens.css').match(new RegExp('--z-' + k + ':\\s*(\\d+)'))
  return m ? Number(m[1]) : 0
}
check('层级：下拉面板高于弹窗、低于锁屏',
  zOf('dropdown') > zOf('modal-mask') + 20 && zOf('dropdown') < zOf('lock'))
check('前端 logo 资源已就位（多尺寸图标同源）',
  fs.statSync(path.join(ROOT, 'src/assets/logo.png')).size > 0)

// 盘点工作台三个新功能的契约（前端按钮/勾选框 + 后端字段必须对齐）
const stockVue = read('src/views/Stocktakes.vue')
const storeJs = read('src/stores/useApp.js')
check('盘点：建单弹窗有默认勾选的跳过0库存选项',
  /skipZero\s*=\s*ref\(true\)/.test(stockVue) &&
  /checkbox:\s*cb/.test(stockVue) && /skip_zero:\s*skipZero\.value/.test(stockVue) &&
  /确定（开始盘点）/.test(stockVue) && /单按钮|singleButton/.test(stockVue))
check('盘点：草稿有添加商品按钮且后端支持 add_skus',
  /btn-add-sku/.test(stockVue) && /add_skus/.test(stockVue) &&
  /add_skus/.test(api) && /该商品已在本盘点单上，不能重复添加/.test(api))
check('盘点：添加商品用 ComboSelect 联想输入（非原生 select）',
  /import ComboSelect/.test(stockVue) &&
  /<ComboSelect v-model="addSkuId"/.test(stockVue) &&
  /keywords:.*s\.code.*s\.name/.test(stockVue))
check('盘点：未录实盘数时对话框只有返回检查按钮',
  /singleButton:\s*true/.test(stockVue) && /返回检查/.test(stockVue) &&
  /singleButton:\s*!!opts\.singleButton/.test(storeJs) &&
  /v-if="!state\.dialog\.singleButton"/.test(read('src/App.vue')))

// 7. 工作台「备份管理」：备份到本地 / 备份到服务器，观察者灰化
const dash = read('src/views/Dashboard.vue')
const bak = read('server/backup.js')
const dashCode7 = stripComments(dash)
// 备份入口收敛到「日志与备份」页（工作台不再重复两个按钮，避免两处视觉权重不一致）
const logsSrc7 = read('src/views/Logs.vue')
check('备份入口：只在「日志与备份」页提供备份到本地 / 服务器',
  !/备份到本地|备份到服务器/.test(dashCode7) &&
  /备份到本地/.test(logsSrc7) && /备份到服务器/.test(logsSrc7) &&
  !/数据库导出/.test(dashCode7 + logsSrc7))
check('备份入口：观察者不可用（按钮按管理员身份禁用）',
  (logsSrc7.match(/:disabled="!isAdmin/g) || []).length >= 2)
check('双格式导出已彻底删除（无 zip 打包、无 SQLite 反导脚本、无 /api/db/export）',
  !/exportDualFormat|cleanupStaleZips|zipSync|fflate/.test(bak) &&
  !/export-pg-to-sqlite/.test(bak) &&
  !fs.existsSync(path.join(ROOT, 'deploy/export-pg-to-sqlite.mjs')) &&
  !/db\/export/.test(api))
check('备份：三种类型标记齐全（登录自动备份 / 用户手动备份 / 恢复前留底备份）',
  /'first-login': '登录自动备份'/.test(bak) &&
  /manual: '用户手动备份'/.test(bak) &&
  /'pre-restore': '恢复前留底备份'/.test(bak) &&
  /kind_label/.test(bak) && /kindClass|kind_label/.test(read('src/views/Logs.vue')))
check('备份：服务器端 45 天留存，且永远保留最新一份',
  /RETENTION_DAYS = Math\.max\(1, Number\(process\.env\.BACKUP_RETENTION_DAYS\) \|\| 45\)/.test(bak) &&
  /export function cleanupExpiredBackups/.test(bak) &&
  /if \(newest && d\.f === newest\.f\) continue/.test(bak) &&
  /createBackup[\s\S]{0,1800}cleanupExpiredBackups\(\)/.test(bak))
check('备份：绝不覆盖同名文件（撞名自动加序号）',
  /fs\.openSync\(dest, 'wx', 0o600\)/.test(bak) && /base}-\$\{i\}\.dump/.test(bak))
check('备份：备份到本地不落服务器盘（pg_dump stdout 流式临时文件）',
  /export async function dumpToTempFile/.test(bak) && /'\/api\/backup\/local'/.test(api) &&
  /__streamFile: dump\.path/.test(api) && /createReadStream\(out\.__streamFile\)/.test(read('server/index.js')))
check('备份：登录自动备份一天一次且跨设备共享，第二次登录只回读当天那份',
  /created: false/.test(api) && /todaysFirstLoginBackup/.test(api) &&
  /local_backup_allowed/.test(api))

// 备份列表字段契约：Logs.vue 读 mtime / valid / schema_version / error。
// 云端 listBackups 曾只返回 created / sha256，导致 29 份备份全显示「无效」、
// 生成时刻为 —，恢复按钮永久禁用。这里钉死字段并用 pg_restore -l 真校验。
const logsVue = read('src/views/Logs.vue')
const listFn = bak.slice(bak.indexOf('export async function listBackups'), bak.indexOf('export function safeBackupPath'))
check('备份列表：云端 listBackups 返回前端所需全部字段',
  ['mtime', 'valid', 'schema_version', 'error', 'sha256'].every(k => new RegExp('\\b' + k + '\\b').test(listFn)),
  '缺字段会让 Logs.vue 把有效备份显示成「无效」')
check('备份列表：用 pg_restore -l 真校验而非只看文件名',
  /inspectBackup\(p\)/.test(listFn) && /pg_restore.*-l|inspectBackup/.test(bak) &&
  /valid: true/.test(listFn) && /valid: false/.test(listFn))
check('备份列表：前端读的字段与后端返回一致',
  // v1.0.26：校验列从「PG·N 条目数」换成「全量校验结论」，前端读 b.verify.*
  /b\.mtime/.test(logsVue) && /b\.valid/.test(logsVue) &&
  /b\.verify\.ok/.test(logsVue) && /b\.verify\.tables/.test(logsVue) &&
  /readSidecar\(p\)/.test(bak) && /verify\b/.test(listFn))
// 排序必须先形成对象数组再按时间倒序；写成 b.name.localeCompare(a) 会在排序时抛
// undefined.localeCompare（点「备份到服务器」后刷新列表 500）。
check('备份列表：按生成时间倒序，未在字符串上误用 .name',
  /return rows\s*\.map\(r => \(\{ \.\.\.r, mtime_text: r\.mtime \? businessDateTime\(r\.mtime\) : '—' \}\)\)\s*\.sort\(\(a, b\) => String\(b\.mtime\)\.localeCompare\(String\(a\.mtime\)\) \|\| b\.name\.localeCompare\(a\.name\)\)/.test(listFn))

// 每天首次登录自动备份：认领状态必须落 meta 表（跨重启/跨机器共享），
// 不能放进程内存——否则服务每次重启都会多备份一次；日期按北京时间，不用 UTC。
// 用 stripComments 去掉注释再查反证：注释里提到旧变量名不该算「仍在用进程内存」。
const apiCodeOnly = stripComments(api)
check('首登备份：认领日期落 meta 表而非进程内存',
  /last_auto_backup_date/.test(apiCodeOnly) &&
  /ON CONFLICT\(key\) DO UPDATE SET value = excluded\.value/.test(apiCodeOnly) &&
  /WHERE meta\.value < excluded\.value/.test(apiCodeOnly) &&
  !/let lastBackupDate/.test(apiCodeOnly),
  '进程内 lastBackupDate 会在重启后丢失 → 同一天重复备份')
check('首登备份：日期按北京时间 UTC+8 计算',
  /backupDay\s*\(\)/.test(api) && /Date\.now\(\) \+ 8 \* 3600 \* 1000/.test(api) &&
  !/toISOString\(\)\.slice\(0, 10\)/.test(api))

// 恢复链路：api.js 把 safeBackupPath() 的绝对路径传给 restoreDatabase，
// 后者若直接把绝对路径再交给只认文件名的 safeBackupPath，会报「备份文件不存在或路径非法」。
const restoreFn = bak.slice(bak.indexOf('export async function restoreDatabase'))
check('恢复备份：restoreDatabase 接受绝对路径（取 basename 后再校验）',
  /path\.basename\(String\(file/.test(restoreFn) &&
  /safeBackupPath\(name\)/.test(restoreFn) &&
  !/safeBackupPath\(file\)/.test(restoreFn))
check('恢复备份：云端 restoreDatabase 返回 info（api.js 读 schema_version）',
  /info:\s*\{\s*schema_version/.test(restoreFn))
// api.js 的 backupRestore 按 U 盘版契约读 r.info.schema_version 与 r.safety.name。
// 云端曾只返回 safety_backup 字符串，恢复已成功但写审计时崩 reading 'name'。
check('恢复备份：返回值同时含 info 与 safety 对象（api.js 两个都读）',
  /return \{\s*ok: true,\s*safety,\s*safety_backup: safety\.name/.test(restoreFn) &&
  /info:\s*\{\s*schema_version/.test(restoreFn) &&
  /r\.safety\.name/.test(api) && /r\.info\.schema_version/.test(api))
// 恢复后内存里的旧 token 仍按旧库发放（口令/角色/封禁已回到备份时点），必须一并作废，
// 而且必须排在兼容迁移之前：迁移抛错时库已经换了，旧 token 不能继续有效。
const restoreAction = api.slice(api.indexOf('async function backupRestore'), api.indexOf('// ============================================================\n// 备份到本地'))
check('恢复备份：成功后立即清空全部会话（先清会话、再做兼容迁移），且在写审计之前清',
  /await restoreDatabase\(file, \{ preverified: true[\s\S]{0,600}clearAllSessions\(\)[\s\S]{0,400}await migrateCompat\(\)[\s\S]{0,400}rollbackAfterRestoreFailure\(r, e\)[\s\S]{0,200}clearAllSessions\(\)[\s\S]{0,400}await audit\(/.test(restoreAction) &&
  /sessions_cleared/.test(restoreAction))
const storeRestore = appStore.slice(appStore.indexOf('async backupRestore (name)'), appStore.indexOf('async backupRestore (name)') + 600)
check('恢复备份：前端收尾回登录页，不再用失效 token 刷新（否则 401 弹锁屏盖住成功提示）',
  /finishPinChange\(/.test(storeRestore) && !/actions\.refresh\(\)/.test(storeRestore))

// 10. 评审 CODE_REVIEW_20261205 整改：单据状态机并发 / 转换单盘点冻结
// P1-2：「读状态 → 判断 → 施加或冲回流水」的入口，两个请求同时读到 draft 都会通过判断，
// 同一张单的流水被施加/冲回两次。必须先在事务内 FOR UPDATE 锁单据头，再读状态做判断。
const smFnBody = (src, name) => {
  const i = src.indexOf(`async function ${name} (`)
  if (i < 0) return ''
  const j = src.indexOf('\nasync function ', i + 20)
  return src.slice(i, j < 0 ? undefined : j)
}
const lockFn = smFnBody(api, 'lockDocument')
check('并发：lockDocument 在事务内用 FOR UPDATE 锁单据头，查不到报 404',
  /FROM documents WHERE id = \? FOR UPDATE'/.test(lockFn) && /单据不存在', 404/.test(lockFn))
const STATE_FNS = ['updateDraft', 'confirmDocument', 'suspendDocument', 'transferDocument', 'removeDraft']
const stateReport = STATE_FNS.map(name => {
  const b = smFnBody(api, name)
  if (!b) return name + ':函数缺失'
  const txAt = b.indexOf('withTx(')
  const lockAt = b.indexOf('await lockDocument(id)')
  const ok = txAt >= 0 && lockAt > txAt && b.indexOf('withTx(', txAt + 1) < 0 &&
    !/get\('SELECT \* FROM documents WHERE id = \?'/.test(b)
  return ok ? '' : name + '(事务外或未加锁)'
}).filter(Boolean)
check('并发：编辑/确认/悬置/转期/作废 5 个入口都在事务内先锁单据头再判状态', stateReport.length === 0, stateReport.join(' '))
check('并发：lockDocument 恰好 5 处调用（PDD 导入死分支已删）；FOR UPDATE 覆盖单据头/SKU/账号行锁',
  (api.match(/await lockDocument\(/g) || []).length === 5 &&
  /FROM documents WHERE id = \? FOR UPDATE'/.test(lockFn) &&
  /FROM skus WHERE id = \? FOR UPDATE'/.test(smFnBody(api, 'lockSkuRowsForWrite')) &&
  /FROM skus WHERE id = \? FOR UPDATE'/.test(smFnBody(api, 'updateSku')) &&
  /FROM skus ORDER BY id FOR UPDATE'/.test(smFnBody(api, 'createDocumentTx')))
// 转换单（ZHD）据级 loc_id 恒为 null，库位逐行存在 line_loc_id；两处盘点冻结检查都要带上它。
check('盘点冻结：建盘点单的「未处理单据」检查覆盖转换单行库位',
  /dl\.loc_id = \? OR dl\.to_loc_id = \? OR dl\.line_loc_id = \?/.test(api) &&
  /p\.id, locId, locId, locId, locId\)/.test(api))
const confirmBody = smFnBody(api, 'confirmDocument')
check('盘点冻结：确认单据的冻结检查覆盖转换单行库位',
  /lines\.map\(l => l\.to_loc_id\), \.\.\.lines\.map\(l => l\.line_loc_id\)\]/.test(confirmBody))

// 9. 第一批整改（代码评审 v1.0.1）：事务 ALS 路由 / 恢复原子 / 备注守卫 / 布尔字面量
// P0：16 处 withTx 回调都不接收 tx，必须靠 AsyncLocalStorage 把连接注入模块级 all/get/run。
check('事务：db.js 用 AsyncLocalStorage 注入事务连接',
  /import\s*\{\s*AsyncLocalStorage\s*\}/.test(db) &&
  /txCtx\.getStore\(\)/.test(db) &&
  /txCtx\.run\(client/.test(db))
check('事务：all/get/run 都走事务路由（不经裸 pool.query）',
  /async function all[\s\S]{0,120}execOnTxOrPool/.test(db) &&
  /async function get[\s\S]{0,120}execOnTxOrPool/.test(db) &&
  /async function run[\s\S]{0,120}execOnTxOrPool/.test(db) &&
  !/export async function (all|get|run)[\s\S]{0,120}pool\.query/.test(db))
// P1：pg_restore --clean 逐表 DROP，失败会留下半空库，必须单事务。
check('恢复原子：pg_restore 带 --single-transaction',
  /'--single-transaction'/.test(restoreFn) && /'--clean'/.test(restoreFn))
// P1：saveCounted/addSku 不发 note，缺守卫会把备注清空。
check('备注：updateDraft PDD 分支有 note 未定义守卫',
  /body\.note\s*!==\s*undefined/.test(api) &&
  /String\(body\.note\)\s*!==\s*\(d\.note\s*\?\?\s*''\)/.test(api))
// v1.0.13：草稿编辑必须能改「链接单据」。以前 updateDraft 的 UPDATE 漏了 link_doc_id，
// 建单能填、编辑补的链接却悄悄丢失（前端提示成功但详情里没有），两条分支都要写。
const updateDraftFn = api.slice(api.indexOf('async function updateDraft'), api.indexOf('async function confirmDocument'))
check('单据链接：草稿编辑普通分支写入 link_doc_id（前端 buildPayload 已带此字段）',
  /UPDATE documents SET note = \?, partner_id = \?, to_loc_id = \?, link_doc_id = \?/.test(updateDraftFn) &&
  /body\.link_doc_id !== undefined/.test(updateDraftFn) &&
  /单据不能链接自己/.test(updateDraftFn))
check('单据链接：PDD 盘点单编辑分支也支持补链接，且按「带了才更新」守卫',
  /body\.link_doc_id !== undefined && Number\(body\.link_doc_id \|\| 0\) !== Number\(d\.link_doc_id \|\| 0\)/.test(updateDraftFn) &&
  /UPDATE documents SET link_doc_id = \?/.test(updateDraftFn))
check('单据链接：buildPayload 把 link_doc_id 发给后端',
  /link_doc_id: form\.link_doc_id \? Number\(form\.link_doc_id\) : null/.test(read('src/views/Documents.vue')))
// v1.0.13：从详情抽屉点「编辑草稿」后，state.docDetail 残留导致再点同号 watch 不触发（无反应）。
// 按函数切片匹配，不用固定字符窗口：openEdit 里加注释/快照就会把旧窗口撑爆（v1.0.16 踩过）。
const documentsVue = read('src/views/Documents.vue')
check('单据筛选：供应商/客户与商品名称下拉框含「全部」重置项',
  /label: '全部供应商 \/ 客户'/.test(documentsVue) && /label: '全部商品'/.test(documentsVue))
const openEditFn = documentsVue.slice(documentsVue.indexOf('function openEdit'), documentsVue.indexOf('function closeDrawer'))
check('单据详情：进入编辑时清理 state.docDetail，避免同号点击无反应',
  /actions\.closeDocDetail\(\)/.test(openEditFn))
// P2：ensureSeed 空库初始化，pin_is_default 是 BOOLEAN，字面量 1/0 会被 PG 拒绝。
// v1.0.75：取消「待改密」，两个种子账号都置 FALSE（创建即正常，登录不再强制改密）。
check('初始化：ensureSeed 布尔列用 TRUE/FALSE 字面量',
  (db.match(/pin_is_default\)\s*VALUES\s*\(\$1,\$2,\$3,\$4,FALSE\)/g) || []).length >= 2 &&
  !/pin_is_default\)\s*VALUES\s*\([^)]*,[01]\)/.test(db))

// 10. 第二批整改（代码评审）：观察者权限 / 添加商品保护 / 备份列表瘦身
// 备份生成/下载/导出会取走完整快照（含 users 表 PIN 哈希），必须在 requireAdmin 之后；
// 只有 list / ledger 允许观察者读。
const handleStart = api.indexOf('export async function handleApi')
const adminGate = api.indexOf('await requireAdmin(user)', handleStart)
check('权限：备份生成/下载/本地下载/JSON 导出在 requireAdmin 之后',
  ['/api/backup/create', '/api/backup/download', '/api/backup/local', '/api/backup/export']
    .every(p => api.indexOf(`path === '${p}'`, handleStart) > adminGate))
check('权限：备份列表仍对观察者开放',
  api.indexOf("'/api/backup/list'", handleStart) < adminGate)
check('权限：前端三项备份按钮有 isAdmin 灰化',
  (logsVue.match(/:disabled="!isAdmin"/g) || []).length >= 3)
// 备份导出/下载/本地转储都有 pg_dump/快照/审计副作用，统一改为 POST，由 Cookie CSRF 校验覆盖；
// GET 兜底只允许纯只读的管理员接口（商品更改记录）。
const observerZoneSrc = api.slice(handleStart, adminGate)
check('路由：备份副作用接口仅接受 POST，GET 不再触发导出或转储',
  !/adminGetRoutes/.test(observerZoneSrc) &&
  /if \(path === '\/api\/backup\/export' && method === 'POST'\)/.test(api) &&
  /if \(path === '\/api\/backup\/download' && method === 'POST'\)/.test(api) &&
  /if \(path === '\/api\/backup\/local' && method === 'POST'\)/.test(api) &&
  !/path === '\/api\/backup\/(export|download|local)' && method === 'GET'/.test(api) &&
  /timedFetch\(BASE \+ '\/backup\/export', \{\s*\n\s*method: 'POST'/.test(read('src/api/index.js')) &&
  /timedFetch\(BASE \+ '\/backup\/local', \{\s*\n\s*method: 'POST'/.test(read('src/api/index.js')) &&
  /BACKUP_TIMEOUT_MS \}\)[\s\S]{0,80}/.test(read('src/api/index.js')))

// 10.5 库存查询「净额口径」：作废/悬置整单不计，编辑单只留最后一次实质性动作
const stockQueryVue = read('src/views/StockQuery.vue')
check('流水净额：作废/悬置整单不计，按 单×商品×库位×池 取净额',
  /const NOISE_DOC_STATUS = new Set\(\['voided', 'suspended'\]\)/.test(api) &&
  /function netLedgerGroups/.test(api) && /if \(!g\.net\) continue/.test(api) &&
  /const SUBSTANTIVE_ACTION_REASONS = new Set\(\['doc_create', 'draft_edit_apply', 'transfer_reapply'\]\)/.test(api))
check('流水净额：按单据完整历史归并（编辑发生在窗口外也算得对）',
  /async function queryLedgerNet/.test(api) &&
  /l\.document_id IN \(\$\{ph\}\)/.test(api))
check('四段等式：净额/机械两套口径同源，返回 basis 区分',
  /basis: 'net'/.test(api) && /basis: 'raw'/.test(api) &&
  /q\.get\('exclude_noise'\) === '1'/.test(api))
// v1.0.6 修正：这两个坑都曾让四段全变 0，且因为 0=0 还显示「等式成立」
check('四段等式：净额按毫秒比较时间（TIMESTAMPTZ 是 Date，字符串比会静默归零）',
  /const atMs = v =>/.test(api) && /function summarizeNetGroups/.test(api) &&
  /summarizeNetGroups\(groups, from, to\)/.test(api) &&
  !/String\(g\.at\)/.test(api))
check('四段等式：净额汇总读组上的 delta_i（净额沿用流水行字段名，不是 net）',
  /Number\(g\.delta_i \?\? g\.net\)/.test(api))
// v1.0.35：同一个坑的第二个作案现场 —— 净额流水列表的排序曾写成
// String(a.at) < String(b.at)，TIMESTAMPTZ 是 Date，String(Date) 得到
// "Tue Dec 01 2026…"，等于**按星期几英文首字母排序**（Wed>Tue>Sun>Mon），
// 需求方 2026-12-09 报的「流水明细乱序」就是它。排序必须走 atMs()。
// 断言只看真正的代码行（注释里为讲清原因会引用这个错误写法，不能算违规）。
const apiCodeLines = api.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
check('流水排序：按毫秒比较时间，禁止在代码里用 String(...at) 比字符串',
  /atMs\(b\.at\) - atMs\(a\.at\)/.test(api) &&
  !/String\(a\.at\)/.test(apiCodeLines) &&
  !/String\(b\.at\)/.test(apiCodeLines))
check('流水排序：SQL 侧按 at 倒序而非 id（补录/恢复备份时 id 与 at 会脱节）',
  /FROM stock_ledger[\s\S]{0,200}ORDER BY at DESC, id DESC LIMIT 120/.test(api) &&
  /ORDER BY l\.at DESC, l\.id DESC LIMIT 5000/.test(api))
check('前端：默认勾选「不考虑作废和编辑产生的流水」并把口径传给两个接口',
  /excludeNoise: true/.test(stockQueryVue) &&
  /excludeNoise: filters\.excludeNoise/.test(stockQueryVue) &&
  (stockQueryVue.match(/exclude_noise: ctx\.excludeNoise \? 1 : 0/g) || []).length >= 2 &&
  /不考虑作废和编辑产生的流水/.test(stockQueryVue))
check('前端：净额口径下不再二次折叠（否则入库单 PO/OH 会丢一行）',
  /filters\.excludeNoise\s*\n\s*\?\s*ledgerAllRows\.value/.test(stockQueryVue))
check('库存查询：写操作后与切回页面时自动重查最新库存（dataVersion）',
  /dataVersion: 0/.test(appStore) && /state\.dataVersion\+\+/.test(appStore) &&
  /watch\(\(\) => state\.dataVersion/.test(stockQueryVue) && /state\.route === 'query'/.test(stockQueryVue) &&
  /onActivated\(/.test(stockQueryVue) && /if \(state\.user\) load\(\)/.test(stockQueryVue))

// 11. 账号管理（v1.0.75 重做）：UID 首列只读、每行仅「编辑」、新增/编辑对话框；
//     取消「待改密」，新增账号可指定权限组/组别，初始密码与观察者重置密码都必须手动指定。
const accountsVue = read('src/views/Accounts.vue')
check('账号：导航用 accounts 替换 exchange，旧页面已删除',
  /key: 'accounts'/.test(appVue) && !/key: 'exchange'/.test(appVue) &&
  !fs.existsSync(path.join(ROOT, 'src/views/DataExchange.vue')))
check('账号：读取按角色行级限制（观察者仅本人）；新增/编辑/重置路由都在管理员门禁之后',
  api.indexOf('if (path === \'/api/users\' && method === \'GET\') return listUsers(user)') > 0 &&
  /user\?\.role === 'admin'/.test(api.slice(api.indexOf('async function listUsers'), api.indexOf('async function createUser'))) &&
  /WHERE id = \?`, user\.id/.test(api.slice(api.indexOf('async function listUsers'), api.indexOf('async function createUser'))) &&
  /if \(row\.role !== 'admin'\) return \{ first_login_backup: null, local_backup_allowed: false \}/.test(api) &&
  api.includes('if (path === \'/api/users\' && method === \'POST\') return createUser(body, user)') &&
  api.includes('return updateUser(Number(m[1]), body, user)') &&
  api.includes('return resetUserPin(Number(m[1]), body, user)') &&
  /async function createUser[\s\S]{0,120}?await requireAdmin\(user\)/.test(api) &&
  /async function updateUser[\s\S]{0,120}?await requireAdmin\(user\)/.test(api))
check('账号：管理员初始/重置密码首次登录强制改密——按 pin_is_default 或弱口令强制；迁移不再清空标记，历史弱默认口令补标并清旧会话',
  /const must = flagged \|\| !isPinStrong\(pin, fresh\.username\)/.test(api) &&
  /UPDATE users SET pin_is_default = TRUE WHERE id = \?/.test(api) &&
  !/UPDATE users SET pin_is_default = FALSE WHERE pin_is_default = TRUE/.test(db) &&
  !/UPDATE sessions SET must_change_pin = FALSE WHERE must_change_pin = TRUE/.test(db) &&
  /async function flagLegacyWeakPins/.test(db) && /LEGACY_WEAK_INITIAL_PINS = \['000000'\]/.test(db) &&
  /DELETE FROM sessions WHERE user_id = \?/.test(db) &&
  !/generateTempPin/.test(stripComments(api)))
check('账号：新增账号必须手动指定初始密码（6–64 位临时口令），可指定权限组与组别，写入后标记首次登录强制改密',
  /async function createUser \(body, user\)/.test(api) &&
  /if \(!pin\) throw new ApiError\('请手动输入初始密码/.test(api) &&
  /assertInitialPin\(pin\)/.test(api) &&
  /role !== 'admin' && role !== 'viewer'/.test(api) &&
  /pin_is_default, banned\) VALUES \(\?, \?, \?, \?, \?, TRUE, FALSE\)/.test(api) &&
  /const role = src\.role === undefined \|\| src\.role === null \|\| src\.role === '' \? 'viewer'/.test(api))
check('账号：观察者重置密码也必须手动指定，不再生成随机临时口令',
  /async function resetUserPin \(id, body, user\)/.test(api) &&
  /if \(!next\) throw new ApiError\('请手动指定观察者的新密码/.test(api) &&
  !/temp_pin/.test(api) &&
  /DELETE FROM sessions WHERE user_id = \?/.test(api))
check('账号：账号页用「新增账号」按钮弹对话框，初始密码必须手动输入；旧内嵌表单已删',
  /@click="openCreate">新增账号<\/button>/.test(accountsVue) &&
  /<label>初始密码<\/label>/.test(accountsVue) && /<label>确认初始密码<\/label>/.test(accountsVue) &&
  /dlg\.mode === 'create'/.test(accountsVue) &&
  !/增加账号/.test(accountsVue) && !/v-model="form\.username"/.test(accountsVue) &&
  /v-model="username"/.test(appVue) && !/loginOptions/.test(appVue) &&
  /oldPinForChange/.test(appVue) &&
  /changePinAndRelogin \(newPin, oldPin, confirmPin, opts = \{\}\)/.test(appStore) &&
  /opts\.onError\(msg\)/.test(appStore))
check('账号：停用/禁用字段进 schema，老库启动时自动补列',
  /banned\s+BOOLEAN NOT NULL DEFAULT FALSE/.test(schema) &&
  /canonicalDdl/.test(db) && /REBUILDABLE_TABLES/.test(db))
check('账号：停用/禁用账号登录被拒绝（verify-admin 门禁已下线，公开口令入口只剩登录）',
  /if \(u\.banned\) throw new ApiError\('该账号已被停用或禁用/.test(api) &&
  !/verifyAdmin|verify-admin/.test(stripComments(api)))
check('账号：自助改名与停用/禁用接口在管理员门禁后',
  api.indexOf('return updateSelf(body, user)', handleStart) > adminGate &&
  api.indexOf('setUserBanned(Number(m[1]), body, user)', handleStart) > adminGate)
check('账号：列表返回 uid=id 与 banned；UID 列在第一位，每行只有最右侧「编辑」按钮',
  /uid: Number\(u\.id\),/.test(api) && /banned: u\.banned === true/.test(api) &&
  /<th class="uid-head">UID<\/th>\s*<th>账号<\/th>/.test(accountsVue) &&
  /class="btn small edit-btn"[^>]*@click="openEdit\(u\)">编辑<\/button>/.test(accountsVue) &&
  !/openRename|openPin|resetPin\(u\)|toggleBan\(u\)|changeTier\(u/.test(accountsVue) &&
  !/row-more|row-menu-item/.test(accountsVue))
check('账号：编辑对话框涵盖账号/显示名/组别/密码/停用或禁用；UID 与权限组只读',
  /dlg\.mode === 'create' \? '新增账号' : '编辑账号'/.test(accountsVue) &&
  /<label>账号<\/label>/.test(accountsVue) && /<label>显示名<\/label>/.test(accountsVue) &&
  /<label>组别 <InfoTip place="left" :width="310">\{\{ TIER_HELP \}\}<\/InfoTip><\/label>/.test(accountsVue) &&
  /tier1路由至WMS，tier2路由至静态网页展示页面/.test(accountsVue) &&
  /更改密码（仅限管理员账号）/.test(accountsVue) &&
  /'停用账号' : '禁用账号'/.test(accountsVue) &&
  /UID 不可修改/.test(api) && /权限组不可修改/.test(api) &&
  /系统生成，不可更改/.test(accountsVue) &&
  /权限组创建后不可修改/.test(accountsVue))
check('账号：编辑操作走统一 PUT /api/users/:id，一次事务提交并校验管理员约束',
  /async function updateUser \(id, body, user\)/.test(api) &&
  api.indexOf('return updateUser(Number(m[1]), body, user)', handleStart) > adminGate &&
  /await verifyOperatorPin\(src, user, 'USER_UPDATE_PIN_FAILED'\)/.test(api) &&
  /if \(bannedChanged && finalBanned && isAdminTarget\)/.test(api) &&
  /tierChanged && finalTier === 'tier2' && isAdminTarget/.test(api) &&
  /active - 1 < 2/.test(api) &&
  /UPDATE users SET username = \?, display_name = \?, tier = \?, banned = \?, pin = \?, pin_is_default = \? WHERE id = \?/.test(api) &&
  appApi.includes("updateUser: (id, payload) => request('PUT'"))
check('账号：列表按 UID 升序（后端 ORDER BY id，前端兜底排序）',
  /FROM users\s+ORDER BY id/.test(api) && /Number\(a\.uid\) - Number\(b\.uid\)/.test(accountsVue))
check('账号：创建管理员必须连续两次确认，两次提醒文案完整',
  (accountsVue.match(/await actions\.confirmDialog\(/g) || []).length >= 2 &&
  /真的要创建管理员账户吗？管理员拥有最高权限。/.test(accountsVue) &&
  /如果可以的话，请考虑复用之前的管理员账户。真的要重新创建吗？/.test(accountsVue) &&
  /if \(!first\) return/.test(accountsVue) && /if \(!second\) return/.test(accountsVue))
{
  const wmsCss = read('src/wms-system.css')
  check('账号：弹窗内下拉框悬停/聚焦保留边框，全局确认弹窗盖在账号对话框之上',
    /\.confirm-box select:hover:not\(:disabled\)/.test(wmsCss) &&
    /\.confirm-box select:focus:not\(:disabled\)/.test(wmsCss) &&
    /\.acc-mask \{ z-index: calc\(var\(--z-toast\) - 2\); \}/.test(accountsVue) &&
    /\.acc-dialog \{ width: min\(520px, 94vw\); z-index: calc\(var\(--z-toast\) - 1\); \}/.test(accountsVue))
}
check('账号：旧改名/改密接口在管理员门禁之后（保留兼容）',
  api.indexOf('renameUser(Number(m[1]), body, user)', handleStart) > adminGate &&
  api.indexOf('setUserPin(Number(m[1]), body, user)', handleStart) > adminGate)
check('账号：管理员停用三条硬约束（非自停 + 激活数不少于 2）',
  /不能停用当前登录的管理员账号/.test(api) &&
  /SELECT COUNT\(\*\) AS n FROM users WHERE role = 'admin' AND banned = FALSE/.test(api) &&
  /active - 1 < 2/.test(api))
check('账号：观察者改名不强制下线，管理员改名作废其会话',
  /const forced = target\.role === 'admin'/.test(api) &&
  /if \(forced\) await run\('DELETE FROM sessions WHERE user_id = \?', id\)/.test(api) &&
  /else await run\('UPDATE sessions SET username = \? WHERE user_id = \?', username, id\)/.test(api))
// 2026-12-01 事故回归：改密「提示成功但实际没写进库」→ 新口令登不进去、旧口令还能用。
// 三道防线：写入后查 changes、回读取哈希复核、成功后作废该账号全部会话。
check('改密：写入后校验命中行数 + 回读复核 + 作废旧会话',
  /if \(!w\.changes\)/.test(api) &&
  /verify-after-write failed/.test(api) &&
  /SELECT pin FROM users WHERE id = \?/.test(api) &&
  /relogin_required: true/.test(api))
check('改密：两次新口令由服务端复核，不只靠界面',
  /body\.confirm_pin !== undefined/.test(api) && /两次输入的新口令不一致/.test(api) &&
  /\{ old_pin, new_pin, confirm_pin \}/.test(read('src/api/index.js')) &&
  !/confirm_pin \?\? new_pin/.test(read('src/api/index.js')) &&
  /changePinAndRelogin\(newPin\.value, oldPinForChange\.value, confirmPin\.value/.test(read('src/App.vue')))
check('改密：前端改完回登录页并回填账号名',
  /finishPinChange/.test(appStore) && /finishPinChange\(out\.username/.test(accountsVue) &&
  /getLastUser/.test(read('src/api/index.js')) && /setLastUser/.test(appStore))
check('登录：账号 trim + 大小写兼容，失败写诊断日志',
  /const username = String\(body\.username \?\? ''\)\.trim\(\)/.test(api) &&
  /LOWER\(username\) = LOWER\(\?\)/.test(api) && /\[login failed\]/.test(api))
// v1.0.10 三个 P1 修复的长期回归断言（桩测是一次性的，这里防止日后改回去）
const serverIndex = read('server/index.js')
check('P1-1：登录失败按来源 IP×账号退避，不再全局锁死账号；公开口令入口只剩 /api/login',
  /assertLoginNotThrottled\(ip, username\)/.test(api) &&
  /nextLoginPairState/.test(api) &&
  /recordLoginFailure\(ip, username, 'LOGIN_LOCKED'/.test(api) &&
  /failKey = \(bucket, username\)/.test(api) &&
  /const publicPath = path === '\/api\/login'\s*\n/.test(api) &&
  !/verify-admin|verifyAdmin/.test(stripComments(api)) &&
  !/verify-admin|verifyAdmin/.test(stripComments(serverIndex)) &&
  !/bootstrap[\s\S]{0,400}users: await all\('SELECT id, username/.test(api))
// 2026-12-05 起：三条 64MB raw 上传路由（backup/upload、db/import/file、db/backups/*）连同
// readRawBody / UPLOAD_PATHS 整体下线 —— 界面早已没有载入入口，代码还是 U 盘版残留。
// 原断言「预检鉴权先于读 body」随之改为：不得再出现任何绕过 1MB 上限的 body 读取通道。
// preflightAuth 保留在 api.js：将来若再加大 body 路由，必须先恢复「预检 → 再读 body」的顺序。
check('P1-2：大 body 上传通道已下线，所有请求体都走 readBody 的 1MB 上限',
  !/readRawBody|UPLOAD_PATHS|__file|64 \* 1024 \* 1024/.test(stripComments(serverIndex)) &&
  /size > 1_000_000/.test(serverIndex) &&
  /req\.resume\(\)/.test(serverIndex) &&
  !/body\.__file|backup\/upload|db\/import\/file|db\/backups\//.test(stripComments(api)) &&
  !/importDbFile|BackupImport|backupUpload/.test(stripComments(bak)) &&
  /export async function preflightAuth/.test(api))
check('P1-3：单号锁用事务级 xact lock，走 ALS 且不多占连接',
  /pg_advisory_xact_lock\(\?, \?\)/.test(db) &&
  /await run\('SELECT pg_advisory_xact_lock\(\?, \?\)', 761_100 \+ typeKey, second\)/.test(db) &&
  !/reduce\(\(h, c\) => \(h \* 31/.test(db) &&
  !/client\.query\('SELECT pg_advisory_lock/.test(db) &&
  !/pg_advisory_unlock_all/.test(db.replace(/\/\*[\s\S]*?\*\//g, '')))

// P1-5：口令三个泄漏面。service 模板不含密码，口令只在 /etc/wms/env；
// 启动日志、cron 备份、两个诊断脚本都不能从 systemd 单元或明文变量取口令。
const wmsService = read('deploy/wms.service')
const backupSh = read('deploy/backup.sh')
const readme = read('README.md')
const diag = read('deploy/diag-login.mjs')
const resetPin = read('deploy/reset-pin.mjs')
check('P1-5：启动日志脱敏（DB_PATH 打印前过 redactUrl）',
  /import \{ redactUrl \}/.test(serverIndex) &&
  /redactUrl\(DB_PATH\)/.test(serverIndex) &&
  !/\$\{DB_PATH\}/.test(serverIndex) &&
  /'\*\*\*'/.test(read('server/redact.js')))
check('P1-5：wms.service 不含明文口令，改用 EnvironmentFile=/etc/wms/env',
  !/Environment=DATABASE_URL/.test(wmsService) &&
  /EnvironmentFile=\/etc\/wms\/env/.test(wmsService) &&
  /chmod 600 \/etc\/wms\/env/.test(wmsService))
check('P1-5：backup.sh 从 env 文件读取，不再 systemctl show',
  /ENV_FILE=\/etc\/wms\/env/.test(backupSh) &&
  !/systemctl show/.test(backupSh) &&
  /awk -F=/.test(backupSh))
check('P1-5：诊断/应急脚本从 env 文件读取，不再 systemctl show',
  [diag, resetPin].every(s => {
    const code = stripComments(s) // 注释里提到旧方式不算「仍在用」
    return /\/etc\/wms\/env/.test(code) && !/systemctl show/.test(code) && !/execSync/.test(code)
  }))
check('P1-5：README 写清 env 文件权限、必需变量与启动方式，不要求把口令写进源码',
  /chmod 600 \/etc\/wms\/env/.test(readme) && /EnvironmentFile/.test(readme) &&
  /DATABASE_URL=/.test(readme) && /WMS_BOOTSTRAP_PIN/.test(readme))

// ---------------------------------------------------------------------------
// 2026-12-06 代码评审 P1 整改（五项）。静态断言 + 一个纯函数行为测试，
// 目的是防止日后改回去：这些点都属于「平时看不出、出事就是事故」的类型。
// ---------------------------------------------------------------------------
const bakCode = stripComments(bak)
check('评审P1-1：登录按来源 IP 限速，且 IP 限速先于 IP×账号退避检查',
  /function assertIpNotFlooding \(ip, now = Date\.now\(\)\)/.test(api) &&
  /LOGIN_IP_MAX = 20/.test(api) &&
  /const ip = clientIp\(req\)\s*\n\s*assertIpNotFlooding\(ip\)\s*\n\s*assertLoginNotThrottled\(ip, username\)/.test(api) &&
  /return login\(body, req\)/.test(api),
  '同一来源换账号名轮询仍受每 IP 每分钟 20 次限制')
check('评审P1-1：clientIp 仅在本机回环来源时采信 X-Forwarded-For 第一段',
  /const loopback = sock === '127\.0\.0\.1' \|\| sock === '::1' \|\| sock === '::ffff:127\.0\.0\.1'/.test(api) &&
  /if \(loopback\) \{\s*\n\s*const xff = String\(req\?\.headers\?\.\['x-forwarded-for'\] \|\| ''\)\.split\(','\)\[0\]\.trim\(\)/.test(api) &&
  /socket\?\.remoteAddress/.test(api) &&
  /proxy_set_header X-Forwarded-For \$remote_addr;/.test(read('deploy/nginx.conf')) &&
  !/proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for/.test(read('deploy/nginx.conf')),
  '无条件取 XFF 首段时，客户端伪造一个值就能绕过 20 次/分的限速，或把全员打成 429')
check('评审P1-2：登录失败日志与 IP×账号退避审计均带来源 IP',
  /\[login failed\] user="\$\{username\}" ip=\$\{ip\}/.test(api) &&
  /recordLoginFailure\(ip, username, 'LOGIN_LOCKED', u\?\.id \?\? '', \{ ip \}\)/.test(api) &&
  /backoff_level: next\.level, lock_ms: next\.until - now, \.\.\.detail/.test(api) &&
  /LOGIN_BURST_ALERT/.test(api))
check('评审P1-3：dumpEnv 用 new URL 解析，密码只进 PGPASSWORD，不再拼接 URL 给子进程',
  /new URL\(raw\)/.test(bakCode) &&
  /env\.PGPASSWORD = decodeURIComponent\(u\.password\)/.test(bakCode) &&
  !/postgres(?:ql)?:\\\/\\\/\(\[\^:\]\+\)/.test(bakCode) && // 旧正则不得回归
  !/pg_dump', \['-Fc', url\]/.test(bakCode) && !/'-d', url/.test(bakCode) &&
  /'-h', u\.hostname/.test(bakCode) && /'-U', username, '-d', dbName/.test(bakCode),
  '旧正则在密码含 @ / 省略端口时静默不匹配，密码会留在 ps 可见的命令行里')
check('评审P1-4：口令哈希走异步 pbkdf2，不再阻塞事件循环',
  /promisify\(crypto\.pbkdf2\)/.test(dbCode) && !/pbkdf2Sync/.test(dbCode) &&
  /export async function hashPin/.test(dbCode) && /export async function verifyPin/.test(dbCode))
const unawaitedPin = (api.match(/[^t]\s(hashPin|verifyPin)\(/g) || [])
  .filter(m => !/await\s(hashPin|verifyPin)\($/.test(m))
check('评审P1-4：api.js 所有 hashPin / verifyPin 调用点均已 await', unawaitedPin.length === 0,
  `未 await ${unawaitedPin.length} 处`)
check('评审P1-5：过期会话由定时器主动清扫（不依赖 token 再次被访问）',
  /export async function sweepExpiredSessions/.test(api) &&
  /DELETE FROM sessions WHERE expires_at <= \?/.test(api) &&
  /const sweepTimer = setInterval/.test(api) && /sweepTimer\.unref\?\.\(\)/.test(api))
check('v1.0.51：会话持久化到数据库（只存 token 哈希）+ 记住登录 30 天滑动有效期',
  /CREATE TABLE IF NOT EXISTS sessions/.test(schema) &&
  /token_hash\s+TEXT NOT NULL UNIQUE/.test(schema) && /remember\s+BOOLEAN NOT NULL DEFAULT FALSE/.test(schema) &&
  /canonicalDdl/.test(db) &&
  /createHash\('sha256'\)/.test(api) && /SESSION_REMEMBER_TTL_MS = 30 \* 24 \* 60 \* 60 \* 1000/.test(api) &&
  /body\.remember === true/.test(api) && /remember: session\.remember/.test(api))
check('v1.0.51：登录 Cookie Max-Age 跟随会话 TTL（记住登录 30 天）',
  /const maxAgeSec = Math\.floor\(\(Number\(out\.ttl_ms\) \|\| SESSION_TTL_MS\) \/ 1000\)/.test(serverIndex) &&
  /buildSessionCookie\(req, out\.token, out\.remember \? maxAgeSec : null\)/.test(serverIndex))
check('v1.0.51：手机端 / 桌面端登录页都有「记住登录（30 天免登录）」勾选并透传后端',
  /记住登录（30 天免登录）/.test(mobileVue) && /v-model="rememberLogin"/.test(mobileVue) &&
  /actions\.login\(username\.value, pin\.value, \{ remember: rememberLogin\.value \}\)/.test(mobileVue) &&
  /记住登录（30 天免登录）/.test(appVue) &&
  /login: \(username, pin, remember = false\) => request\('POST', '\/login', \{ username, pin, remember: !!remember \}\)/.test(appApi))
// 行为级验证（真实加载 api.js + 假 pg）：限速第 21 次真被挡、过期会话真被清、异步哈希可验。
// 静态正则只能证明「代码长这样」，证明不了「运行时真的这样」。
{
  let behaviorOk = false
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'deploy/check-login-guard.mjs')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    behaviorOk = /结果：\d+ 通过 \/ 0 失败/.test(out) && !/FAIL/.test(out)
  } catch { behaviorOk = false }
  check('评审P1 行为自检：IP 限速 / 会话清扫 / 异步口令哈希（node deploy/check-login-guard.mjs）', behaviorOk)
}

// P1-6：云端版删掉三个「点了必报错」的 U 盘版残留按钮（上传备份 / 载入 backups / 重置演示数据），
// 连同「载入 warehouse.db」——后端只收 .dump，前端只挑 .db，同样是死按钮。
const logsCode = stripComments(logsVue)
const dashCode = stripComments(dash)
// 审计日志的 BACKUP_UPLOAD 标签是历史记录显示用的，不是按钮，保留。
check('P1-6：日志页删掉上传备份文件与重置演示数据按钮',
  !/<button[^>]*>\s*上传备份文件/.test(logsCode) && !/重置演示数据/.test(logsCode) &&
  !/resetAll|onPickFile|actions\.reset/.test(logsCode) &&
  !/VACUUM INTO/.test(logsCode))
check('P1-6：工作台删掉载入 warehouse.db / 载入 backups 文件夹按钮',
  !/载入 warehouse\.db/.test(dashCode) && !/载入 backups 文件夹/.test(dashCode) &&
  !/importWarehouseDb|importBackupsFolder|dbFileInput|dbFolderInput/.test(dashCode) &&
  /备份到本地/.test(logsCode) && /备份到服务器/.test(logsCode))
check('P1-6：前端不再封装已下线的死接口（dev/reset、db/import、db/backups、backup/upload）',
  ['reset:', 'dbImportFile', 'dbBackupsPrepare', 'dbBackupsUpload', 'dbBackupsCommit', 'dbBackupsCancel',
    'backupUpload', 'rawUpload'].every(k => !new RegExp('\\b' + k + '\\b').test(appApi)) &&
  !/reset: \(\) => mutate\(\(\) => api\.reset/.test(storeJs))
// 安全守卫：?autologin=<账号> 是历史遗留的无条件调试入口。
// 源码与构建产物都不得再出现 —— 只删源码不重建等于线上仍带后门。
{
  const mobile = read('src/mobile/MobileApp.vue')
  const distDir = path.join(ROOT, 'dist/assets')
  const bundles = fs.existsSync(distDir) ? fs.readdirSync(distDir).filter(f => f.endsWith('.js')) : []
  const dirty = [appVue, mobile, ...bundles.map(f => read('dist/assets/' + f))]
    .map((s, i) => (/autologin/.test(s) ? i : -1)).filter(i => i >= 0)
  check('生产包不含 ?autologin= 调试后门（源码 + dist）',
    dirty.length === 0, dirty.length ? `命中 ${dirty.length} 个文件（0=App.vue 1=MobileApp.vue 2+=dist bundle）` : '')
}
check('P1-6：页面标题为「练习曲小记」，不再是本地单机版/云端版',
  /<title>练习曲小记<\/title>/.test(read('index.html')) &&
  !/本地单机版|仓储管理系统 · 云端版/.test(read('index.html')))
// 登录页按参考页重做：顶部品牌 VIRTUOSA + 卡片标题「欢迎回来」；页面 <title> 仍是「练习曲小记」。
check('品牌：登录页品牌为 VIRTUOSA、卡片标题为「欢迎回来」，title 仍为练习曲小记',
  /<div class="brand">VIRTUOSA<\/div>/.test(appVue) &&
  /<h1>欢迎回来<\/h1>/.test(appVue) &&
  /<title>练习曲小记<\/title>/.test(read('index.html')) &&
  !/请输入账号和口令（口令不会自动填入）/.test(appVue) &&
  !/数据库：PostgreSQL；口令以 PBKDF2 哈希存储/.test(appVue))

// 双格式导出下线后不再产生 zip 中转包；服务器留存统一由「45 天 + 永远保留最新一份」负责，
// 天数只写在 backup.js 一个地方，脚本里再来一套 find -mtime 迟早打架。
check('P1-7：cron 脚本不再自带一套留存天数',
  !/KEEP_DAYS|-mtime \+/.test(backupSh) && /cleanupExpiredBackups/.test(backupSh))
check('P1-7：启动即清理过期备份，且每 6 小时复查一次（不依赖有人登录）',
  /initBackup\(\)/.test(read('server/index.js')) && /export function initBackup/.test(bak) &&
  /setInterval\([\s\S]{0,200}cleanupExpiredBackups\(\)/.test(read('server/index.js')))

// P3：两个文件各有一个 ENTRY_REASONS、内容不同语义不同（净额白名单 vs 代表行挑选），
// 同名不同义下次改必错。按真实语义拆名：含所有 reverse 的是净额白名单，3 个正向的是代表行。
check('P3：两处 ENTRY_REASONS 已按语义拆名，不再同名不同义',
  /const NET_ENTRY_REASONS = "'doc_create','transfer_reapply','draft_edit_apply','draft_edit_reverse','suspend_reverse','void_reverse'"/.test(db) &&
  /reason IN \(\$\{NET_ENTRY_REASONS\}\)/.test(db) &&
  /SUBSTANTIVE_ACTION_REASONS\.has\(r\.reason\)/.test(api) &&
  !/ENTRY_REASONS/.test(apiCodeOnly) && !/\bENTRY_REASONS\b/.test(stripComments(db)))

check('种子：按「有没有管理员」判定，admin 改名后不再补造管理员',
  /SELECT id FROM users WHERE role = 'admin' LIMIT 1/.test(db) &&
  !/username = \$1', 'admin'/.test(db))
// v1.0.9：版本号只能有一个来源（package.json → vite define → 界面），
// 否则会出现 package 是 1.0.9、页面写 v1.0、注释里又是第三个数的情况。
check('版本号：界面从 package.json 注入，不再硬编码 v1.0',
  /__APP_VERSION__/.test(read('vite.config.js')) &&
  /__APP_VERSION__/.test(appVue) && /appVersion/.test(appVue) &&
  !/云端版 · v1\.0</.test(appVue))

// v1.0.8 P0 回归：硬编码管理员必须彻底消失，否则改名/降权/封禁都挡不住重启复活提权
check('安全：不再有硬编码管理员账号（否则重启会复活并提权）',
  !/export const FIXED_ADMINS/.test(db) &&
  !/export async function ensureFixedAdmins/.test(db) &&
  !/await ensureFixedAdmins\(\)/.test(db) &&
  /WMS_BOOTSTRAP_PIN/.test(db))
check('安全：服务端源码中不得出现 pin 明文字面量（含历史遗留）',
  [db, api].every(s => !/pin:\s*'[^']{6,}'/.test(s)))
check('诊断工具：deploy/diag-login.mjs 存在且只读核对口令',
  fs.existsSync(path.join(ROOT, 'deploy/diag-login.mjs')) &&
  /verifyPin\(pin, u\.pin\)/.test(read('deploy/diag-login.mjs')))
check('应急工具：deploy/reset-pin.mjs 存在、不改 banned、复用强度规则并写审计',
  fs.existsSync(path.join(ROOT, 'deploy/reset-pin.mjs')) &&
  /UPDATE users SET pin = \$1, pin_is_default = FALSE WHERE id = \$2/.test(read('deploy/reset-pin.mjs')) &&
  !/banned = FALSE/.test(stripComments(read('deploy/reset-pin.mjs'))) &&
  /assertPinStrength/.test(read('deploy/reset-pin.mjs')) &&
  /INSERT INTO audit_log/.test(read('deploy/reset-pin.mjs')))
check('备份到本地：先弹系统保存对话框再取字节（用户手势窗口）',
  /showSaveFilePicker/.test(read('src/api/index.js')) &&
  /async function saveBlobToDevice[\s\S]{0,500}pickSaveFile\([\s\S]{0,600}loadBlob\(\)/.test(storeJs))
check('备份到本地：不支持保存对话框时回退浏览器默认下载目录',
  /api\.downloadBlob\(blob, name\)/.test(storeJs) && /fallback: true/.test(storeJs))
check('备份到本地：存完询问是否同步到服务器（同步记为用户手动备份）',
  /async backupToLocal[\s\S]{0,1600}是否同步备份到服务器/.test(storeJs) &&
  /actions\.backupCreate\(\)/.test(storeJs))
check('登录后本机备份：每次确认都按当前数据库实时生成最新 dump，不复用服务器当天早先那份自动留存',
  /offerLoginBackup/.test(storeJs) && /是否把当前最新数据保存到本机/.test(storeJs) &&
  /saveBlobToDevice\(`wms-\$\{nowStamp\(\)\}-local\.dump`, \(\) => api\.fetchLocalDumpBlob\(\)\)/.test(storeJs) &&
  !/fetchBackupBlob\(b\.name\)/.test(storeJs))
// 添加商品会 initCounted 重建，未保存实盘数必须先挡住。
check('盘点：openAdd 有未保存修改守卫',
  /function openAdd \(\)[\s\S]{0,260}changed\.value/.test(stockVue) &&
  /请先点「保存实盘数」再添加商品/.test(stockVue))
// 备份列表不应整文件读+哈希（前端不显示 sha256），只 stat + inspectBackup。
check('备份列表：不再整文件 SHA（性能）',
  !/const buf = fs\.readFileSync\(p\)/.test(listFn) &&
  /sha256:\s*''/.test(listFn) && /inspectBackup\(p\)/.test(listFn))

// v1.0.14 合并拣货：预览顺序 = 加入顺序；批量加入弹排序对话框；已入预览禁选。
const pickVue = read('src/views/PickLists.vue')
const excelSrc = read('src/core/excel.js')
const workbookFn = excelSrc.slice(excelSrc.indexOf('export function buildPickListWorkbook'), excelSrc.indexOf('export function computePickList'))
check('合并拣货：②预览按加入顺序（stagedDocIds）排列，不再继承①列表顺序',
  /stagedDocIds\.value\.map\(id => byId\.get\(Number\(id\)\)\)\.filter\(Boolean\)/.test(pickVue) &&
  !/stagedDocs[\s\S]{0,80}state\.documents\.filter/.test(pickVue))
check('合并拣货：导出计算不再按 id 重排（否则选好的顺序被打回原形）',
  !/\.sort\(\(a, b\) => Number\(a\.id\) - Number\(b\.id\)\)/.test(workbookFn))
check('合并拣货：批量加入弹排序对话框，推荐方式排最前，列含单号/客户/时刻/状态/明细/备注',
  /const SORT_MODES = \[/.test(pickVue) && /value: 'smart'/.test(pickVue) &&
  /mode: 'smart'/.test(pickVue) && /<Teleport to="body">/.test(pickVue) &&
  /commitSortDialog/.test(pickVue) && /openSortDialog/.test(pickVue) &&
  ['单号', '客户', '创建时刻', '状态', '明细', '备注'].every(c => new RegExp('>' + c + '</th>').test(pickVue)))
check('合并拣货：已加入预览的单据禁选、灰化、悬停提示「已经加入预览」',
  /const isStaged =/.test(pickVue) &&
  /:disabled="isStaged\(d\.id\)"/.test(pickVue) &&
  /'已经加入预览'/.test(pickVue) &&
  /pickIds\.value\.filter\(id => !isStaged\(id\)\)/.test(pickVue) &&
  /pagedDocs\.value\.map\(d => d\.id\)\.filter\(id => !isStaged\(id\)\)/.test(pickVue))
// 评审 P0-6：按钮文案是「全选当前页」，曾经用 filteredCkd 一次勾上全部筛选结果（可能几百张单）。
check('合并拣货：「全选当前页」只勾 pagedDocs，不得退回 filteredCkd',
  /function selectAllFiltered \(\) \{ pickIds\.value = pagedDocs\.value\.map/.test(pickVue) &&
  !/function selectAllFiltered \(\) \{ pickIds\.value = filteredCkd\.value\.map/.test(pickVue))

// v1.0.15：默认状态/新行粒度/隐藏空列默认/显示备注。
check('合并拣货 v1.0.15：默认只勾已录入、隐藏空列默认开、显示备注默认关',
  /statuses: \['draft'\]/.test(pickVue) && /opts\.statuses = \['draft'\]/.test(pickVue) &&
  /onlyNonEmpty: true/.test(pickVue) && /showNote: false/.test(pickVue) &&
  /v-model="opts\.showNote"/.test(pickVue))
check('合并拣货 v1.0.15：行粒度第三项「按客户逐一列示并且不合并」= 每单一行但显示客户名',
  /value: 'customer_each'/.test(pickVue) &&
  /const groupKey = d => rowMode === 'customer' \? String\(d\.partner_id \?\? 'none'\) : String\(d\.id\)/.test(excelSrc) &&
  /rowMode === 'customer_each' \? \(d\.partner_name \|\| '未指定客户'\) : d\.doc_no/.test(excelSrc) &&
  /const firstColLabel = rowMode === 'document' \? '出库单号' : '客户'/.test(excelSrc))
check('合并拣货：备注列在最右边，Excel/图片/预览同源，商品列计数剔除备注列',
  /showNote = false/.test(excelSrc) &&
  /skuRow\.push\('备注'\)/.test(excelSrc) &&
  /if \(withNote\) row\.push\(g\.notes\.join\('；'\)\)/.test(excelSrc) &&
  /if \(withNote\) totalRow\.push\(''\)/.test(excelSrc) &&
  /export function pickSkuColCount/.test(excelSrc) &&
  /pickSkuColCount\(b\.headers\)/.test(pickVue) &&
  /n \+ pickSkuColCount\(b\.headers\)/.test(excelSrc))

// v1.0.39：备注只显示一次；右侧合计可隐藏；图片表头带月日且两行。
const pickImageSrc = read('src/core/pickImage.js')
check('合并拣货 v1.0.39：商品组合单独列示时备注只放进一个块（商品列较少的那块）',
  /const buildBlock = \(cols, grandTotal, withNote\) =>/.test(excelSrc) &&
  /buildBlock\(c, null, showNote && i === shorter\)/.test(excelSrc) &&
  /buildBlock\(columns, grand, showNote\)/.test(excelSrc))
check('合并拣货 v1.0.39：右侧合计列可隐藏（底部合计行保留），默认勾选',
  /showRowTotal = true/.test(excelSrc) &&
  /if \(showRowTotal\) \{\s*if \(withCategoryRow\) catRow\.push\('合计'\)\s*skuRow\.push\('合计'\)\s*\}/.test(excelSrc) &&
  /if \(showRowTotal\) row\.push\(blankZero\(fromInt\(total\)\)\)/.test(excelSrc) &&
  /totalRow\.push\(blankZero\(fromInt\(grandTotal == null \? blockGrand : grandTotal\)\)\)/.test(excelSrc) &&
  /hideRowTotal: true/.test(pickVue) && /showRowTotal: !opts\.hideRowTotal/.test(pickVue) &&
  /v-model="opts\.hideRowTotal"/.test(pickVue))
check('合并拣货 v1.0.39：图片标题带月日，打印时间与单据信息合成一行',
  /title = '合并拣货单', printTime = ''/.test(pickImageSrc) &&
  /\[printTime, note\]\.filter\(Boolean\)\.join\('  '\)/.test(pickImageSrc) &&
  /const titleFont = exportFont\(22, 600, 'display'\)/.test(pickImageSrc) &&
  /ctx\.fillText\(title, leftPad, 42\)/.test(pickImageSrc) &&
  /ctx\.fillText\(infoLine, leftPad, 64\)/.test(pickImageSrc) &&
  /const pTitle = businessParts\(generatedAt\)/.test(pickVue) &&
  /合并拣货单-\$\{pTitle\.month\}月\$\{pTitle\.day\}日/.test(pickVue) &&
  !/d0\.getMonth|new Date\(\)/.test(pickVue) &&
  /renderPickImagePages\(\{ blocks: blocks\.value, title, printTime, note \}\)/.test(pickVue))
check('合并拣货 v1.0.39：备注列上方的类别格留空，不再被画成「合计」',
  /label: row\[row\.length - 1\] \|\| '', span: 1/.test(pickImageSrc))

// v1.0.50：单位栏 + 非「出货时拣」商品只显示最小销售单元（仅散货时下方列整箱+零头）
const pickDisplaySrc = read('src/core/pickDisplay.js')
check('合并拣货 v1.0.50：客户/商品表头下方增加单位栏，数量格不再逐格重复单位',
  /export function pickDisplayUnit/.test(pickDisplaySrc) &&
  /export function pickDisplayText/.test(pickDisplaySrc) &&
  /units: b\.units/.test(excelSrc) && /if \(unitRow\) rows\.push\(unitRow\)/.test(excelSrc) &&
  /pickUnit: sku => pickDisplayUnit/.test(pickVue) && /block\.units/.test(pickVue) &&
  /it\.type === 'unit'/.test(pickImageSrc) &&
  /buildPickListWorkbook\(\{ \.\.\.displayPayload\.value, generatedAt \}\)/.test(pickVue))
check('合并拣货 v1.0.50：非出货时拣只显示最小销售单元，仅散货时下方列整箱+零头',
  /if \(n > ratio\) \{/.test(pickDisplaySrc) &&
  /sub: `\$\{full\}\$\{workUnit\}\+\$\{fmt\(rem\)\}\$\{unit\}`/.test(pickDisplaySrc) &&
  /if \(rem === 0\) return \{ main: fmt\(full\), sub: '' \}/.test(pickDisplaySrc))

// 登录页按参考页 1:1 复刻：米白纸感底 + 网格 + 左右对称折线波形 + 衬线字体。
const stylesSrc = read('src/styles.css')
check('登录页：网格 + 折线波形背景与参考页一致',
  /class="grid-bg"/.test(appVue) && /class="wave-bg" viewBox="0 0 1440 900"/.test(appVue) &&
  /M0,450 L20,450 L34,300 L48,560 L70,450/.test(appVue) &&
  /960,450 L980,450 L1004,580 L1026,250 L1050,450/.test(appVue) &&
  /\.login-page \.grid-bg \{/.test(stylesSrc) && /\.login-page \.wave-bg \{/.test(stylesSrc))
check('登录页：卡片 / 品牌 / 按钮沿用参考页的尺寸与配色',
  /\.login-page \.card \{[\s\S]{0,240}width: min\(460px, calc\(100% - 40px\)\)/.test(stylesSrc) &&
  /\.login-page \.brand \{[\s\S]{0,240}letter-spacing: 0\.28em/.test(stylesSrc) &&
  /\.login-page \.btn-login \{[\s\S]{0,240}border-radius: 999px/.test(stylesSrc) &&
  /--lp-bg: #FFFDFB/.test(stylesSrc) && /--lp-brand: #B8A896/.test(stylesSrc))
check('登录页：没有记住我 / 忘记密码 / 其他登录方式 / 立即注册',
  !/记住我|忘记密码|其他登录方式|立即注册/.test(appVue))
check('登录页：口令框保持 type=password（复刻后不再有按住显明文的眼睛）',
  /v-model="pin" type="password"/.test(appVue) && !/pinVisible/.test(appVue))
check('改密卡片与登录卡同一套样式：标题、副标题、三个口令框、确认按钮',
  /<main v-if="state\.mustChangePin" class="card">/.test(appVue) &&
  /<h1>修改密码<\/h1>/.test(appVue) &&
  /placeholder="当前密码"/.test(appVue) && /placeholder="新密码"/.test(appVue) &&
  /placeholder="确认新密码"/.test(appVue) && /确认修改并重新登录/.test(appVue))

// 备案：属于部署主体的信息只从构建环境注入，开源仓库不带真实备案号或备案徽标。
check('备案：两端备案信息由 VITE_* 环境变量按需注入，仓库内无真实备案号或徽标',
  ['VITE_ICP_NUMBER', 'VITE_MPS_RECORD', 'VITE_MPS_CODE'].every(k => appVue.includes(k) && mobileVue.includes(k)) &&
  /v-if="icpNumber \|\| \(mpsRecord && mpsCode\)" class="icp"/.test(appVue) &&
  /v-if="icpNumber \|\| \(mpsRecord && mpsCode\)" class="icp"/.test(mobileVue) &&
  !/beianIconUrl|src\/assets\/beian\.png/.test(appVue + mobileVue) &&
  !fs.existsSync(path.join(ROOT, 'src/assets/beian.png')) &&
  (appVue + mobileVue).includes('https://beian.mps.gov.cn/#/query/webSearch?code=${mpsCode}') &&
  /href="https:\/\/beian\.miit\.gov\.cn\/"/.test(appVue) &&
  /href="https:\/\/beian\.miit\.gov\.cn\/"/.test(mobileVue) &&
  /\.login-page \.icp \{[\s\S]{0,220}display: flex/.test(stylesSrc) &&
  /\.m-login \.icp \{[\s\S]{0,220}display: flex/.test(mobileCss))
// 登录页已不再使用那张第三方立绘，署名与文件一起移除。
check('备案：两端登录页都不再出现 CC 署名 / 作者链接',
  !/ZipZipPipe|space\.bilibili\.com|bilibili\.com\/opus/.test(mobileVue + appVue) &&
  !/m-login-credit/.test(mobileCss) && !/login-credit/.test(stylesSrc) &&
  !fs.existsSync(path.join(ROOT, 'src/assets/login-bg.jpg')))
// 公开访客能看到的文案必须干净：只看登录卡，不含改密卡片（内部流程，保留中文）。
check('备案：桌面登录页可见文案只剩白名单汉字（改密卡片除外）',
  (() => {
    const start = appVue.indexOf('<main v-else class="card">')
    if (start < 0) return false
    const seg = appVue.slice(start, appVue.indexOf('<!-- 备案号'))
    // 剥离标签、注释、属性值，只留给用户看的文本
    const text = seg.replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\{\{[\s\S]*?\}\}/g, ' ')
    const cjk = text.match(/[一-龥]+/g) || []
    const allowed = new Set(['欢迎回来', '账号', '密码', '登录', '登', '录', '个人私有站点', '不对外公开服务', '记住登录', '天免登录'])
    return cjk.every(w => allowed.has(w))
  })())
check('备案：手机端登录页可见文案只剩白名单汉字（改密卡片除外）',
  (() => {
    const seg = mobileVue.slice(mobileVue.indexOf('<main v-else class="card">'), mobileVue.indexOf('<!-- 备案号'))
    if (!seg) return false
    const text = seg.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/\{\{[\s\S]*?\}\}/g, ' ')
    const cjk = text.match(/[一-龥]+/g) || []
    const allowed = new Set(['欢迎回来', '账号', '密码', '登录', '登', '录', '个人私有站点', '不对外公开服务', '记住登录', '天免登录'])
    return cjk.every(w => allowed.has(w))
  })())
check('备案：登录页不再出现加载提示等额外汉字',
  !/正在连接本地数据库/.test(appVue) &&
  !/正在连接数据库/.test(mobileVue) &&
  !/按住显示/.test(appVue + mobileVue) &&
  !/需完整录入/.test(mobileVue))

// 中转页与登录页同一套风格：网格 + 折线波形 + 衬线卡片
const portalStyleHtml = read('public/portal.html')
check('中转页：沿用登录页的网格 / 波形 / 衬线卡片风格',
  /class="grid-bg"/.test(portalStyleHtml) && /class="wave-bg" viewBox="0 0 1440 900"/.test(portalStyleHtml) &&
  /--bg: #FFFDFB/.test(portalStyleHtml) && /--brand: #B8A896/.test(portalStyleHtml) &&
  /<div class="brand">VIRTUOSA<\/div>/.test(portalStyleHtml))

// v1.0.18：排序对话框三个交互修复（详情遮挡 / 点空白即关 / 手动调序）
check('合并拣货 v1.0.18：排序框不再点遮罩即关，详情浮层打开时降层让详情可读',
  /class="sort-mask" :class="\{ 'sort-mask-under': !!state\.docDetail \}"/.test(pickVue) &&
  !/sort-mask" @click\.self/.test(pickVue) &&
  /\.sort-mask-under \{ z-index: 40; \}/.test(pickVue))
check('合并拣货：改用行首拖动手柄调序（已移除 ↑↓ 按钮），拖动后切 manual 不会被自动重排冲掉',
  /<th style="width:70px">调整<\/th>/.test(pickVue) &&
  /class="sort-move"[\s\S]{0,600}<button[^>]*class="drag-handle"/.test(pickVue) &&
  /function moveSortRowTo \(sourceKey, targetKey\)/.test(pickVue) && /onMove: moveSortRowTo/.test(pickVue) &&
  /dlg\.mode = 'manual'/.test(pickVue) &&
  /if \(dlg\.mode === 'manual'\) return rows/.test(pickVue) &&
  /value: 'manual'/.test(pickVue) &&
  !/moveSortRow\(i, -1\)/.test(pickVue) && !/moveSortRow\(i, 1\)/.test(pickVue) &&
  !/>↑<\/button>|>↓<\/button>/.test(pickVue))

// v1.0.16：草稿改动对比（纯函数行为级 + 源码契约），详见 deploy/check-diff.mjs
runDiffChecks(check)

// ---------------------------------------------------------------------------
// v1.0.27 司机分组 + 出货详情 + 仅导出出货详情（需求方 2026-12-06 需求）
// 这几条都属于「平时看不出、改回去也不会报错」的类型：报告少了一个司机、
// 编号从 1 变成连着数、导出还是整份图，界面都不会报错，所以用静态 + 行为断言钉住。
// ---------------------------------------------------------------------------
{
  // 1) 后端：司机表进 schema、进表白名单与导出清单、迁移自动补表
  check('司机：schema 声明 drivers 表与车牌唯一索引',
    /CREATE TABLE IF NOT EXISTS drivers/.test(schema) &&
    /CREATE UNIQUE INDEX IF NOT EXISTS drivers_plate_uniq ON drivers \(plate_no\) WHERE plate_no <> ''/.test(schema))
  check('司机：initDb 迁移会给老库补表（含唯一索引）',
    /drivers_plate_uniq/.test(schema) && /canonicalDdl/.test(db) && /REBUILDABLE_TABLES/.test(db))
  check('司机：bootstrap 下发 drivers（含不活跃，前端自己过滤可选）',
    /drivers: \(await all\('SELECT \* FROM drivers ORDER BY id'\)\)/.test(api))
  check('司机：创建/编辑走管理员门禁之后，且都写审计日志',
    api.indexOf("createMaster(m[1], body, user)", handleStart) > adminGate &&
    api.indexOf('return updateDriver(Number(m[1]), body, user)', handleStart) > adminGate &&
    /DRIVER_CREATE/.test(api) && /DRIVER_UPDATE/.test(api) && /DRIVER_ACTIVE/.test(api))
  check('司机：活跃开关白名单含 drivers（不活跃即从下拉框消失）',
    /drivers: \{ table: 'drivers', label: '司机', action: 'DRIVER_ACTIVE' \}/.test(api))
  check('司机：姓名必填但不要求编码；车牌可空、填了必须唯一',
    /if \(kind !== 'drivers' && !code\) throw new ApiError/.test(api) &&
    /司机姓名不能为空/.test(api) &&
    /该车牌号已被其他司机使用/.test(api))
  check('司机：进 JSON 快照导出清单', /'partners', 'drivers', 'skus'/.test(api))
  check('司机：唯一 PostgreSQL DDL 含 drivers、活跃开关与唯一车牌索引',
    /CREATE TABLE IF NOT EXISTS drivers/.test(read('server/schema.postgres.sql')) &&
    /drivers_plate_uniq/.test(read('server/schema.postgres.sql')))

  // 2) 纯函数：分组与组内编号
  const dailyCore = read('src/core/dailyReport.js')
  check('出货详情：core 导出 groupByDriver / UNASSIGNED_DRIVER / countCustomers',
    /export function groupByDriver/.test(dailyCore) &&
    /export const UNASSIGNED_DRIVER/.test(dailyCore) &&
    /export function countCustomers/.test(dailyCore))
  check('出货详情：分组顺序跟司机资料、未指定司机恒排最后',
    /if \(unassigned\.length\) out\.push\(\{ key: UNASSIGNED_DRIVER/.test(dailyCore) &&
    /for \(const d of drivers \|\| \[\]\) \{[\s\S]{0,200}out\.push\(\{ key: `d:\$\{d\.id\}`/.test(dailyCore))
  check('出货详情：buildDailyReport 输出 shipmentGroups / shipmentCount / hasDrivers',
    /shipmentGroups,/.test(dailyCore) && /shipmentCount: countCustomers\(shipmentGroups\)/.test(dailyCore) &&
    /hasDrivers: \(drivers \|\| \[\]\)\.length > 0/.test(dailyCore))

  // 3) 图片：标题文案、组头三行信息、每组从 1 编号、仅导出模式
  const img = read('src/core/dailyReportImage.js')
  check('图片：第一段标题为「一、今日出货详情」，不再出现「出货客户」',
    /'一、今日出货详情'/.test(img) && !/出货客户/.test(img))
  check('图片：组头列司机姓名 / 车牌 / 电话（缺失自动省略，不写占位符）',
    /function driverHeading/.test(img) &&
    /\[g\.driver\.name, g\.driver\.plate_no, g\.driver\.phone\]\.filter/.test(img) &&
    /text\(PAD \+ 14, y \+ 19, g\.driver \? g\.driver\.name : '未指定司机'/.test(img))
  check('图片：客户编号每组各自从 1 开始（用组内下标，不是全局下标）',
    /rows\.forEach\(\(c, i\) => \{/.test(img) && /`\$\{i \+ 1\}\.`/.test(img))
  // 客户格恒 2 列：曾经写成 Math.min(MAX_COLS, rows.length)，只有 1 家客户时会退化成 1 列，
  // 那一格横贯整行变成通栏长条（需求方明确不要）。改用固定列数，并断言不再按行数收缩。
  check('图片：客户格恒为 2 列，单家客户不会退化成通栏长条',
    /const cols = MAX_COLS/.test(img) && !/Math\.min\(MAX_COLS, rows\.length\)/.test(img))
  check('图片：仅导出出货详情 = 只画第一段，标题改为「今日出货详情」',
    /const onlyShip = options\.section === 'ship'/.test(img) &&
    /onlyShip \? '今日出货详情' : '每日报告'/.test(img) &&
    /if \(onlyShip\) return \{ width: PAD \* 2 \+ CONTENT_W/.test(img))
  check('图片：renders 把 section 透传到 recordDailyReport',
    /recordDailyReport\(report, defaultMeasure, \{ section \}\)/.test(img) &&
    /export async function dailyReportBlob \(report, opts = \{\}\)/.test(img))
  // 需求方 2026-12-06：出货详情这张不要导出时间；上下留白对称，最后一行不贴边
  check('图片：仅出货详情不写「导出时间」，整份日报仍保留',
    /if \(!onlyShip\) \{/.test(img) && /导出时间：/.test(img))
  check('图片：页头 / 页脚留白对称（顶部 TOP_PAD 与底部 BOTTOM_PAD 同值）',
    /const TOP_PAD = 40/.test(img) && /const BOTTOM_PAD = 40/.test(img) &&
    /y = TOP_PAD/.test(img) && /height: Math\.ceil\(y \+ BOTTOM_PAD\)/.test(img))

  // 4) 状态层：分配规则（同客户只能归一个司机、不活跃司机不可选、恢复即清空分配）
  const useDr = read('src/composables/useDailyReport.js')
  check('状态层：可选司机只列在用；分组时保留「已排给不活跃司机」的客户',
    /\.filter\(isActive\)\s*\n\s*\.map\(d => \(\{/.test(useDr) &&
    /filter\(d => isActive\(d\) \|\| usedIds\.has\(Number\(d\.id\)\)\)/.test(useDr))
  check('状态层：一个客户只能归一个司机（已在名单即 disabled，提示分给了谁）',
    /disabled: nameSet\.value\.has\(p\.name\)/.test(useDr) &&
    /`已在\$\{taken\}`/.test(useDr) && /已分给\$\{taken\}/.test(useDr))
  check('状态层：新加客户落到「当前司机」名下；恢复自动识别清空全部分配',
    /driver_id: activeDriverId\.value == null \? null : Number\(activeDriverId\.value\)/.test(useDr) &&
    /customers\.value = autoCustomers\.value\.map\(c => \(\{ \.\.\.c, driver_id: null \}\)\)/.test(useDr))
  check('状态层：组内上移下移不会跨司机',
    /const sameDriver = v => \(v\.driver_id \?\? null\) === \(cur\.driver_id \?\? null\)/.test(useDr))
  check('状态层：isDirty 把「只是分了司机」也算手工调整',
    /c\.driver_id != null/.test(useDr))
  check('状态层：exportPng 接受 section，预览也分整份 / 仅出货详情',
    /exportPng \(\{ scale = 2, limits = null, section = 'all' \} = \{\}\)/.test(useDr) &&
    /previewSection/.test(useDr) && /const lim = previewOpts\?\.limits \|\| DESKTOP_CANVAS_LIMITS/.test(useDr) && /dailyReportDataUrl\(report\.value, previewOpts\?\.scale \?\? 1, lim, previewSection\.value\)/.test(useDr))

  // 5) 两端界面
  const dlg = read('src/components/DailyReportDialog.vue')
  check('电脑端：文案改为今日出货详情；v1.0.30 起删除「先选司机」，只留两条加客户的途径',
    /<span class="no">一<\/span>今日出货详情/.test(dlg) &&
    !/① 先选司机/.test(dlg) && !/② 再选客户/.test(dlg) &&
    /从客户资料添加/.test(dlg) && /或直接输入名称/.test(dlg) &&
    !/出货客户/.test(dlg))
  // 需求方 2026-12-06：去掉「导出范围」单选弹窗，改成页脚三个按钮直接导出
  check('电脑端：页脚三个导出按钮（整份 / 仅今日出货详情 / 两份一起），不再有单选弹窗',
    /导出整份每日报告/.test(dlg) && /仅导出今日出货详情/.test(dlg) && /导出整份 \+ 今日出货详情/.test(dlg) &&
    /doExport\('all'\)/.test(dlg) && /doExport\('ship'\)/.test(dlg) && /doExport\('both'\)/.test(dlg) &&
    !/导出范围/.test(dlg) && !/exportChoice/.test(dlg) && !/export-box/.test(dlg))
  check('电脑端：「整份 + 今日出货详情」生成两张图依次下载',
    /section: 'all' \}\)/.test(dlg) && /section: 'ship' \}\)/.test(dlg) &&
    /已导出 2 张/.test(dlg))
  check('电脑端：分组卡头显示司机姓名/车牌/电话与组内家数',
    /g\.driver\.plate_no/.test(dlg) && /g\.driver\.phone/.test(dlg) && /g\.customers\.length \}\} 家/.test(dlg))
  check('电脑端：导出文件名能区分两份（今日出货详情-日期 / 每日报告-日期）',
    /`今日出货详情-\$\{report\.value\.dateKey\}\.png`/.test(dlg) &&
    /`每日报告-\$\{report\.value\.dateKey\}\.png`/.test(dlg))
  const mob = read('src/mobile/MobileDailyReport.vue')
  check('手机端：文案为今日出货详情；v1.0.30 起同样删除「先选司机」胶囊，改为一个输入框直接联想',
    !/① 先选司机/.test(mob) && !/m-dr-drv/.test(mob) &&
    /<span class="m-dr-no">一<\/span>今日出货详情/.test(mob) &&
    /m-dr-pick/.test(mob) && !/出货客户/.test(mob))
  check('手机端：⋯ 动作单可改派司机；导出前先选整份 / 仅今日出货详情',
    /改派到/.test(mob) && /openViewer\('ship'\)/.test(mob) && /仅今日出货详情/.test(mob))
  // 手机端查看器一次只看一张，「两份一起」用 viewerList + 顶部切换条，不叠两层弹窗
  check('手机端：也有「整份 + 今日出货详情」，两张图在查看器里切换',
    /openViewer\('both'\)/.test(mob) && /const viewerList = ref\(\[\]\)/.test(mob) &&
    /m-dr-vpick/.test(mob) && /v-if="viewerList\.length > 1"/.test(mob))
  check('手机端：分组卡头同样有三项信息',
    /g\.driver\.plate_no/.test(mob) && /g\.driver\.phone/.test(mob))
  check('样式：手机端司机胶囊 / 分组卡样式已就位',
    /\.m-dr-drv\.active/.test(read('src/mobile.css')) &&
    /\.m-dr-ghead\.unassigned/.test(read('src/mobile.css')))
  check('样式：手机端查看器切换条样式已就位',
    /\.m-dr-vpick button\.active/.test(read('src/mobile.css')))
  check('基础资料：新增司机页签（列表含姓名/车牌/电话 + 活跃开关 + 编辑）',
    /id: 'drivers', label: '司机'/.test(read('src/views/Masters.vue')) &&
    /v-else-if="tab === 'drivers'"/.test(read('src/views/Masters.vue')) &&
    /toggleActive\('drivers', d\)/.test(read('src/views/Masters.vue')))
}

// ---------------------------------------------------------------------------
// v1.0.28 待发货 + 「出货详情」改叫「今日出货详情」（需求方 2026-12-08 需求）
// 这一段同样是「改回去不会报错、只是报告内容悄悄变了」的类型：
// 待发货少了一张单、胶囊写成「4 天前」而不是「昨天」、合并后日期取了最新的那张，
// 界面上都看不出来，所以用行为级断言（真的跑一遍纯函数）+ 源码契约双向钉住。
// ---------------------------------------------------------------------------
{
  const dailyCore = read('src/core/dailyReport.js')
  check('待发货：core 导出 pendingShipments / orderPending / mergePendingByCustomer',
    /export function pendingShipments/.test(dailyCore) &&
    /export function orderPending/.test(dailyCore) &&
    /export function mergePendingByCustomer/.test(dailyCore))
  check('待发货：距今天数胶囊文案（今天 / 昨天 / 前天 / 三天前 / N天前）',
    /export function daysAgoLabel/.test(dailyCore) &&
    /return '今天'/.test(dailyCore) && /return '昨天'/.test(dailyCore) &&
    /return '前天'/.test(dailyCore) && /三天前/.test(dailyCore) && /天前`/.test(dailyCore))
  check('待发货：只取未确认（draft）的出库单，入库单不混进来',
    /d\.doc_type !== OUTBOUND_TYPE \|\| d\.status !== 'draft'/.test(dailyCore))
  // 合并后开单日期必须取最早那张：写反了会让人以为这家的货是刚录的，一点都不着急
  check('待发货：同客户合并时开单日期取最早那张、并记下合并单数',
    /g\.count\+\+/.test(dailyCore) &&
    /if \(String\(r\.created_at\) < String\(g\.created_at\)\)/.test(dailyCore))
  check('待发货：手工顺序里没有的新单排末尾（不插到排好的前面）',
    /rank\.has\(r\.doc_id\) \? rank\.get\(r\.doc_id\) : MAX/.test(dailyCore))
  check('待发货：buildDailyReport 输出 pending / pendingCount / pendingDocCount / pendingMerged',
    /pendingDocCount: pendingShown\.length/.test(dailyCore) &&
    /pendingMerged: !!pendingMerge/.test(dailyCore) &&
    /pendingCount: pending\.length/.test(dailyCore))
  check('待发货：点 X 隐藏的实现在 core（dropHiddenPending），先剔再排再合并',
    /export function dropHiddenPending/.test(dailyCore) &&
    /pendingHidden: pendingHidden|pendingHidden = null/.test(dailyCore) &&
    /const pendingShown = dropHiddenPending\(pendingAll, pendingHidden\)/.test(dailyCore) &&
    /const pendingRows = orderPending\(pendingShown, pendingOrder\)/.test(dailyCore) &&
    /pendingHiddenCount: pendingAll\.length - pendingShown\.length/.test(dailyCore))

  // 行为级：真跑一遍，验状态过滤、排序、合并、胶囊文案
  const { pendingShipments, orderPending, mergePendingByCustomer, daysAgoLabel, monthDayLabel } =
    await import(pathToFileURL(path.join(ROOT, 'src/core/dailyReport.js')).href)
  const docs = [
    { id: 1, doc_type: 'CKD', status: 'draft', partner_name: '示例客户 A', partner_id: 11, created_at: '2026-12-08T02:00:00.000Z' },
    { id: 2, doc_type: 'CKD', status: 'draft', partner_name: '示例客户 A', partner_id: 11, created_at: '2026-12-07T02:00:00.000Z' },
    { id: 3, doc_type: 'CKD', status: 'draft', partner_name: '示例客户 B', partner_id: 12, created_at: '2026-12-04T02:00:00.000Z' },
    { id: 4, doc_type: 'CKD', status: 'confirmed', partner_name: '示例客户 C', partner_id: 13, created_at: '2026-12-08T02:00:00.000Z', confirmed_at: '2026-12-08T03:00:00.000Z' },
    { id: 5, doc_type: 'RKD', status: 'draft', partner_name: '供应商A', partner_id: 21, created_at: '2026-12-08T02:00:00.000Z' }
  ]
  const rows = pendingShipments(docs, '2026-12-08')
  check('待发货行为：只留 3 张 CKD 草稿单（已确认 / 入库单都排除）',
    rows.length === 3 && rows.every(r => [1, 2, 3].includes(r.doc_id)))
  check('待发货行为：默认按开单时刻从早到晚（积压最久的在最前）',
    rows.map(r => r.doc_id).join(',') === '3,2,1')
  check('待发货行为：开单日期写「12月4日」，胶囊写「4天前 / 昨天 / 今天」',
    monthDayLabel('2026-12-04') === '12月4日' &&
    daysAgoLabel(4) === '4天前' && daysAgoLabel(1) === '昨天' && daysAgoLabel(0) === '今天' &&
    daysAgoLabel(2) === '前天' && daysAgoLabel(3) === '三天前')
  check('待发货行为：手工顺序优先，未排到的排后面',
    orderPending(rows, [1, 3]).map(r => r.doc_id).join(',') === '1,3,2')
  const merged = mergePendingByCustomer(orderPending(rows, [3, 1, 2]))
  check('待发货行为：同客户合并成 2 家，示例客户 A 2 单且日期取最早（12月7日 / 昨天）',
    merged.length === 2 &&
    merged.find(g => g.name === '示例客户 A').count === 2 &&
    merged.find(g => g.name === '示例客户 A').dateLabel === '12月7日' &&
    merged.find(g => g.name === '示例客户 A').daysLabel === '昨天')

  // v1.0.29 行为级：X 隐藏（按 doc_id 剔除，调序 / 合并都不错位）
  const { dropHiddenPending } = await import(pathToFileURL(path.join(ROOT, 'src/core/dailyReport.js')).href)
  const hiddenRows = dropHiddenPending(rows, [2])
  check('待发货行为：隐藏一单后只少那一张（按 doc_id，不按行号）',
    hiddenRows.length === 2 && hiddenRows.every(r => r.doc_id !== 2))
  check('待发货行为：隐藏不影响其余单的相对顺序',
    hiddenRows.map(r => r.doc_id).join(',') === '3,1')
  check('待发货行为：隐藏集合用 Set 传也认',
    dropHiddenPending(rows, new Set([1, 3])).map(r => r.doc_id).join(',') === '2')
  check('待发货行为：隐藏集合为空 / null 时原样返回（不误删）',
    dropHiddenPending(rows, []).length === 3 && dropHiddenPending(rows, null).length === 3)
  check('待发货行为：隐藏的单不进合并结果（整张单都不算）',
    mergePendingByCustomer(dropHiddenPending(rows, [1])).find(g => g.name === '示例客户 A').count === 1)

  // 图片：第二段「二、待发货」+ 胶囊（不再写「已经准备好货品」小字），其余段编号顺延到三、四
  const img = read('src/core/dailyReportImage.js')
  check('图片：第二段「二、待发货」保留，说明小字「已经准备好货品」已移除',
    /section\('二、待发货'/.test(img) && !/已经准备好货品/.test(img))
  check('图片：待发货表只有「名称」「开单日期」两列 + 天数胶囊',
    /text\(PAD \+ padX, y \+ 24, '名称'/.test(img) &&
    /text\(PAD \+ nameW \+ padX, y \+ 24, '开单日期'/.test(img) &&
    /chipTextOf/.test(img))
  check('图片：库存不足与成品仓库存顺延为三、四段（不再有三段旧编号）',
    /section\('三、库存不足提示'/.test(img) && /section\(`四、\$\{scope\.locName/.test(img) &&
    !/section\('二、库存不足提示'/.test(img) && !/section\(`三、\$\{scope\.locName/.test(img))
  check('图片：待发货按内容测宽，版心取各段最大值（各段左右边界仍齐平）',
    /const pendingW = \(\(\) => \{/.test(img) &&
    /Math\.max\(stockW, shipMinW, pendingW\)/.test(img))

  // 状态层与两端界面
  const useDr = read('src/composables/useDailyReport.js')
  check('状态层：待发货的调序 / 合并 / 恢复默认顺序都在共用 composable 里',
    /const pendingMerge = ref\(false\)/.test(useDr) &&
    /function movePending/.test(useDr) && /function resetPendingOrder/.test(useDr) &&
    /function togglePendingMerge/.test(useDr) &&
    /pendingOrder: pendingDocOrder\.value/.test(useDr) && /todayKey: today/.test(useDr))
  check('状态层：调序按「当前视图」记 key（未合并=单据，合并=客户组）',
    /pendingMerge\.value\s*\n\s*\? pendingRows\.value\.map\(g => g\.key\)/.test(useDr) &&
    /: pendingRows\.value\.map\(r => r\.doc_id\)/.test(useDr))
  check('状态层：v1.0.29 隐藏（hidePending 换新 Set 才触发重算）与「恢复自动识别」',
    /const pendingHidden = ref\(new Set\(\)\)/.test(useDr) &&
    /function hidePending \(i\)/.test(useDr) &&
    /pendingHidden\.value = next/.test(useDr) &&
    /async function resetPendingAuto \(\)/.test(useDr) &&
    /await actions\.refresh\(\)/.test(useDr) &&
    /pendingHidden: pendingHidden\.value/.test(useDr))
  check('状态层：「已调整」判定要算上隐藏（否则点了 X 按钮仍是禁用态）',
    /pendingHidden\.value\.size > 0 \|\| pendingMerge\.value/.test(useDr))
  check('状态层：合并模式下隐藏整组（不能只藏半行）',
    /row\.docs && row\.docs\.length \? row\.docs\.map\(d => Number\(d\.doc_id\)\)/.test(useDr))
  const dlg = read('src/components/DailyReportDialog.vue')
  check('电脑端：第二段卡片有合并开关、恢复顺序，行首拖动手柄调序（已移除 ↑↓ 按钮）',
    /<span class="no">二<\/span>待发货/.test(dlg) &&
    /togglePendingMerge/.test(dlg) && /resetPendingOrder/.test(dlg) &&
    /class="pend-row"[\s\S]{0,500}class="drag-handle"/.test(dlg) && /onPendHandleDown/.test(dlg) &&
    /r\.daysLabel/.test(dlg) && /r\.dateLabel/.test(dlg) &&
    !/movePending\(i, -1\)/.test(dlg) && !/movePending\(i, 1\)/.test(dlg) &&
    !/>↑<\/button>|>↓<\/button>/.test(dlg))
  check('电脑端：↑↓ 旁边多一个 ✕ 隐藏按钮，并有「恢复自动识别」',
    /pend-hide" title="不在日报中显示该单" @click="hidePending\(i\)">✕/.test(dlg) &&
    /resetPendingAuto/.test(dlg) && /恢复自动识别/.test(dlg) &&
    /report\.pendingHiddenCount/.test(dlg))
  check('电脑端：库存不足 / 成品仓库存顺延为三、四',
    /<span class="no">三<\/span>库存不足/.test(dlg) &&
    /<span class="no">四<\/span>\{\{ report\.scope\.locName \}\}库存/.test(dlg))
  const mob = read('src/mobile/MobileDailyReport.vue')
  check('手机端：第二段待发货有自己的行布局（拖动手柄 / 名称 / 日期+胶囊 / 移除按钮；已移除 ↑↓ 按钮）',
    /<span class="m-dr-no">二<\/span>待发货/.test(mob) &&
    /m-dr-pendrow/.test(mob) && /class="m-dr-handle"/.test(mob) && /onPendHandleDown/.test(mob) &&
    /r\.daysLabel/.test(mob) && /togglePendingMerge/.test(mob) &&
    !/movePending\(i, -1\)/.test(mob) && !/movePending\(i, 1\)/.test(mob) &&
    !/>↑<\/button>|>↓<\/button>/.test(mob))
  check('手机端：也有 ✕ 隐藏与「恢复自动识别」',
    /m-dr-hide" aria-label="不在日报中显示该单" @click="hidePending\(i\)">✕/.test(mob) &&
    /resetPendingAuto/.test(mob) && /report\.pendingHiddenCount/.test(mob))
  check('手机端：库存不足 / 成品仓库存顺延为三、四',
    /<span class="m-dr-no">三<\/span>库存不足/.test(mob) &&
    /<span class="m-dr-no">四<\/span>/.test(mob))
  check('样式：手机端待发货行与胶囊三档配色已就位',
    /\.m-dr-pendrow/.test(read('src/mobile.css')) &&
    /\.m-dr-pendrow \.chip\.today/.test(read('src/mobile.css')) &&
    /\.m-dr-pendrow \.chip\.warn/.test(read('src/mobile.css')) &&
    /\.m-dr-pendrow \.chip\.late/.test(read('src/mobile.css')))
  check('文案：面向用户的「出货详情」一律写成「今日出货详情」',
    ['src/components/DailyReportDialog.vue', 'src/mobile/MobileDailyReport.vue',
      'src/views/Dashboard.vue', 'src/mobile/MobileOverview.vue', 'src/views/Masters.vue']
      .every(f => !/(?<!今日)出货详情/.test(read(f))))
}

// 8. 负库存确认提示（v1.0.29 修：入库把负数补成正数时不该提示）
{
  const neg = read('src/core/negative.js')
  check('负库存：新增确认口径 previewConfirmNegativeOH（与录入口径分开，两者不可混用）',
    /export function previewConfirmNegativeOH/.test(neg) &&
    /export function previewNegativeOH/.test(neg))
  check('负库存：只有入库在确认时才动 OH（其余类型增量为 0，不能一起放过）',
    /const add = docType === 'RKD' \? q : 0/.test(neg))
  check('负库存：判据是「确认后仍为负」才提示（after >= 0 直接跳过）',
    /if \(after >= 0\) continue/.test(neg) && /const after = before \+ add/.test(neg))
  check('负库存：同商品多行要累加（否则逐行判会把能补平的单误报）',
    /if \(hit\) hit\.add \+= add/.test(neg))

  // 行为级：真跑一遍，证「入库补平不再提示」且「出库旧行为不能丢」
  const { previewConfirmNegativeOH } = await import(pathToFileURL(path.join(ROOT, 'src/core/negative.js')).href)
  const nb = [
    { sku_id: 1, loc_id: 10, sku_name: 'A', loc_name: '成品仓', unit: '箱', oh_i: -50000 },
    { sku_id: 2, loc_id: 10, sku_name: 'B', loc_name: '成品仓', unit: '箱', oh_i: 10000 }
  ]
  const L = (sku, qty_i) => ({ sku_id: sku, loc_id: 10, qty_i })
  check('负库存行为：入库 −5 入 8 → +3，不提示（就是需求方报的那个 case）',
    previewConfirmNegativeOH({ doc_type: 'RKD', loc_id: 10, lines: [L(1, 80000)] }, nb).length === 0)
  check('负库存行为：入库刚好补平到 0 也不提示（0 不算负）',
    previewConfirmNegativeOH({ doc_type: 'RKD', loc_id: 10, lines: [L(1, 50000)] }, nb).length === 0)
  const short = previewConfirmNegativeOH({ doc_type: 'RKD', loc_id: 10, lines: [L(1, 20000)] }, nb)
  check('负库存行为：入库数量不够补齐（−5+2=−3）仍提示，并给出确认后的值',
    short.length === 1 && short[0].after_i === -30000 && short[0].before_i === -50000)
  check('负库存行为：负数商品出库仍提示（确认不动 OH，旧行为必须保留）',
    previewConfirmNegativeOH({ doc_type: 'CKD', loc_id: 10, lines: [{ sku_id: 3, loc_id: 10, qty_i: 10000 }] },
      [{ sku_id: 3, loc_id: 10, oh_i: -10000 }]).length === 1)
  check('负库存行为：正数商品出库不提示',
    previewConfirmNegativeOH({ doc_type: 'CKD', loc_id: 10, lines: [L(2, 10000)] }, nb).length === 0)
  check('负库存行为：同一商品拆两行各入 3（合计 6）→ 补平，不提示',
    previewConfirmNegativeOH({ doc_type: 'RKD', loc_id: 10, lines: [L(1, 30000), L(1, 30000)] }, nb).length === 0)

  const docsVue = read('src/views/Documents.vue')
  const mobDocs = read('src/mobile/MobileDocs.vue')
  check('负库存：桌面端确认流程改用新口径（不再按「当前 OH<0」一刀切）',
    /previewConfirmNegativeOH\(d, state\.balance\)/.test(docsVue) &&
    !/state\.balance \|\| \[\]\)\.filter\(b => b\.oh_i < 0 && skus\.has/.test(docsVue))
  check('负库存：手机端确认流程同步改（两端不能只改一边）',
    /previewConfirmNegativeOH\(d, state\.balance\)/.test(mobDocs) &&
    /import \{ previewConfirmNegativeOH[,}]/.test(mobDocs) &&
    /negativeTable\(negatives, \{ skus: state\.skus, locations: state\.locations \}\)/.test(mobDocs))
  check('负库存：入库的提示文案要说清「确认后仍是负数」，不能照旧写「涉及负库存」',
    /确认后仍有/.test(docsVue) && /isInbound/.test(docsVue) && /确认后仍有/.test(mobDocs))
}

// 8b. v1.0.30 今日出货详情改版（需求方 2026-12-08 六条）
{
  const dlg = read('src/components/DailyReportDialog.vue')
  const mob = read('src/mobile/MobileDailyReport.vue')
  const useDr = read('src/composables/useDailyReport.js')

  check('出货详情改版：① 「先选司机」在两端都删了（含手机胶囊与「正在往 X 名下加」提示）',
    !/① 先选司机/.test(dlg) && !/正在往/.test(dlg) && !/① 先选司机/.test(mob) &&
    !/m-dr-drv/.test(mob) && !/正在往/.test(mob))

  check('出货详情改版：② 保留两条加客户的途径（资料联想 + 手输名称），两端都有',
    /从客户资料添加/.test(dlg) && /或直接输入名称/.test(dlg) &&
    /customerOptions/.test(dlg) && /addCustom/.test(dlg) &&
    /customerMatches/.test(mob) && /commitPick/.test(mob))

  check('出货详情改版：③ 行内 ✎ 编辑按钮已删除（用户可手输名称，不需要改名）',
    !/✎/.test(dlg) && !/title="改名"/.test(dlg) && !/startEdit/.test(dlg) &&
    !/startEdit/.test(mob) && !/sheetRename/.test(mob) && !/m-dr-rename/.test(mob))

  check('出货详情改版：④ 「重新识别客户」不再灰化（去掉 :disabled="!customers.length"）',
    !/disabled="!customers\.length"[^>]*重新识别客户/.test(dlg) &&
    !/:disabled="!customers\.length"[^>]*@click="resetCustomers"/.test(dlg) &&
    !/:disabled="!customers\.length"[^>]*@click="resetCustomers"/.test(mob) &&
    /onRerecognize/.test(dlg) && /onRerecognize/.test(mob))

  check('出货详情改版：④ 「重新识别客户」会先 refresh 再按报告日期重认（不是只重算本地快照）',
    /async function rerecognizeCustomers \(\)/.test(useDr) &&
    /await actions\.refresh\(\)/.test(useDr) &&
    /shipmentCustomers\(state\.documents, date\.value\)/.test(useDr) &&
    /rerecognizeCustomers/.test(useDr))

  // 行为级验证放在浏览器端（composable 依赖 Vue 的 ref，不能在 Node 直接实例化），
  // 这里只钉住「语义必须是用 refresh 后的服务端数据 + 按报告日期重认」这条契约。
  check('出货详情改版：⑤ 「默认同客户合并」的规则收进小节标题旁的 InfoTip（两端都有）',
    /<InfoTip[^>]*>[^<]*默认同客户合并/.test(dlg) &&
    /<InfoTip[^>]*>[^<]*默认同客户合并/.test(mob) &&
    !/今日出货详情默认<b>同客户合并<\/b>/.test(dlg) &&
    !/今日出货详情默认<b>同客户合并<\/b>/.test(mob))

  check('出货详情改版：⑥ 两条旧备注已删除（「新加的客户先落在这里」/「编号每组各自从 1 开始」）',
    !/新加的客户先落在这里/.test(dlg) && !/不活跃的司机不会出现在这里/.test(dlg) &&
    !/编号每组各自从 1 开始；改派/.test(dlg) &&
    !/新加的客户先落在这里/.test(mob) && !/编号每组从 1 开始；↑↓ 组内调序，⋯ 改名/.test(mob))

  // 这条是给「漏解构」立的桩：v1.0.30 我改了 onRerecognize 去调 rerecognizeCustomers，
  // 却忘了把它加进 useDailyReport() 的解构列表，结果是运行时 ReferenceError、
  // 按钮点了毫无反应——而且所有静态检查全绿。模板里出现的 composable 函数名，
  // 必须同时出现在解构里，否则一定炸。
  const destructs = src => {
    const m = src.match(/const \{([\s\S]*?)\}\s*=\s*useDailyReport\(/)
    return m ? m[1] : ''
  }
  for (const [label, src] of [['桌面端', dlg], ['手机端', mob]]) {
    const d = destructs(src)
    const used = [...src.matchAll(/\b(rerecognizeCustomers|resetPendingAuto|hidePending|pendingHidden|previewSection)\(/g)].map(x => x[1])
    const missing = [...new Set(used)].filter(n => !new RegExp(`\\b${n}\\b`).test(d))
    check(`出货详情改版：${label}用到的 composable 函数都解构出来了（防运行时 ReferenceError）`,
      d.length > 0 && missing.length === 0, missing.join(','))
  }
}

// 8c. v1.0.31 库存口径改名（需求方 2026-12-08）
// 新口径：待入库数量 / 已分配数量 / 可用库存 / 总库存(=可用+已分配，不含待入库)
// 界面上不得出现 PO / OH / SO 缩写；数据库字段名有意保留旧名（见 server/api.js 对照表）。
{
  const fmt = read('src/core/format.js')
  const apiJs = read('server/api.js')
  const scanFiles = [
    'src/views/StockQuery.vue', 'src/views/Dashboard.vue', 'src/views/StockMonitor.vue',
    'src/views/Stocktakes.vue', 'src/views/Logs.vue', 'src/views/Documents.vue',
    'src/mobile/MobileStock.vue', 'src/mobile/MobileOverview.vue', 'src/mobile/MobileDocs.vue',
    'src/mobile/MobileDailyReport.vue', 'src/components/DailyReportDialog.vue',
    'src/core/dailyReportImage.js'
  ]

  check('库存口径：术语单一来源定义了 4 个新名称',
    /pendingIn: '待入库数量'/.test(fmt) && /allocated: '已分配数量'/.test(fmt) &&
    /available: '可用库存'/.test(fmt) && /total: '总库存'/.test(fmt))

  check('库存口径：POOL_LABEL 三个键都翻成新名称（po/oh/so）',
    /po: POOL_TERM\.pendingIn/.test(fmt) && /oh: POOL_TERM\.available/.test(fmt) &&
    /so: POOL_TERM\.allocated/.test(fmt))

  // 总库存必须 = 可用 + 已分配，且不含待入库。这条是需求方明确强调的口径。
  check('库存口径：stockTerms 的总库存 = 可用 + 已分配（不含待入库）',
    /total_i: availableI \+ allocatedI/.test(fmt) && !/total_i:.*pendingIn/.test(fmt))

  // 用户可见文案里不能再有旧术语（注释里作为对照说明是允许的）
  for (const f of scanFiles) {
    const src = read(f)
    // 去掉行注释与块注释后再找，避免把「旧写法是…」这类对照说明误判成违规
    const code = src.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l)).join('\n')
    const bad = []
    if (/待出库/.test(code)) bad.push('待出库')
    if (/现场实物/.test(code)) bad.push('现场实物')
    if (/在手(?!库存)/.test(code)) bad.push('在手')
    if (/待入库(?!数量)/.test(code)) bad.push('待入库(缺数量)')
    check(`库存口径：${f.split('/').pop()} 界面文案无旧术语`, bad.length === 0, bad.join(','))
  }

  check('库存口径：每日报告图片的库存列用新名称且不带英文副表头',
    /label: TERM\.available/.test(read('src/core/dailyReportImage.js')) &&
    /label: TERM\.allocated/.test(read('src/core/dailyReportImage.js')) &&
    /label: TERM\.total/.test(read('src/core/dailyReportImage.js')) &&
    !/sub: 'OH/.test(read('src/core/dailyReportImage.js')))

  check('库存口径：后端加了字段名与界面名称的对照说明（防止后人误以为 po_i 是垃圾）',
    /库存口径对照表/.test(apiJs) && /待入库数量/.test(apiJs) &&
    /可用库存/.test(apiJs) && /已分配数量/.test(apiJs) && /总库存/.test(apiJs))

  check('库存口径：数据库字段名保持旧名未动（本次有意不改，避免迁移生产库）',
    /const POOL_COL = \{ PO: 'po_i', OH: 'oh_i', SO: 'so_i' \}/.test(read('server/db.js')) &&
    /po_i   BIGINT NOT NULL DEFAULT 0/.test(read('server/schema.postgres.sql')))

  check('库存口径：库存监控告警仍按「可用+待入库」判（不能改成只看可用库存，否则在途货天天误报）',
    /const availI = ohI \+ poI/.test(apiJs))
}

// 评审P0-3：草稿编辑会立刻冲回并重施加流水，冻结校验必须先于流水施加，且覆盖全部受影响库位。
// 缺口版本只给 ZHD 查 line_loc_id、DHD 完全不查：把草稿调货单的目标改成已盘点库位，
// 盘点确认时的「账面 = 实盘」自检就会回滚，那张盘点单永远确认不了，关期被 closeBlockers 卡死。
const updateDraftSrc = api.slice(api.indexOf('async function updateDraft'), api.indexOf('async function confirmDocument'))
check('评审P0-3：草稿编辑在施加流水前对全部受影响库位做冻结校验',
  /await assertWritable\(affected, d\.period_id\)/.test(updateDraftSrc) &&
  /d\.loc_id, toLocId/.test(updateDraftSrc) &&
  /l\.loc_id, l\.to_loc_id, l\.line_loc_id/.test(updateDraftSrc) &&
  updateDraftSrc.indexOf('assertWritable') < updateDraftSrc.indexOf('reverseNetEntries'),
  'DHD 分支若漏掉冻结校验，已盘点库位的账面会被草稿编辑改写')

// 评审P0-1：资产页提交函数的本地校验必须先于 saving 置位。
// 置位后遇到校验失败直接 return 会绕过 finally，saving 永久为 true，
// 建档/开单/作废/保存/分类五个弹窗与卡片编辑按钮（:disabled="!isAdmin || saving"）全部置灰，只能刷新页面。
// 「置位紧贴 try」在结构上保证置位之后没有任何早退路径。
const assetsVue = read('src/views/Assets.vue')
const submitterSrc = name => {
  const start = assetsVue.indexOf(`async function ${name} (`)
  return start < 0 ? '' : assetsVue.slice(start, assetsVue.indexOf('\n}\n', start))
}
const assetSubmitters = ['saveEdit', 'submitInbound', 'submitOutbound', 'submitReturn', 'submitVoid', 'submitNewStocktake', 'submitCat', 'submitItem']
const lockedForever = assetSubmitters.filter(n => !/saving\.value = true\s*\n\s*try \{/.test(submitterSrc(n)))
check('评审P0-1：资产提交函数的本地校验先于 saving 置位（置位后不得早退）',
  lockedForever.length === 0 && assetSubmitters.every(n => /finally \{ saving\.value = false \}/.test(submitterSrc(n))),
  `仍会永久锁死按钮：${lockedForever.join('、') || '无'}`)

// 评审P0-2：refresh 无序号、无 in-flight 复用——写操作后 / 日报里 / 登录解锁各拉一次全量快照，
// 响应乱序到达时，先发的旧快照后到会把刚确认的单据回退成草稿；晚到的 401 还会把已重新登录的状态整库清空。
check('评审P0-2：refresh 用递增序号丢弃过期响应（不复用 in-flight Promise）',
  /let refreshSeq = 0/.test(appStore) &&
  /const seq = \+\+refreshSeq/.test(appStore) &&
  /await api\.bootstrap\(opts\)\s*\n\s*if \(seq !== refreshSeq\) return REFRESH_SUPERSEDED/.test(appStore) &&
  /finally \{\s*\n\s*if \(seq === refreshSeq\) state\.refreshing = false/.test(appStore),
  '复用 in-flight 会让写操作之后的调用拿到写之前发出的快照，同样是旧数据')
check('评审P0-2：401 清空前比对请求发起时的 token',
  /const tokenAtStart = getToken\(\)/.test(appStore) &&
  /if \(getToken\(\) !== tokenAtStart\) return null/.test(appStore),
  '锁屏续登 / 重新登录之后，晚到的旧 401 不能清空新状态')
check('评审P0-2：传输层只作废本次请求实际用的 token，过期 401 不再弹锁屏',
  /const usedToken = TOKEN/.test(appApi) &&
  /const stale = TOKEN !== usedToken/.test(appApi) &&
  /if \(!stale\) setToken\(''\)/.test(appApi) &&
  /if \(!retried && !stale &&/.test(appApi) &&
  /if \(TOKEN === usedToken\) setToken\(''\)/.test(appApi),
  '旧请求晚到的 401 会抹掉新会话的 token 并再弹一张锁屏')

// 账号组别（tier1 / tier2）+ 中转页 + VIRTUOSA 展示页
const portalHtml = read('public/portal.html') + read('public/portal-page.js')
const showcaseHtml = read('public/showcase.html')
const nginxConf = read('deploy/nginx.conf')
check('组别：users 表有 tier 列，老库启动时自动补列',
  /tier\s+TEXT NOT NULL DEFAULT 'tier1' CHECK \(tier IN \('tier1','tier2'\)\)/.test(schema) &&
  /canonicalDdl/.test(db) && /reconcileSchemaColumns/.test(db))
check('组别：会话带 tier，登录 / 初始化拿到 tier2 会话都跳中转页',
  /tier: u\.tier === 'tier2' \? 'tier2' : 'tier1'/.test(api) &&
  /const PORTAL_URL = '\/portal\.html'/.test(appStore) &&
  /if \(out\.user\?\.tier === 'tier2'\) \{ leaveForPortal\(\); return false \}/.test(appStore) &&
  /if \(tier === 'tier2'\) \{ leaveForPortal\(\); return \}/.test(appStore),
  'tier2 的 bootstrap 是 404，必须在 refresh 之前就跳走')
check('组别：tier2 访问 WMS 接口一律 404（不得回 403）',
  /const TIER2_PATHS = \[/.test(api) &&
  /user\?\.tier === 'tier2' && !TIER2_PATHS\.some/.test(api) &&
  /throw new ApiError\(`未知接口 \$\{path\}`, 404\)/.test(api),
  '403 等于告诉对方「这里有资源，只是你不能看」')
check('组别：账号列表返回 tier，改组别接口在管理员门禁之后并作废该账号会话',
  /tier: u\.tier === 'tier2' \? 'tier2' : 'tier1',/.test(api) &&
  api.indexOf('setUserTier(Number(m[1]), body, user)', handleStart) > adminGate &&
  /USER_SET_TIER/.test(api) &&
  /<th>组别<\/th>/.test(accountsVue) &&
  /<select v-model="dlg\.form\.tier" class="acc-select">/.test(accountsVue) &&
  /tier1路由至WMS，tier2路由至静态网页展示页面/.test(accountsVue) &&
  /<InfoTip place="left" :width="310">/.test(accountsVue) &&
  /setUserTier: \(id, tier\)/.test(appApi))
check('中转页：清单存服务端，默认一行「小企业WMS示例」，最后一行不可删',
  /CREATE TABLE IF NOT EXISTS portal_items/.test(schema) &&
  /name: '小企业WMS示例', url: '\/showcase\.html'/.test(api) &&
  /n <= 1/.test(api) && /不能删除最后一行/.test(api))
check('中转页：不再显示「以下项目均在开发中」，删行用 DOM API 拼装（不拼 HTML）',
  !/以下项目均在开发中/.test(portalHtml) &&
  /del\.disabled = items\.length <= 1/.test(portalHtml) &&
  !/innerHTML/.test(portalHtml))
check('中转页：删除前必须先问一句「真的要将其从服务器中删除吗？请做好备份」',
  /真的要将其从服务器中删除吗？请做好备份/.test(portalHtml) &&
  /const yes = await askDelete\(name\)/.test(portalHtml) &&
  /if \(!yes\) \{ say\('已取消删除'\); return \}/.test(portalHtml))
check('静态页登录门禁：portal / showcase / hoshi / j10 / photo 由 Node 先规范化路径再校验会话 Cookie，nginx 显式反代并拒绝编码路径',
  /resolveStaticPath\(rawPath\)/.test(serverIndex) &&
  /sessionAlive\(token\)/.test(serverIndex) &&
  /const PROTECTED_EXACT = new Set\(\['\/portal\.html', '\/showcase\.html', '\/hoshi\.html', '\/j10\.html', '\/photo\.html'\]\)/.test(read('server/http-guard.js')) &&
  /PROTECTED_PREFIXES = \['\/showcase\/', '\/downloads\/'\]/.test(read('server/http-guard.js')) &&
  /location = \/portal\.html/.test(nginxConf) &&
  /location = \/showcase\.html/.test(nginxConf) &&
  /location = \/hoshi\.html/.test(nginxConf) &&
  /location = \/j10\.html/.test(nginxConf) &&
  /location = \/photo\.html/.test(nginxConf) &&
  /%2e\|%2f\|%5c/.test(nginxConf) && /\^\[\^\?\]\*/.test(nginxConf),
  'nginx 直接托管 dist，不反代就没有门禁；编码路径也要拦住')
// 2026-12-31 评审整改 P1-3：nginx 受保护前缀改用 `location ^~ /downloads/`（优先于静态资源 404 正则），断言兼容可选 ^~
const downloadsBlock = (nginxConf.match(/location (?:\^~ )?\/downloads\/ \{[\s\S]*?\n\s*\}/) || [''])[0]
check('安卓安装包下载需登录且 tier2 不可下载：/downloads/ 走会话 Cookie 门禁 + 组别判定，nginx 显式反代而非直接托管 dist',
  /PROTECTED_PREFIXES = \['\/showcase\/', '\/downloads\/'\]/.test(read('server/http-guard.js')) &&
  /WMS_ONLY_PREFIXES = \['\/downloads\/'\]/.test(read('server/http-guard.js')) &&
  /sessionCanEnterWms\(token\)/.test(serverIndex) &&
  /found\.session\.tier !== 'tier2'/.test(api) &&
  /proxy_pass http:\/\/127\.0\.0\.1:8787;/.test(downloadsBlock) &&
  /proxy_set_header X-Forwarded-Proto \$scheme;/.test(downloadsBlock) &&
  !/try_files/.test(downloadsBlock),
  'nginx 直接托管 dist 就没有门禁：未登录或 tier2 拿到地址就能直接下走安装包')
check('展示页：12 个特性段落，配图注明为 AI 生成示意图',
  (showcaseHtml.match(/<section class="feature/g) || []).length === 12 &&
  /AI 生成的示意图/.test(showcaseHtml))

// hoshi 展示页：夜空星座风格，刻意与 WMS 展示页（米白底 + 橄榄绿 + 等距插画）完全不同
const hoshiHtml = readIfExists('public/hoshi.html')
if (hoshiHtml === null) skip('hoshi 展示页')
else check('hoshi 展示页：6 个优点，风格与 WMS 展示页不同',
  (hoshiHtml.match(/<article class="star">/g) || []).length === 6 &&
  /--night: #0b0d11/.test(hoshiHtml) &&
  !/#faf6f1|#5e7a45|feature-grid/.test(hoshiHtml))

// 摄影助手展示页：黑白取景器风格，与 WMS（米白 + 橄榄绿）、hoshi（深蓝 + 金）都不同
const photoHtml = readIfExists('public/photo.html')
if (photoHtml === null) skip('摄影助手展示页')
else check('摄影助手展示页：5 个优点，风格与 WMS / hoshi 都不同',
  (photoHtml.match(/<article class="frame">/g) || []).length === 5 &&
  /--paper: #ffffff/.test(photoHtml) &&
  !/#faf6f1|#5e7a45|#0b0d11/.test(photoHtml))

// 歼-10 文案：原样上线，只加返回导航与登录兜底，不动原有版式
const j10Html = (() => {
  const html = readIfExists('public/j10.html')
  const js = readIfExists('public/j10-page.js')
  return html === null || js === null ? null : html + js
})()
if (j10Html === null) skip('歼-10 文案页')
else check('歼-10 文案页：保留原文版式，只加返回导航与登录兜底',
  /视频文案 · 歼-10：中国最具划时代意义的战机/.test(j10Html) &&
  /class="pagenav"/.test(j10Html) &&
  /session-status/.test(j10Html) && /credentials: 'same-origin'/.test(j10Html) &&
  (j10Html.match(/class="page"/g) || []).length === 8)

// 中转页删除：tier2 必须能删任意项目——不按角色、不按组别、不按创建人拦
const delPortalFn = api.slice(api.indexOf('async function deletePortalItem'), api.indexOf('function tokenFrom'))
check('中转页：删除不校验角色 / 组别 / 创建人（tier2 可删任意项目，仅最后一行受保护）',
  /n <= 1/.test(delPortalFn) && !/requireAdmin|\.role|\.tier|created_by/.test(delPortalFn),
  'created_by 只做记录；把权限判断加回来会让 tier2 删不掉别人加的项目')

// 高级功能：管理员与观察者均可见、可进入；首次进入只提醒一次。观察者账号/备份等能力在页面与服务端按角色限制。
check('高级功能：所有已登录角色可见可进入且每次登录只提醒一次；观察者无路由门禁、账号只读本人仅可改密',
  /const visibleNav = computed\(\(\) => NAV\)/.test(appVue) &&
  /warn: true/.test(appVue) &&
  /if \(n\.warn\) warnAdvancedOnce\(\)/.test(appVue) &&
  /v-for="n in visibleNav"/.test(appVue) &&
  !/nav-lock|openGate|gateOpen|gatePin/.test(appVue) &&
  /if \(advancedWarned\.value\) return/.test(appVue) &&
  /高级功能，请谨慎使用/.test(appVue) &&
  /singleButton: true/.test(appVue) &&
  /watch\(\(\) => state\.user\?\.id, \(\) => \{ advancedWarned\.value = false \}\)/.test(appVue) &&
  !/ADV_ROUTES/.test(appStore) &&
  /async backup \(\) \{\s*if \(!isAdmin\.value\)/.test(appStore) &&
  /async backupCreate \(\) \{\s*if \(!isAdmin\.value\)/.test(appStore) &&
  /async backupToLocal \(\) \{\s*if \(!isAdmin\.value\)/.test(appStore) &&
  /if \(!out\?\.local_backup_allowed\) return/.test(appStore) &&
  !/unlockAdvanced|setRouteGuard|advancedUnlocked/.test(appStore + appVue))

// 首次进入不得卡在「加载中」：探针与首屏拉取都要有超时兜底，失败也必须标记就绪
check('启动：初始化带超时兜底，任何失败都不会停在加载转圈',
  /new AbortController\(\)[\s\S]{0,120}setTimeout\(\(\) => probeCtrl\.abort\(\), 5000\)/.test(appStore) &&
  /setTimeout\(\(\) => \{ refreshTimedOut = true; refreshCtrl\.abort\(\) \}, 20000\)/.test(appStore) &&
  /api\.sessionStatus\(\{ signal: probeCtrl\.signal \}\)/.test(appStore) &&
  /actions\.refresh\(\{ signal: refreshCtrl\.signal \}\)/.test(appStore) &&
  /if \(epoch === initEpoch && !state\.ready\) state\.ready = true/.test(appStore) &&
  /notify\('error', e\.message\)[\s\S]{0,160}state\.ready = true/.test(appStore))

// 9. 网页与安卓壳各自独立发版：下载链接与发布文件名都不带版本号，谁也不绑架谁
const uploadPs1 = read('deploy/upload.ps1')
check('安卓安装包下载链接不带版本号：网页与安卓壳独立发版，链接不随网页版本漂移',
  /const apkUrl = encodeURI\('\/downloads\/VIRTUOSA_-手机端\.apk'\)/.test(appVue) &&
  !/VIRTUOSA_-手机端-v\$\{/.test(appVue) &&
  /\$apkDstName = 'VIRTUOSA_-手机端\.apk'/.test(uploadPs1) &&
  !/VIRTUOSA_-手机端-v' \+/.test(uploadPs1),
  '版本号写进链接就等于强迫两端同步发版；装的是哪个版本以 APK 自己的 versionName 为准')

// 10. 部署文件齐备
for (const f of ['README.md', 'LICENSE', '.gitignore', 'deploy/nginx.conf', 'deploy/wms.service', 'deploy/backup.sh']) {
  check('部署文件存在 ' + path.basename(f), fs.existsSync(path.join(ROOT, f)))
}

console.log(`\n结果：${ok} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
