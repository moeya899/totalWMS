#!/usr/bin/env node
/**
 * 真库端到端回归：建基础资料 → 五种单据 → 盘点 → 关期 → 校验期初。
 *
 * 为什么必须有这个脚本：deploy/ 下其它 check-*.mjs 都是源码正则扫描或打桩执行，
 * 没有一条 SQL 真的发给过 PostgreSQL。而关期失败（period_opening / period_anchors
 * 被追加 RETURNING id，42703）这类问题只有真库才暴露。
 *
 * 用法：
 *   E2E_DATABASE_URL='postgresql://wms:pw@127.0.0.1:5432/wms_e2e' node deploy/test-e2e.mjs
 *
 * 安全阀：
 *   · 库名必须含 e2e / test，否则拒绝执行（怕把正式库清空）；
 *   · 确认要跑其它库，加 --force；
 *   · schema 只含 CREATE ... IF NOT EXISTS（无 DROP），不会清空既有数据；但脚本会写入测试数据，
 *     并在登录时触发自动备份（BACKUP_DIR 已隔离到临时目录），仍必须使用独立测试库。
 *
 * 前置：本机已 npm install（需要 pg），能连到目标库。
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DB = process.env.E2E_DATABASE_URL || ''
const FORCE = process.argv.includes('--force')
const PORT = Number(process.env.E2E_PORT || 8799)
const BASE = `http://127.0.0.1:${PORT}`
const BOOT_PIN = 'Boot12345'      // 空库初始化口令（WMS_BOOTSTRAP_PIN，8 位）
const NEW_PIN = 'WmsTest2026'     // 首登强制改密后的口令

let pass = 0
let fail = 0
let skip = 0
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('  PASS ' + name) }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  :: ' + detail : '')) }
}
const skipped = (name, why) => { skip++; console.log('  SKIP ' + name + '  :: ' + why) }

if (!DB) {
  console.error('缺少 E2E_DATABASE_URL。示例：\n  E2E_DATABASE_URL=postgresql://wms:pw@127.0.0.1:5432/wms_e2e node deploy/test-e2e.mjs')
  process.exit(1)
}
const dbName = (() => { try { return new URL(DB).pathname.replace(/^\//, '') } catch { return '' } })()
if (!FORCE && !/e2e|test/i.test(dbName)) {
  console.error(`拒绝执行：目标库「${dbName}」名称不含 e2e / test，怕误清正式库。确认无误请加 --force。`)
  process.exit(1)
}

// ---------------------------------------------------------------- 准备数据库
const client = new pg.Client({ connectionString: DB })
await client.connect()
const schema = fs.readFileSync(path.join(ROOT, 'server/schema.postgres.sql'), 'utf8')
// schema 只含 CREATE ... IF NOT EXISTS（无 DROP）：重复执行安全，但不会清空既有数据，
// 因此目标库必须是独立测试库（库名含 e2e / test，见上方安全阀）。
await client.query(schema)
const q = async (sql, args) => (await client.query(sql, args)).rows
const setMeta = async (k, v) => { await client.query('UPDATE meta SET value = $1 WHERE key = $2', [v, k]) }

// ---------------------------------------------------------------- 起服务
// 关键：把 BACKUP_DIR 指到临时目录。
// 登录接口会触发「每日首次登录自动备份」，而备份目录是进程级配置、与数据库无关。
// 不隔离的话，跑一次 e2e 就会把测试库的 dump 写进正式库的 backups/，
// 在「日志与备份」里显示成一份 40KB 的「登录自动备份」，和正式备份混在一起，
// 手滑点「恢复」就是拿空库覆盖生产。（2026-12-06 已实际发生过一次）
const E2E_BACKUP_DIR = path.join(os.tmpdir(), `wms-e2e-backups-${process.pid}`)
fs.rmSync(E2E_BACKUP_DIR, { recursive: true, force: true })

const child = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    DATABASE_URL: DB,
    PORT: String(PORT),
    WMS_BOOTSTRAP_PIN: BOOT_PIN,
    BACKUP_DIR: E2E_BACKUP_DIR
  },
  stdio: ['ignore', 'pipe', 'pipe']
})
let serverLog = ''
child.stdout.on('data', d => { serverLog += d })
child.stderr.on('data', d => { serverLog += d })
const killServer = () => { try { child.kill('SIGTERM') } catch {} }

// ---------------------------------------------------------------- HTTP 封装
let token = ''
async function call (method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: 'Bearer ' + token } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}
const login = async pin => {
  const r = await call('POST', '/api/login', { username: 'admin', pin })
  if (r.status === 200 && r.json?.token) token = r.json.token
  return r
}
const docOf = (boot, docNo) => (boot.documents || []).find(d => d.doc_no === docNo)
const balOf = (boot, skuId, locId) => (boot.balance || []).find(b => b.sku_id === skuId && b.loc_id === locId)

try {
  // 等服务监听
  let up = false
  for (let i = 0; i < 60; i++) {
    try { await fetch(BASE + '/api/auth/session-status'); up = true; break } catch { await new Promise(r => setTimeout(r, 250)) }
  }
  if (!up) throw new Error('服务未在 15 秒内监听 ' + PORT + '\n' + serverLog)

  // ============================================================ 1. 认证
  console.log('\n[1] 认证与口令规则（已取消强制改密状态）')
  let r = await login(BOOT_PIN)
  ok('空库用 WMS_BOOTSTRAP_PIN 登录成功', r.status === 200, JSON.stringify(r.json))
  ok('返回 must_change_pin=false（不再有待改密状态）', r.json?.must_change_pin === false)

  r = await call('POST', '/api/auth/change-pin', { old_pin: BOOT_PIN, new_pin: '1', confirm_pin: '1' })
  ok('1 位口令被拒绝（≥8 位）', r.status === 400 || r.status === 422, `status=${r.status} ${JSON.stringify(r.json)}`)

  r = await call('POST', '/api/auth/change-pin', { old_pin: BOOT_PIN, new_pin: 'aaaaaaaa', confirm_pin: 'aaaaaaaa' })
  ok('纯重复字符口令被拒绝', r.status === 400, `status=${r.status}`)

  r = await call('POST', '/api/auth/change-pin', { old_pin: BOOT_PIN, new_pin: NEW_PIN, confirm_pin: NEW_PIN })
  ok('合法新口令改密成功', r.status === 200, JSON.stringify(r.json))

  r = await call('GET', '/api/bootstrap')
  ok('改密后旧 token 立即失效', r.status === 401, `status=${r.status}`)

  r = await login(NEW_PIN)
  ok('新口令可登录', r.status === 200 && !!r.json?.token)

  // ============================================================ 2. 基础资料
  console.log('\n[2] 基础资料')
  const mk = async (p, body, name) => {
    const out = await call('POST', p, body)
    ok(name, out.status === 200, `${out.status} ${JSON.stringify(out.json)}`)
    return out
  }
  await mk('/api/categories', { code: 'C1', name: '测试类别' }, '建类别')
  await mk('/api/skus', { code: 'SKU-A', name: '测试商品A', spec: '500g', unit: '袋' }, '建商品A')
  await mk('/api/skus', { code: 'SKU-B', name: '测试商品B', spec: '1kg', unit: '箱' }, '建商品B')
  await mk('/api/partners', { code: 'SUP1', name: '测试供应商', kind: 'supplier' }, '建供应商')
  await mk('/api/partners', { code: 'CUS1', name: '测试客户', kind: 'customer' }, '建客户')
  await mk('/api/locations', { code: 'L1', name: '库位1' }, '建库位1')
  await mk('/api/locations', { code: 'L2', name: '库位2' }, '建库位2')

  let boot = (await call('GET', '/api/bootstrap')).json
  const skuA = boot.skus.find(s => s.code === 'SKU-A')?.id
  const skuB = boot.skus.find(s => s.code === 'SKU-B')?.id
  const sup = boot.partners.find(p => p.code === 'SUP1')?.id
  const cus = boot.partners.find(p => p.code === 'CUS1')?.id
  const loc1 = boot.locations.find(l => l.code === 'L1')?.id
  const loc2 = boot.locations.find(l => l.code === 'L2')?.id
  ok('基础资料 id 全部就位', !!(skuA && skuB && sup && cus && loc1 && loc2), JSON.stringify({ skuA, skuB, sup, cus, loc1, loc2 }))

  // ============================================================ 3. 入库
  console.log('\n[3] 入库单 RKD')
  r = await call('POST', '/api/documents', {
    doc_type: 'RKD', loc_id: loc1, partner_id: sup,
    lines: [{ sku_id: skuA, qty: '10' }]
  })
  ok('建入库单', r.status === 200 && r.json?.id, JSON.stringify(r.json))
  const rkd = r.json?.id

  boot = (await call('GET', '/api/bootstrap')).json
  let b = balOf(boot, skuA, loc1)
  ok('草稿入库：PO=10 OH=0', b && b.po_i === 100000 && b.oh_i === 0, JSON.stringify(b))

  r = await call('POST', `/api/documents/${rkd}/confirm`, {})
  ok('确认入库单', r.status === 200, JSON.stringify(r.json))
  boot = (await call('GET', '/api/bootstrap')).json
  b = balOf(boot, skuA, loc1)
  ok('确认后：PO=0 OH=10', b && b.po_i === 0 && b.oh_i === 100000, JSON.stringify(b))

  // ============================================================ 4. 出库 + 防负
  console.log('\n[4] 出库单 CKD 与防负库存')
  r = await call('POST', '/api/documents', {
    doc_type: 'CKD', loc_id: loc1, partner_id: cus, lines: [{ sku_id: skuA, qty: '3' }]
  })
  ok('建出库单', r.status === 200, JSON.stringify(r.json))
  await call('POST', `/api/documents/${r.json.id}/confirm`, {})
  boot = (await call('GET', '/api/bootstrap')).json
  b = balOf(boot, skuA, loc1)
  ok('出库 3 后 OH=7', b && b.oh_i === 70000, JSON.stringify(b))

  // 关掉"允许负库存"，超量出库必须 409 且不动账
  await setMeta('allow_negative_stock', '0')
  r = await call('POST', '/api/documents', {
    doc_type: 'CKD', loc_id: loc1, partner_id: cus, lines: [{ sku_id: skuA, qty: '999' }]
  })
  ok('禁止负库存时超量出库被拒（409/400）', [400, 409].includes(r.status), `${r.status} ${JSON.stringify(r.json)}`)
  boot = (await call('GET', '/api/bootstrap')).json
  b = balOf(boot, skuA, loc1)
  ok('被拒后余额未变（OH=7）', b && b.oh_i === 70000, JSON.stringify(b))
  await setMeta('allow_negative_stock', '1')

  // ============================================================ 5. 调货
  console.log('\n[5] 调货单 DHD')
  r = await call('POST', '/api/documents', {
    doc_type: 'DHD', loc_id: loc1, to_loc_id: loc2, lines: [{ sku_id: skuA, qty: '2' }]
  })
  ok('建调货单', r.status === 200, JSON.stringify(r.json))
  await call('POST', `/api/documents/${r.json.id}/confirm`, {})
  boot = (await call('GET', '/api/bootstrap')).json
  const b1 = balOf(boot, skuA, loc1); const b2 = balOf(boot, skuA, loc2)
  ok('调货后 L1=5 L2=2', b1?.oh_i === 50000 && b2?.oh_i === 20000, JSON.stringify({ b1, b2 }))

  // ============================================================ 6. 盘点 + 关期
  console.log('\n[6] 盘点 PDD → 关期')
  // 盘点单只允许从盘点工作台专用接口写入；通用单据入口必须返回 409。
  r = await call('POST', '/api/documents', { doc_type: 'PDD', loc_id: loc2, note: '旁路建盘点单' })
  ok('通用建单接口拒绝创建 PDD（409）', r.status === 409, `${r.status} ${JSON.stringify(r.json)}`)
  r = await call('POST', '/api/documents/import', { groups: [{ doc_type: 'PDD', loc_id: loc2, lines: [{ sku_id: skuA, counted_qty: '5' }] }] })
  ok('通用批量导入接口拒绝 PDD（409）', r.status === 409, `${r.status} ${JSON.stringify(r.json)}`)
  const stocktake = async (loc, actual) => {
    const made = await call('POST', '/api/stocktakes', { loc_id: loc, note: 'e2e 盘点' })
    if (made.status !== 200) return made
    const bb = (await call('GET', '/api/bootstrap')).json
    const doc = docOf(bb, made.json.doc_no)
    if (!doc) return { status: 500, json: { error: 'bootstrap 里找不到盘点单 ' + made.json.doc_no } }
    const counted = {}
    for (const l of doc.lines || []) counted[l.id] = String(l.sku_id === skuA ? actual : 0)
    // 单据录入页的通用保存/确认/删除接口不能再操作盘点单。
    const blockedSave = await call('PUT', `/api/documents/${doc.id}`, { counted })
    const blockedConfirm = await call('POST', `/api/documents/${doc.id}/confirm`, {})
    const blockedDelete = await call('DELETE', `/api/documents/${doc.id}`, {})
    ok(`通用接口拒绝保存/确认/删除 PDD（${made.json.doc_no}）`,
      blockedSave.status === 409 && blockedConfirm.status === 409 && blockedDelete.status === 409,
      JSON.stringify([blockedSave.status, blockedConfirm.status, blockedDelete.status]))
    const upd = await call('PUT', `/api/stocktakes/${doc.id}/counted`, { counted })
    if (upd.status !== 200) return upd
    return call('POST', `/api/stocktakes/${doc.id}/confirm`, {})
  }

  r = await stocktake(loc2, '5')
  ok('盘点单 L2 确认（账 2 实 5）', r.status === 200, JSON.stringify(r.json))
  boot = (await call('GET', '/api/bootstrap')).json
  const adj = (boot.documents || []).find(d => d.doc_type === 'PDTZD')
  ok('自动生成盘点调整单', !!adj, (boot.documents || []).map(d => d.doc_type).join(','))
  ok('L2 调整后 OH=5', balOf(boot, skuA, loc2)?.oh_i === 50000, JSON.stringify(balOf(boot, skuA, loc2)))

  // 手工盘点调整草稿（绑定刚才确认的 L2 盘点单）可以安全撤回；作废后不得堵住结账自检。
  boot = (await call('GET', '/api/bootstrap')).json
  const pdd2 = boot.documents.find(d => d.doc_type === 'PDD' && d.status === 'confirmed' && Number(d.loc_id) === Number(loc2))
  r = await call('POST', '/api/documents', {
    doc_type: 'PDTZD', loc_id: loc2, stocktake_id: pdd2?.id, note: 'e2e 误建调整草稿',
    lines: [{ sku_id: skuA, qty: '1' }]
  })
  ok('新建绑定已确认盘点单的手工调整草稿', r.status === 200 && r.json?.id, `${r.status} ${JSON.stringify(r.json)}`)
  const manualAdjId = r.json?.id
  boot = (await call('GET', '/api/bootstrap')).json
  ok('手工调整草稿立即加 OH +1', balOf(boot, skuA, loc2)?.oh_i === 60000, JSON.stringify(balOf(boot, skuA, loc2)))
  r = await call('DELETE', `/api/documents/${manualAdjId}`, {})
  ok('绑定本源的手工调整草稿可作废撤回', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
  boot = (await call('GET', '/api/bootstrap')).json
  const voidedAdj = boot.documents.find(d => d.id === manualAdjId)
  ok('撤回后单据 voided、OH 回到 5', voidedAdj?.status === 'voided' && balOf(boot, skuA, loc2)?.oh_i === 50000,
    JSON.stringify({ status: voidedAdj?.status, bal: balOf(boot, skuA, loc2) }))

  // L1：先保存与账面一致的实盘数，再人为制造 OH 漂移。无差额时也必须做一致性自检并回滚。
  const made1 = await call('POST', '/api/stocktakes', { loc_id: loc1, note: 'e2e 零差额自检' })
  ok('工作台创建 L1 盘点单', made1.status === 200, JSON.stringify(made1.json))
  boot = (await call('GET', '/api/bootstrap')).json
  const pdd1 = docOf(boot, made1.json.doc_no)
  const counted1 = {}
  for (const l of pdd1?.lines || []) counted1[l.id] = String(l.sku_id === skuA ? '5' : 0)
  r = await call('PUT', `/api/stocktakes/${pdd1.id}/counted`, { counted: counted1 })
  ok('工作台保存 L1 实盘数', r.status === 200, JSON.stringify(r.json))
  await q('UPDATE stock_balance SET oh_i = oh_i + 10000 WHERE sku_id = $1 AND loc_id = $2', [skuA, loc1])
  r = await call('POST', `/api/stocktakes/${pdd1.id}/confirm`, {})
  ok('实盘=快照但 OH 被篡改：零差额自检仍拦截并回滚', r.status === 400 && /不一致/.test(r.json?.error || ''), `${r.status} ${JSON.stringify(r.json)}`)
  await q('UPDATE stock_balance SET oh_i = oh_i - 10000 WHERE sku_id = $1 AND loc_id = $2', [skuA, loc1])
  boot = (await call('GET', '/api/bootstrap')).json
  ok('自检回滚后 L1 盘点仍为草稿、OH 恢复', docOf(boot, made1.json.doc_no)?.status === 'draft' && balOf(boot, skuA, loc1)?.oh_i === 50000,
    JSON.stringify({ status: docOf(boot, made1.json.doc_no)?.status, bal: balOf(boot, skuA, loc1) }))
  r = await call('POST', `/api/stocktakes/${pdd1.id}/confirm`, {})
  ok('恢复一致后 L1 盘点确认成功（账 5 实 5）', r.status === 200 && /账实相符/.test(r.json?.message || ''), JSON.stringify(r.json))

  // 关期时刻不能在未来；非法格式/未来日期均在事务前被拦截。
  r = await call('POST', '/api/periods/open', { end_at: new Date(Date.now() + 86400000).toISOString() })
  ok('未来结束时刻被拦截（400）', r.status === 400 && /晚于当前/.test(r.json?.error || ''), `${r.status} ${JSON.stringify(r.json)}`)
  r = await call('POST', '/api/periods/open', { end_at: 'not-a-date' })
  ok('非法结束时刻格式被拦截（400）', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)
  const stillP1 = await q("SELECT id FROM periods WHERE status = 'active'")
  ok('被拦截后当前期间仍为原期', stillP1.length === 1 && Number(stillP1[0].id) === 1, JSON.stringify(stillP1))

  // 这是本轮的核心回归：period_opening / period_anchors 的 INSERT
  r = await call('POST', '/api/periods/open', {})
  ok('关期成功（不复现 column "id" does not exist）', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)

  const periods = await q('SELECT seq, status FROM periods ORDER BY seq')
  ok('第 1 期已关、第 2 期已开', periods.length === 2 && periods[0].status === 'closed' && periods[1].status === 'active', JSON.stringify(periods))

  const opening = await q('SELECT COUNT(*)::int AS n FROM period_opening')
  ok('期初快照有数据（period_opening 写入成功）', opening[0].n >= 2, JSON.stringify(opening))
  const anchors = await q('SELECT COUNT(*)::int AS n, COALESCE(SUM(counted_lines),0)::int AS lines FROM period_anchors')
  ok('期间锚点有数据（period_anchors 写入成功）', anchors[0].n === 2 && anchors[0].lines > 0, JSON.stringify(anchors))

  const sumOh = await q(`SELECT COALESCE(SUM(qty_i),0)::bigint AS s FROM period_opening`)
  boot = (await call('GET', '/api/bootstrap')).json
  const liveOh = (boot.balance || []).reduce((a, x) => a + x.oh_i, 0)
  ok('期初合计 = 当前在手合计', Number(sumOh[0].s) === liveOh, JSON.stringify({ opening: sumOh[0].s, live: liveOh }))

  r = await call('POST', '/api/documents', {
    doc_type: 'RKD', loc_id: loc1, partner_id: sup, lines: [{ sku_id: skuA, qty: '1' }]
  })
  ok('新期间可继续建单', r.status === 200, JSON.stringify(r.json))
  const newPeriod = await q(`SELECT id FROM periods WHERE seq = 2`)
  const nd = await q('SELECT period_id FROM documents WHERE id = $1', [r.json.id])
  ok('新单归属第 2 期', Number(nd[0].period_id) === Number(newPeriod[0].id), JSON.stringify(nd))

  // ============================================================ 6.1 手机草稿编辑边界（P1-5 / P1-6）
  console.log('\n[6.1] 手机草稿编辑的服务端边界')
  boot = (await call('GET', '/api/bootstrap')).json
  const balBeforeMobile = JSON.stringify(balOf(boot, skuA, loc1) || null)
  r = await call('POST', '/api/documents', {
    doc_type: 'RKD', loc_id: loc1, partner_id: sup, note: '手机编辑原单',
    lines: [{ sku_id: skuA, qty: '2' }]
  })
  ok('建手机编辑夹具草稿', r.status === 200 && r.json?.id, `${r.status} ${JSON.stringify(r.json)}`)
  const mobileDraft = r.json?.id
  r = await call('PUT', `/api/documents/${mobileDraft}`, {
    doc_type: 'RKD', loc_id: loc1, partner_id: sup, link_doc_id: null, note: '只改备注',
    lines: [{ sku_id: skuA, qty: '2' }]
  })
  ok('P1-5 同类型同库位保存成功', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
  r = await call('PUT', `/api/documents/${mobileDraft}`, {
    doc_type: 'RKD', loc_id: loc2, partner_id: sup, link_doc_id: null, note: '越权改库位',
    lines: [{ sku_id: skuA, qty: '2' }]
  })
  ok('P1-5 编辑时篡改库位返回 409', r.status === 409, `${r.status} ${JSON.stringify(r.json)}`)
  r = await call('PUT', `/api/documents/${mobileDraft}`, {
    doc_type: 'CKD', loc_id: loc1, partner_id: cus, link_doc_id: null, note: '越权改类型',
    lines: [{ sku_id: skuA, qty: '2' }]
  })
  ok('P1-5 编辑时篡改单据类型返回 409', r.status === 409, `${r.status} ${JSON.stringify(r.json)}`)
  boot = (await call('GET', '/api/bootstrap')).json
  const keptDraft = (boot.documents || []).find(d => Number(d.id) === Number(mobileDraft))
  ok('P1-5 被拒后单头与备注保持原值',
    keptDraft?.doc_type === 'RKD' && Number(keptDraft?.loc_id) === Number(loc1) && keptDraft?.note === '只改备注',
    JSON.stringify(keptDraft))

  r = await call('POST', '/api/documents', {
    doc_type: 'RKD', loc_id: loc1, partner_id: sup, link_doc_id: mobileDraft, note: '带链接草稿',
    lines: [{ sku_id: skuA, qty: '1' }]
  })
  ok('P1-6 建带链接单据的草稿', r.status === 200 && r.json?.id, `${r.status} ${JSON.stringify(r.json)}`)
  const linkedDraft = r.json?.id
  r = await call('PUT', `/api/documents/${linkedDraft}`, {
    doc_type: 'RKD', loc_id: loc1, partner_id: sup, link_doc_id: mobileDraft, note: '手机只改备注',
    lines: [{ sku_id: skuA, qty: '1' }]
  })
  ok('P1-6 手机原样回传链接：保存成功', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
  boot = (await call('GET', '/api/bootstrap')).json
  const linkedAfter = (boot.documents || []).find(d => Number(d.id) === Number(linkedDraft))
  ok('P1-6 保存后 link_doc_id 仍指向原单',
    Number(linkedAfter?.link_doc_id) === Number(mobileDraft), JSON.stringify(linkedAfter))
  const delLinked = await call('DELETE', `/api/documents/${linkedDraft}`, {})
  const delMobile = await call('DELETE', `/api/documents/${mobileDraft}`, {})
  ok('P1-5/P1-6 清理夹具草稿', delLinked.status === 200 && delMobile.status === 200,
    `${delLinked.status}/${delMobile.status}`)
  boot = (await call('GET', '/api/bootstrap')).json
  ok('P1-5/P1-6 清理后库存恢复', JSON.stringify(balOf(boot, skuA, loc1) || null) === balBeforeMobile,
    JSON.stringify({ before: balBeforeMobile, after: balOf(boot, skuA, loc1) }))

  // ============================================================ 7. 资产模块
  console.log('\n[7] 资产模块')
  let as = (await call('GET', '/api/assets/state')).json
  ok('资产状态接口可读', Array.isArray(as?.assets) && Array.isArray(as?.cats) && Array.isArray(as?.customers))

  r = await call('POST', '/api/assets/categories', { code: 'AQ', name: '测试资产类' })
  ok('建资产分类', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
  const assetCat = (await call('GET', '/api/assets/state')).json.cats.find(c => c.code === 'AQ')

  r = await call('POST', '/api/assets/items', { categoryId: assetCat?.id, name: '鼠标' })
  ok('建资产名称（缩写自动）', r.status === 200 && /^[A-Z]+$/.test(r.json?.abbr || ''), JSON.stringify(r.json))
  const assetItem = (await call('GET', '/api/assets/state')).json.items.find(i => i.category_id === assetCat?.id && i.name === '鼠标')

  r = await call('POST', '/api/assets', {
    itemId: assetItem?.id, locId: loc1, model: 'M330', sn: 'E2E-ASSET-001', brand: '罗技',
    spec: '', acquiredAt: '2026-04-01', priceYuan: '99.50',
    appearance: 'minor', func_state: 'runnable', inspection: 'ok', accessories: 'complete',
    remark: 'e2e 到场验收：通电开机自检正常，性能合格'
  })
  ok('建档成功', r.status === 200 && /^ZC-AQ-SB-\d{2}-\d{4}$/.test(r.json?.asset_no || ''), JSON.stringify(r.json))
  const asset1 = r.json
  as = (await call('GET', '/api/assets/state')).json
  const a1 = as.assets.find(x => x.id === asset1.id)
  ok('资产初始在库且库位正确', a1?.status === 'in_stock' && a1?.loc_id === Number(loc1), JSON.stringify(a1))
  ok('P1-05 建档：明确声明 ok/runnable 且建卡备注写明质检依据 → 保留 ok/runnable，备注落库',
    a1?.inspection === 'ok' && a1?.func_state === 'runnable' && a1?.remark === 'e2e 到场验收：通电开机自检正常，性能合格', JSON.stringify(a1))

  // ---------- P1-05 新建缺省 / 证据门控 / 非法枚举 ----------
  const mkAssetPerf = (sn, extra = {}) => call('POST', '/api/assets', {
    itemId: assetItem?.id, locId: loc1, model: 'M330', sn, acquiredAt: '2026-04-01', priceYuan: '1', ...extra
  })
  const readAssetPerf = async id => (await call('GET', '/api/assets/state')).json.assets.find(x => Number(x.id) === Number(id))
  r = await mkAssetPerf('E2E-ASSET-P1-05-DEFAULT')
  const aDefaultPerf = r.status === 200 ? await readAssetPerf(r.json?.id) : null
  ok('P1-05 新建缺省：不传性能字段 → inspection=unchecked、func_state=unknown（不再默认 ok/runnable）',
    r.status === 200 && aDefaultPerf?.inspection === 'unchecked' && aDefaultPerf?.func_state === 'unknown' &&
    aDefaultPerf?.appearance === 'intact' && aDefaultPerf?.accessories === 'complete' && aDefaultPerf?.remark === '',
    `${r.status} ${JSON.stringify(r.json)} ${JSON.stringify(aDefaultPerf)}`)
  r = await mkAssetPerf('E2E-ASSET-P1-05-UNCHECKED', { inspection: 'unchecked', func_state: 'runnable' })
  const aUncheckedPerf = r.status === 200 ? await readAssetPerf(r.json?.id) : null
  ok('P1-05 新建：unchecked+runnable → 后端强制 func_state=unknown',
    r.status === 200 && aUncheckedPerf?.inspection === 'unchecked' && aUncheckedPerf?.func_state === 'unknown', `${r.status} ${JSON.stringify(aUncheckedPerf)}`)
  r = await mkAssetPerf('E2E-ASSET-P1-05-UNABLE', { inspection: 'unable', func_state: 'down' })
  const aUnableNewPerf = r.status === 200 ? await readAssetPerf(r.json?.id) : null
  ok('P1-05 新建：unable+down → 后端强制 func_state=unknown',
    r.status === 200 && aUnableNewPerf?.inspection === 'unable' && aUnableNewPerf?.func_state === 'unknown', `${r.status} ${JSON.stringify(aUnableNewPerf)}`)
  r = await mkAssetPerf('E2E-ASSET-P1-05-NOBASIS', { inspection: 'ok', func_state: 'runnable', remark: '   ' })
  const aNoBasisPerf = r.status === 200 ? await readAssetPerf(r.json?.id) : null
  ok('P1-05 新建：声明 ok/runnable 但质检依据（备注）为空白 → 不承认结论，落库 unchecked/unknown（仍可正常建档）',
    r.status === 200 && aNoBasisPerf?.inspection === 'unchecked' && aNoBasisPerf?.func_state === 'unknown', `${r.status} ${JSON.stringify(aNoBasisPerf)}`)
  r = await mkAssetPerf('E2E-ASSET-P1-05-POWER', { inspection: 'power', func_state: 'runnable', remark: '仅通电测试' })
  const aPowerPerf = r.status === 200 ? await readAssetPerf(r.json?.id) : null
  ok('P1-05 新建：仅通电 power 不足以支撑 runnable → func_state=unknown',
    r.status === 200 && aPowerPerf?.inspection === 'power' && aPowerPerf?.func_state === 'unknown', `${r.status} ${JSON.stringify(aPowerPerf)}`)
  r = await mkAssetPerf('E2E-ASSET-P1-05-BAD1', { inspection: 'unable', func_state: 'not-a-real-value' })
  ok('P1-05 新建：矛盾组合里的非法 func_state 仍 400（先校验原始枚举，不能被强制 unknown 掩盖）', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)
  r = await mkAssetPerf('E2E-ASSET-P1-05-BAD2', { appearance: 'bogus' })
  ok('P1-05 新建：非法外观枚举仍 400', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)
  as = (await call('GET', '/api/assets/state')).json
  ok('P1-05 新建：非法请求未落库', !as.assets.some(x => x.sn === 'E2E-ASSET-P1-05-BAD1' || x.sn === 'E2E-ASSET-P1-05-BAD2'))

  // ---------- P1-05 DDL：新库具名约束与非法的直接写库 ----------
  const assetPerfDefs = await q("SELECT column_name, column_default FROM information_schema.columns WHERE table_schema='public' AND table_name='assets' AND column_name IN ('inspection','func_state') ORDER BY column_name")
  ok('P1-05 DDL：assets 列默认值为 inspection=unchecked、func_state=unknown',
    assetPerfDefs.length === 2 && /'unchecked'/.test(assetPerfDefs.find(c => c.column_name === 'inspection')?.column_default || '') &&
    /'unknown'/.test(assetPerfDefs.find(c => c.column_name === 'func_state')?.column_default || ''), JSON.stringify(assetPerfDefs))
  const assetPerfCons = await q("SELECT conname FROM pg_constraint WHERE conrelid='public.assets'::regclass AND conname = ANY($1::text[]) ORDER BY conname",
    [['assets_appearance_check', 'assets_func_state_check', 'assets_inspection_check', 'assets_accessories_check', 'assets_func_unknown_when_uninspected_check']])
  ok('P1-05 DDL：assets 具备 5 条具名 CHECK（新库随建表 DDL 建立；旧库由 ensureAssetPerfSchema 以 NOT VALID 补建后对后续写入同样生效）',
    assetPerfCons.length === 5, JSON.stringify(assetPerfCons))
  const assetPerfReject = async (sql, params) => {
    await client.query('BEGIN')
    try { await client.query(sql, params); await client.query('ROLLBACK'); return 'accepted' } catch (e) { await client.query('ROLLBACK'); return e.code || e.message }
  }
  ok('P1-05 DDL：直接写非法枚举 func_state 被 CHECK 拒绝（23514，事务回滚）',
    (await assetPerfReject("UPDATE assets SET func_state='not-a-real-value' WHERE id=$1", [aDefaultPerf.id])) === '23514')
  ok('P1-05 DDL：直接写非法枚举 inspection 被 CHECK 拒绝（23514）',
    (await assetPerfReject("UPDATE assets SET inspection='passed' WHERE id=$1", [aDefaultPerf.id])) === '23514')
  ok('P1-05 DDL：直接写 unchecked+runnable 被组合 CHECK 拒绝（23514）',
    (await assetPerfReject("UPDATE assets SET inspection='unchecked', func_state='runnable' WHERE id=$1", [aDefaultPerf.id])) === '23514')
  ok('P1-05 DDL：直接写 unable+down 被组合 CHECK 拒绝（23514）',
    (await assetPerfReject("UPDATE assets SET inspection='unable', func_state='down' WHERE id=$1", [aDefaultPerf.id])) === '23514')
  ok('P1-05 DDL：合法组合 unchecked+unknown / ok+runnable 仍可写（未被过度约束）',
    (await assetPerfReject("UPDATE assets SET inspection='unchecked', func_state='unknown' WHERE id=$1", [aDefaultPerf.id])) === 'accepted' &&
    (await assetPerfReject("UPDATE assets SET inspection='ok', func_state='runnable' WHERE id=$1", [aDefaultPerf.id])) === 'accepted')

  r = await call('PATCH', `/api/assets/${asset1.id}`, {
    set: { inspection: 'unable', func_state: 'runnable' }, reason: 'e2e 无法质检联调'
  })
  as = (await call('GET', '/api/assets/state')).json
  const aUnable = as.assets.find(x => x.id === asset1.id)
  ok('资产性能：无法质检时功能状态被后端强制锁定为未知（即使请求 runnable）', r.status === 200 && aUnable?.inspection === 'unable' && aUnable?.func_state === 'unknown', JSON.stringify(aUnable))
  r = await call('PATCH', `/api/assets/${asset1.id}`, {
    set: { inspection: 'unchecked', func_state: 'down' }, reason: 'e2e 未质检联调'
  })
  const aUncheckedEdit = await readAssetPerf(asset1.id)
  ok('P1-05 编辑：inspection=unchecked + func_state=down → 后端强制 unknown（不只是 unable）',
    r.status === 200 && aUncheckedEdit?.inspection === 'unchecked' && aUncheckedEdit?.func_state === 'unknown', `${r.status} ${JSON.stringify(aUncheckedEdit)}`)
  r = await call('PATCH', `/api/assets/${asset1.id}`, { set: { inspection: 'ok', func_state: 'runnable' }, reason: '   ' })
  const aNoReason = await readAssetPerf(asset1.id)
  ok('P1-05 编辑：声明 ok/runnable 但改动原因（质检依据）为空白 → 不承认，仍 unchecked/unknown',
    r.status === 200 && aNoReason?.inspection === 'unchecked' && aNoReason?.func_state === 'unknown', `${r.status} ${JSON.stringify(r.json)} ${JSON.stringify(aNoReason)}`)
  r = await call('PATCH', `/api/assets/${asset1.id}`, {
    set: { inspection: 'ok', func_state: 'runnable' }, reason: 'e2e 复检：通电开机运行正常，恢复性能合格'
  })
  const aRestored = await readAssetPerf(asset1.id)
  ok('资产性能：写明质检依据并声明 ok/runnable 后可正常恢复 ok/runnable', r.status === 200 && aRestored?.inspection === 'ok' && aRestored?.func_state === 'runnable', `${JSON.stringify(r.json)} ${JSON.stringify(aRestored)}`)
  r = await call('PATCH', `/api/assets/${asset1.id}`, { set: { inspection: 'unable', func_state: 'bogus' }, reason: 'e2e 非法枚举联调' })
  const aAfterBogus = await readAssetPerf(asset1.id)
  ok('P1-05 编辑：unable+非法 func_state 仍 400，且资产性能未被部分改写', r.status === 400 && aAfterBogus?.inspection === 'ok' && aAfterBogus?.func_state === 'runnable', `${r.status} ${JSON.stringify(r.json)} ${JSON.stringify(aAfterBogus)}`)
  r = await call('PATCH', `/api/assets/${asset1.id}`, { set: { inspection: 'ok', func_state: 'down' }, reason: 'e2e 复检发现功能异常' })
  const aDown = await readAssetPerf(asset1.id)
  ok('P1-05 编辑：ok+down 可如实登记（非 runnable 声明不需要为可运行举证）', r.status === 200 && aDown?.inspection === 'ok' && aDown?.func_state === 'down' && aDown?.remark === 'e2e 到场验收：通电开机自检正常，性能合格', `${r.status} ${JSON.stringify(aDown)}`)
  r = await call('PATCH', `/api/assets/${asset1.id}`, { set: { func_state: 'runnable' }, reason: '' })
  const aNoReason2 = await readAssetPerf(asset1.id)
  ok('P1-05 编辑：旧 ok 资产新声明 runnable 但无本次原因 → 不承认，强制 unknown（ok 仍在，不冒充可运行）',
    r.status === 200 && aNoReason2?.inspection === 'ok' && aNoReason2?.func_state === 'unknown', `${r.status} ${JSON.stringify(r.json)} ${JSON.stringify(aNoReason2)}`)
  r = await call('PATCH', `/api/assets/${asset1.id}`, { set: { func_state: 'runnable' }, reason: 'e2e 二次复检：开机运行 10 分钟稳定，判定可运行' })
  const aRunnableAgain = await readAssetPerf(asset1.id)
  ok('P1-05 编辑：有本次质检依据后可恢复 runnable', r.status === 200 && aRunnableAgain?.inspection === 'ok' && aRunnableAgain?.func_state === 'runnable', `${r.status} ${JSON.stringify(aRunnableAgain)}`)
  const oversizeJpeg = Buffer.alloc(100 * 1024 + 1, 0)
  oversizeJpeg[0] = 0xFF; oversizeJpeg[1] = 0xD8; oversizeJpeg[2] = 0xFF
  r = await call('POST', '/api/assets/photos', {
    assetId: asset1.id, name: 'oversize.jpg', width: 100, height: 100,
    data: 'data:image/jpeg;base64,' + oversizeJpeg.toString('base64')
  })
  ok('资产照片：解码后超过 100KB 被服务端拒绝（413）', r.status === 413, `${r.status} ${JSON.stringify(r.json)}`)

  r = await call('POST', '/api/assets', {
    itemId: assetItem?.id, locId: loc1, sn: 'E2E-ASSET-001', acquiredAt: '2026-04-01', priceYuan: '1'
  })
  ok('重复 SN 被拒绝', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)

  r = await call('POST', '/api/assets/docs', {
    docType: 'ZCCK', assetIds: [asset1.id], partnerId: Number(cus), note: 'e2e 客户出库'
  })
  ok('建客户出库单', r.status === 200 && r.json?.doc?.doc_no?.startsWith('ZCCK'), JSON.stringify(r.json))
  const zcck = r.json.doc
  as = (await call('GET', '/api/assets/state')).json
  const aOut = as.assets.find(x => x.id === asset1.id)
  ok('出库后账外且记录客户', aOut?.status === 'out' && Number(aOut?.partner_id) === Number(cus) && aOut?.loc_id == null, JSON.stringify(aOut))

  r = await call('POST', `/api/assets/docs/${zcck.id}/void`, { reason: 'e2e 作废回滚' })
  ok('作废出库单', r.status === 200, JSON.stringify(r.json))
  as = (await call('GET', '/api/assets/state')).json
  const aBack = as.assets.find(x => x.id === asset1.id)
  ok('作废按快照回滚到在库', aBack?.status === 'in_stock' && aBack?.loc_id === Number(loc1) && aBack?.partner_id == null, JSON.stringify(aBack))

  r = await call('POST', '/api/assets/docs', {
    docType: 'ZCCK', assetIds: [asset1.id], holder: '张伟', dept: '行政部', note: 'e2e 手动出库'
  })
  ok('建手动出库单', r.status === 200, JSON.stringify(r.json))
  const manualDoc = r.json.doc

  // ---------- P1-05 ZCRK 入库覆盖：矛盾组合强制未知；新声明 ok/runnable 须有本次入库单备注依据 ----------
  r = await call('POST', '/api/assets/docs', {
    docType: 'ZCRK', assetIds: [asset1.id], locId: loc1, toStatus: 'in_stock',
    inspection: 'unchecked', func_state: 'runnable', note: 'e2e 未质检收回（矛盾组合）'
  })
  const zrTmp1 = r.json?.doc
  let aZrTmp = r.status === 200 ? await readAssetPerf(asset1.id) : null
  const zrLinesTmp1 = r.status === 200
    ? ((await call('GET', '/api/assets/state')).json.lines || []).filter(l => Number(l.document_id) === Number(zrTmp1.id))
    : []
  ok('P1-05 ZCRK：unchecked+runnable 覆盖 → 资产与入库明细 after 快照都落 unchecked/unknown',
    r.status === 200 && aZrTmp?.status === 'in_stock' && aZrTmp?.inspection === 'unchecked' && aZrTmp?.func_state === 'unknown' &&
    zrLinesTmp1.length === 1 && zrLinesTmp1[0].after_inspection === 'unchecked' && zrLinesTmp1[0].after_func_state === 'unknown',
    `${r.status} ${JSON.stringify(r.json)} ${JSON.stringify(aZrTmp)} ${JSON.stringify(zrLinesTmp1)}`)
  r = await call('POST', `/api/assets/docs/${zrTmp1.id}/void`, { reason: 'e2e 作废矛盾入库单' })
  aZrTmp = await readAssetPerf(asset1.id)
  ok('P1-05 ZCRK：作废后按快照恢复为出库状态且历史 ok/runnable 原样回来',
    r.status === 200 && aZrTmp?.status === 'out' && aZrTmp?.inspection === 'ok' && aZrTmp?.func_state === 'runnable', `${r.status} ${JSON.stringify(aZrTmp)}`)

  r = await call('POST', '/api/assets/docs', {
    docType: 'ZCRK', assetIds: [asset1.id], locId: loc1, toStatus: 'in_stock',
    inspection: 'ok', func_state: 'runnable', note: '   '
  })
  const zrTmp2 = r.json?.doc
  aZrTmp = r.status === 200 ? await readAssetPerf(asset1.id) : null
  ok('P1-05 ZCRK：声明 ok/runnable 但入库单备注（质检依据）为空白 → 不承认结论，落 unchecked/unknown',
    r.status === 200 && aZrTmp?.inspection === 'unchecked' && aZrTmp?.func_state === 'unknown', `${r.status} ${JSON.stringify(r.json)} ${JSON.stringify(aZrTmp)}`)
  r = await call('POST', `/api/assets/docs/${zrTmp2.id}/void`, { reason: 'e2e 作废无依据入库单' })
  ok('P1-05 ZCRK：作废无依据入库单成功', r.status === 200 && (await readAssetPerf(asset1.id))?.status === 'out', JSON.stringify(r.json))

  r = await call('POST', '/api/assets/docs', {
    docType: 'ZCRK', assetIds: [asset1.id], locId: loc1, toStatus: 'in_stock',
    inspection: 'unable', func_state: 'down', note: 'e2e 无法质检收回'
  })
  const zrTmp3 = r.json?.doc
  aZrTmp = r.status === 200 ? await readAssetPerf(asset1.id) : null
  ok('P1-05 ZCRK：unable+down → 强制 unknown',
    r.status === 200 && aZrTmp?.inspection === 'unable' && aZrTmp?.func_state === 'unknown', `${r.status} ${JSON.stringify(aZrTmp)}`)
  r = await call('POST', `/api/assets/docs/${zrTmp3.id}/void`, { reason: 'e2e 作废无法质检入库单' })
  ok('P1-05 ZCRK：作废无法质检入库单成功', r.status === 200 && (await readAssetPerf(asset1.id))?.status === 'out', JSON.stringify(r.json))

  r = await call('POST', '/api/assets/docs', {
    docType: 'ZCRK', assetIds: [asset1.id], locId: loc1, toStatus: 'in_stock',
    inspection: 'ok', func_state: 'runnable', note: 'e2e 入库复检：通电开机运行正常'
  })
  const zrTmp4 = r.json?.doc
  aZrTmp = r.status === 200 ? await readAssetPerf(asset1.id) : null
  ok('P1-05 ZCRK：写明入库单备注依据并声明 ok/runnable → 正常保留 ok/runnable',
    r.status === 200 && aZrTmp?.inspection === 'ok' && aZrTmp?.func_state === 'runnable', `${r.status} ${JSON.stringify(aZrTmp)}`)
  r = await call('POST', `/api/assets/docs/${zrTmp4.id}/void`, { reason: 'e2e 作废有依据入库单，继续质检覆盖用例' })
  ok('P1-05 ZCRK：作废有依据入库单成功', r.status === 200 && (await readAssetPerf(asset1.id))?.status === 'out', JSON.stringify(r.json))

  r = await call('POST', '/api/assets/docs', {
    docType: 'ZCRK', assetIds: [asset1.id], locId: loc1, toStatus: 'in_stock',
    inspection: 'unable', func_state: 'not-a-real-value', note: 'e2e 非法枚举入库'
  })
  ok('P1-05 ZCRK：unable+非法 func_state 仍 400', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)
  aZrTmp = await readAssetPerf(asset1.id)
  ok('P1-05 ZCRK：非法入库请求不产生单据、不改资产', aZrTmp?.status === 'out' && aZrTmp?.inspection === 'ok' && aZrTmp?.func_state === 'runnable', JSON.stringify(aZrTmp))

  r = await call('POST', '/api/assets/docs', {
    docType: 'ZCZT', assetIds: [asset1.id], toStatus: 'repair', note: '不出库不能转换'
  })
  ok('账外资产不允许状态转换', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)

  r = await call('POST', '/api/assets/docs', {
    docType: 'ZCRK', assetIds: [asset1.id], locId: loc1, toStatus: 'damaged',
    appearance: 'damaged', func_state: 'partial', inspection: 'power', accessories: 'missing',
    note: 'e2e 收回并质检'
  })
  ok('建入库单（带质检覆盖）', r.status === 200, JSON.stringify(r.json))
  const zcrkDoc = r.json.doc
  as = (await call('GET', '/api/assets/state')).json
  const aIn = as.assets.find(x => x.id === asset1.id)
  ok('入库后状态/性能/库位正确', aIn?.status === 'damaged' && aIn?.appearance === 'damaged' && aIn?.accessories === 'missing' && aIn?.loc_id === Number(loc1), JSON.stringify(aIn))

  r = await call('POST', '/api/assets/docs', { docType: 'ZCZT', assetIds: [asset1.id], toStatus: 'repair' })
  ok('状态转换必须填原因', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)
  r = await call('POST', '/api/assets/docs', { docType: 'ZCZT', assetIds: [asset1.id], toStatus: 'repair', note: 'e2e 送修' })
  ok('状态转换成功', r.status === 200, JSON.stringify(r.json))
  const repairDoc = r.json.doc

  // ABA：在库→(早先 ZCRK)损坏→待维修→又回到损坏。当前字段虽等于旧 ZCRK 的 after 快照，仍不得越序作废。
  r = await call('POST', '/api/assets/docs', { docType: 'ZCZT', assetIds: [asset1.id], toStatus: 'damaged', note: 'e2e ABA 回路' })
  ok('ABA 回路：待维修→损坏', r.status === 200, JSON.stringify(r.json))
  const cycleDoc = r.json.doc
  r = await call('POST', `/api/assets/docs/${zcrkDoc.id}/void`, { reason: 'e2e 尝试越序作废' })
  ok('ABA：较早的 ZCRK 即使当前字段等于其 after 快照也被拒绝（409）', r.status === 409, `${r.status} ${JSON.stringify(r.json)}`)
  as = (await call('GET', '/api/assets/state')).json
  ok('ABA 被拒后资产仍损坏、ZCRK 仍 confirmed',
    as.assets.find(x => x.id === asset1.id)?.status === 'damaged' && as.docs.find(d => d.id === zcrkDoc.id)?.status === 'confirmed')
  r = await call('POST', `/api/assets/docs/${cycleDoc.id}/void`, { reason: 'e2e 先作废最新单' })
  ok('逆序作废最新回路单成功', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
  r = await call('POST', `/api/assets/docs/${repairDoc.id}/void`, { reason: 'e2e 继续逆序作废送修单' })
  ok('逆序作废送修单成功', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
  r = await call('POST', `/api/assets/docs/${zcrkDoc.id}/void`, { reason: 'e2e 再逆序作废 ZCRK' })
  ok('最新后续单作废后，较早 ZCRK 恢复可作废', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)

  r = await call('PATCH', `/api/assets/${asset1.id}`, { set: { brand: '罗技改', remark: 'e2e 备注' }, reason: 'e2e 编辑' })
  ok('字段编辑写入履历', r.status === 200 && r.json?.changed === 2, JSON.stringify(r.json))
  as = (await call('GET', '/api/assets/state')).json
  const chg = as.changes.filter(c => c.asset_id === asset1.id)
  ok('改动记录可查（旧值 → 新值）', chg.some(c => c.field === '品牌' && c.old_value === '罗技' && c.new_value === '罗技改'), JSON.stringify(chg))

  r = await call('PATCH', `/api/assets/${asset1.id}`, { set: { status: 'out' }, reason: '非法' })
  ok('不允许直接改状态', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)

  // ============================================================ 7.1 v1.0.61 A/B 批：真实数据库锁与账号/查询回归
  console.log('\n[7.1] v1.0.61 A/B 回归')
  const stocktakeIdx = await q("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'one_active_stocktake_per_loc'")
  ok('B/独-P1-11：真实库已建立活动盘点单部分唯一索引',
    /CREATE UNIQUE INDEX/.test(stocktakeIdx[0]?.indexdef || '') &&
    /WHERE/.test(stocktakeIdx[0]?.indexdef || '') && /PDD/.test(stocktakeIdx[0]?.indexdef || ''),
    JSON.stringify(stocktakeIdx))
  const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms))
  const observe = p => {
    let done = false
    const wrapped = p.then(value => { done = true; return { status: 'fulfilled', value } },
      error => { done = true; return { status: 'rejected', error } })
    return { isDone: () => done, done: () => wrapped }
  }
  const locker = new pg.Client({ connectionString: DB })
  await locker.connect()
  try {
    // 期间排他闸门：模拟关期持有排他锁，新库存写事务必须在共享闸门处等待。
    await locker.query('BEGIN')
    await locker.query('SELECT pg_advisory_xact_lock(761001, 0)')
    let pendingWrite = observe(call('POST', '/api/documents', {
      doc_type: 'RKD', loc_id: loc1, partner_id: sup, note: 'v1061 gate probe',
      lines: [{ sku_id: skuB, qty: '1' }]
    }))
    await sleepMs(250)
    ok('B/期间排他闸门：排他锁持有期间，新库存写请求确实被阻塞', !pendingWrite.isDone())
    await locker.query('COMMIT')
    r = (await pendingWrite.done()).value
    ok('B/期间排他闸门：释放后写请求继续并成功', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
    if (r.status === 200) await call('DELETE', `/api/documents/${r.json.id}`, {})

    // 库位锁：模拟另一事务持有某库位的写锁，新单据在同一库位必须排队。
    await locker.query('BEGIN')
    await locker.query('SELECT pg_advisory_xact_lock(761002, $1)', [loc1])
    pendingWrite = observe(call('POST', '/api/documents', {
      doc_type: 'RKD', loc_id: loc1, partner_id: sup, note: 'v1061 loc probe',
      lines: [{ sku_id: skuB, qty: '1' }]
    }))
    await sleepMs(250)
    ok('B/库位锁：其他事务持有 loc1 锁时，新建 loc1 单据被阻塞', !pendingWrite.isDone())
    await locker.query('COMMIT')
    r = (await pendingWrite.done()).value
    ok('B/库位锁：释放后建单继续成功', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
    if (r.status === 200) await call('DELETE', `/api/documents/${r.json.id}`, {})

    // SKU 行锁：另一事务锁住 skuB 后，建单必须在 parseLines 前等待同一行锁。
    await locker.query('BEGIN')
    await locker.query('SELECT * FROM skus WHERE id = $1 FOR UPDATE', [skuB])
    pendingWrite = observe(call('POST', '/api/documents', {
      doc_type: 'RKD', loc_id: loc2, partner_id: sup, note: 'v1061 sku probe',
      lines: [{ sku_id: skuB, qty: '1' }]
    }))
    await sleepMs(250)
    ok('B/SKU 行锁：其他事务持有 skuB FOR UPDATE 时，新建含 skuB 的单据被阻塞', !pendingWrite.isDone())
    await locker.query('COMMIT')
    r = (await pendingWrite.done()).value
    ok('B/SKU 行锁：释放后建单继续成功（读到提交后的 SKU 口径）', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
    if (r.status === 200) await call('DELETE', `/api/documents/${r.json.id}`, {})

    // 反向验证：在途库存写事务持有共享闸门时，关期必须等待，不能先关闭期间。
    await locker.query('BEGIN')
    await locker.query('SELECT pg_advisory_xact_lock_shared(761001, 0)')
    const pendingClose = observe(call('POST', '/api/periods/open', { note: 'v1061 close lock probe' }))
    await sleepMs(250)
    ok('B/期间共享闸门：在途库存写未结束时，openNextPeriod 被排他锁阻塞', !pendingClose.isDone())
    await locker.query('COMMIT')
    r = (await pendingClose.done()).value
    ok('B/期间共享闸门：释放后关期正常继续（有未处理单据 409，或满足条件则成功开启下一期）',
      r.status === 409 || r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
  } finally {
    try { await locker.query('ROLLBACK') } catch {}
    await locker.end().catch(() => {})
  }

  // A 批：观察者不下发 audit；封禁布尔严格解析；观察者用管理员设定的初始密码登录后首次强制改密。
  r = await call('POST', '/api/users', { username: 'e2e_viewer', display_name: 'E2E观察者', role: 'viewer', tier: 'tier1', pin: 'ViewerPass2026' })
  ok('A/账号回归：创建观察者成功（手动指定初始密码、不再生成临时口令）', r.status === 200 && !r.json?.temp_pin && !!r.json?.uid, `${r.status} ${JSON.stringify(r.json)}`)
  const viewerTempPin = 'ViewerPass2026'
  const viewerId = (await q("SELECT id::int AS id FROM users WHERE username = 'e2e_viewer'"))[0]?.id
  r = await call('POST', `/api/users/${viewerId}/ban`, { banned: 'false' })
  ok('A/复-P2-9：banned="false" 不再被 !! 误判为封禁，返回 200', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
  const viewerRow = (await q('SELECT banned FROM users WHERE id = $1', [viewerId]))[0]
  ok('A/复-P2-9：字符串 false 后数据库 banned 仍为 false', viewerRow?.banned === false, JSON.stringify(viewerRow))
  r = await call('POST', `/api/users/${viewerId}/ban`, { banned: 'banana' })
  ok('A/复-P2-9：非法布尔字符串被 400 拒绝', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)

  const adminTokenForAB = token
  token = ''
  r = await call('POST', '/api/login', { username: 'e2e_viewer', pin: viewerTempPin })
  ok('A/观察者用管理员设定的初始密码登录成功，且被强制改密（must_change_pin=true）', r.status === 200 && r.json?.must_change_pin === true, `${r.status} ${JSON.stringify(r.json)}`)
  token = r.json?.token || ''
  r = await call('GET', '/api/bootstrap')
  ok('A/强制改密前业务接口被 428 拦截', r.status === 428, `${r.status} ${JSON.stringify(r.json)}`)
  r = await call('POST', '/api/auth/change-pin', { old_pin: viewerTempPin, new_pin: 'ViewerPass2027', confirm_pin: 'ViewerPass2027' })
  ok('A/观察者完成首次登录强制改密', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)
  token = ''
  r = await call('POST', '/api/login', { username: 'e2e_viewer', pin: 'ViewerPass2027' })
  ok('A/观察者用新口令登录成功且不再强制改密', r.status === 200 && !!r.json?.token && r.json?.must_change_pin === false, `${r.status} ${JSON.stringify(r.json)}`)
  token = r.json?.token || ''
  r = await call('GET', '/api/bootstrap')
  ok('A/复-P2-5：观察者 bootstrap 的 audit 为空数组', r.status === 200 && Array.isArray(r.json?.audit) && r.json.audit.length === 0,
    JSON.stringify({ status: r.status, auditLen: r.json?.audit?.length, keys: Object.keys(r.json || {}) }))
  token = adminTokenForAB
  r = await call('GET', '/api/bootstrap')
  ok('A/复-P2-5：管理员仍能拿到非空 audit', r.status === 200 && Array.isArray(r.json?.audit) && r.json.audit.length > 0,
    JSON.stringify({ status: r.status, auditLen: r.json?.audit?.length }))
  r = await call('POST', '/api/auth/daily-backup', {})
  ok('每日首次会话备份：Cookie 恢复调用独立领取接口可回读今天已有备份',
    r.status === 200 && r.json?.first_login_backup?.created === false && !!r.json?.first_login_backup?.name && r.json?.local_backup_allowed === true,
    `${r.status} ${JSON.stringify(r.json)}`)
  const adminIdForAudit = (await q("SELECT id::int AS id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1"))[0]?.id
  const failedAuditBefore = Number((await q("SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'USER_SET_PIN_FAILED'"))[0]?.n || 0)
  const wrongPinStatuses = []
  for (let i = 0; i < 5; i++) {
    // recordFail 设计为第 5 次才写 LOGIN_LOCKED 审计；前 4 次只累加计数。
    r = await call('POST', `/api/users/${adminIdForAudit}/pin`, {
      current_pin: 'DefinitelyWrongPin2026', new_pin: 'UnusedStrongPin2026', confirm_pin: 'UnusedStrongPin2026'
    })
    wrongPinStatuses.push(r.status)
  }
  ok('H2：管理员设置口令时当前口令错误返回 403（累计到锁定阈值前）', wrongPinStatuses.every(s => s === 403), wrongPinStatuses.join(','))
  const failedAuditAfter = Number((await q("SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'USER_SET_PIN_FAILED'"))[0]?.n || 0)
  ok('H2：错误口令的失败审计不回滚，确实落库', failedAuditAfter === failedAuditBefore + 1,
    JSON.stringify({ failedAuditBefore, failedAuditAfter }))

  // B 批：updateSku 行锁重构后的正常编辑路径（含父子边缓存提交后失效）。
  r = await call('POST', '/api/skus', { code: 'SKU-C', name: '测试商品C', spec: '', unit: '个', work_unit: '箱', pack_ratio: 12, parent_ids: [skuA] })
  ok('B/独-P3-1：新建带父子边商品成功', r.status === 200 && r.json?.id, `${r.status} ${JSON.stringify(r.json)}`)
  const skuC = r.json?.id
  r = await call('PUT', `/api/masters/sku/${skuC}`, {
    code: 'SKU-C', name: '测试商品C', spec: '', unit: '个', work_unit: '箱', pack_ratio: 24, parent_ids: [skuA]
  })
  ok('B/独-P3-1：未使用商品可正常改作业单元换算比例', r.status === 200 && r.json?.after?.pack_ratio === 24, `${r.status} ${JSON.stringify(r.json)}`)

  // v1.0.68：编码 / 名称 / 规格 / 所属类别一经创建永久不可改（未使用商品同样拒绝）；
  // 父级商品日常可改；单位三件套仅在未被业务引用时可改（已有单据后锁定）。
  for (const [label, patch] of [['编码', { code: 'SKU-C2' }], ['名称', { name: '测试商品C改名' }], ['规格', { spec: '新规格' }], ['所属类别', { category_id: 1 }]]) {
    r = await call('PUT', `/api/masters/sku/${skuC}`, patch)
    ok(`身份锁定：未使用商品也拒绝修改${label}（409）`, r.status === 409 && /不可更改/.test(r.json?.error || ''), `${r.status} ${JSON.stringify(r.json)}`)
  }
  let rowC = (await q('SELECT code, name, spec, category_id::int AS category_id, unit, work_unit, pack_ratio FROM skus WHERE id = $1', [skuC]))[0]
  ok('身份锁定：被拒后主档四字段原样未动',
    rowC && rowC.code === 'SKU-C' && rowC.name === '测试商品C' && rowC.spec === '' && rowC.category_id === null && rowC.unit === '个' && rowC.work_unit === '箱' && Number(rowC.pack_ratio) === 24,
    JSON.stringify(rowC))
  r = await call('PUT', `/api/masters/sku/${skuC}`, { parent_ids: [] })
  rowC = (await q('SELECT parent_id::int AS parent_id, pack_ratio, code, name, spec, unit, work_unit FROM skus WHERE id = $1', [skuC]))[0]
  const parentsC = await q('SELECT COUNT(*)::int AS n FROM sku_parents WHERE child_id = $1', [skuC])
  ok('父级可改：只传 parent_ids 清空父级成功，其余字段保持原值',
    r.status === 200 && rowC?.parent_id === null && Number(parentsC[0]?.n) === 0 && Number(rowC?.pack_ratio) === 24 && rowC?.code === 'SKU-C' && rowC?.name === '测试商品C' && rowC?.spec === '' && rowC?.unit === '个' && rowC?.work_unit === '箱',
    `${r.status} ${JSON.stringify(r.json)} ${JSON.stringify(rowC)}`)
  r = await call('PUT', `/api/masters/sku/${skuC}`, { code: 'SKU-C', name: '测试商品C', spec: '', unit: '个', work_unit: '箱', pack_ratio: 24, parent_ids: [skuA] })
  ok('父级可改：恢复原父级成功', r.status === 200 && r.json?.after?.parent_ids?.includes(skuA), `${r.status} ${JSON.stringify(r.json)}`)

  // B 批：流水列表与四段汇总在 doc_type/reason 筛选下同源；净额/原始两种口径都校验。
  r = await call('POST', '/api/documents', {
    doc_type: 'RKD', loc_id: loc1, partner_id: sup, note: 'v1061 汇总回归 RKD',
    lines: [{ sku_id: skuA, qty: '5' }]
  })
  const sumRkdId = r.json?.id
  await call('POST', `/api/documents/${sumRkdId}/confirm`, {})
  r = await call('POST', '/api/documents', {
    doc_type: 'CKD', loc_id: loc1, partner_id: cus, note: 'v1061 汇总回归 CKD',
    lines: [{ sku_id: skuA, qty: '2' }]
  })
  const sumCkdId = r.json?.id
  await call('POST', `/api/documents/${sumCkdId}/confirm`, {})
  // v1.0.68：已有单据 / 流水的商品，最小销售单元 / 作业单元 / 换算比例仍锁定（与原规则一致），且被拒后数值不变。
  const rowABefore = (await q('SELECT unit, work_unit, pack_ratio FROM skus WHERE id = $1', [skuA]))[0]
  r = await call('PUT', `/api/masters/sku/${skuA}`, { work_unit: '测试箱', pack_ratio: Number(rowABefore?.pack_ratio || 1) + 1 })
  const rowAAfter = (await q('SELECT unit, work_unit, pack_ratio FROM skus WHERE id = $1', [skuA]))[0]
  ok('单位锁定：已有单据的商品改作业单元 / 换算比例被拒（409）且主档未变',
    r.status === 409 && /不能修改最小销售单元、作业单元或换算比例/.test(r.json?.error || '') &&
    rowAAfter?.unit === rowABefore?.unit && rowAAfter?.work_unit === rowABefore?.work_unit && Number(rowAAfter?.pack_ratio) === Number(rowABefore?.pack_ratio),
    `${r.status} ${JSON.stringify(r.json)} ${JSON.stringify({ rowABefore, rowAAfter })}`)
  const filterCases = [
    { label: 'doc_type=RKD', extra: { doc_type: 'RKD' }, verify: row => row.doc_type === 'RKD' },
    { label: 'reason=doc_confirm', extra: { reason: 'doc_confirm' }, verify: row => row.reason === 'doc_confirm' },
    { label: 'doc_type=RKD+reason=doc_confirm', extra: { doc_type: 'RKD', reason: 'doc_confirm' }, verify: row => row.doc_type === 'RKD' && row.reason === 'doc_confirm' }
  ]
  for (const c of filterCases) {
    for (const netMode of [false, true]) {
      const qs = new URLSearchParams({ sku_id: String(skuA), loc_id: String(loc1), pool: 'OH', exclude_noise: netMode ? '1' : '0', ...c.extra }).toString()
      const listed = await call('GET', `/api/query/ledger?${qs}`)
      const summed = await call('GET', `/api/query/ledger-summary?${qs}`)
      const rows = listed.json?.rows || []
      const plus = rows.filter(x => Number(x.delta_i) > 0).reduce((s, x) => s + Number(x.delta_i), 0)
      const minus = -rows.filter(x => Number(x.delta_i) < 0).reduce((s, x) => s + Number(x.delta_i), 0)
      const closing = rows.reduce((s, x) => s + Number(x.delta_i), 0)
      const s = summed.json || {}
      ok(`B/独-P1-8：${c.label} · ${netMode ? '净额' : '原始'} · 汇总与列表同口径`,
        listed.status === 200 && summed.status === 200 && rows.length > 0 && rows.every(c.verify) &&
        Number(s.opening_i) === 0 && Number(s.plus_i) === plus && Number(s.minus_i) === minus &&
        Number(s.closing_i) === closing && s.balanced === true,
        JSON.stringify({ rows: rows.length, plus, minus, closing, summary: s }))
    }
  }

  // ============================================================ 8. 应急改密吊销持久会话
  console.log('\n[8] reset-pin 吊销会话与过期备份恢复')
  const RESET_PIN = 'AfterReset2026!'
  ok('前置：重置前旧 token 可访问受保护接口', (await call('GET', '/api/bootstrap')).status === 200)
  const oldToken = token
  const reset = spawnSync(process.execPath, [path.join(ROOT, 'deploy/reset-pin.mjs'), 'admin'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: DB },
    input: `${RESET_PIN}\n${RESET_PIN}\n`,
    encoding: 'utf8',
    timeout: 20000
  })
  ok('reset-pin 正常退出并报告吊销数量', reset.status === 0 && /吊销 \d+ 个/.test(reset.stdout || ''),
    `status=${reset.status} signal=${reset.signal} stdout=${String(reset.stdout || '').slice(-300)} stderr=${String(reset.stderr || '').slice(-300)}`)
  const sessionsAfterReset = await q('SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = 1')
  ok('重置后 admin 的持久会话全部删除', sessionsAfterReset[0].n === 0, JSON.stringify(sessionsAfterReset))
  token = oldToken
  r = await call('GET', '/api/bootstrap')
  ok('重置后旧 token 立即返回 401', r.status === 401, `${r.status} ${JSON.stringify(r.json)}`)
  r = await login(NEW_PIN)
  ok('重置后旧口令不可登录', r.status === 401, `${r.status}`)
  r = await login(RESET_PIN)
  ok('重置后新口令可登录', r.status === 200 && !!token, `${r.status} ${JSON.stringify(r.json)}`)
  const resetAudit = await q("SELECT detail FROM audit_log WHERE action = 'USER_RESET_PIN_CLI' ORDER BY id DESC LIMIT 1")
  ok('重置审计记录 sessions_revoked', /sessions_revoked/.test(resetAudit[0]?.detail || ''), JSON.stringify(resetAudit))

  // 统一时间：导出 JSON 是给人读的产物，generated_at 与所有 TIMESTAMPTZ 字段应为带 +08:00 的上海时间。
  r = await call('POST', '/api/backup/export')
  const snap = r.json
  ok('JSON 快照生成时刻为带 +08:00 的上海时间', r.status === 200 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/.test(snap?.generated_at || ''),
    `${r.status} ${snap?.generated_at}`)
  ok('JSON 快照声明 Asia/Shanghai 且表内时刻统一 +08:00',
    snap?.timezone === 'Asia/Shanghai' &&
    snap?.data?.documents?.length > 0 &&
    snap.data.documents.every(d => !d.created_at || /\+08:00$/.test(d.created_at)) &&
    snap.data.stock_ledger.every(l => /\+08:00$/.test(l.at)) &&
    snap.data.audit_log.every(a => /\+08:00$/.test(a.at)),
    JSON.stringify({ tz: snap?.timezone, doc0: snap?.data?.documents?.[0]?.created_at, ledger0: snap?.data?.stock_ledger?.[0]?.at }))
  r = await call('GET', '/api/query/balance?at=1')
  ok('库存时点查询拒绝宽松日期串 "1"（400）', r.status === 400, `${r.status} ${JSON.stringify(r.json)}`)
  r = await call('GET', '/api/query/balance?at=' + encodeURIComponent('2026-12-19T00:00:00+08:00'))
  ok('库存时点查询接受带偏移ISO并成功', r.status === 200, `${r.status} ${JSON.stringify(r.json)}`)

  // ============================================================ 9. 灾备：唯一过期保留备份不再被留底清理抢先删除
  const madeBackups = await call('POST', '/api/backup/create', {})
  ok('生成用于恢复的完整备份', madeBackups.status === 200 && madeBackups.json?.backup?.name, `${madeBackups.status} ${JSON.stringify(madeBackups.json)}`)
  const restoreName = madeBackups.json?.backup?.name
  ok('备份文件名为上海时间戳且带 mtime_text',
    /^wms-\d{8}-\d{6}-\d{3}-manual\.dump$/.test(restoreName || '') &&
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(madeBackups.json?.backup?.mtime_text || ''),
    JSON.stringify({ name: restoreName, mtime_text: madeBackups.json?.backup?.mtime_text }))
  const restorePath = path.join(E2E_BACKUP_DIR, restoreName || 'missing.dump')
  ok('备份文件实际落盘', fs.existsSync(restorePath), restorePath)
  if (restoreName) {
    const oldTime = new Date(Date.now() - 90 * 24 * 3600 * 1000)
    fs.utimesSync(restorePath, oldTime, oldTime)
    r = await call('POST', '/api/backup/restore', { name: restoreName })
    ok('恢复一份已过期但按“保留最新一份”策略仍存在的备份成功', r.status === 200 && r.json?.ok === true,
      `${r.status} ${JSON.stringify(r.json)}`)
    const safetyName = r.json?.safety?.name
    ok('恢复前自动留底文件存在', !!safetyName && fs.existsSync(path.join(E2E_BACKUP_DIR, safetyName)), String(safetyName))
    const oldTokenAfterRestore = token
    r = await call('GET', '/api/bootstrap')
    ok('恢复后旧会话失效（401）', r.status === 401, `${r.status}`)
    void oldTokenAfterRestore
  }

  // ============================================================ 10. 未覆盖项
  console.log('\n[10] 未覆盖')
  skipped('转换单 ZHD', '需要父子商品与拆合比配置，夹具待补；建单路径与 RKD/CKD 共用 applyLedger，风险已由 check-tx.mjs 覆盖')

  console.log(`\n结果：${pass} 通过 / ${fail} 失败 / ${skip} 跳过`)
} catch (e) {
  fail++
  console.error('\n[异常]', e?.stack || e)
  if (serverLog) console.error('\n--- 服务输出 ---\n' + serverLog)
} finally {
  killServer()
  if (fail && serverLog) console.error('\n--- 服务输出（失败诊断） ---\n' + serverLog)
  try { await client.end() } catch {}
  // 连带清掉测试库产生的备份，绝不留在盘上
  try { fs.rmSync(E2E_BACKUP_DIR, { recursive: true, force: true }) } catch {}
  if (fail) process.exitCode = 1
}
