// P1-1 ~ P1-5 行为自检：路径门禁/Cookie 纯函数 + 真实加载 server/api.js 验证二次校验、
// 失败锁定、随机临时口令与会话吊销。
// 运行：node deploy/check-p1-security.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.env.DATABASE_URL ||= 'postgresql://stub:stub@127.0.0.1:5432/stub'
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-p1-'))
const BACKUPS = path.join(TMP, 'backups')
fs.mkdirSync(BACKUPS, { recursive: true })
process.env.BACKUP_DIR = BACKUPS
let pass = 0, fail = 0
const check = (n, c, d) => {
  if (c) { pass++; console.log('PASS ' + n) }
  else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')) }
}
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const abs = rel => pathToFileURL(path.join(ROOT, rel)).href

// ---------- P1-1 路径门禁纯函数 ----------
const guard = await import(abs('server/http-guard.js'))
const gp = p => guard.resolveStaticPath(p)
check('P1-1 编码点 /%70ortal.html 解码后识别为受保护', gp('/%70ortal.html').ok && gp('/%70ortal.html').protected && gp('/%70ortal.html').rel === '/portal.html')
check('P1-1 /portal%2Ehtml 识别为受保护', gp('/portal%2Ehtml').ok && gp('/portal%2Ehtml').protected)
check('P1-1 双斜杠 //portal.html 规范化后仍受保护', gp('//portal.html').ok && gp('//portal.html').protected && gp('//portal.html').rel === '/portal.html')
check('P1-1 大写 /PORTAL.HTML 仍受保护', gp('/PORTAL.HTML').ok && gp('/PORTAL.HTML').protected)
check('P1-1 /x/../portal.html 规范化后受保护', gp('/x/../portal.html').ok && gp('/x/../portal.html').protected)
check('P1-1 /showcase 前缀与配图受保护',
  gp('/showcase.html').protected && gp('/showcase/hero.jpg').protected)
check('P1-1 编码斜杠/反斜杠/反斜杠/非法编码一律 400',
  ['/x/..%2fportal.html', '/showcase%2Fhero.jpg', '/%5cportal.html', '/portal%5C.html', '/%E0%A4%A', '/portal\\..\\portal.html']
    .every(p => { const r = gp(p); return !r.ok && r.status === 400 }))
check('P1-1 普通静态资源不受影响',
  gp('/assets/app.js').ok && !gp('/assets/app.js').protected && gp('/').rel === '/index.html')

// ---------- P1-2 Cookie ----------
const ck = guard.buildSessionCookie({ headers: { 'x-forwarded-proto': 'https' } }, 'tok-1', 1800)
check('P1-2 会话 Cookie 带 Max-Age / HttpOnly / SameSite=Lax / Secure',
  /^wms_session=tok-1;/.test(ck) && /Max-Age=1800/.test(ck) && /HttpOnly/.test(ck) && /SameSite=Lax/.test(ck) && /; Secure$/.test(ck))
const ckHttp = guard.buildSessionCookie({ headers: {} }, 't', 59.9)
check('P1-2 HTTP 下不带 Secure，Max-Age 向下取整', /Max-Age=59/.test(ckHttp) && !/Secure/.test(ckHttp))
const ckClear = guard.buildClearSessionCookie({ headers: {} })
check('P1-2 登出清 Cookie 带 Max-Age=0', /^wms_session=;/.test(ckClear) && /Max-Age=0/.test(ckClear))
check('P1-2 session-status 按剩余 TTL 重发 Cookie 且前端带 credentials',
  /url\.pathname === '\/api\/auth\/session-status'/.test(read('server/index.js')) &&
  /buildSessionCookie\(req, token, out\.remember \? Number\(out\.remaining_ms\)/.test(read('server/index.js')) &&
  /credentials: 'same-origin'/.test(read('src/api/index.js')))
check('P1-2 tier2 跳转前先探测 /portal.html 门禁，失败清会话回登录页',
  /fetch\(PORTAL_URL/.test(read('src/stores/useApp.js')) &&
  /redirected \|\| landed !== '\/portal\.html'/.test(read('src/stores/useApp.js')) &&
  /登录状态同步失败，请重新登录后再试/.test(read('src/stores/useApp.js')))

// ---------- P1-3/4/5 真实 api.js 行为 ----------
const pinPolicy = await import(abs('server/pin-policy.js'))
const weak = ['short', '1234567', 'aaaaaaaa', 'xxxxxxxx']
const rejected = weak.filter(p => { try { pinPolicy.assertPinStrength(p, 'admin'); return false } catch { return true } })
let sameNameRejected = false
try { pinPolicy.assertPinStrength('longaccount', 'longaccount') } catch { sameNameRejected = true }
check('P1-5 统一口令强度拒绝过短/重复/同账号名', rejected.length === weak.length && sameNameRejected)
check('P1-5 已移除临时口令生成器：新增/重置密码只能由管理员手动指定',
  !('generateTempPin' in pinPolicy) && !/generateTempPin|TEMP_PIN_/.test(read('server/pin-policy.js')))

const pgStub = path.join(TMP, 'pg-stub.mjs')
globalThis.__P1__ = { users: [], audits: [], seq: 99, sessions: [], sessSeq: 0 }
fs.writeFileSync(pgStub, `
const S = globalThis.__P1__
const today = (() => {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0')
})()
function rowOf (u) { return u ? { ...u } : null }
export default { Pool: class {
  async query (sql, args) {
    const q = String(sql)
    if (/to_regclass/.test(q)) return { rows: [{ t: 'meta' }], rowCount: 1 }
    if (/FROM meta WHERE key = \\$1/.test(q)) return { rows: [{ value: today }], rowCount: 1 }
    if (/FROM users WHERE LOWER\\(username\\) = LOWER\\(\\$1\\) AND role = \\$2/.test(q)) {
      const u = S.users.find(x => x.username.toLowerCase() === String(args[0]).toLowerCase() && x.role === args[1])
      return { rows: u ? [rowOf(u)] : [], rowCount: u ? 1 : 0 }
    }
    if (/FROM users WHERE LOWER\\(username\\) = LOWER\\(\\$1\\) AND id <> \\$2/.test(q)) {
      const u = S.users.find(x => x.username.toLowerCase() === String(args[0]).toLowerCase() && Number(x.id) !== Number(args[1]))
      return { rows: u ? [{ id: u.id }] : [], rowCount: u ? 1 : 0 }
    }
    if (/FROM users WHERE LOWER\\(username\\) = LOWER\\(\\$1\\)/.test(q)) {
      const u = S.users.find(x => x.username.toLowerCase() === String(args[0]).toLowerCase())
      return { rows: u ? [rowOf(u)] : [], rowCount: u ? 1 : 0 }
    }
    if (/SELECT pin FROM users WHERE id = \\$1/.test(q)) {
      const u = S.users.find(x => Number(x.id) === Number(args[0]))
      return { rows: u ? [{ pin: u.pin }] : [], rowCount: u ? 1 : 0 }
    }
    if (/SELECT id FROM users WHERE id = \\$1/.test(q)) {
      const u = S.users.find(x => Number(x.id) === Number(args[0]))
      return { rows: u ? [{ id: u.id }] : [], rowCount: u ? 1 : 0 }
    }
    if (/FROM users WHERE id = \\$1/.test(q)) {
      const u = S.users.find(x => Number(x.id) === Number(args[0]))
      return { rows: u ? [rowOf(u)] : [], rowCount: u ? 1 : 0 }
    }
    if (/^UPDATE users SET pin = \\$1, pin_is_default = TRUE WHERE id = \\$2/.test(q.trim())) {
      const u = S.users.find(x => Number(x.id) === Number(args[1]))
      if (!u) return { rows: [], rowCount: 0 }
      u.pin = args[0]; u.pin_is_default = 1
      return { rows: [], rowCount: 1 }
    }
    if (/^UPDATE users SET pin = \\$1, pin_is_default = FALSE WHERE id = \\$2/.test(q.trim())) {
      const u = S.users.find(x => Number(x.id) === Number(args[1]))
      if (!u) return { rows: [], rowCount: 0 }
      u.pin = args[0]; u.pin_is_default = 0
      return { rows: [], rowCount: 1 }
    }
    if (/^UPDATE users SET pin_is_default = TRUE WHERE id = \\$1/.test(q.trim())) {
      const u = S.users.find(x => Number(x.id) === Number(args[0]))
      if (!u) return { rows: [], rowCount: 0 }
      u.pin_is_default = 1
      return { rows: [], rowCount: 1 }
    }
    if (/^UPDATE users SET username = \\$1, display_name = \\$2, tier = \\$3, banned = \\$4, pin = \\$5, pin_is_default = \\$6 WHERE id = \\$7/.test(q.trim())) {
      const u = S.users.find(x => Number(x.id) === Number(args[6]))
      if (!u) return { rows: [], rowCount: 0 }
      u.username = args[0]; u.display_name = args[1]; u.tier = args[2]; u.banned = args[3]; u.pin = args[4]; u.pin_is_default = args[5] ? 1 : 0
      return { rows: [], rowCount: 1 }
    }
    if (/^UPDATE users SET username = \\$1, display_name = \\$2 WHERE id = \\$3/.test(q.trim())) {
      const u = S.users.find(x => Number(x.id) === Number(args[2]))
      if (!u) return { rows: [], rowCount: 0 }
      u.username = args[0]; u.display_name = args[1]
      return { rows: [], rowCount: 1 }
    }
    if (/^UPDATE users SET username = \\$1 WHERE id = \\$2/.test(q.trim())) {
      const u = S.users.find(x => Number(x.id) === Number(args[1]))
      if (!u) return { rows: [], rowCount: 0 }
      u.username = args[0]
      return { rows: [], rowCount: 1 }
    }
    if (/^INSERT INTO sessions/i.test(q.trim())) {
      const id = ++S.sessSeq
      S.sessions.push({ id, token_hash: args[0], user_id: args[1], username: args[2], display_name: args[3], role: args[4],
        tier: args[5], must_change_pin: args[6], remember: args[7], created_at: args[8], last_active_at: args[9], expires_at: args[10] })
      return { rows: [{ id }], rowCount: 1 }
    }
    if (/^SELECT \\* FROM sessions WHERE token_hash = \\$1/i.test(q.trim())) {
      const row = S.sessions.find(r => r.token_hash === args[0])
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 }
    }
    if (/^UPDATE sessions SET last_active_at = \\$1, expires_at = \\$2 WHERE token_hash = \\$3/i.test(q.trim())) {
      const row = S.sessions.find(r => r.token_hash === args[2])
      if (!row) return { rows: [], rowCount: 0 }
      row.last_active_at = args[0]; row.expires_at = args[1]
      return { rows: [], rowCount: 1 }
    }
    if (/^DELETE FROM sessions WHERE token_hash = \\$1/i.test(q.trim())) {
      const before = S.sessions.length
      S.sessions = S.sessions.filter(r => r.token_hash !== args[0])
      return { rows: [], rowCount: before - S.sessions.length }
    }
    if (/^DELETE FROM sessions WHERE user_id = \\$1/i.test(q.trim())) {
      const before = S.sessions.length
      S.sessions = S.sessions.filter(r => Number(r.user_id) !== Number(args[0]))
      return { rows: [], rowCount: before - S.sessions.length }
    }
    if (/^UPDATE sessions SET username = \\$1, display_name = \\$2 WHERE user_id = \\$3/i.test(q.trim())) {
      let n = 0
      for (const r of S.sessions) if (Number(r.user_id) === Number(args[2])) { r.username = args[0]; r.display_name = args[1]; n++ }
      return { rows: [], rowCount: n }
    }
    if (/^UPDATE sessions SET username = \\$1 WHERE user_id = \\$2/i.test(q.trim())) {
      let n = 0
      for (const r of S.sessions) if (Number(r.user_id) === Number(args[1])) { r.username = args[0]; n++ }
      return { rows: [], rowCount: n }
    }
    if (/^UPDATE sessions SET display_name = \\$1 WHERE user_id = \\$2/i.test(q.trim())) {
      let n = 0
      for (const r of S.sessions) if (Number(r.user_id) === Number(args[1])) { r.display_name = args[0]; n++ }
      return { rows: [], rowCount: n }
    }
    if (/^UPDATE sessions SET username = \\$1, display_name = \\$2 WHERE user_id = \\$3/i.test(q.trim())) {
      let n = 0
      for (const r of S.sessions) if (Number(r.user_id) === Number(args[2])) { r.username = args[0]; r.display_name = args[1]; n++ }
      return { rows: [], rowCount: n }
    }
    if (/^INSERT INTO users/.test(q.trim())) {
      const id = ++S.seq
      // INSERT 列顺序 (username, display_name, role, tier, pin, pin_is_default, banned)，
      // 布尔列是 TRUE / FALSE 字面量（新建账号首次登录强制改密），占位符只有 5 个。
      S.users.push({ id, username: args[0], display_name: args[1], role: args[2], tier: args[3], pin: args[4],
        pin_is_default: 1, banned: false })
      return { rows: [{ id }], rowCount: 1 }
    }
    if (/^INSERT INTO audit_log/.test(q.trim())) {
      S.audits.push({ actor: args[1], action: args[2], entity: args[3], entityId: args[4], detail: args[5] })
      return { rows: [], rowCount: 1 }
    }
    if (/^\\s*INSERT/i.test(q)) return { rows: [{ id: 999 }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }
  on () {}
  async connect () { return { query: async (sql, args) => this.query(sql, args), release () {} } }
  async end () {}
} }
`)

const rewrite = (src, from, to, label) => {
  if (!src.includes(from)) throw new Error(`改写未命中：${label} 中找不到 ${from}`)
  return src.replace(from, () => to)
}
let dbSrc = rewrite(read('server/db.js'), "import pg from 'pg'", `import pg from '${pathToFileURL(pgStub).href}'`, 'db.js')
dbSrc = rewrite(dbSrc, "from './domain.js'", `from '${abs('server/domain.js')}'`, 'db.js')
dbSrc = rewrite(dbSrc, "from './asset-schema.js'", `from '${abs('server/asset-schema.js')}'`, 'db.js')
dbSrc = rewrite(dbSrc, "from './instance-state.js'", `from '${abs('server/instance-state.js')}'`, 'db.js')
const dbMod = path.join(TMP, 'db-under-test.mjs')
fs.writeFileSync(dbMod, dbSrc)
let bakSrc = rewrite(read('server/backup.js'), "from './db.js'", `from '${pathToFileURL(dbMod).href}'`, 'backup.js')
bakSrc = rewrite(bakSrc, "from '../src/core/time.js'", `from '${abs('src/core/time.js')}'`, 'backup.js')
bakSrc = rewrite(bakSrc, "from './instance-state.js'", `from '${abs('server/instance-state.js')}'`, 'backup.js')
const bakMod = path.join(TMP, 'backup-under-test.mjs')
fs.writeFileSync(bakMod, bakSrc)
let assetSrc = rewrite(read('server/asset.js'), "from './domain.js'", `from '${abs('server/domain.js')}'`, 'asset.js')
assetSrc = rewrite(assetSrc, "from './db.js'", `from '${pathToFileURL(dbMod).href}'`, 'asset.js')
assetSrc = rewrite(assetSrc, "from '../src/core/assetNo.js'", `from '${abs('src/core/assetNo.js')}'`, 'asset.js')
const assetMod = path.join(TMP, 'asset-under-test.mjs')
fs.writeFileSync(assetMod, assetSrc)
let apiSrc = rewrite(read('server/api.js'), "} from './domain.js'", `} from '${abs('server/domain.js')}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './db.js'", `from '${pathToFileURL(dbMod).href}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './pin-policy.js'", `from '${abs('server/pin-policy.js')}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './instance-state.js'", `from '${abs('server/instance-state.js')}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './backup.js'", `from '${pathToFileURL(bakMod).href}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './clock.js'", `from '${abs('server/clock.js')}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './asset.js'", `from '${pathToFileURL(assetMod).href}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from '../src/core/time.js'", `from '${abs('src/core/time.js')}'`, 'api.js')
const apiMod = path.join(TMP, 'api-under-test.mjs')
fs.writeFileSync(apiMod, apiSrc)

const db = await import(pathToFileURL(dbMod).href)
const S = globalThis.__P1__
const ADMIN_PIN = 'Admin-Pass-123', ADMIN2_PIN = 'Admin2-Pass-123', VIEWER_PIN = 'Viewer-Pass-123'
S.users.push(
  { id: 1, username: 'admin', display_name: '管理员', role: 'admin', pin: await db.hashPin(ADMIN_PIN), pin_is_default: 0, banned: false, tier: 'tier1' },
  { id: 2, username: 'admin2', display_name: '管理员2', role: 'admin', pin: await db.hashPin(ADMIN2_PIN), pin_is_default: 0, banned: false, tier: 'tier1' },
  { id: 3, username: 'viewer', display_name: '观察者', role: 'viewer', pin: await db.hashPin(VIEWER_PIN), pin_is_default: 0, banned: false, tier: 'tier1' }
)
const api = await import(pathToFileURL(apiMod).href)
const mkReq = (method, token) => ({ method, headers: token ? { authorization: `Bearer ${token}` } : {}, socket: { remoteAddress: '127.0.0.1' } })
const call = (method, p, body = {}, token = '') => api.handleApi(mkReq(method, token), new URL('http://x' + p), body)
const expectErr = async (fn, status) => { try { await fn(); return false } catch (e) { return e?.status === status } }
const login = async (username, pin) => (await call('POST', '/api/login', { username, pin })).token

const adminTok = await login('admin', ADMIN_PIN)
const admin2Tok = await login('admin2', ADMIN2_PIN)
check('测试准备：两名管理员均可登录', !!adminTok && !!admin2Tok)

// P1-3 setUserPin 必须校验操作者当前口令
check('P1-3 改他人口令缺 current_pin 被拒 403',
  await expectErr(() => call('POST', '/api/users/2/pin', { new_pin: 'NewPass-123', confirm_pin: 'NewPass-123' }, adminTok), 403))
check('P1-3 改他人口令 current_pin 错误被拒 403',
  await expectErr(() => call('POST', '/api/users/2/pin', { current_pin: 'wrong', new_pin: 'NewPass-123', confirm_pin: 'NewPass-123' }, adminTok), 403))
const setOk = await call('POST', '/api/users/2/pin', { current_pin: ADMIN_PIN, new_pin: 'NewPass-123', confirm_pin: 'NewPass-123' }, adminTok)
check('P1-3 当前口令正确才能改他人口令，且写入生效、对方会话被吊销',
  setOk.ok && await db.verifyPin('NewPass-123', S.users.find(u => u.id === 2).pin) &&
  await expectErr(() => call('GET', '/api/users', {}, admin2Tok), 401))
// P1-3 renameUser：改管理员要口令，改观察者不需要
check('P1-3 改管理员账号名缺 current_pin 被拒 403',
  await expectErr(() => call('PUT', '/api/users/2/username', { username: 'admin2x' }, adminTok), 403))
const renameAdmin = await call('PUT', '/api/users/2/username', { username: 'admin2x', current_pin: ADMIN_PIN }, adminTok)
check('P1-3 改管理员账号名带正确 current_pin 成功', renameAdmin.ok && S.users.find(u => u.id === 2).username === 'admin2x')
const renameViewer = await call('PUT', '/api/users/3/username', { username: 'viewer2' }, adminTok)
check('P1-3 观察者改名不需要操作者口令', renameViewer.ok && S.users.find(u => u.id === 3).username === 'viewer2')

// P1-4 updateSelf 复用 'pin' 失败桶锁定
let all403 = true
for (let i = 0; i < 5; i++) {
  if (!await expectErr(() => call('PUT', '/api/users/me', { current_pin: 'bad', username: 'admin', display_name: '管理员' }, adminTok), 403)) all403 = false
}
check('P1-4 updateSelf 连续错 5 次均 403 且开始锁定',
  all403 && await expectErr(() => call('PUT', '/api/users/me', { current_pin: 'bad', username: 'admin', display_name: '管理员' }, adminTok), 429))
check('P1-4 锁定审计写入 PIN 桶对应动作',
  S.audits.some(a => a.action === 'SELF_UPDATE_PIN_FAILED'))

// 用另一名未被锁的管理员继续验证 P1-5
// admin2 口令刚被改为 NewPass-123，重新登录拿 token
const admin2NewTok = await login('admin2x', 'NewPass-123')
check('准备：改名并改密后的 admin2 可用新凭据登录', !!admin2NewTok)
// v1.0.75：取消「待改密」+ 新增账号必须手动指定初始密码（可指定权限组与组别）
const noPinCreate = await expectErr(() => call('POST', '/api/users', { username: 'viewer3', display_name: '观察者3', role: 'viewer', tier: 'tier1' }, admin2NewTok), 400)
check('P1-5 新增账号不填初始密码被拒 400（系统不生成默认初始密码）', noPinCreate)
const created = await call('POST', '/api/users', { username: 'viewer3', display_name: '观察者3', role: 'viewer', tier: 'tier2', pin: 'Manual-Pass-123' }, admin2NewTok)
const newV = S.users.find(u => u.username === 'viewer3')
check('P1-5 新建观察者：初始密码按管理员手动输入写入（允许 6–64 位临时口令），并标记首次登录强制改密，可指定组别',
  created.ok && created.temp_pin === undefined && newV?.role === 'viewer' && newV?.tier === 'tier2' &&
  Number(newV?.pin_is_default) === 1 && await db.verifyPin('Manual-Pass-123', newV?.pin))
const createdAdmin = await call('POST', '/api/users', { username: 'admin3', display_name: '管理员3', role: 'admin', tier: 'tier1', pin: 'Manual-Admin-456' }, admin2NewTok)
const newA = S.users.find(u => u.username === 'admin3')
check('P1-5 新建管理员：可指定权限组为管理员，初始密码手动指定、首次登录强制改密',
  createdAdmin.ok && newA?.role === 'admin' && newA?.tier === 'tier1' && Number(newA?.pin_is_default) === 1 &&
  await db.verifyPin('Manual-Admin-456', newA?.pin))
const viewerLogin = await call('POST', '/api/login', { username: 'viewer3', pin: 'Manual-Pass-123' })
const viewerTok = viewerLogin.token
check('P1-5 新观察者用管理员设定的初始密码登录成功，但被强制改密（must_change_pin=true）',
  !!viewerTok && viewerLogin.must_change_pin === true && viewerLogin.user?.tier === 'tier2')
const resetNoPin = await expectErr(() => call('POST', `/api/users/${newV.id}/reset-pin`, {}, admin2NewTok), 400)
check('P1-5 重置观察者密码不提供新密码被拒 400（不再自动生成初始密码）', resetNoPin)
const reset = await call('POST', `/api/users/${newV.id}/reset-pin`, { new_pin: 'Manual-Reset-456', confirm_pin: 'Manual-Reset-456' }, admin2NewTok)
const resetV = S.users.find(u => u.id === newV.id)
check('P1-5 观察者临时密码由管理员手动指定：旧密码失效、新密码可验真、首次登录仍强制改密',
  reset.ok && reset.temp_pin === undefined && Number(resetV.pin_is_default) === 1 &&
  await db.verifyPin('Manual-Reset-456', resetV.pin) && !await db.verifyPin('Manual-Pass-123', resetV.pin))
check('P1-5 重置后该观察者旧会话立即失效',
  await expectErr(() => api.handleApi({ method: 'GET', headers: { authorization: `Bearer ${viewerTok}` }, socket: {} },
    new URL('http://x/api/auth/session-status'), {}), 401))

// 编辑账号：UID / 权限组不可改；账号 / 显示名 / 组别可改
const uidRejected = await expectErr(() => call('PUT', `/api/users/${newV.id}`, { uid: 99999 }, admin2NewTok), 400)
const roleRejected = await expectErr(() => call('PUT', `/api/users/${newV.id}`, { role: 'admin' }, admin2NewTok), 400)
check('P1-5 编辑账号：篡改 UID 被拒 400、修改权限组被拒 400', uidRejected && roleRejected && newV.role === 'viewer')
const editOk = await call('PUT', `/api/users/${newV.id}`, { username: 'viewer3x', display_name: '观察者3改', tier: 'tier1', uid: newV.id, role: 'viewer' }, admin2NewTok)
check('P1-5 编辑账号：账号 / 显示名 / 组别可改，权限组与 UID 保持原值',
  editOk.ok && newV.username === 'viewer3x' && newV.display_name === '观察者3改' && newV.tier === 'tier1' && newV.role === 'viewer')

// ---------- reset-pin.mjs 安全约束（静态 + 用法） ----------
const resetScript = read('deploy/reset-pin.mjs')
check('P1-5 reset-pin.mjs 禁止 argv 传口令、不改 banned、写审计、复用强度规则',
  /禁止写在命令行/.test(resetScript) && !/banned = FALSE/.test(resetScript) &&
  /INSERT INTO audit_log/.test(resetScript) && /assertPinStrength/.test(resetScript) &&
  /readSecret/.test(resetScript))
let refusedArgv = false
try {
  execFileSync(process.execPath, [path.join(ROOT, 'deploy/reset-pin.mjs'), 'admin', 'SomePass-123'],
    { stdio: 'pipe', env: { ...process.env, DATABASE_URL: 'postgresql://x' } })
} catch (e) { refusedArgv = e.status === 2 }
check('P1-5 reset-pin.mjs 传入口令参数直接拒绝退出(2)', refusedArgv)

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
