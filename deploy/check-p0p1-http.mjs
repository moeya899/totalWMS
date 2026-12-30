#!/usr/bin/env node
// 2026-12-29 P0/P1 HTTP 集成回归。只允许在名称含 test/e2e 的隔离库运行：按 server/schema.postgres.sql 幂等补建对象（DDL 无 DROP，不清空既有数据），测试数据经接口写入。
// 用法：P0P1_TEST_DATABASE_URL=postgresql://.../wms_p0p1_test node deploy/check-p0p1-http.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DB = process.env.P0P1_TEST_DATABASE_URL || ''
const PIN = 'P0P1-Review-2026'
if (!DB) throw new Error('缺少 P0P1_TEST_DATABASE_URL')
const dbName = new URL(DB).pathname.replace(/^\//, '')
if (!/test|e2e/i.test(dbName)) throw new Error(`拒绝执行：数据库名「${dbName}」不含 test/e2e`)

let pass = 0, fail = 0
function check (name, ok, detail = '') {
  if (ok) { pass++; console.log('PASS ' + name) }
  else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

const pgClient = new pg.Client({ connectionString: DB })
await pgClient.connect()
await pgClient.query(fs.readFileSync(path.join(ROOT, 'server/schema.postgres.sql'), 'utf8'))

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const port = await freePort()
const base = `http://127.0.0.1:${port}`
const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-p0p1-backups-'))
const child = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_URL: DB,
    BACKUP_DIR: backupDir,
    WMS_BOOTSTRAP_PIN: PIN,
    WMS_CLOCK_CHECK: 'off',
    WMS_CORS_ORIGINS: 'https://allowed.example'
  },
  stdio: ['ignore', 'pipe', 'pipe']
})
let serverLog = ''
child.stdout.on('data', d => { serverLog += d })
child.stderr.on('data', d => { serverLog += d })

async function request (method, p, { token = '', cookie = '', ip = '', origin = '', site = '', body } = {}) {
  const headers = {}
  if (token) headers.Authorization = 'Bearer ' + token
  if (cookie) headers.Cookie = cookie
  if (ip) headers['X-Forwarded-For'] = ip
  if (origin) headers.Origin = origin
  if (site) headers['Sec-Fetch-Site'] = site
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(base + p, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  const buf = Buffer.from(await res.arrayBuffer())
  let json = null
  try { json = JSON.parse(buf.toString('utf8')) } catch {}
  return { status: res.status, headers: res.headers, buf, json }
}

let cookie = ''
let adminToken = ''
let viewerToken = ''
try {
  let up = false
  for (let i = 0; i < 80; i++) {
    try { await fetch(base + '/api/auth/session-status'); up = true; break } catch { await new Promise(r => setTimeout(r, 250)) }
  }
  check('前置：隔离服务已启动', up, serverLog.slice(-500))
  if (!up) throw new Error('服务未启动')

  // ---- CORS：生产不默认信任 5173，显式跨源白名单仍生效 ----
  const blockedOrigin = await request('GET', '/api/auth/session-status', { origin: 'http://127.0.0.1:5173' })
  check('B4：NODE_ENV=production 时 Origin=本地5173 不返回 ACAO', !blockedOrigin.headers.get('access-control-allow-origin'))
  const allowedOrigin = await request('GET', '/api/auth/session-status', { origin: 'https://allowed.example' })
  check('B4：显式 WMS_CORS_ORIGINS 精确匹配时返回对应 ACAO', allowedOrigin.headers.get('access-control-allow-origin') === 'https://allowed.example')

  // ---- 登录：管理员拿到备用 Bearer，观察者用于权限呈现 ----
  const adminLogin = await request('POST', '/api/login', { body: { username: 'admin', pin: PIN }, ip: '198.51.100.1' })
  adminToken = adminLogin.json?.token || ''
  cookie = (adminLogin.headers.getSetCookie?.() || [adminLogin.headers.get('set-cookie') || ''])[0].split(';')[0]
  check('登录：管理员种子账号获得 Bearer 与 HttpOnly 会话 Cookie', adminLogin.status === 200 && !!adminToken && /^wms_session=/.test(cookie), `${adminLogin.status} ${JSON.stringify(adminLogin.json)} ${cookie}`)
  const viewerLogin = await request('POST', '/api/login', { body: { username: 'viewer', pin: PIN }, ip: '198.51.100.2' })
  viewerToken = viewerLogin.json?.token || ''
  check('登录：观察者种子账号可用', viewerLogin.status === 200 && !!viewerToken, `${viewerLogin.status}`)

  // ---- B1：bootstrap 明确区分无权限与无数据 ----
  const viewerBoot = await request('GET', '/api/bootstrap', { token: viewerToken })
  check('B1：观察者 bootstrap 返回空审计 + audit_restricted=true', viewerBoot.status === 200 && Array.isArray(viewerBoot.json?.audit) && viewerBoot.json.audit.length === 0 && viewerBoot.json?.audit_restricted === true, JSON.stringify({ status: viewerBoot.status, restricted: viewerBoot.json?.audit_restricted }))
  const adminBoot = await request('GET', '/api/bootstrap', { token: adminToken })
  check('B1：管理员 bootstrap 的 audit_restricted=false 且含审计记录', adminBoot.status === 200 && adminBoot.json?.audit_restricted === false && Array.isArray(adminBoot.json?.audit) && adminBoot.json.audit.length > 0, JSON.stringify({ status: adminBoot.status, restricted: adminBoot.json?.audit_restricted }))

  // ---- B13：账表非法 ID / 枚举统一 400 ----
  const badQueries = [
    '/api/query/ledger?sku_id=abc',
    '/api/query/ledger?loc_id=1.5',
    '/api/query/ledger?sku_id=-1',
    '/api/query/ledger?pool=BAD',
    '/api/query/ledger?doc_type=BAD',
    '/api/query/ledger?exclude_noise=1&sku_id=abc',
    '/api/query/ledger?exclude_noise=1&loc_id=1e2',
    '/api/query/ledger?exclude_noise=1&pool=BAD',
    '/api/query/ledger-summary?sku_id=abc&loc_id=1&pool=OH',
    '/api/query/ledger-summary?sku_id=1&loc_id=1.5&pool=OH',
    '/api/query/ledger-summary?sku_id=1&loc_id=1&pool=BAD',
    '/api/query/ledger-summary?sku_id=1&loc_id=1&pool=OH&doc_type=BAD'
  ]
  const badResults = []
  for (const p of badQueries) badResults.push({ p, ...(await request('GET', p, { token: adminToken })) })
  check('B13：12 组非法账表查询全部返回 400（不再把 NaN 交给数据库冒 500）',
    badResults.every(r => r.status === 400 && typeof r.json?.error === 'string'),
    badResults.filter(r => r.status !== 400).map(r => `${r.p}=${r.status}:${r.json?.error || r.buf.toString().slice(0, 80)}`).join(' | '))
  const goodEmpty = await request('GET', '/api/query/ledger?sku_id=999999&exclude_noise=1', { token: adminToken })
  check('B13：合法但不存在的正整数 ID 仍正常返回空结果', goodEmpty.status === 200 && Array.isArray(goodEmpty.json?.rows) && goodEmpty.json.rows.length === 0, JSON.stringify(goodEmpty.json))

  // ---- B5：备份重接口只认 POST；cookie-only 跨站 POST 被 CSRF 拒绝 ----
  const auditCount = async action => Number((await pgClient.query('SELECT COUNT(*)::int AS n FROM audit_log WHERE action = $1', [action])).rows[0].n)
  const beforeGet = { local: await auditCount('BACKUP_LOCAL'), exp: await auditCount('BACKUP_EXPORT'), down: await auditCount('BACKUP_DOWNLOAD') }
  const getLocal = await request('GET', '/api/backup/local', { token: adminToken })
  const getExport = await request('GET', '/api/backup/export', { token: adminToken })
  const getDownload = await request('GET', '/api/backup/download?name=x.dump', { token: adminToken })
  const afterGet = { local: await auditCount('BACKUP_LOCAL'), exp: await auditCount('BACKUP_EXPORT'), down: await auditCount('BACKUP_DOWNLOAD') }
  check('B5：持管理员 Bearer 的 GET 也被拒绝（404），不触发任何备份副作用',
    [getLocal, getExport, getDownload].every(r => r.status === 404) &&
    JSON.stringify(beforeGet) === JSON.stringify(afterGet),
    JSON.stringify({ status: [getLocal.status, getExport.status, getDownload.status], beforeGet, afterGet }))

  const csrfLocal = await request('POST', '/api/backup/local', { cookie, origin: 'https://evil.example', site: 'cross-site' })
  const csrfExport = await request('POST', '/api/backup/export', { cookie, origin: 'https://evil.example', site: 'cross-site' })
  const afterCsrf = { local: await auditCount('BACKUP_LOCAL'), exp: await auditCount('BACKUP_EXPORT') }
  check('B5：Cookie-only 的跨站 POST backup/local、backup/export 均 403 且无备份审计',
    csrfLocal.status === 403 && csrfExport.status === 403 &&
    afterCsrf.local === beforeGet.local && afterCsrf.exp === beforeGet.exp,
    JSON.stringify({ local: [csrfLocal.status, csrfLocal.json], exp: [csrfExport.status, csrfExport.json], afterCsrf }))

  // 同源页面刷新后可能只剩 HttpOnly Cookie；必须仍能正常备份、导出、下载。
  const sameOrigin = base
  const postLocal = await request('POST', '/api/backup/local', { cookie, origin: sameOrigin, site: 'same-origin' })
  check('B5：同源 Cookie-only POST /api/backup/local 正常返回 dump 且写一条 BACKUP_LOCAL 审计',
    postLocal.status === 200 && /application\/octet-stream/.test(postLocal.headers.get('content-type') || '') && postLocal.buf.length > 0 && await auditCount('BACKUP_LOCAL') === beforeGet.local + 1,
    `status=${postLocal.status} type=${postLocal.headers.get('content-type')} bytes=${postLocal.buf.length} json=${postLocal.json ? JSON.stringify(postLocal.json) : ''}`)
  const postExport = await request('POST', '/api/backup/export', { cookie, origin: sameOrigin, site: 'same-origin' })
  check('B5：同源 Cookie-only POST /api/backup/export 正常返回 JSON 快照并写审计',
    postExport.status === 200 && postExport.json?.format === 'warehouse-snapshot/v2' && await auditCount('BACKUP_EXPORT') === beforeGet.exp + 1,
    `status=${postExport.status} format=${postExport.json?.format} bytes=${postExport.buf.length}`)
  const makeBackup = await request('POST', '/api/backup/create', { token: adminToken, origin: sameOrigin, site: 'same-origin' })
  const backupName = makeBackup.json?.backup?.name || ''
  check('前置：隔离备份目录成功生成一份可下载备份', makeBackup.status === 200 && !!backupName, `${makeBackup.status} ${JSON.stringify(makeBackup.json)}`)
  if (backupName) {
    const postDownload = await request('POST', '/api/backup/download', { cookie, origin: sameOrigin, site: 'same-origin', body: { name: backupName } })
    check('B5：同源 Cookie-only POST /api/backup/download（JSON name）正常交付并写审计',
      postDownload.status === 200 && postDownload.buf.length > 0 && await auditCount('BACKUP_DOWNLOAD') === beforeGet.down + 1,
      `status=${postDownload.status} bytes=${postDownload.buf.length} json=${postDownload.json ? JSON.stringify(postDownload.json) : ''}`)
  }
  const badName = await request('POST', '/api/backup/download', { token: adminToken, body: { name: '../evil.dump' } })
  check('B5：POST 下载从 JSON body 取 name 并拒绝路径穿越', badName.status === 400 && /文件名不合法|不存在/.test(badName.json?.error || ''), `${badName.status} ${JSON.stringify(badName.json)}`)

  // ---- B6：实际 HTTP 证明只冻结 IP×账号，不全局锁死账号 ----
  const attackIps = ['198.51.100.10', '198.51.100.11', '198.51.100.12', '198.51.100.13']
  for (const ip of attackIps) {
    for (let i = 0; i < 5; i++) await request('POST', '/api/login', { body: { username: 'viewer', pin: 'Definitely-Wrong-2026' }, ip })
  }
  const samePair = await request('POST', '/api/login', { body: { username: 'viewer', pin: PIN }, ip: attackIps[0] })
  check('B6：连错 5 次后同一 IP×账号即使口令正确也被 429 退避，并返回 Retry-After / retry_after_ms',
    samePair.status === 429 && samePair.json?.code === 'LOGIN_THROTTLED' && Number(samePair.headers.get('retry-after')) >= 1 && samePair.json?.retry_after_ms > 0,
    `${samePair.status} ${JSON.stringify(samePair.json)} Retry-After=${samePair.headers.get('retry-after')}`)
  const legitOther = await request('POST', '/api/login', { body: { username: 'viewer', pin: PIN }, ip: '198.51.100.99' })
  check('B6：同一账号已遭 20 次跨 IP 错误尝试后，其他来源仍可用正确口令登录（不再全局锁死）', legitOther.status === 200 && !!legitOther.json?.token, `${legitOther.status} ${JSON.stringify(legitOther.json)}`)
  check('B6：同一账号跨 IP 失败达到阈值写入 LOGIN_BURST_ALERT 审计', await auditCount('LOGIN_BURST_ALERT') >= 1)
  const alertCount = await auditCount('LOGIN_BURST_ALERT')
  const loginLocked = await auditCount('LOGIN_LOCKED')
  check('B6：攻击尝试只产生成对的 LOGIN_LOCKED 退避审计与一条跨 IP 告警', loginLocked >= 4 && alertCount === 1, `locked=${loginLocked} alert=${alertCount}`)
} finally {
  try { child.kill('SIGTERM') } catch {}
  await new Promise(resolve => {
    if (child.exitCode !== null || child.killed) return resolve()
    const t = setTimeout(resolve, 3000)
    child.once('exit', () => { clearTimeout(t); resolve() })
  })
  try { await pgClient.end() } catch {}
  try { fs.rmSync(backupDir, { recursive: true, force: true }) } catch {}
}

if (fail) console.log('\n--- server log tail ---\n' + serverLog.slice(-3000))
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
