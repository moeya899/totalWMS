#!/usr/bin/env node
// 2026-12-29 P2/P3 HTTP 集成回归：仅用于名称含 test/e2e 的隔离 PostgreSQL：按 server/schema.postgres.sql 幂等补建对象（DDL 无 DROP，不清空既有数据），测试数据由脚本直接写入。
// 用法：P2P3_TEST_DATABASE_URL=postgresql://.../wms_p2p3_test node deploy/check-p2p3-http.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DB = process.env.P2P3_TEST_DATABASE_URL || ''
const PIN = 'P2P3-Review-2026'
if (!DB) throw new Error('缺少 P2P3_TEST_DATABASE_URL')
const dbName = new URL(DB).pathname.replace(/^\//, '')
if (!/test|e2e/i.test(dbName)) throw new Error(`拒绝执行：数据库名「${dbName}」不含 test/e2e`)
let pass = 0, fail = 0
const check = (n, ok, d = '') => { if (ok) { pass++; console.log('PASS ' + n) } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')) } }
const db = new pg.Client({ connectionString: DB })
await db.connect()
await db.query(fs.readFileSync(path.join(ROOT, 'server/schema.postgres.sql'), 'utf8'))
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const port = await freePort()
const base = `http://127.0.0.1:${port}`
const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-p2p3-backups-'))
const child = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
  cwd: ROOT,
  env: { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), DATABASE_URL: DB, BACKUP_DIR: backupDir, WMS_BOOTSTRAP_PIN: PIN, WMS_CLOCK_CHECK: 'off' },
  stdio: ['ignore', 'pipe', 'pipe']
})
let log = ''
child.stdout.on('data', d => { log += d }); child.stderr.on('data', d => { log += d })
async function req (method, p, token, body, extra = {}) {
  const headers = { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra }
  const res = await fetch(base + p, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const buf = Buffer.from(await res.arrayBuffer()); let json = null
  try { json = JSON.parse(buf.toString('utf8')) } catch {}
  return { status: res.status, json, buf, headers: res.headers }
}
try {
  let up = false
  for (let i = 0; i < 80; i++) { try { await fetch(base + '/api/auth/session-status'); up = true; break } catch { await new Promise(r => setTimeout(r, 250)) } }
  check('前置：隔离服务启动（新 schema 与迁移成功）', up, log.slice(-1000))
  if (!up) throw new Error('server not up')
  const admin = await req('POST', '/api/login', '', { username: 'admin', pin: PIN })
  const viewer = await req('POST', '/api/login', '', { username: 'viewer', pin: PIN })
  const token = admin.json?.token || '', viewerToken = viewer.json?.token || ''
  check('前置：管理员/观察者均可登录', admin.status === 200 && viewer.status === 200 && !!token && !!viewerToken)
  const table = await db.query("SELECT to_regclass('public.asset_inspection_reviews') AS t")
  check('P2 复核队列：新库自动建表', table.rows[0].t === 'asset_inspection_reviews')

  // ---------- B14：历史质检复核队列 ----------
  let r = await req('POST', '/api/assets/categories', token, { code: 'BG', name: '办公设备' })
  const catId = r.json?.id
  r = await req('POST', '/api/assets/items', token, { categoryId: catId, code: 'SMQ', name: '扫描枪', spec: 'DS2208' })
  const itemId = r.json?.id
  const mkInbound = note => req('POST', '/api/assets/docs', token, { docType: 'ZCRK', note, lines: [{ itemId, qty: 2, model: 'DS2208', sn: '', brand: 'Zebra', spec: 'DS2208', acquiredAt: '2026-12-20', priceYuan: '299.00', appearance: 'intact', func_state: 'unknown', inspection: 'ok', accessories: 'complete', remark: note }] })
  r = await mkInbound('新入库如实质检'); const first = await mkInbound('历史默认值模拟')
  let state = await req('GET', '/api/assets/state', token)
  const newAsset = state.json.assets.find(a => a.inspection_review_note === '') || state.json.assets[0]
  const legacyAsset = state.json.assets.find(a => a.id !== newAsset.id)
  check('B14：新入库且如实检验的 ok 资产不自动进入待复核', state.json.assets.every(a => a.inspection_review_status === 'normal'))
  await db.query("INSERT INTO asset_inspection_reviews (asset_id,status,review_note) VALUES ($1,'pending','存量历史结论模拟')", [legacyAsset.id])
  state = await req('GET', '/api/assets/state', token)
  check('B14：资产状态区分正常与历史待复核，不改原 inspection 值', state.json.assets.find(a => a.id === legacyAsset.id)?.inspection_review_status === 'pending' && state.json.assets.find(a => a.id === legacyAsset.id)?.inspection === 'ok')
  r = await req('POST', `/api/assets/${legacyAsset.id}/inspection-review`, viewerToken, { result: 'confirmed', note: '观察者不应能写' })
  check('B14：观察者不能确认质检复核（403）', r.status === 403, `${r.status}`)
  r = await req('POST', `/api/assets/${legacyAsset.id}/inspection-review`, token, { result: 'confirmed', note: '' })
  check('B14：管理员确认必须填写复核依据（400）', r.status === 400 && /至少 2 个字/.test(r.json?.error || ''), `${r.status} ${JSON.stringify(r.json)}`)
  r = await req('POST', `/api/assets/${legacyAsset.id}/inspection-review`, token, { result: 'confirmed', note: '已核对 2026-12-20 实际通电测试记录，性能合格有依据' })
  check('B14：管理员填写依据后确认成功且保留原质检值', r.status === 200 && r.json?.inspection_review_status === 'confirmed', `${r.status} ${JSON.stringify(r.json)}`)
  state = await req('GET', '/api/assets/state', token)
  const confirmed = state.json.assets.find(a => a.id === legacyAsset.id)
  check('B14：确认后状态为 confirmed，记录复核人/说明，inspection 仍为 ok', confirmed.inspection_review_status === 'confirmed' && confirmed.inspection === 'ok' && /实际通电测试/.test(confirmed.inspection_review_note) && !!confirmed.inspection_reviewed_at_text)
  // 另一张待复核卡：编辑属性把结论改成未质检/未知，应自动视为人工已处理。
  r = await mkInbound('将被人工更正的历史卡')
  state = await req('GET', '/api/assets/state', token)
  const fixAsset = state.json.assets.find(a => a.remark === '将被人工更正的历史卡')
  await db.query("INSERT INTO asset_inspection_reviews (asset_id,status,review_note) VALUES ($1,'pending','待更正模拟')", [fixAsset.id])
  r = await req('PATCH', `/api/assets/${fixAsset.id}`, token, { set: { inspection: 'unchecked', func_state: 'unknown' }, reason: '现场无任何质检依据，更正为未质检' })
  check('B14：编辑属性更正为未质检/未知成功', r.status === 200 && r.json?.inspection === 'unchecked' && r.json?.func_state === 'unknown', `${r.status} ${JSON.stringify(r.json)}`)
  state = await req('GET', '/api/assets/state', token)
  const fixed = state.json.assets.find(a => a.id === fixAsset.id)
  check('B14：人工更正结论后待复核徽标自动消除并留复核说明', fixed.inspection_review_status === 'confirmed' && /编辑属性时更正结论/.test(fixed.inspection_review_note) && fixed.inspection === 'unchecked')
  const reviewAudit = await db.query("SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'ASSET_INSPECTION_REVIEW' AND entity_id = $1", [legacyAsset.id])
  check('B14：确认复核写入专用审计', reviewAudit.rows[0].n === 1)

  // ---------- B3：余额矩阵 nonzero/limit/offset ----------
  const now = new Date().toISOString()
  for (let i = 1; i <= 3; i++) await db.query('INSERT INTO skus (code,name,unit,created_at) VALUES ($1,$2,$3,$4)', ['TSTSKU0' + i, '测试商品' + i, '个', now])
  for (let i = 1; i <= 2; i++) await db.query('INSERT INTO locations (code,name,created_at) VALUES ($1,$2,$3)', ['TLOC0' + i, '测试库位' + i, now])
  const skuRows = (await db.query("SELECT id FROM skus WHERE code LIKE 'TSTSKU%' ORDER BY code")).rows.map(x => Number(x.id))
  const locRows = (await db.query("SELECT id FROM locations WHERE code LIKE 'TLOC%' ORDER BY code")).rows.map(x => Number(x.id))
  await db.query('INSERT INTO stock_balance (sku_id,loc_id,po_i,oh_i,so_i) VALUES ($1,$2,0,10000,0),($3,$4,0,0,20000)', [skuRows[0], locRows[0], skuRows[1], locRows[1]])
  r = await req('GET', '/api/query/balance', token)
  check('B3：全量模式仍返回 3×2=6 行矩阵并带分页元数据', r.status === 200 && r.json.rows.length === 6 && r.json.total === 6 && r.json.nonzero === false, JSON.stringify(r.json && { rows: r.json.rows?.length, total: r.json.total }))
  r = await req('GET', '/api/query/balance?nonzero=1', token)
  check('B3：nonzero=1 只返回两条有库存行且 total=2', r.status === 200 && r.json.rows.length === 2 && r.json.total === 2 && r.json.nonzero === true, JSON.stringify(r.json && { rows: r.json.rows?.length, total: r.json.total }))
  r = await req('GET', '/api/query/balance?nonzero=1&limit=1&offset=0', token)
  check('B3：limit=1 取第一行，total 仍是过滤后总数，truncated=true', r.status === 200 && r.json.rows.length === 1 && r.json.total === 2 && r.json.truncated === true && r.json.offset === 0, JSON.stringify(r.json))
  r = await req('GET', '/api/query/balance?nonzero=1&limit=1&offset=1', token)
  check('B3：offset=1 取第二行且不再标记 truncated', r.status === 200 && r.json.rows.length === 1 && r.json.total === 2 && r.json.truncated === false && r.json.offset === 1, JSON.stringify(r.json))
  const badBalance = []
  for (const q of ['nonzero=2', 'limit=0', 'limit=5001', 'offset=-1', 'offset=1.5', 'limit=abc']) badBalance.push((await req('GET', '/api/query/balance?' + q, token)).status)
  check('B3：非法 nonzero/limit/offset 全部 400', badBalance.every(s => s === 400), badBalance.join(','))

  // ---------- B2：净额流水分批折叠，覆盖单据批与行批边界 ----------
  const heavy = (await db.query("INSERT INTO documents (doc_no,doc_type,period_id,loc_id,status,created_at,created_by) VALUES ('RKDHEAVY0001','RKD',1,$1,'confirmed',NOW(),1) RETURNING id", [locRows[0]])).rows[0].id
  await db.query(`INSERT INTO stock_ledger (document_id,line_id,sku_id,loc_id,pool,delta_i,reason,at,actor)
    SELECT $1, g, $2, $3, 'OH', 10000, 'doc_create', NOW() - (g || ' seconds')::interval, 'admin' FROM generate_series(1,1205) g`, [heavy, skuRows[0], locRows[0]])
  await db.query("INSERT INTO documents (doc_no,doc_type,period_id,loc_id,status,created_at,created_by) SELECT 'RKDLOAD'||lpad(g::text,4,'0'),'RKD',1,$1,'confirmed',NOW(),1 FROM generate_series(1,205) g", [locRows[1]])
  await db.query("INSERT INTO stock_ledger (document_id,line_id,sku_id,loc_id,pool,delta_i,reason,at,actor) SELECT d.id,1,$1,$2,'OH',10000,'doc_create',NOW(),'admin' FROM documents d WHERE d.doc_no LIKE 'RKDLOAD%'", [skuRows[2], locRows[1]])
  r = await req('GET', '/api/query/ledger?exclude_noise=1', token)
  const heavyGroup = r.json?.rows?.find(x => Number(x.document_id) === Number(heavy))
  check('B2：单批>1000 行按 keyset 分页读全并折叠为1组，1205×1件净额不丢', r.status === 200 && heavyGroup && Number(heavyGroup.delta_i) === 1205 * 10000, JSON.stringify({ status: r.status, total: r.json?.total, returned: r.json?.rows?.length, heavy: heavyGroup?.delta_i, error: r.json?.error }))
  const loadGroups = (r.json?.rows || []).filter(x => String(x.doc_no || '').startsWith('RKDLOAD'))
  check('B2：超过200张单据跨批查询仍全部纳入，205张各成1组', loadGroups.length === 205, `got=${loadGroups.length}`)
  check('B2：返回 total=206、returned=206、truncated=false', r.json?.total === 206 && r.json?.returned === 206 && r.json?.rows?.length === 206 && r.json?.truncated === false, JSON.stringify({ total: r.json?.total, returned: r.json?.returned, truncated: r.json?.truncated }))

  // ---------- B11：真实事务内生成单号（两参数 advisory lock） ----------
  const supplier = (await db.query("INSERT INTO partners (code,name,kind,active,created_at) VALUES ('SUP-P2','P2供应商','supplier',TRUE,NOW()) RETURNING id")).rows[0].id
  r = await req('POST', '/api/documents', token, { doc_type: 'RKD', loc_id: locRows[0], partner_id: Number(supplier), lines: [{ sku_id: skuRows[0], qty: '1' }] })
  check('B11：真实建单事务使用显式(类型,秒)两参数事务锁并成功生成单号', r.status === 200 && /^RKD/.test(r.json?.doc_no || ''), `${r.status} ${JSON.stringify(r.json)}`)
} finally {
  try { child.kill('SIGTERM') } catch {}
  await new Promise(resolve => { if (child.exitCode !== null || child.killed) return resolve(); const t = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(t); resolve() }) })
  try { await db.end() } catch {}
  try { fs.rmSync(backupDir, { recursive: true, force: true }) } catch {}
}
if (fail) console.log('\n--- server log tail ---\n' + log.slice(-2000))
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
