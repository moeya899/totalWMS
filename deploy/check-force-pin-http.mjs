#!/usr/bin/env node
// 2026-12-31 强制改密 HTTP 回归（观察者初始密码 000000 → 首次登录必须先改密）。
// 只允许在名称含 test/e2e 的隔离库运行：按 server/schema.postgres.sql 幂等补建对象（DDL 无 DROP，不清空既有数据）。
// 用法：FORCE_PIN_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/wms_force_pin_test node deploy/check-force-pin-http.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DB = process.env.FORCE_PIN_TEST_DATABASE_URL || ''
if (!DB) throw new Error('缺少 FORCE_PIN_TEST_DATABASE_URL')
const dbName = new URL(DB).pathname.replace(/^\//, '')
if (!/test|e2e/i.test(dbName)) throw new Error(`拒绝执行：数据库名「${dbName}」不含 test/e2e`)

const ADMIN_PIN = 'Admin-Pass-2026'
let pass = 0, fail = 0
function check (name, ok, detail = '') {
  if (ok) { pass++; console.log('PASS ' + name) }
  else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

const hashPinSync = pin => {
  const salt = crypto.randomBytes(16)
  const h = crypto.pbkdf2Sync(String(pin), salt, 210000, 32, 'sha256')
  return `pbkdf2$${210000}$${salt.toString('hex')}$${h.toString('hex')}`
}
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex')

const pgClient = new pg.Client({ connectionString: DB })
await pgClient.connect()
await pgClient.query(fs.readFileSync(path.join(ROOT, 'server/schema.postgres.sql'), 'utf8'))

// 预置一个「历史弱口令」账号：口令是 000000，但标记已被早期迁移清成 false，并带着一条旧的 remember 会话。
// 服务启动迁移应自动补标 pin_is_default=true 并作废这条旧会话。
const legacyToken = crypto.randomBytes(24).toString('hex')
const legacyUserId = Number((await pgClient.query(
  "INSERT INTO users (username, display_name, role, tier, pin, pin_is_default, banned) VALUES ('legacy_weak','历史观察者','viewer','tier1',$1,FALSE,FALSE) RETURNING id",
  [hashPinSync('000000')])).rows[0].id)
const nowIso = new Date().toISOString()
const expIso = new Date(Date.now() + 24 * 3600 * 1000).toISOString()
await pgClient.query(
  `INSERT INTO sessions (token_hash, user_id, username, display_name, role, tier, must_change_pin, remember, created_at, last_active_at, expires_at)
   VALUES ($1,$2,'legacy_weak','历史观察者','viewer','tier1',FALSE,TRUE,$3,$3,$4)`,
  [sha256(legacyToken), legacyUserId, nowIso, expIso])

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.once('error', reject)
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const port = await freePort()
const base = `http://127.0.0.1:${port}`
const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-force-pin-'))
const pgBin = 'C:\\Program Files\\PostgreSQL\\16\\bin'
const childEnv = {
  ...process.env,
  NODE_ENV: 'production',
  HOST: '127.0.0.1',
  PORT: String(port),
  DATABASE_URL: DB,
  BACKUP_DIR: backupDir,
  WMS_BOOTSTRAP_PIN: ADMIN_PIN,
  WMS_CLOCK_CHECK: 'off'
}
if (fs.existsSync(pgBin)) {
  const inheritedPath = process.env.PATH || process.env.Path || ''
  for (const k of Object.keys(childEnv)) if (k.toLowerCase() === 'path') delete childEnv[k]
  childEnv.PATH = pgBin + ';' + inheritedPath
}
const child = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
  cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe']
})
let serverLog = ''
child.stdout.on('data', d => { serverLog += d })
child.stderr.on('data', d => { serverLog += d })

async function request (method, p, { token = '', body } = {}) {
  const headers = {}
  if (token) headers.Authorization = 'Bearer ' + token
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(base + p, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  const buf = Buffer.from(await res.arrayBuffer())
  let json = null
  try { json = JSON.parse(buf.toString('utf8')) } catch {}
  return { status: res.status, json, text: buf.toString('utf8') }
}
const userRow = async username => (await pgClient.query('SELECT id, role, tier, pin_is_default, pin FROM users WHERE username=$1', [username])).rows[0]

try {
  let up = false
  for (let i = 0; i < 80; i++) {
    try { await fetch(base + '/api/auth/session-status'); up = true; break } catch { await new Promise(r => setTimeout(r, 250)) }
  }
  check('前置：隔离服务已启动', up, serverLog.slice(-500))
  if (!up) throw new Error('服务未启动')

  // ===== 启动迁移：历史 000000 账号补标 + 清旧会话 =====
  const legacyAfter = await userRow('legacy_weak')
  const legacySessions = Number((await pgClient.query('SELECT COUNT(*)::int AS n FROM sessions WHERE user_id=$1', [legacyUserId])).rows[0].n)
  check('迁移：历史 000000 账号（pin_is_default 原为 false）启动后自动补标为待改密', legacyAfter.pin_is_default === true, JSON.stringify(legacyAfter))
  check('迁移：历史 000000 账号的存量 remember 会话被作废', legacySessions === 0 && (await request('GET', '/api/auth/session-status', { token: legacyToken })).status === 401, `sessions=${legacySessions}`)
  check('迁移：启动日志记录补标数量', /已将 1 个仍使用弱初始密码的历史账号标记/.test(serverLog), serverLog.slice(-800))

  // ===== 种子管理员仍是引导账号，不强制改密 =====
  const adminLogin = await request('POST', '/api/login', { body: { username: 'admin', pin: ADMIN_PIN } })
  const adminToken = adminLogin.json?.token || ''
  check('种子管理员登录：不进入强制改密（可正常管理）', adminLogin.status === 200 && !!adminToken && adminLogin.json?.must_change_pin === false, `${adminLogin.status} ${adminLogin.text.slice(0, 160)}`)

  // ===== 管理员创建观察者：初始密码 000000（6–64 位临时口令放行）=====
  const created = await request('POST', '/api/users', { token: adminToken, body: { username: 'worker_weak', display_name: '小王', role: 'viewer', tier: 'tier1', pin: '000000', confirm_pin: '000000' } })
  const weakRow = await userRow('worker_weak')
  check('创建观察者：初始密码 000000 允许，写入后 pin_is_default=true', created.status === 200 && weakRow?.pin_is_default === true, `${created.status} ${created.text.slice(0, 160)}`)
  const weakId = Number(weakRow.id)

  // ===== 首次登录：000000 登录成功但被强制改密（即使勾选记住登录也不给长期会话）=====
  const weakLogin = await request('POST', '/api/login', { body: { username: 'worker_weak', pin: '000000', remember: true } })
  const weakToken = weakLogin.json?.token || ''
  check('观察者用 000000 首次登录：200 且 must_change_pin=true、remember=false',
    weakLogin.status === 200 && weakLogin.json?.must_change_pin === true && weakLogin.json?.remember === false && weakLogin.json?.user?.username === 'worker_weak', `${weakLogin.status} ${weakLogin.text.slice(0, 200)}`)

  const bootBlocked = await request('GET', '/api/bootstrap', { token: weakToken })
  check('强制改密前访问业务接口（bootstrap）被 428 拦截', bootBlocked.status === 428 && /必须先修改初始口令/.test(bootBlocked.json?.error || ''), `${bootBlocked.status} ${bootBlocked.text.slice(0, 160)}`)
  const usersBlocked = await request('GET', '/api/users', { token: weakToken })
  check('强制改密前访问其它接口（/api/users）同样被 428 拦截', usersBlocked.status === 428, `${usersBlocked.status}`)
  const st = await request('GET', '/api/auth/session-status', { token: weakToken })
  check('session-status 只读探针返回 must_change_pin=true（前端刷新可恢复改密界面）', st.status === 200 && st.json?.user?.must_change_pin === true && st.json?.user?.username === 'worker_weak', `${st.status} ${st.text.slice(0, 200)}`)

  // ===== 新密码必须满足强度规则，弱口令不能蒙混过关 =====
  const tooShort = await request('POST', '/api/auth/change-pin', { token: weakToken, body: { old_pin: '000000', new_pin: '111111', confirm_pin: '111111' } })
  check('强制改密：新密码 111111 被拒（至少 8 位）', tooShort.status === 400 || tooShort.status === 422, `${tooShort.status} ${tooShort.text.slice(0, 160)}`)
  const repeated = await request('POST', '/api/auth/change-pin', { token: weakToken, body: { old_pin: '000000', new_pin: 'aaaaaaaa', confirm_pin: 'aaaaaaaa' } })
  check('强制改密：新密码 aaaaaaaa 被拒（重复字符）', repeated.status === 400 || repeated.status === 422, `${repeated.status}`)
  const sameName = await request('POST', '/api/auth/change-pin', { token: weakToken, body: { old_pin: '000000', new_pin: 'worker_weak', confirm_pin: 'worker_weak' } })
  check('强制改密：新密码与账号名相同被拒', sameName.status === 400 || sameName.status === 422, `${sameName.status}`)
  const mismatch = await request('POST', '/api/auth/change-pin', { token: weakToken, body: { old_pin: '000000', new_pin: 'Worker-Pass-2027', confirm_pin: 'Worker-Pass-2028' } })
  check('强制改密：两次新密码不一致被拒', mismatch.status === 400, `${mismatch.status}`)

  // ===== 合法改密后：旧会话全失效，必须用新密码重新登录 =====
  const changed = await request('POST', '/api/auth/change-pin', { token: weakToken, body: { old_pin: '000000', new_pin: 'Worker-Pass-2027', confirm_pin: 'Worker-Pass-2027' } })
  check('强制改密：合法新密码修改成功（relogin_required=true）', changed.status === 200 && changed.json?.ok === true && changed.json?.relogin_required === true, `${changed.status} ${changed.text.slice(0, 160)}`)
  const oldTokenAfter = await request('GET', '/api/bootstrap', { token: weakToken })
  check('改密成功后强制态旧会话立即失效（401）', oldTokenAfter.status === 401, `${oldTokenAfter.status}`)
  const oldPinLogin = await request('POST', '/api/login', { body: { username: 'worker_weak', pin: '000000' } })
  check('改密后旧口令 000000 无法再登录（401）', oldPinLogin.status === 401, `${oldPinLogin.status}`)
  const newLogin = await request('POST', '/api/login', { body: { username: 'worker_weak', pin: 'Worker-Pass-2027' } })
  const workerToken = newLogin.json?.token || ''
  const bootOk = await request('GET', '/api/bootstrap', { token: workerToken })
  const weakAfterChange = await userRow('worker_weak')
  check('改密后用新密码登录：must_change_pin=false 且 bootstrap 200、pin_is_default=false',
    newLogin.status === 200 && newLogin.json?.must_change_pin === false && bootOk.status === 200 && weakAfterChange.pin_is_default === false, `${newLogin.status} ${bootOk.status} flag=${weakAfterChange.pin_is_default}`)

  // ===== 管理员重置观察者密码：仍强制首次改密并吊销旧会话 =====
  const reset = await request('PUT', `/api/users/${weakId}`, { token: adminToken, body: { new_pin: '000000', confirm_pin: '000000' } })
  const rowAfterReset = await userRow('worker_weak')
  const oldWorkerTok = await request('GET', '/api/bootstrap', { token: workerToken })
  check('管理员重置为 000000：成功、pin_is_default=true、该账号旧会话被吊销', reset.status === 200 && rowAfterReset.pin_is_default === true && oldWorkerTok.status === 401, `${reset.status} ${reset.text.slice(0, 160)}`)
  const reloginAfterReset = await request('POST', '/api/login', { body: { username: 'worker_weak', pin: '000000' } })
  check('重置后用临时密码登录：再次被强制改密', reloginAfterReset.status === 200 && reloginAfterReset.json?.must_change_pin === true, `${reloginAfterReset.status} ${reloginAfterReset.text.slice(0, 160)}`)
  const changed2 = await request('POST', '/api/auth/change-pin', { token: reloginAfterReset.json?.token, body: { old_pin: '000000', new_pin: 'Worker-Pass-2028', confirm_pin: 'Worker-Pass-2028' } })
  const login2 = await request('POST', '/api/login', { body: { username: 'worker_weak', pin: 'Worker-Pass-2028' } })
  check('重置后再次修改为合法新密码 → 新密码可正常登录', changed2.status === 200 && login2.status === 200 && login2.json?.must_change_pin === false, `${changed2.status} ${login2.status}`)

  // ===== 管理员设的初始密码即使是强密码，只要标记为初始口令也强制首登修改 =====
  const createdStrong = await request('POST', '/api/users', { token: adminToken, body: { username: 'worker_strong_init', display_name: '强初始密码', role: 'viewer', tier: 'tier1', pin: 'Initial-Strong-2026', confirm_pin: 'Initial-Strong-2026' } })
  const strongLogin = await request('POST', '/api/login', { body: { username: 'worker_strong_init', pin: 'Initial-Strong-2026' } })
  check('管理员新建账号：初始密码为强密码也标记待改密，首次登录 must_change_pin=true', createdStrong.status === 200 && strongLogin.status === 200 && strongLogin.json?.must_change_pin === true, `${createdStrong.status} ${strongLogin.status} ${strongLogin.text.slice(0, 120)}`)

  // ===== 历史 000000 账号：迁移补标后登录被强制改密，改完可正常进入 =====
  const legacyLogin = await request('POST', '/api/login', { body: { username: 'legacy_weak', pin: '000000' } })
  check('历史 000000 账号登录：must_change_pin=true', legacyLogin.status === 200 && legacyLogin.json?.must_change_pin === true, `${legacyLogin.status} ${legacyLogin.text.slice(0, 160)}`)
  const legacyBootBlocked = await request('GET', '/api/bootstrap', { token: legacyLogin.json?.token })
  check('历史 000000 账号未改密前 bootstrap 被 428 拦截', legacyBootBlocked.status === 428, `${legacyBootBlocked.status}`)
  const legacyChanged = await request('POST', '/api/auth/change-pin', { token: legacyLogin.json?.token, body: { old_pin: '000000', new_pin: 'Legacy-Pass-2027', confirm_pin: 'Legacy-Pass-2027' } })
  const legacyNewLogin = await request('POST', '/api/login', { body: { username: 'legacy_weak', pin: 'Legacy-Pass-2027' } })
  check('历史 000000 账号完成强制改密后：新密码登录 must_change_pin=false', legacyChanged.status === 200 && legacyNewLogin.status === 200 && legacyNewLogin.json?.must_change_pin === false, `${legacyChanged.status} ${legacyNewLogin.status}`)

  // ===== tier2 观察者同样可完成强制改密 =====
  const createdTier2 = await request('POST', '/api/users', { token: adminToken, body: { username: 'portal_worker', display_name: '中转页观察者', role: 'viewer', tier: 'tier2', pin: '000000', confirm_pin: '000000' } })
  const tier2Login = await request('POST', '/api/login', { body: { username: 'portal_worker', pin: '000000' } })
  const tier2Changed = await request('POST', '/api/auth/change-pin', { token: tier2Login.json?.token, body: { old_pin: '000000', new_pin: 'Portal-Pass-2027', confirm_pin: 'Portal-Pass-2027' } })
  check('tier2 观察者首次登录同样强制改密，且可在改密卡片完成修改', createdTier2.status === 200 && tier2Login.status === 200 && tier2Login.json?.must_change_pin === true && tier2Changed.status === 200, `${createdTier2.status} ${tier2Login.status} ${tier2Changed.status}`)

  const finalBoot = await request('GET', '/api/bootstrap', { token: adminToken })
  check('收尾：管理员 bootstrap 仍 200', finalBoot.status === 200, `${finalBoot.status}`)
} catch (e) {
  fail++
  console.log('FAIL 未捕获异常 :: ' + (e?.stack || e))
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
