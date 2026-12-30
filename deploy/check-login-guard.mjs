// 登录防护行为自检：用假 pg 真实加载 server/api.js，验证三件「静态正则证不了」的事：
//   1. 按来源 IP 的滑动窗口限速：第 21 次真的被挡（429），换账号名也挡得住，窗口过后自动放行
//   2. 过期会话由 sweepExpiredSessions 主动清掉，不依赖 token 再次被访问
//   3. 异步口令哈希：hashPin 产出格式不变，verifyPin 能验对、也能拒绝错口令
// 运行：node deploy/check-login-guard.mjs
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-guard-'))
let pass = 0, fail = 0
const check = (n, c, d) => {
  if (c) { pass++; console.log('PASS ' + n) }
  else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')) }
}

// ---- 假 pg：模块加载只需要 SELECT 1 / to_regclass；登录用例需要 users 表返回一个固定账号 ----
// PIN_HASH 由外部先算好注入（见下方「预计算口令哈希」），假库直接拿它当 users.pin。
globalThis.__GUARD_PIN__ = ''
const stubPath = path.join(TMP, 'pg-stub.mjs')
fs.writeFileSync(stubPath, `
const log = globalThis.__GUARD_LOG__ = []
// 持久化会话表的内存替身：api.js 的 sessions 表 SQL 都在这里按模式应答
const sess = globalThis.__GUARD_SESSIONS__ = []
let sid = 0
function handleSessions (q, args) {
  if (/INSERT INTO sessions/i.test(q)) {
    sess.push({
      id: ++sid, token_hash: args[0], user_id: args[1], username: args[2], display_name: args[3], role: args[4], tier: args[5],
      must_change_pin: args[6], remember: args[7], created_at: args[8], last_active_at: args[9], expires_at: args[10]
    })
    return { rows: [{ id: sid }], rowCount: 1 }
  }
  if (/SELECT \\* FROM sessions WHERE token_hash = \\$1/i.test(q)) {
    const row = sess.find(r => r.token_hash === args[0])
    return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 }
  }
  if (/UPDATE sessions SET last_active_at = \\$1, expires_at = \\$2 WHERE token_hash = \\$3/i.test(q)) {
    const row = sess.find(r => r.token_hash === args[2])
    if (!row) return { rows: [], rowCount: 0 }
    row.last_active_at = args[0]; row.expires_at = args[1]
    return { rows: [], rowCount: 1 }
  }
  if (/DELETE FROM sessions WHERE token_hash = \\$1/i.test(q)) {
    const before = sess.length
    for (let i = sess.length - 1; i >= 0; i--) if (sess[i].token_hash === args[0]) sess.splice(i, 1)
    return { rows: [], rowCount: before - sess.length }
  }
  if (/DELETE FROM sessions WHERE expires_at <= \\$1/i.test(q)) {
    const cutoff = Date.parse(args[0])
    const before = sess.length
    for (let i = sess.length - 1; i >= 0; i--) if (Date.parse(sess[i].expires_at) <= cutoff) sess.splice(i, 1)
    return { rows: [], rowCount: before - sess.length }
  }
  if (/DELETE FROM sessions WHERE user_id = \\$1/i.test(q)) {
    const before = sess.length
    for (let i = sess.length - 1; i >= 0; i--) if (Number(sess[i].user_id) === Number(args[0])) sess.splice(i, 1)
    return { rows: [], rowCount: before - sess.length }
  }
  if (/DELETE FROM sessions$/i.test(q.trim())) {
    const n = sess.length; sess.length = 0
    return { rows: [], rowCount: n }
  }
  return null
}
export default { Pool: class {
  async query (sql, args) {
    const q = String(sql)
    log.push(q)
    if (/to_regclass/.test(q)) return { rows: [{ t: 'meta' }], rowCount: 1 }
    const s = handleSessions(q, args)
    if (s) return s
    // 登录链路：users 查询返回一个有效管理员；audit_log 写入假装成功
    if (/FROM users WHERE LOWER\\(username\\)/.test(q) || /FROM users WHERE id = \\$1 FOR UPDATE/.test(q)) {
      return { rows: [{ id: 1, username: 'admin', display_name: '管理员', role: 'admin', pin: globalThis.__GUARD_PIN__, pin_is_default: 0, banned: false, tier: 'tier1' }], rowCount: 1 }
    }
    if (/^\\s*INSERT/i.test(q)) return { rows: [{ id: 999 }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }
  on () {}
  async connect () { return { query: async (sql, args) => this.query(sql, args), release () {} } }
  async end () {}
} }
`)

// api.js 只从 db.js 拿 pg；备份模块不会在加载时连库，原样 import 即可
const abs = rel => pathToFileURL(path.join(ROOT, rel)).href
let dbSrc = fs.readFileSync(path.join(ROOT, 'server/db.js'), 'utf8')
  .replace("import pg from 'pg'", `import pg from '${pathToFileURL(stubPath).href}'`)
  .replace("from './domain.js'", `from '${abs('server/domain.js')}'`)
  .replace("from './pin-policy.js'", `from '${abs('server/pin-policy.js')}'`)
  .replace("from './asset-schema.js'", `from '${abs('server/asset-schema.js')}'`)
  .replace("from './instance-state.js'", `from '${abs('server/instance-state.js')}'`)
  .replace("from '../src/core/time.js'", `from '${abs('src/core/time.js')}'`)
const dbMod = path.join(TMP, 'db-under-test.mjs')
fs.writeFileSync(dbMod, dbSrc)

// backup.js 的副本：它只从 db.js 拿 ROOT/all/schemaTableNames，不碰 pg，但 './db.js' 要指向测试副本
const bakSrc = fs.readFileSync(path.join(ROOT, 'server/backup.js'), 'utf8')
  .replace("from './db.js'", `from '${pathToFileURL(dbMod).href}'`)
  .replace("from '../src/core/time.js'", `from '${abs('src/core/time.js')}'`)
  .replace("from './instance-state.js'", `from '${abs('server/instance-state.js')}'`)
const bakMod = path.join(TMP, 'backup-under-test.mjs')
fs.writeFileSync(bakMod, bakSrc)
const bakUnderTest = pathToFileURL(bakMod).href

// asset.js 的副本：与 api.js 一样只从 db.js / domain.js 取依赖，路径改写到测试副本
let assetSrc = fs.readFileSync(path.join(ROOT, 'server/asset.js'), 'utf8')
  .replace("from './domain.js'", `from '${abs('server/domain.js')}'`)
  .replace("from './db.js'", `from '${pathToFileURL(dbMod).href}'`)
  .replace("from '../src/core/assetNo.js'", `from '${abs('src/core/assetNo.js')}'`)
const assetMod = path.join(TMP, 'asset-under-test.mjs')
fs.writeFileSync(assetMod, assetSrc)

let apiSrc = fs.readFileSync(path.join(ROOT, 'server/api.js'), 'utf8')
  .replace("} from './domain.js'", `} from '${abs('server/domain.js')}'`)
  .replace("from './db.js'", `from '${pathToFileURL(dbMod).href}'`)
  .replace("from './pin-policy.js'", `from '${abs('server/pin-policy.js')}'`)
  .replace("from './instance-state.js'", `from '${abs('server/instance-state.js')}'`)
  // backup.js 同样 import './db.js'，必须一并改写到临时副本，否则它会去加载原始 db.js → 找不到 pg
  .replace("from './backup.js'", `from '${bakUnderTest}'`)
  .replace("from './clock.js'", `from '${abs('server/clock.js')}'`)
  .replace("from './asset.js'", `from '${pathToFileURL(assetMod).href}'`)
  .replace("from '../src/core/time.js'", `from '${abs('src/core/time.js')}'`)
const apiMod = path.join(TMP, 'api-under-test.mjs')
fs.writeFileSync(apiMod, apiSrc)

const db = await import(pathToFileURL(dbMod).href)
const api = await import(pathToFileURL(apiMod).href)

// ---- 1. 按 IP 限速 ----
const thrown = fn => { try { fn(); return null } catch (e) { return e } }
const T0 = 1_700_000_000_000
const IP_A = '203.0.113.10'
const IP_B = '198.51.100.20'

// 20 次全部放行，第 21 次抛 429
let blockedAt = -1
for (let i = 1; i <= 25; i++) {
  const e = thrown(() => api.assertIpNotFlooding(IP_A, T0 + i))
  if (e) { blockedAt = i; check('IP 限速：超限抛 ApiError 且状态码 429', e.status === 429, `status=${e.status}`); break }
}
check('IP 限速：前 20 次放行，第 21 次被挡', blockedAt === 21, `blockedAt=${blockedAt}`)

// 换账号名：限速按 IP 分桶，与账号名无关。这里直接断言「同一 IP 换一个新 IP 键不受影响、
// 同一 IP 继续被挡」——它证明的是限速器的分桶维度是 IP，不是账号。
check('IP 限速：同一 IP 持续被挡（与账号名无关）',
  thrown(() => api.assertIpNotFlooding(IP_A, T0 + 30))?.status === 429)
check('IP 限速：不同 IP 不受牵连', thrown(() => api.assertIpNotFlooding(IP_B, T0 + 30)) === null)

// 窗口滑过 60 秒后自动放行（过期条目被清理）
check('IP 限速：60 秒窗口过后自动放行',
  thrown(() => api.assertIpNotFlooding(IP_A, T0 + 61_000)) === null)

// ---- 2. clientIp 取值 ----
check('clientIp：经反代取 X-Forwarded-For 第一段',
  api.clientIp({ headers: { 'x-forwarded-for': '203.0.113.10, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }) === '203.0.113.10')
check('clientIp：无 XFF 时退回 socket 地址',
  api.clientIp({ headers: {}, socket: { remoteAddress: '192.0.2.5' } }) === '192.0.2.5')
check('clientIp：XFF 首段有空白时 trim',
  api.clientIp({ headers: { 'x-forwarded-for': ' 203.0.113.10 ,10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }) === '203.0.113.10')
check('clientIp：req 为空时不抛错', api.clientIp(null) === '')
// 伪造 XFF 绕过限速 / 把全员打成 429 的根因：只要 socket 不是回环就不许客户端自称来源
check('clientIp：非回环来源不采信 XFF（伪造 XFF 无法绕过限速）',
  api.clientIp({ headers: { 'x-forwarded-for': '203.0.113.10' }, socket: { remoteAddress: '192.0.2.5' } }) === '192.0.2.5')
check('clientIp：::1 与 ::ffff:127.0.0.1 同样算回环',
  api.clientIp({ headers: { 'x-forwarded-for': '203.0.113.10' }, socket: { remoteAddress: '::1' } }) === '203.0.113.10' &&
  api.clientIp({ headers: { 'x-forwarded-for': '203.0.113.10' }, socket: { remoteAddress: '::ffff:127.0.0.1' } }) === '203.0.113.10')

// ---- 2b. 限速 Map 清扫：两个 Map 此前只增不减，每个新 IP / 新账号名各留一条永久记录 ----
const T1 = Date.now()
check('sweepRateLimits：清掉前文按固定时间戳造出的过期 IP 记录', api.sweepRateLimits(T1) > 0)
api.assertIpNotFlooding('198.51.100.77', T1)
check('sweepRateLimits：窗口内的 IP 记录保留', api.sweepRateLimits(T1 + 30_000) === 0)
check('sweepRateLimits：窗口外的 IP 记录被清', api.sweepRateLimits(T1 + 61_000) === 1)

// ---- 3. 过期会话清扫（走真实登录接口拿 token，再验证清扫） ----
// 先用真实的 hashPin 算出口令哈希，注回假库的 users.pin，这样登录链路是端到端跑通的。
globalThis.__GUARD_PIN__ = await db.hashPin('guard-pass-1234')
const reqFor = (ip, body) => ({
  method: 'POST', headers: { authorization: '', 'x-forwarded-for': ip },
  socket: { remoteAddress: '127.0.0.1' }, body
})
const loginUrl = new URL('http://x/api/login')
const callLogin = async (ip, pin = 'guard-pass-1234', username = 'admin') =>
  api.handleApi(reqFor(ip, {}), loginUrl, { username, pin })

const okLogin = await callLogin('203.0.113.99')
check('登录：假库端到端登录成功并签发 token', typeof okLogin?.token === 'string' && okLogin.token.length === 48)
const wrongLogin = await callLogin('203.0.113.99', 'nope').catch(e => e)
check('登录：错口令返回 401（异步 verifyPin 接入登录链路）', wrongLogin?.status === 401)

// ---- 3a. IP×账号指数退避：只冻结这一对组合，不再让任意来源用 5 次错误锁死全站同一账号 ----
const T2 = 1_700_100_000_000
let pairState = null
for (let i = 0; i < 5; i++) pairState = api.nextLoginPairState(pairState, T2)
check('退避：IP×账号连错 5 次先冻结 60 秒', pairState.level === 1 && pairState.until - T2 === 60_000, JSON.stringify(pairState))
let afterExpiry = api.nextLoginPairState(pairState, T2 + 60_001)
check('退避：冻结到期后从 1 次重新计数，但保留连续犯禁层级', afterExpiry.count === 1 && afterExpiry.level === 1 && afterExpiry.until === 0, JSON.stringify(afterExpiry))
for (let i = 0; i < 4; i++) afterExpiry = api.nextLoginPairState(afterExpiry, T2 + 60_002 + i)
check('退避：同一组合再次连错 5 次，冻结时长翻倍为 120 秒', afterExpiry.level === 2 && afterExpiry.until - (T2 + 60_005) === 120_000, JSON.stringify(afterExpiry))
let capped = afterExpiry
for (let i = 0; i < 6; i++) {
  for (let j = 0; j < 5; j++) capped = api.nextLoginPairState(capped, capped.until > 0 ? capped.until + 1 + j : T2 + 100_000 + i * 100 + j)
}
check('退避：连续层级增长有上限，最长不超过 15 分钟', capped.level >= 4 && capped.until > 0 && (capped.until - capped.at) <= 15 * 60_000, JSON.stringify(capped))
check('退避：长时间无失败后状态自动衰减', api.nextLoginPairState(capped, capped.at + 31 * 60_000).level === 0)

const throttleIp = '203.0.113.120'
for (let i = 0; i < 5; i++) await callLogin(throttleIp, 'nope').catch(() => {})
const blockedSameIp = await callLogin(throttleIp, 'guard-pass-1234').catch(e => e)
check('登录：同一 IP 连错 5 次后，该 IP×账号被 429 退避', blockedSameIp?.status === 429 && blockedSameIp?.extra?.code === 'LOGIN_THROTTLED')
const okOtherIp = await callLogin('203.0.113.121', 'guard-pass-1234')
check('登录：其他来源不受牵连，正确口令仍可登录（账号不再被全局锁死）', typeof okOtherIp?.token === 'string' && okOtherIp.token.length === 48)

// 用同一 token 发一个鉴权请求：会话存在时应通过（返回 200）。
// 必须用只读路由 /api/monitor——它走 auth() 但不改会话状态。
// 不能用 /api/auth/logout：它会把会话真的登掉，后面就没法验证「清扫」本身了。
const authed = async token =>
  api.handleApi({ method: 'GET', headers: { authorization: 'Bearer ' + token }, socket: {} },
    new URL('http://x/api/monitor'), {}).then(() => 200).catch(e => e.status)
check('会话：登录后 token 可通过鉴权', (await authed(okLogin.token)) === 200)

// 把时钟拨到 31 分钟后清扫：这条会话应被主动删除，无需再被访问
const swept = await api.sweepExpiredSessions(Date.now() + 31 * 60 * 1000)
check('sweepExpiredSessions：过期会话被主动清掉（本机登录 + 其他 IP 验证登录共 2 条）', swept === 2, `swept=${swept}`)
check('会话：清扫后同一 token 变为 401', (await authed(okLogin.token)) === 401)
check('sweepExpiredSessions：再扫一次返回 0（已清空）', (await api.sweepExpiredSessions(Date.now() + 32 * 60 * 1000)) === 0)

// 未过期会话不能被误删
const ok2 = await callLogin('203.0.113.98')
check('sweepExpiredSessions：未过期会话不被误删', (await api.sweepExpiredSessions(Date.now() + 5 * 60 * 1000)) === 0 && (await authed(ok2.token)) === 200)

// ---- 3b. 记住登录：30 天滑动有效期，31 分钟不杀、31 天才杀 ----
const callLoginRemember = async (ip, remember) => api.handleApi(reqFor(ip, {}), loginUrl,
  { username: 'admin', pin: 'guard-pass-1234', remember })
const remLogin = await callLoginRemember('203.0.113.96', true)
check('记住登录：登录返回 remember=true 且 TTL 为 30 天',
  remLogin?.remember === true && remLogin?.ttl_ms === 30 * 24 * 60 * 60 * 1000,
  `remember=${remLogin?.remember} ttl=${remLogin?.ttl_ms}`)
check('记住登录：数据库中存的是 token 哈希而非明文',
  globalThis.__GUARD_SESSIONS__.some(s => s.remember === true && s.token_hash !== remLogin.token && s.token_hash === createHash('sha256').update(remLogin.token).digest('hex')))
// 31 分钟后清扫：普通 30 分钟会话 ok2 被清（返回 1），记住登录会话仍存活
const swept2 = await api.sweepExpiredSessions(Date.now() + 31 * 60 * 1000)
check('记住登录：31 分钟后的清扫只清普通会话（返回 1）', swept2 === 1, `swept=${swept2}`)
check('记住登录：31 分钟后 token 仍可通过鉴权', (await authed(remLogin.token)) === 200)
check('记住登录：普通会话 ok2 已被清掉', (await authed(ok2.token)) === 401)
// 再隔 31 天：记住登录会话到期被清
const swept3 = await api.sweepExpiredSessions(Date.now() + 31 * 24 * 60 * 60 * 1000)
check('记住登录：超过 30 天未使用被清扫（返回 1）', swept3 === 1, `swept=${swept3}`)
check('记住登录：过期后 token 变为 401', (await authed(remLogin.token)) === 401)
// 未勾选记住登录（默认）：TTL 仍为 30 分钟
const plainLogin = await callLoginRemember('203.0.113.95', false)
check('不勾选记住登录：remember=false 且 TTL 为 30 分钟',
  plainLogin?.remember === false && plainLogin?.ttl_ms === 30 * 60 * 1000)

// 限速状态回收：先造一条新的失败记录；IP 窗口 1 分钟、退避状态保留 30 分钟、告警窗口 10 分钟。
await callLogin('203.0.113.97', 'nope').catch(() => {})
const T3 = Date.now()
check('sweepRateLimits：清理过期 IP 窗口记录', api.sweepRateLimits(T3 + 9 * 60 * 1000) > 0)
check('sweepRateLimits：退避状态在 30 分钟内仍保留', thrown(() => api.assertLoginNotThrottled(throttleIp, 'admin'))?.status === 429)
check('sweepRateLimits：过期异常告警时间戳被回收', api.sweepRateLimits(T3 + 29 * 60 * 1000) >= 1)
check('sweepRateLimits：超过 30 分钟无失败的登录退避状态被回收', api.sweepRateLimits(T3 + 31 * 60 * 1000) >= 2)
check('sweepRateLimits：回收后同一 IP×账号可重新尝试', thrown(() => api.assertLoginNotThrottled(throttleIp, 'admin')) === null)
check('sweepRateLimits：再扫一次没有可回收条目', api.sweepRateLimits(T3 + 32 * 60 * 1000) === 0)

// ---- 4. 异步口令哈希 ----
const stored = await db.hashPin('correct-horse')
check('hashPin：产出格式仍为 pbkdf2$210000$saltHex$hashHex',
  /^pbkdf2\$210000\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(stored), stored.slice(0, 24))
check('verifyPin：正确口令验对', await db.verifyPin('correct-horse', stored) === true)
check('verifyPin：错误口令拒绝', await db.verifyPin('wrong-horse', stored) === false)
check('verifyPin：空存储拒绝', await db.verifyPin('x', '') === false)
check('verifyPin：畸形哈希（缺段）拒绝', await db.verifyPin('x', 'pbkdf2$210000$abcd') === false)
check('hashPin：随机盐，两次哈希不相同（但都能验对）',
  (await db.hashPin('same')) !== (await db.hashPin('same')))

fs.rmSync(TMP, { recursive: true, force: true })
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
