#!/usr/bin/env node
// 2026-12-31 评审整改 HTTP 回归（P0-1 / P1-1 / P1-2 / P1-3）。
// 只允许在名称含 test/e2e 的隔离库运行：按 server/schema.postgres.sql 幂等补建对象（DDL 无 DROP，不清空既有数据）。
// 用法：RESTORE_AUTH_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/wms_restore_auth_test node deploy/check-restore-auth-http.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DB = process.env.RESTORE_AUTH_TEST_DATABASE_URL || ''
const PIN = 'RESTORE-Auth-2026'
if (!DB) throw new Error('缺少 RESTORE_AUTH_TEST_DATABASE_URL')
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
const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-restore-auth-'))
const pgBin = 'C:\\Program Files\\PostgreSQL\\16\\bin'
const childEnv = {
  ...process.env,
  NODE_ENV: 'production',
  HOST: '127.0.0.1',
  PORT: String(port),
  DATABASE_URL: DB,
  BACKUP_DIR: backupDir,
  WMS_BOOTSTRAP_PIN: PIN,
  WMS_CLOCK_CHECK: 'off',
  RESTORE_DRAIN_TIMEOUT_MS: '5000'
}
if (fs.existsSync(pgBin)) {
  const inheritedPath = process.env.PATH || process.env.Path || ''
  for (const k of Object.keys(childEnv)) if (k.toLowerCase() === 'path') delete childEnv[k]
  childEnv.PATH = pgBin + ';' + inheritedPath
}
const child = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
  cwd: ROOT,
  env: childEnv,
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
    method, headers, redirect: 'manual', ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  const buf = Buffer.from(await res.arrayBuffer())
  let json = null
  try { json = JSON.parse(buf.toString('utf8')) } catch {}
  return { status: res.status, headers: res.headers, buf, json, text: buf.toString('utf8') }
}

// 原始 http 请求：用于「未认证但携带超大/畸形 body」——服务端提前 401 不再读 body，客户端仍能拿到响应。
function rawPost (p, bodyText, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: p, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyText), ...headers }
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, text, json })
      })
    })
    req.on('error', err => reject(err))
    req.end(bodyText)
  })
}

const stateFile = path.join(backupDir, '.last-restore.json')
const markerFile = path.join(backupDir, '.restore-in-progress.json')
const noState = () => !fs.existsSync(stateFile) && !fs.existsSync(markerFile)

let adminToken = '', adminCookie = '', viewerToken = ''
try {
  let up = false
  for (let i = 0; i < 80; i++) {
    try { await fetch(base + '/api/auth/session-status'); up = true; break } catch { await new Promise(r => setTimeout(r, 250)) }
  }
  check('前置：隔离服务已启动（临时库 + 临时 BACKUP_DIR）', up, serverLog.slice(-500))
  if (!up) throw new Error('服务未启动')

  // ===== P0-1：未授权恢复不得触碰全站栅栏 =====
  const unauthRestore = await request('POST', '/api/backup/restore', { body: { name: 'x.dump' } })
  check('P0-1：未登录 POST /api/backup/restore 直接 401 SESSION_MISSING（不是 503）',
    unauthRestore.status === 401 && unauthRestore.json?.code === 'SESSION_MISSING', `${unauthRestore.status} ${unauthRestore.text.slice(0, 160)}`)
  const probe1 = await request('GET', '/api/auth/session-status')
  const probe2 = await request('GET', '/api/bootstrap')
  check('P0-1：未授权恢复之后普通 API 不进入维护态（401 而不是 503 MAINTENANCE）',
    probe1.status === 401 && probe1.json?.code !== 'MAINTENANCE' && probe2.status === 401 && probe2.json?.code !== 'MAINTENANCE',
    `session-status=${probe1.status} bootstrap=${probe2.status}`)
  check('P0-1：未授权恢复不写 .last-restore.json、不产生恢复 marker', noState(), fs.readdirSync(backupDir).join(','))

  // 并发：40 个未授权恢复 + 40 个探针交错，探针不得出现任何 503
  const restores = [], probes = []
  for (let i = 0; i < 40; i++) {
    restores.push(request('POST', '/api/backup/restore', { body: { name: 'x.dump' } }))
    probes.push(request('GET', '/api/auth/session-status'))
  }
  const [rList, pList] = await Promise.all([Promise.all(restores), Promise.all(probes)])
  const rBad = rList.filter(r => r.status !== 401)
  const p503 = pList.filter(p => p.status === 503 || p.json?.code === 'MAINTENANCE')
  check('P0-1：并发 40 次未授权恢复全部 401，同期 40 个普通探针零 503',
    rBad.length === 0 && p503.length === 0 && pList.every(p => p.status === 401),
    `restore non-401=${rBad.length} probe503=${p503.length} probeStatuses=${[...new Set(pList.map(p => p.status))].join(',')}`)
  check('P0-1：并发攻击后仍未写实例状态文件', noState(), fs.readdirSync(backupDir).join(','))

  // ===== 登录 =====
  const adminLogin = await request('POST', '/api/login', { body: { username: 'admin', pin: PIN }, ip: '203.0.113.1' })
  adminToken = adminLogin.json?.token || ''
  adminCookie = (adminLogin.headers.getSetCookie?.() || [adminLogin.headers.get('set-cookie') || ''])[0].split(';')[0]
  check('登录：管理员种子账号拿到 Bearer 与 Cookie', adminLogin.status === 200 && !!adminToken && /^wms_session=/.test(adminCookie), `${adminLogin.status} ${adminLogin.text.slice(0, 160)}`)
  const viewerLogin = await request('POST', '/api/login', { body: { username: 'viewer', pin: PIN }, ip: '203.0.113.2' })
  viewerToken = viewerLogin.json?.token || ''
  check('登录：观察者种子账号可用', viewerLogin.status === 200 && !!viewerToken, `${viewerLogin.status}`)

  // ===== P0-1：已登录非管理员同样不得置栅栏 =====
  const viewerRestore = await request('POST', '/api/backup/restore', { token: viewerToken, body: { name: 'x.dump' } })
  check('P0-1：观察者（非管理员）POST restore → 403 观察者权限', viewerRestore.status === 403 && /观察者权限/.test(viewerRestore.json?.error || ''), `${viewerRestore.status} ${viewerRestore.text.slice(0, 160)}`)
  const bootAfterViewer = await request('GET', '/api/bootstrap', { token: adminToken })
  check('P0-1：观察者尝试后管理员 bootstrap 仍 200（未置栅栏，未写实例状态）',
    bootAfterViewer.status === 200 && noState(), `bootstrap=${bootAfterViewer.status} stateExists=${!noState()}`)

  // 合法管理员但备份名非法：走到业务校验即 400，不进入恢复、不写状态文件
  const badName = await request('POST', '/api/backup/restore', { token: adminToken, body: { name: '../evil.dump' } })
  check('P0-1：管理员但备份名非法 → 400 备份文件名不合法，且不写 .last-restore.json',
    badName.status === 400 && /文件名不合法/.test(badName.json?.error || '') && noState(), `${badName.status} ${badName.text.slice(0, 160)} stateExists=${!noState()}`)

  // ===== P1-2：CSRF 默认拒绝 =====
  const csrfNoHeaders = await request('POST', '/api/backup/restore', { cookie: adminCookie, body: { name: 'x.dump' } })
  check('P1-2：管理员 Cookie 写请求缺 Origin 且缺 Sec-Fetch-Site → 403 默认拒绝，不置栅栏',
    csrfNoHeaders.status === 403 && /跨站写请求被拒绝/.test(csrfNoHeaders.json?.error || '') && noState(), `${csrfNoHeaders.status} ${csrfNoHeaders.text.slice(0, 160)}`)
  const csrfCrossSite = await request('POST', '/api/backup/restore', { cookie: adminCookie, site: 'cross-site', body: { name: 'x.dump' } })
  check('P1-2：Sec-Fetch-Site: cross-site 的 Cookie 写请求 → 403', csrfCrossSite.status === 403, `${csrfCrossSite.status}`)
  const csrfEvilOrigin = await request('POST', '/api/backup/restore', { cookie: adminCookie, origin: 'https://evil.example', site: 'cross-site', body: { name: 'x.dump' } })
  check('P1-2：Origin 指向异源的 Cookie 写请求 → 403', csrfEvilOrigin.status === 403, `${csrfEvilOrigin.status}`)
  const csrfSameOrigin = await request('POST', '/api/backup/restore', { cookie: adminCookie, origin: base, site: 'same-origin', body: { name: 'x.dump' } })
  check('P1-2：同源 Origin 的 Cookie 写请求通过 CSRF 校验（到备份名校验：400 而非 403）',
    csrfSameOrigin.status === 400 && /文件名不合法/.test(csrfSameOrigin.json?.error || ''), `${csrfSameOrigin.status} ${csrfSameOrigin.text.slice(0, 160)}`)
  const csrfSameSiteHeader = await request('POST', '/api/backup/restore', { cookie: adminCookie, site: 'same-origin', body: { name: 'x.dump' } })
  check('P1-2：Sec-Fetch-Site: same-origin（无 Origin）也放行（400 到备份名校验）', csrfSameSiteHeader.status === 400, `${csrfSameSiteHeader.status}`)
  check('P1-2：CSRF 各分支尝试后仍未写实例状态文件', noState(), fs.readdirSync(backupDir).join(','))

  // ===== P1-1：先预检再读 body =====
  const bigBody = JSON.stringify({ note: 'x'.repeat(1_200_000) })
  const bigUnauth = await rawPost('/api/documents', bigBody)
  check('P1-1：未认证写请求带 1.2MB body → 先被 401 拒绝（不是先读完 body 再 413）',
    bigUnauth.status === 401 && bigUnauth.json?.code === 'SESSION_MISSING', `${bigUnauth.status} ${bigUnauth.text.slice(0, 160)}`)
  const badJsonUnauth = await rawPost('/api/documents', '{bad json')
  check('P1-1：未认证写请求带非法 JSON → 401（预检先于 JSON 解析）', badJsonUnauth.status === 401, `${badJsonUnauth.status} ${badJsonUnauth.text.slice(0, 160)}`)
  const badJsonAdmin = await rawPost('/api/documents', '{bad json', { Authorization: 'Bearer ' + adminToken })
  check('P1-1：已认证管理员写请求带非法 JSON → 400 请求体不是合法 JSON（预检通过后才解析）',
    badJsonAdmin.status === 400 && /合法 JSON/.test(badJsonAdmin.json?.error || ''), `${badJsonAdmin.status} ${badJsonAdmin.text.slice(0, 160)}`)

  // ===== P1-3：静态资源缺失 404 / SPA 回退仅限页面 =====
  const dlAnon = await request('GET', '/downloads/missing.apk')
  check('P1-3：未登录访问缺失的 /downloads/missing.apk → 302 回登录页（门禁不变）',
    dlAnon.status === 302 && dlAnon.headers.get('location') === '/', `${dlAnon.status} location=${dlAnon.headers.get('location')}`)
  const dlAuthed = await request('GET', '/downloads/missing.apk', { cookie: adminCookie })
  check('P1-3：已登录访问缺失的 /downloads/missing.apk → 404 纯文本（不再 200 HTML）',
    dlAuthed.status === 404 && /text\/plain/.test(dlAuthed.headers.get('content-type') || ''), `${dlAuthed.status} ${dlAuthed.headers.get('content-type')}`)
  const dlDir = await request('GET', '/downloads/', { cookie: adminCookie })
  check('P1-3：/downloads/ 目录本身 → 404', dlDir.status === 404, `${dlDir.status}`)
  const missingJs = await request('GET', '/assets/not-exist.js', { cookie: adminCookie })
  check('P1-3：缺失的 /assets/not-exist.js → 404（不再回退成 HTML）',
    missingJs.status === 404, `${missingJs.status} ${missingJs.headers.get('content-type')}`)
  const missingPng = await request('GET', '/not-exist.png')
  check('P1-3：根路径缺失的 .png → 404', missingPng.status === 404, `${missingPng.status}`)
  const spaRoute = await request('GET', '/documents/abc', { cookie: adminCookie })
  check('P1-3：无扩展名的前端路由 /documents/abc → 200 HTML（SPA 回退保留）',
    spaRoute.status === 200 && /text\/html/.test(spaRoute.headers.get('content-type') || ''), `${spaRoute.status} ${spaRoute.headers.get('content-type')}`)
  const missingHtml = await request('GET', '/whatever.html', { cookie: adminCookie })
  check('P1-3：缺失的 .html 页面仍回退 index.html → 200 HTML', missingHtml.status === 200 && /text\/html/.test(missingHtml.headers.get('content-type') || ''), `${missingHtml.status}`)

  // ===== 正向回归：合法管理员完整恢复仍可用（先置栅栏，恢复后会话清空需重登）=====
  const makeBackup = await request('POST', '/api/backup/create', { token: adminToken })
  const backupName = makeBackup.json?.backup?.name || ''
  check('正向：管理员创建备份成功', makeBackup.status === 200 && !!backupName, `${makeBackup.status} ${makeBackup.text.slice(0, 200)}`)
  if (backupName) {
    const doRestore = await request('POST', '/api/backup/restore', { token: adminToken, body: { name: backupName } })
    check('正向：管理员 POST /api/backup/restore 成功（200 ok=true, relogin_required=true）',
      doRestore.status === 200 && doRestore.json?.ok === true && doRestore.json?.relogin_required === true,
      `${doRestore.status} ${doRestore.text.slice(0, 300)}`)
    const stateAfter = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null
    check('正向：成功恢复后写入 .last-restore.json 且 ok=true', !!stateAfter && stateAfter.ok === true && stateAfter.backup === backupName, JSON.stringify(stateAfter).slice(0, 200))
    const oldToken = await request('GET', '/api/bootstrap', { token: adminToken })
    check('正向：恢复后旧会话被作废（bootstrap 401）', oldToken.status === 401, `${oldToken.status}`)
    const relogin = await request('POST', '/api/login', { body: { username: 'admin', pin: PIN }, ip: '203.0.113.3' })
    adminToken = relogin.json?.token || ''
    const bootAgain = await request('GET', '/api/bootstrap', { token: adminToken })
    check('正向：恢复后管理员重新登录并 bootstrap 200', relogin.status === 200 && !!adminToken && bootAgain.status === 200, `login=${relogin.status} boot=${bootAgain.status}`)
  }

  // 收尾：普通请求仍正常
  const finalBoot = await request('GET', '/api/bootstrap', { token: adminToken })
  check('收尾：管理员 bootstrap 仍 200', finalBoot.status === 200, `bootstrap=${finalBoot.status} files=${fs.readdirSync(backupDir).join(',')}`)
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
