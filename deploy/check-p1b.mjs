// P1-6 ~ P1-12 行为与静态回归自检（资产锁/金额、导入回填锁、PDTZD 豁免、数量上限、
// 账本分页、恢复维护模式/回滚/DDL 列对账）。
// 运行：node deploy/check-p1b.mjs
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const abs = rel => pathToFileURL(path.join(ROOT, rel)).href
process.env.DATABASE_URL ||= 'postgresql://stub:stub@127.0.0.1:5432/stub'

let pass = 0, fail = 0
const check = (n, c, d) => {
  if (c) { pass++; console.log('PASS ' + n) }
  else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')) }
}
const throws400 = fn => {
  try { fn(); return false } catch (e) { return e?.status === 400 }
}

const { parseQty } = await import(abs('server/domain.js'))
const { parseAssetPriceI } = await import(abs('server/asset.js'))
const { parseLedgerQuery } = await import(abs('server/api.js'))
const { schemaColumnSpecs } = await import(abs('server/db.js'))

// ---- P1-10 数量上限 ----
check('P1-10 parseQty：合法数量照常换算', parseQty('0.2') === 2000 && parseQty('-200') === -2000000)
check('P1-10 parseQty：超过安全整数上限被拒 400', throws400(() => parseQty('900719925475')))
check('P1-10 parseQty：超长数字串被拒 400', throws400(() => parseQty('1'.repeat(40))))
check('P1-10 parseQty：小数位超 4 位仍被拒 400', throws400(() => parseQty('0.00001')))
check('P1-10 parseQty：最大安全整数边界可用', parseQty('900719925474') === 9007199254740000)

// ---- P1-7 资产金额 ----
check('P1-7 金额解析：元→×10000 整数', parseAssetPriceI('299.00') === 2990000 && parseAssetPriceI('0') === 0)
check('P1-7 金额解析：空串/负数/超 2 位小数被拒 400',
  throws400(() => parseAssetPriceI('')) && throws400(() => parseAssetPriceI('-1')) &&
  throws400(() => parseAssetPriceI('1.234')))
check('P1-7 金额解析：非数字/超上限被拒 400',
  throws400(() => parseAssetPriceI('abc')) && throws400(() => parseAssetPriceI('900719925475')))

// ---- P1-11 账本分页查询参数 ----
const qDefault = parseLedgerQuery(new URLSearchParams(''))
check('P1-11 账本查询：默认 limit=500 且无边界', qDefault.limit === 500 && qDefault.since === null && qDefault.after === null && qDefault.before === null)
const qSince = parseLedgerQuery(new URLSearchParams('since=2026-12-01T08:00:00%2B08:00'))
check('P1-11 账本查询：since 归一化为 UTC ISO', qSince.since === '2026-12-01T00:00:00.000Z', String(qSince.since))
const cursor = 'c1.' + Buffer.from(JSON.stringify(['2026-12-01T00:00:00.000Z', 42]), 'utf8').toString('base64url')
const qCursor = parseLedgerQuery(new URLSearchParams(`after=${encodeURIComponent(cursor)}&limit=10`))
check('P1-11 账本查询：合法游标解析', qCursor.after?.id === 42 && qCursor.limit === 10)
check('P1-11 账本查询：非法 since 被拒 400', throws400(() => parseLedgerQuery(new URLSearchParams('since=2026-12-01'))))
check('P1-11 账本查询：limit 越界/非整数被拒 400',
  throws400(() => parseLedgerQuery(new URLSearchParams('limit=0'))) &&
  throws400(() => parseLedgerQuery(new URLSearchParams('limit=1001'))) &&
  throws400(() => parseLedgerQuery(new URLSearchParams('limit=abc'))))
check('P1-11 账本查询：坏游标被拒 400', throws400(() => parseLedgerQuery(new URLSearchParams('after=c1.@@@'))))

// ---- P1-12 DDL 列解析（用于备份恢复后缺列对账） ----
const specs = schemaColumnSpecs()
check('P1-12 DDL 列解析：表清单非空', specs.size >= 25, String(specs.size))
check('P1-12 DDL 列解析：普通列完整（含同行多列）',
  specs.get('meta')?.has('key') && specs.get('documents')?.has('effective_period_id') &&
  specs.get('asset_doc_lines')?.has('after_status'))
check('P1-12 DDL 列解析：表级 UNIQUE 不被当成列定义',
  specs.get('partners')?.size === 6 && !specs.get('partners')?.has('UNIQUE'))

// ---- 源码结构断言：防止后续重构把关键保护删掉 ----
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const api = read('server/api.js')
const asset = read('server/asset.js')
const db = read('server/db.js')
const backup = read('server/backup.js')
const assetsVue = read('src/views/Assets.vue')
const docsVue = read('src/views/Documents.vue')

const fnBody = (src, head, next = '\nasync function ') => {
  const i = src.indexOf(head)
  if (i < 0) return ''
  const j = src.indexOf(next, i + head.length)
  return src.slice(i, j < 0 ? undefined : j)
}

// P1-6 资产锁与作废快照一致性
const createDocBody = fnBody(asset, 'async function createAssetDoc', '\nfunction ')
const voidDocBody = fnBody(asset, 'async function voidAssetDoc', '\nfunction ')
check('P1-6 资产单据建单：按 id 排序后 FOR UPDATE 锁资产，避免死锁',
  /\[\.\.\.ids\]\.sort\(\(a, b\) => a - b\)/.test(createDocBody) &&
  /SELECT \* FROM assets WHERE id = \? FOR UPDATE/.test(createDocBody))
check('P1-6 资产作废：锁单据头与资产，且校验 after_* 快照不一致拒绝',
  /SELECT \* FROM asset_docs WHERE id = \? FOR UPDATE/.test(voidDocBody) &&
  /SELECT \* FROM assets WHERE id = \? FOR UPDATE/.test(voidDocBody) &&
  /after_status/.test(voidDocBody) && /after_holder/.test(voidDocBody) &&
  /已被其他单据变更/.test(voidDocBody) && /409/.test(voidDocBody))
check('P1-7 资产金额：前后端都做严格校验',
  /parseAssetPriceI/.test(read('server/asset.js')) &&
  (assetsVue.match(/assetPriceError/g) || []).length >= 3 &&
  /priceErr/.test(assetsVue))

// P1-8 导入回填锁
const importBody = fnBody(api, 'async function importDocuments', '\nasync function updateDraft')
check('P1-8 v1.0.62：通用导入对任何 PDD 在写入循环前整批 409，死回填分支已删除',
  /if \(groups\.some\(g => g\.doc_type === 'PDD'\)\) throw new ApiError\(STOCKTAKE_ONLY_MSG, 409\)/.test(importBody) &&
  importBody.indexOf("g.doc_type === 'PDD'") < importBody.indexOf('for (const g of groups)') &&
  !/pddLocks|STOCKTAKE_IMPORT|UPDATE doc_lines SET counted_qty_i/.test(importBody))

// P1-9 PDTZD 冻结豁免
const helperBody = fnBody(api, 'async function assertPdtzdWritable', '\nasync function ')
const createDocTxBody = fnBody(api, 'async function createDocumentTx', '\nasync function parseLines')
const updateBody = fnBody(api, 'async function updateDraft', '\nasync function confirmDocument')
const confirmBody = fnBody(api, 'async function confirmDocument', '\nasync function suspendDocument')
const blockersBody = fnBody(api, 'async function closeBlockers', '\nasync function openNextPeriod')
check('P1-9 PDTZD 校验：绑定已确认盘点单、库位一致、数量非 0',
  helperBody.includes('assertPdtzdWritable') &&
  /status = \?/.test(helperBody) && /'PDD', 'confirmed'/.test(helperBody) &&
  /盘点调整单的库位必须与被绑定盘点单一致/.test(helperBody) &&
  /盘点调整数量不能为 0/.test(helperBody))
check('P1-9 PDTZD 冻结豁免：仅当冻结源就是绑定盘点单时放行',
  /frozen\.length === 1 && Number\(frozen\[0\]\.id\) === Number\(st\.id\)/.test(helperBody))
check('P1-9 PDTZD 豁免接入建单/改草稿/确认三段',
  /docType === 'PDTZD'\) await assertPdtzdWritable/.test(createDocTxBody) &&
  /d\.doc_type === 'PDTZD'\) await assertPdtzdWritable/.test(updateBody) &&
  /d\.doc_type === 'PDTZD'\) await assertPdtzdWritable/.test(confirmBody))
check('P1-9 关期晚录检查排除绑定本盘点单的手工盘点调整单',
  /AND NOT \(d\.doc_type = 'PDTZD' AND d\.stocktake_id = \?\)/.test(blockersBody) &&
  /Number\(t\.id\)/.test(api))
check('P1-9 前端冻结提示对 PDTZD 同期间同库位绑定做豁免',
  /frozenCheckLocIds/.test(docsVue) && /form\.doc_type === 'PDTZD'/.test(docsVue) &&
  /Number\(t\.period_id\) === Number\(state\.period\?\.id\)/.test(docsVue))

// P1-11 账本分页服务端
const ledgerBody = fnBody(api, 'async function backupLedger', '\nasync function backupRestore')
check('P1-11 账本分页：带 keyset 游标、LIMIT 与 has_more/next 游标返回',
  /ORDER BY at \$\{backward \? 'DESC' : 'ASC'\}, id/.test(ledgerBody) &&
  /LIMIT \?/.test(ledgerBody) && /has_more: hasMore/.test(ledgerBody) &&
  /next_after:/.test(ledgerBody) && /next_before:/.test(ledgerBody))
check('P1-11 账本分页：路由改用 backupLedger；旧 About 死页面已删除，不再作为文档载体',
  /api\/backup\/ledger' && method === 'GET'\) return backupLedger\(url\)/.test(api) &&
  !fs.existsSync(path.join(ROOT, 'src/views/About.vue')))

// P1-12 恢复维护态、迁移失败回滚、DDL 列对账
const restoreBody = fnBody(api, 'async function backupRestore', '\n// ============================================================\n// 备份到本地')
const restoreFenceBody = api.slice(api.indexOf('export async function handleApi'))
check('P1-12 恢复维护态：由 handleApi 外层写栅栏判重/排空，普通/恢复入口最先 503，finally释放',
  /if \(!isRestore\) \{\s*if \(restoring\) throw new ApiError\([^)]*503[^)]*maintenance: true/.test(restoreFenceBody) &&
  /if \(isRestore\)|const isRestore/.test(restoreFenceBody) &&
  /restoring = true/.test(restoreFenceBody) && /await waitForActiveApiDrain\(RESTORE_DRAIN_TIMEOUT_MS\)/.test(restoreFenceBody) &&
  /finally \{[\s\S]*restoring = false[\s\S]*\}/.test(restoreFenceBody))
check('P1-12 恢复失败回滚：migrateCompat 失败调用留底备份回滚并抛 500',
  /await rollbackToSafety\(r\.safety\.name\)/.test(api) &&
  /rollbackAfterRestoreFailure\(r, e\)/.test(restoreBody) &&
  /已自动回滚到恢复前状态/.test(restoreBody))
const rollbackBody = backup.slice(backup.indexOf('export async function rollbackToSafety'), backup.indexOf('export function cleanupExpiredBackups'))
check('P1-12 backup.js 提供独立回滚函数（不再生成嵌套 safety）',
  rollbackBody.length > 0 && /pg_restore/.test(rollbackBody) && !/createBackup/.test(rollbackBody))
check('P1-12 db.js migrateCompat 末尾做 DDL 列对账',
  /await reconcileSchemaColumns\(\)/.test(db) && /canonicalDdl/.test(db) &&
  /export function schemaColumnSpecs/.test(db) &&
  /表 \$\{table\} 缺少主键\/标识列/.test(db))

// ---- 2026-12-31 评审整改：P0-1 / P1-1 ~ P1-4 门禁断言 ----
const serverIndex = read('server/index.js')
const fenceBody = api.slice(api.indexOf('export async function handleApi'))
const restoreAuthBody = api.slice(api.indexOf('async function authorizeRestoreRequest'), api.indexOf('export async function handleApi'))
check('评审P0-1：恢复入口先鉴权后置位，未授权不碰 restoring/实例状态；排空带超时可摘除，超时给 RESTORE_BUSY',
  fenceBody.indexOf('await authorizeRestoreRequest(') > 0 &&
  fenceBody.indexOf('await authorizeRestoreRequest(') < fenceBody.indexOf('restoring = true') &&
  /await waitForActiveApiDrain\(RESTORE_DRAIN_TIMEOUT_MS\)/.test(fenceBody) &&
  /drainWaiters\.splice/.test(api) && /code: 'RESTORE_BUSY'/.test(api) &&
  /preflightAuth\(req\.headers\)/.test(restoreAuthBody) && /user\.role !== 'admin'/.test(restoreAuthBody) &&
  /safeBackupPath\(String\(body\?\.name \|\| ''\)\)/.test(fenceBody))
check('评审P1-1：写请求先 preflightAuth 再 readBody（登录接口除外），未认证不再先收 body',
  /preflightAuth/.test(serverIndex) &&
  serverIndex.indexOf('await preflightAuth(req.headers)') > 0 &&
  serverIndex.indexOf('await preflightAuth(req.headers)') < serverIndex.indexOf('await readBody(req)') &&
  /url\.pathname !== '\/api\/login'/.test(serverIndex))
check('评审P1-2：CSRF 同源校验默认拒绝（缺 Origin 且缺 Sec-Fetch-Site 的 Cookie 写请求 403）',
  /let sameOrigin = false/.test(api) && !/let sameOrigin = true/.test(api) &&
  /assertSameOriginWrite\(req, \{ exempt: publicPath \}\)/.test(api) &&
  /assertSameOriginWrite\(req\)/.test(restoreAuthBody))
check('评审P1-3：缺失静态资源仅无扩展名/.html 回退 SPA；受保护前缀与带扩展名一律 404；/downloads/ 只放 apk/idsig',
  serverIndex.includes("const isPage = !ext || ext === '.html'") &&
  serverIndex.includes('if (target.protected || !isPage)') &&
  serverIndex.includes("!['.apk', '.idsig'].includes") &&
  read('deploy/nginx.conf').includes('location ^~ /downloads/') &&
  read('deploy/nginx.conf').includes('location ^~ /showcase/') &&
  read('deploy/nginx.conf').includes('location ^~ /assets/'))
const buildSh = fs.readFileSync(path.join(ROOT, '..', 'warehouse-cloud-android', 'build.sh'), 'utf8')
check('评审P1-4：安卓构建脚本校验 TRUSTED_HOST 命中 HOST_SUFFIX 规则，未设后缀时派生为业务主机',
  buildSh.includes('HOST_SUFFIX="${TRUSTED_HOST}"') &&
  buildSh.includes('TRUSTED_HOST_LC=') && buildSh.includes('HOST_SUFFIX_LC=') &&
  buildSh.includes('case "$TRUSTED_HOST_LC" in') &&
  buildSh.includes('"$HOST_SUFFIX_LC"|*."$HOST_SUFFIX_LC") ;;'))

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
