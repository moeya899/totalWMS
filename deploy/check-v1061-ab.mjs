#!/usr/bin/env node
// v1.0.61 A/B 批回归：无数据库、无真实外网；纯函数/桩行为 + 关键源码契约。
import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import { fileURLToPath } from 'node:url'
import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc'
import { computePickList } from '../src/core/excel.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const api = read('server/api.js')
const store = read('src/stores/useApp.js')
const stockQuery = read('src/views/StockQuery.vue')
const fn = name => {
  const i = api.indexOf(`async function ${name} (`)
  if (i < 0) return ''
  const j = api.indexOf('\nasync function ', i + 20)
  return api.slice(i, j < 0 ? undefined : j)
}
let pass = 0, fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('PASS ' + name) }
  else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

// ---------- A1 时钟缓存：真实执行 checkClock，桩掉 https.get ----------
const realGet = https.get
let calls = 0
https.get = (url, opts, cb) => {
  calls++
  const req = { on () { return req }, setTimeout () { return req }, destroy () {} }
  const res = { headers: { date: new Date().toUTCString() }, resume () {} }
  queueMicrotask(() => cb(res))
  return req
}
try {
  const clock = await import(new URL(`../server/clock.js?v=${Date.now()}`, import.meta.url).href)
  const get = async () => null
  const run = async () => ({ changes: 1 })
  const a = await clock.checkClock(get, run)
  const b = await clock.checkClock(get, run)
  check('A/新-P2-1：时钟正常(null)时 10 分钟内命中缓存，不重复访问外网',
    a === null && b === null && calls === 1, `calls=${calls}`)
} finally { https.get = realGet }
const clockSrc = read('server/clock.js')
check('A/新-P2-1：检查时间与结果分开保存，正常/离线也记录 netCheckedAt',
  /let netCheckedAt = 0/.test(clockSrc) && /let netResult = null/.test(clockSrc) &&
  /if \(netCheckedAt && Date\.now\(\) - netCheckedAt < CACHE_MS\) return netResult/.test(clockSrc) &&
  !/\blet netCache\b/.test(clockSrc))

// ---------- A3 URL 脱敏 ----------
const { redactUrl } = await import(new URL('../server/redact.js', import.meta.url).href)
check('A/独-P2-1：redactUrl 丢弃 userinfo/query/fragment，只保留协议、主机端口和库名',
  redactUrl('postgresql://wms:secret@db:5432/wms?password=topsecret&sslmode=require#x') === 'postgresql://db:5432/wms' &&
  redactUrl('postgresql://db/wms?password=topsecret') === 'postgresql://db/wms' &&
  redactUrl('postgresql://wms:se/cret@db/wms') === 'postgresql://***')

// ---------- A2/A4/A6/A7/A8 后端小口 ----------
// 2026-12-31 评审整改 P0-1：栅栏已整体移到 handleApi 外层，恢复必须先鉴权、后置位；排空带超时且可摘除 waiter。
// 旧断言仍要求 backupRestore 内部抢占 restoring，与现行实现脱节（长期 FAIL），这里改为守住新不变量。
const restoreFence = api.slice(api.indexOf('export async function handleApi'))
const restoreAuthIdx = restoreFence.indexOf('await authorizeRestoreRequest(')
const restoreSetIdx = restoreFence.indexOf('restoring = true')
check('评审P0-1：handleApi 外层栅栏——先鉴权后置位，排空带超时，finally 释放',
  restoreAuthIdx > 0 && restoreSetIdx > restoreAuthIdx &&
  /waitForActiveApiDrain\(RESTORE_DRAIN_TIMEOUT_MS\)/.test(restoreFence) &&
  /drainWaiters\.splice/.test(api) && /code: 'RESTORE_BUSY'/.test(api) &&
  /finally \{[\s\S]*restoring = false[\s\S]*\}/.test(restoreFence))
check('A/独-P2-7：bootstrap opening 将 period/sku/loc/来源盘点 ID 全转 Number',
  /opening:[\s\S]{0,500}period_id: Number\(o\.period_id\), sku_id: Number\(o\.sku_id\), loc_id: Number\(o\.loc_id\)/.test(api) &&
  /source_stocktake_id: o\.source_stocktake_id == null \? null : Number\(o\.source_stocktake_id\)/.test(api))
check('A/复-P2-5：audit 仅管理员下发，观察者得到空数组',
  /audit: user\.role === 'admin'\s*\n\s*\? \(await all\('SELECT \* FROM audit_log ORDER BY id DESC LIMIT 120'\)\)/.test(api) &&
  /\n\s*: \[\]\s*\n\s*\}\s*\n\}/.test(api))
const ban = fn('setUserBanned')
check('A/复-P2-9：封禁布尔严格解析，false/0/字符串 false 为假，其它非法值 400',
  /body\.banned === 'false'/.test(ban) && /body\.banned === '0'/.test(ban) &&
  /else throw new ApiError\('banned 必须是布尔值（true\/false）', 400\)/.test(ban) && !/!!body\.banned/.test(ban))
const loginFn = fn('login')
check('A/复-P2-8：不存在账号也校验启动时随机生成的 PBKDF2 哑哈希后再统一失败',
  /const DUMMY_PIN_HASH = await hashPin\(crypto\.randomBytes\(18\)\.toString\('hex'\)\)/.test(api) &&
  !/pbkdf2\$\d+\$[0-9a-f]{16,}/i.test(api) &&
  /const pinOk = await verifyPin\(pin, u\?\.pin \|\| DUMMY_PIN_HASH\)/.test(loginFn) &&
  /if \(!u \|\| !pinOk\)/.test(loginFn) && !/if \(!u \|\| !await verifyPin/.test(loginFn))

// ---------- A5 refresh/mutate ----------
check('A/复-P2-7：refresh 被顶掉返回独立标记；mutate 将其当成功，仅真正失败才提示刷新失败',
  /const REFRESH_SUPERSEDED = Symbol\('refresh-superseded'\)/.test(store) &&
  (store.match(/if \(seq !== refreshSeq\) return REFRESH_SUPERSEDED/g) || []).length === 2 &&
  /if \(refreshed === REFRESH_SUPERSEDED\) \{\s*\n\s*notify\('ok'/.test(store) &&
  /else if \(refreshed\) \{\s*\n\s*notify\('ok'/.test(store) &&
  /操作已保存，但界面刷新失败/.test(store))

// ---------- A9 + B1 前端库存查询 ----------
const ledgerComputed = stockQuery.slice(stockQuery.indexOf('const ledgerRows = computed'), stockQuery.indexOf('const pagedLedgerRows'))
check('A/独-P2-6：变动流水卡片使用 tab === ledger，不再挂在分页行 v-else 上',
  /<div class="card" v-if="tab === 'ledger'"/.test(stockQuery) && !/<div class="card" v-else/.test(stockQuery))
check('B/独-P1-8：ledgerRows 不再套余额页商品组合隐藏过滤，余额页仍保留 inCombo',
  /const balanceRows = computed[\s\S]{0,300}if \(!inCombo\(r\)\) return false/.test(stockQuery) &&
  /return rows\s*\n\}/.test(ledgerComputed) && !/ledgerRows[\s\S]{0,500}inCombo/.test(ledgerComputed))
check('B/独-P1-8：流水列表与汇总共用冻结的 doc_type/reason 上下文',
  /doc_type: filters\.doc_type,\s*\n\s*reason: filters\.reason,\s*\n\s*excludeNoise/.test(stockQuery) &&
  /pool: ctx\.pool, doc_type: ctx\.doc_type, reason: ctx\.reason/.test(stockQuery) &&
  /queryLedgerSummary\(\{[\s\S]{0,140}doc_type: ctx\.doc_type, reason: ctx\.reason/.test(stockQuery) &&
  /tab\.value !== 'ledger' && chosenCombo\.value/.test(stockQuery))

// ---------- B 后端锁与查询口径 ----------
const summary = fn('queryLedgerSummary')
check('B/独-P1-8：汇总净额/原始两口径都按 doc_type、reason 过滤，原始口径期末也套过滤',
  /if \(docType\) groups = groups\.filter\(g => g\.doc_type === docType\)/.test(summary) &&
  /if \(reason\) groups = groups\.filter\(g => g\.reason === reason\)/.test(summary) &&
  /if \(docType\) \{ base\.push\('d\.doc_type = \?',?\);? baseArgs\.push\(docType\) \}/.test(summary) &&
  /if \(reason\) \{ base\.push\('l\.reason = \?',?\);? baseArgs\.push\(reason\) \}/.test(summary) &&
  /docType \|\| reason\s*\n\s*\? await sum\('l\.delta_i', \[\], \[\]\)/.test(summary) &&
  /FROM stock_ledger l JOIN documents d ON d\.id = l\.document_id WHERE/.test(summary))
const gated = ['createDocument', 'createStocktake', 'importDocuments', 'updateDraft', 'confirmDocument', 'suspendDocument', 'transferDocument', 'removeDraft']
const missingGate = gated.filter(name => {
  const b = fn(name)
  const tx = b.indexOf('withTx('), gate = b.indexOf('await lockStockWriteGate()')
  return tx < 0 || gate < tx || (b.indexOf('await activePeriod()', tx) >= 0 && gate > b.indexOf('await activePeriod()', tx))
})
check('B/独-P1-10：8 个库存写入口都在 withTx 内、读取 activePeriod 之前拿期间共享闸门', missingGate.length === 0, missingGate.join(','))
const closeFn = fn('openNextPeriod')
check('B/独-P1-10+新-P3-5：openNextPeriod 首先拿排他闸门，唯一索引冲突转 409',
  /withTx\(async \(\) => \{\s*\n\s*\/\/[^\n]*\n\s*await lockPeriodTransition\(\)\s*\n\s*const p1 = await activePeriod/.test(closeFn) &&
  /e\?\.code === '23505'/.test(closeFn) && /one_active_period/.test(closeFn) && /409\)/.test(closeFn))
const createTx = fn('createDocumentTx')
check('B/独-P1-11+新-P3-4：建单先按库位升序加锁，再按 SKU 升序 FOR UPDATE（PDD 锁全部在用 SKU）',
  /await lockStockLocations\(\[locId, toLocId, \.\.\.requestedLocationIds\(body\)\]\)/.test(createTx) &&
  /if \(docType === 'PDD'\)[\s\S]{0,220}SELECT id FROM skus ORDER BY id FOR UPDATE[\s\S]{0,120}else \{\s*\n\s*await lockSkuRowsForWrite\(requestedSkuIds\(body\)\)/.test(createTx))
const lockFns = ['updateDraft', 'confirmDocument', 'suspendDocument', 'transferDocument', 'removeDraft']
check('B/独-P1-11：编辑/确认/悬置/转期/作废均在锁单据后锁受影响库位，再判断冻结/过账',
  lockFns.every(name => {
    const b = fn(name)
    const doc = b.indexOf('await lockDocument(id)'), loc = b.indexOf('await lockStockLocations(')
    return doc > 0 && loc > doc && (b.indexOf('assertWritable(') < 0 || b.indexOf('assertWritable(') > loc)
  }))
check('B/独-P1-11：锁键按 namespace+id，库位 id 升序去重，避免死锁与 nextDocNo 单参数键冲突',
  /STOCK_LOCK_NS = Object\.freeze\(\{ gate: 761001, location: 761002, adminGuard: 761003 \}\)/.test(api) &&
  /async function lockStockLocations \(locIds\) \{\s*\n\s*for \(const id of positiveIntIds\(locIds\)\)/.test(api) &&
  /return \[\.\.\.new Set\(\(values \|\| \[\]\)\.map\(Number\)\.filter\(n => Number\.isInteger\(n\) && n > 0\)\)\]\s*\n\s*\.sort\(\(a, b\) => a - b\)/.test(api) &&
  /pg_advisory_xact_lock_shared\(\?,\?\)/.test(api) && /pg_advisory_xact_lock\(\?,\?\)/.test(api))
check('B/独-P3-1：updateSku 先 FOR UPDATE 锁 SKU 行，再检查是否已有业务引用',
  /async function updateSku \(id, user, body\) \{\s*\n\s*const result = await withTx/.test(api) &&
  /SELECT \* FROM skus WHERE id = \? FOR UPDATE/.test(fn('updateSku')) &&
  fn('updateSku').indexOf('FOR UPDATE') < fn('updateSku').indexOf('EXISTS (SELECT 1 FROM doc_lines') &&
  /if \(d\.doc_type !== 'PDD'\) await lockSkuRowsForWrite\(requestedSkuIds\(body\)\)/.test(fn('updateDraft')) &&
  /await lockSkuRowsForWrite\(groups\.flatMap/.test(fn('importDocuments')))
const setParents = fn('setParentIds')
check('B/新-P3-6：第三批后不再使用全局 familyMap；ZHD 每次校验读取当前已提交父子图',
  !/let familyMap\s*=/.test(read('server/api.js')) &&
  /async function assertConvertWithFreshFamily/.test(read('server/api.js')) &&
  /const graph = await buildFamilyMap\(\)/.test(read('server/api.js')))
check('B/独-P1-11：唯一 PostgreSQL DDL 与 migrateCompat 均补活动盘点唯一索引；旧 SQLite DDL 已删除',
  /CREATE UNIQUE INDEX IF NOT EXISTS one_active_stocktake_per_loc/.test(read('server/schema.postgres.sql')) &&
  !fs.existsSync(path.join(ROOT, 'server/schema.sqlite.sql')) &&
  /canonicalDdl/.test(read('server/db.js')) && /reconcileSchemaColumns/.test(read('server/db.js')))

// ---------- 改过的 SFC 必须可编译 ----------
{
  const rel = 'src/views/StockQuery.vue'
  const source = read(rel)
  const { descriptor, errors } = parse(source, { filename: rel })
  let ok = errors.length === 0
  let detail = errors.map(String).join('; ')
  try {
    const script = compileScript(descriptor, { id: rel })
    const tpl = compileTemplate({ source: descriptor.template.content, filename: rel, id: rel, compilerOptions: { bindingMetadata: script.bindings } })
    if (tpl.errors.length) { ok = false; detail = tpl.errors.map(String).join('; ') }
  } catch (e) { ok = false; detail = e.message }
  check('SFC 编译通过：src/views/StockQuery.vue', ok, detail)
}

// ---------- v1.0.64：代码评审立即批 ----------
const apiIndex = read('src/api/index.js')
const dbSrc = read('server/db.js')
const backupSrc = read('server/backup.js')
check('评审/S1：刷新后不再以内存 token 为空跳过 Cookie 会话探针',
  !/if \(!getToken\(\)\) \{ state\.ready = true; return \}/.test(store) &&
  /async init \(\) \{[\s\S]{0,420}api\.sessionStatus\(/.test(store) &&
  /credentials: 'same-origin'/.test(apiIndex))
check('评审/H1：所有 401 都进入结构化会话分类，不再用中文错误文案过滤',
  /if \(res\.status === 401\) \{\s*\n\s*if \(!stale\) setToken\(''\)\s*\n\s*classifySessionError\(err, data\)/.test(apiIndex) &&
  !/res\.status === 401 && \/会话已超时/.test(apiIndex))
check('评审/M9：改密确认值来自第二次输入，API 不再用 new_pin 自动补齐',
  /changePinAndRelogin \(newPin, oldPin, confirmPin, opts = \{\}\)/.test(store) &&
  /api\.changePin\(oldPin, newPin, confirmPin\)/.test(store) &&
  !/confirm_pin: confirm_pin \?\? new_pin/.test(apiIndex) &&
  /changePinAndRelogin\(newPin\.value, oldPinForChange\.value, confirmPin\.value/.test(read('src/App.vue')) &&
  /changePinAndRelogin\(newPin\.value, oldPinForChange\.value, confirmPin\.value/.test(read('src/mobile/MobileApp.vue')))
check('评审/M19：登录备份弹窗按上海自然日每设备只询问一次，所有退出路径 finally 记忆',
  /getItem\('backupPromptDay'\)/.test(store) && /setItem\('backupPromptDay', today\)/.test(store) &&
  /businessDateKey/.test(store) && /finally \{\s*\n\s*\/\/[^\n]*\n\s*markPrompted\(\)/.test(store))
{
  // 真实执行 store.init()：内存 TOKEN 为空、只有同源 Cookie 响应时，也必须先探 session-status 再 bootstrap。
  const oldFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    if (String(url).endsWith('/api/auth/session-status')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, remaining_ms: 60000, user: { username: 'cookie_user', role: 'admin', tier: 'tier1' } }) }
    }
    if (String(url).endsWith('/api/bootstrap')) {
      return { ok: true, status: 200, json: async () => ({ server_time: new Date().toISOString(), user: { username: 'cookie_user', role: 'admin', tier: 'tier1' }, documents: [], skus: [], locations: [], categories: [], partners: [], balance: [], audit: [] }) }
    }
    if (String(url).endsWith('/api/auth/daily-backup')) {
      // 本行为测试只验证 Cookie 恢复会话；无服务器留存时观察者/不可下载者不会弹保存框。
      return { ok: true, status: 200, json: async () => ({ first_login_backup: null, local_backup_allowed: false }) }
    }
    throw new Error('unexpected fetch ' + url)
  }
  try {
    const storeMod = await import(new URL(`../src/stores/useApp.js?cookie-init=${Date.now()}`, import.meta.url).href)
    await storeMod.actions.init()
    check('评审/S1（行为）：无内存 token 时 init 仍用 Cookie 探针并成功恢复 bootstrap 会话',
      calls[0]?.endsWith('/api/auth/session-status') && calls.some(x => x.endsWith('/api/bootstrap')) &&
      storeMod.state.user?.username === 'cookie_user' && storeMod.state.ready === true, calls.join(' -> '))
  } finally { globalThis.fetch = oldFetch }
}
{
  const b = fn('setUserBanned'); const t = fn('setUserTier')
  check('评审/H3：停用与降组共用管理员集合 advisory 锁，且锁在目标用户行之前',
    /adminGuard: 761003/.test(api) && /pg_advisory_xact_lock\(\?,\?\)', STOCK_LOCK_NS\.adminGuard/.test(api) &&
    b.indexOf('await lockAdminGuard()') > 0 && b.indexOf('await lockAdminGuard()') < b.indexOf('FOR UPDATE') &&
    t.indexOf('await lockAdminGuard()') > 0 && t.indexOf('await lockAdminGuard()') < t.indexOf('FOR UPDATE'))
  const pinFn = fn('setUserPin')
  const verifyAt = pinFn.indexOf("await verifyOperatorPin(body, user, 'USER_SET_PIN_FAILED')")
  check('评审/H2：setUserPin 当前口令校验与失败审计在事务外，成功写入仍在事务内',
    verifyAt > 0 && verifyAt < pinFn.indexOf('return withTx') && pinFn.indexOf('verifyOperatorPin', verifyAt + 32) < 0)
  check('评审/M1：登录锁定到期后下一次失败从 1 重新计数',
    /const count = \(prev\.until > 0 && prev\.until <= now\) \? 1 : prev\.count \+ 1/.test(api))
}
check('评审/M4：旧备份只允许重建会话/中转配置/序号表，含业务数据的 drivers、sku_photos、asset_* 缺失必须拒绝',
  /export const REBUILDABLE_TABLES = new Set\(\[[\s\S]{0,420}'sessions', 'portal_items', 'asset_seq'[\s\S]{0,20}\]\)/.test(dbSrc) &&
  !/REBUILDABLE_TABLES = new Set\(\[[\s\S]{0,300}'drivers'/.test(dbSrc) &&
  /REBUILDABLE_TABLES/.test(backupSrc))
check('评审/M8：备份目录 0700、dump/临时文件/侧挂 0600，systemd 设置 UMask',
  /mkdirSync\(BACKUP_DIR, \{ recursive: true, mode: 0o700 \}\)/.test(backupSrc) &&
  /openSync\(dest, 'wx', 0o600\)/.test(backupSrc) &&
  /createWriteStream\(tmp, \{ flags: 'wx', mode: 0o600 \}\)/.test(backupSrc) &&
  /writeFileSync\(sidecarPathOf\(file\)[\s\S]{0,120}mode: 0o600/.test(backupSrc) &&
  /UMask=0027/.test(read('deploy/wms.service')))
check('v1.0.68 说明收敛：Masters.vue 的规则提示改为 InfoTip，不再使用可关闭 HintBar',
  /import InfoTip from '\.\.\/components\/InfoTip\.vue'/.test(read('src/views/Masters.vue')) &&
  !/HintBar/.test(read('src/views/Masters.vue')))
check('备份/每日首次会话：Cookie 恢复初始化也会领取当天首次登录备份（不只 POST /login 才触发）',
  /path === '\/api\/auth\/daily-backup' && method === 'POST'\) return claimDailyBackup\(user\)/.test(api) &&
  /dailyBackup: \(\) => request\('POST', '\/auth\/daily-backup', \{\}\)/.test(apiIndex) &&
  /async claimDailyBackup \(\)[\s\S]{0,300}api\.dailyBackup\(\)[\s\S]{0,220}offerLoginBackup\(out\)/.test(store) &&
  /if \(!refreshTimedOut && state\.user\) await actions\.claimDailyBackup\(\)/.test(store) &&
  /Environment=PATH=\/usr\/lib\/postgresql\/16\/bin:/.test(read('deploy/wms.service')))

// 合并拣货页即使尚未加入任何单据，也会立即 computePickList 渲染预览；这里必须不抛错。
{
  const base = { categories: [{ id: 1, name: 'A', sort_order: 0 }],
    skus: [{ id: 1, code: 'S1', name: 'S', category_id: 1, sort_order: 0, unit: '个', active: 1 }],
    partners: [], documents: [], statuses: [], categoryIds: [], partnerIds: [], rowMode: 'customer_each',
    withCategoryRow: false, onlyNonEmpty: true, showNote: false, showRowTotal: false, comboSeperate: false,
    comboSeparate: false, skuIds: [], comboName: '', title: '0 张出库单' }
  let ok = true, detail = ''
  try { ok = computePickList(base).docCount === 0 } catch (e) { ok = false; detail = e.message }
  check('合并拣货：未加入任何单据时 computePickList 不抛 ReferenceError，页面不白屏', ok, detail)
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
