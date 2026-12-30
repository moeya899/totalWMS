// 第二批行为验证（2026-12-06 重写）：观察者调备份写接口必须被 requireAdmin 拦（403），
// 且 listBackups 不对任何 .dump 整文件读取（哈希不再在列表阶段计算）。
//
// 为什么要重写：旧版用「抽取函数体 + 字符串拼接假依赖」的方式跑 listBackups，
// 源码每新增一个模块级依赖（这次是 v1.0.24 加的 readSidecar）桩就会 ReferenceError，
// 而且崩在半路——前面的 PASS 是真的，后面的用例根本没跑到，退出码却不可信。
// 新版与 check-login-guard.mjs 同款：真实加载 server/api.js + backup.js，
// 只在边界（pg 驱动、BACKUP_DIR）做替换，源码内部怎么改依赖都不会让桩失效。
//
// 运行：node deploy/check-batch2.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-b2-'))
const FAKE_BACKUPS = path.join(TMP, 'backups')
fs.mkdirSync(FAKE_BACKUPS, { recursive: true })
let pass = 0, fail = 0
const check = (n, c, d) => {
  if (c) { pass++; console.log('PASS ' + n) }
  else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')) }
}

// ---- 口令哈希：先用真实的 db.hashPin 算好，再注回假库（登录链路端到端走真实代码） ----
const abs = rel => pathToFileURL(path.join(ROOT, rel)).href
const pgStub = path.join(TMP, 'pg-stub.mjs')
globalThis.__B2__ = { pin: { admin: '', viewer: '' }, queries: [], closeLocs: [], sessions: [], sessSeq: 0 }
fs.writeFileSync(pgStub, `
const S = globalThis.__B2__
function handleSessions (q, args) {
  if (/INSERT INTO sessions/i.test(q)) {
    const id = ++S.sessSeq
    S.sessions.push({ id, token_hash: args[0], user_id: args[1], username: args[2], display_name: args[3], role: args[4],
      tier: args[5], must_change_pin: args[6], remember: args[7], created_at: args[8], last_active_at: args[9], expires_at: args[10] })
    return { rows: [{ id }], rowCount: 1 }
  }
  if (/SELECT \\* FROM sessions WHERE token_hash = \\$1/i.test(q)) {
    const row = S.sessions.find(r => r.token_hash === args[0])
    return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 }
  }
  if (/UPDATE sessions SET last_active_at = \\$1, expires_at = \\$2 WHERE token_hash = \\$3/i.test(q)) {
    const row = S.sessions.find(r => r.token_hash === args[2])
    if (!row) return { rows: [], rowCount: 0 }
    row.last_active_at = args[0]; row.expires_at = args[1]
    return { rows: [], rowCount: 1 }
  }
  if (/DELETE FROM sessions WHERE token_hash = \\$1/i.test(q)) {
    const before = S.sessions.length
    S.sessions = S.sessions.filter(r => r.token_hash !== args[0])
    return { rows: [], rowCount: before - S.sessions.length }
  }
  if (/DELETE FROM sessions WHERE user_id = \\$1/i.test(q)) {
    const before = S.sessions.length
    S.sessions = S.sessions.filter(r => Number(r.user_id) !== Number(args[0]))
    return { rows: [], rowCount: before - S.sessions.length }
  }
  if (/DELETE FROM sessions WHERE expires_at <= \\$1/i.test(q)) {
    const cutoff = Date.parse(args[0])
    const before = S.sessions.length
    S.sessions = S.sessions.filter(r => Date.parse(r.expires_at) > cutoff)
    return { rows: [], rowCount: before - S.sessions.length }
  }
  if (/DELETE FROM sessions$/i.test(q.trim())) {
    const n = S.sessions.length; S.sessions = []
    return { rows: [], rowCount: n }
  }
  return null
}
export default { Pool: class {
  async query (sql, args) {
    S.queries.push(String(sql))
    const sess = handleSessions(String(sql), args)
    if (sess) return sess
    if (/to_regclass/.test(sql)) return { rows: [{ t: 'meta' }], rowCount: 1 }
    // closeBlockers 行为用例：A/B 两个库位各有一张已确认盘点单；
    // A 冻结于 01:00，B 在 02:00 有普通业务流水，B 盘点冻结于 03:00。
    if (/^SELECT \\* FROM locations$/.test(String(sql).trim())) {
      return { rows: [{ id: 1, name: 'A库位' }, { id: 2, name: 'B库位' }], rowCount: 2 }
    }
    if (/^SELECT \\* FROM documents WHERE doc_type = 'PDD' AND period_id = \\$\\d+ AND status = 'confirmed'$/.test(String(sql).trim())) {
      const periodId = Number(args?.[0])
      if (periodId === 1) {
        return { rows: [
          { id: 11, doc_no: 'PDD-LOC1', loc_id: 1, period_id: 1, frozen_at: '2026-01-01T01:00:00.000Z' },
          { id: 12, doc_no: 'PDD-LOC2', loc_id: 2, period_id: 1, frozen_at: '2026-01-01T03:00:00.000Z' }
        ], rowCount: 2 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (/doc_type = 'PDD' AND period_id = \\$\\d+ AND loc_id = \\$\\d+ AND status = 'confirmed'/.test(sql)) {
      const periodId = Number(args?.[0]), locId = Number(args?.[1])
      if (periodId === 1 && (locId === 1 || locId === 2)) {
        return { rows: [{ id: 10 + locId, doc_no: 'PDD-LOC' + locId, loc_id: locId, period_id: 1,
          frozen_at: locId === 1 ? '2026-01-01T01:00:00.000Z' : '2026-01-01T03:00:00.000Z' }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (/^SELECT l\\.id FROM stock_ledger l JOIN documents d ON d\\.id = l\\.document_id/.test(sql)) {
      S.closeLocs.push({ sql: String(sql), args: [...(args || [])] })
      const hasLoc = /l\\.loc_id\\s*=/.test(sql)
      const frozenAt = String(args?.[0] || '')
      const locId = hasLoc ? Number(args?.[1]) : null
      const visible = hasLoc ? locId === 2 : true
      if (visible && '2026-01-01T02:00:00.000Z' > frozenAt) return { rows: [{ id: 99 }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }
    if (/FROM users WHERE LOWER\\(username\\)/.test(sql)) {
      // 按请求的账号名返回 admin 或 viewer；口令哈希由外部用真实 hashPin 预先算好
      const name = String(args?.[0] || '').toLowerCase()
      const isViewer = name === 'viewer'
      return { rows: [{ id: isViewer ? 2 : 1, username: isViewer ? 'viewer' : 'admin', display_name: isViewer ? '观察员' : '管理员',
        role: isViewer ? 'viewer' : 'admin', pin: isViewer ? S.pin.viewer : S.pin.admin, pin_is_default: 0, banned: false, tier: 'tier1' }], rowCount: 1 }
    }
    if (/FROM users WHERE id/.test(sql)) {
      const id = Number(args?.[0])
      const isViewer = id === 2
      return { rows: [{ id, username: isViewer ? 'viewer' : 'admin', display_name: isViewer ? '观察员' : '管理员',
        role: isViewer ? 'viewer' : 'admin', pin: isViewer ? S.pin.viewer : S.pin.admin, pin_is_default: 0, banned: false, tier: 'tier1' }], rowCount: 1 }
    }
    // maybeFirstLoginBackup 会查 last_auto_backup_date：返回一个「未来日期」，
    // 与今天不等 → 走并发认领落空分支 → 不去 spawn pg_dump（本机没有 pg_dump）
    if (/FROM meta WHERE key = \\?/.test(sql)) return { rows: [{ value: '9999-12-31' }], rowCount: 1 }
    if (/^\\s*INSERT/i.test(sql)) return { rows: [{ id: 999 }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }
  on () {}
  async connect () { return { query: async (sql, args) => this.query(sql, args), release () {} } }
  async end () {}
} }
`)

// 每次改写都必须命中：源文件每新增一个相对导入，漏改写就会在加载时炸成 ERR_MODULE_NOT_FOUND，
// 而崩溃发生在任何断言之前——前半段 PASS 与退出码都不可信（v1.0.40 合入 asset.js 后本脚本正是这样静默失效的）。
// 替换值用函数形式传入，避免路径里的 $ 被当成替换模式。
const rewrite = (src, from, to, label) => {
  if (!src.includes(from)) throw new Error(`改写未命中：${label} 中找不到 ${from}`)
  return src.replace(from, () => to)
}

let dbSrc = rewrite(fs.readFileSync(path.join(ROOT, 'server/db.js'), 'utf8'),
  "import pg from 'pg'", `import pg from '${pathToFileURL(pgStub).href}'`, 'db.js')
dbSrc = rewrite(dbSrc, "from './domain.js'", `from '${abs('server/domain.js')}'`, 'db.js')
dbSrc = rewrite(dbSrc, "from './asset-schema.js'", `from '${abs('server/asset-schema.js')}'`, 'db.js')
dbSrc = rewrite(dbSrc, "from './instance-state.js'", `from '${abs('server/instance-state.js')}'`, 'db.js')
// db.js 目前不直接引用 pin-policy.js（口令强度由 api.js 调用）；仅在存在该导入时才改写。
if (dbSrc.includes("from './pin-policy.js'")) {
  dbSrc = rewrite(dbSrc, "from './pin-policy.js'", `from '${abs('server/pin-policy.js')}'`, 'db.js')
}
const dbMod = path.join(TMP, 'db-under-test.mjs')
fs.writeFileSync(dbMod, dbSrc)

// backup.js 副本：BACKUP_DIR 由环境变量决定，指向临时目录；db.js 指向测试副本
process.env.BACKUP_DIR = FAKE_BACKUPS
const bakMod = path.join(TMP, 'backup-under-test.mjs')
// 本机没有 pg_restore：把 inspectBackup 里的子进程调用换成全局假函数（stdout 给足 50 字节以上，
// 真实代码按换行数记 entries）。只替换这一处，dumpEnv / listBackups / readSidecar 全是真实代码。
globalThis.__B2_RESTORE__ = async (args) => {
  const file = args[args.length - 1]
  if (/broken/.test(file)) throw new Error('模拟 pg_restore 失败')
  return { stdout: Array.from({ length: 20 }, (_, i) => `toc entry ${i}`).join('\n') + '\n' }
}
let bakSrc = rewrite(fs.readFileSync(path.join(ROOT, 'server/backup.js'), 'utf8'),
  "from './db.js'", `from '${pathToFileURL(dbMod).href}'`, 'backup.js')
bakSrc = rewrite(bakSrc, "from '../src/core/time.js'", `from '${abs('src/core/time.js')}'`, 'backup.js')
bakSrc = rewrite(bakSrc, "from './instance-state.js'", `from '${abs('server/instance-state.js')}'`, 'backup.js')
bakSrc = rewrite(bakSrc, "await execFileAsync('pg_restore', ['-l', file]", "await globalThis.__B2_RESTORE__(['-l', file]", 'backup.js')
fs.writeFileSync(bakMod, bakSrc)

// asset.js 的副本：与 api.js 一样只从 db.js / domain.js 取依赖，路径改写到测试副本
let assetSrc = rewrite(fs.readFileSync(path.join(ROOT, 'server/asset.js'), 'utf8'),
  "from './domain.js'", `from '${abs('server/domain.js')}'`, 'asset.js')
assetSrc = rewrite(assetSrc, "from './db.js'", `from '${pathToFileURL(dbMod).href}'`, 'asset.js')
assetSrc = rewrite(assetSrc, "from '../src/core/assetNo.js'", `from '${abs('src/core/assetNo.js')}'`, 'asset.js')
const assetMod = path.join(TMP, 'asset-under-test.mjs')
fs.writeFileSync(assetMod, assetSrc)

const apiMod = path.join(TMP, 'api-under-test.mjs')
let apiSrc = fs.readFileSync(path.join(ROOT, 'server/api.js'), 'utf8')
apiSrc = rewrite(apiSrc, "} from './domain.js'", `} from '${abs('server/domain.js')}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './db.js'", `from '${pathToFileURL(dbMod).href}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './pin-policy.js'", `from '${abs('server/pin-policy.js')}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './instance-state.js'", `from '${abs('server/instance-state.js')}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './backup.js'", `from '${pathToFileURL(bakMod).href}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './clock.js'", `from '${abs('server/clock.js')}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from './asset.js'", `from '${pathToFileURL(assetMod).href}'`, 'api.js')
apiSrc = rewrite(apiSrc, "from '../src/core/time.js'", `from '${abs('src/core/time.js')}'`, 'api.js')
fs.writeFileSync(apiMod, apiSrc)

const db = await import(pathToFileURL(dbMod).href)
const ADMIN_PIN = 'admin-pass-1234', VIEWER_PIN = 'viewer-pass-123'
globalThis.__B2__.pin.admin = await db.hashPin(ADMIN_PIN)
globalThis.__B2__.pin.viewer = await db.hashPin(VIEWER_PIN)
const api = await import(pathToFileURL(apiMod).href)

// ---- 给 fs.readFileSync 装计数器：listBackups 期间读了哪些文件 ----
const realReadFileSync = fs.readFileSync
const reads = []
fs.readFileSync = function (p, ...rest) {
  reads.push(String(p))
  return realReadFileSync.call(fs, p, ...rest)
}

const call = (method, pathname, token, body = {}) =>
  api.handleApi(
    { method, headers: { authorization: token ? 'Bearer ' + token : '', 'x-forwarded-for': '203.0.113.1' }, socket: {} },
    new URL('http://x' + pathname), body
  )
const loginAs = async (username, pin) => {
  const r = await call('POST', '/api/login', '', { username, pin })
  return r.token
}

// ============================================================
// 验证 1：真实 handleApi 的观察者权限（不再是字符串切片，是真的发请求）
// ============================================================
const adminToken = await loginAs('admin', ADMIN_PIN)
const viewerToken = await loginAs('viewer', VIEWER_PIN)
check('前置：管理员与观察者均能登录并拿到 token', !!adminToken && !!viewerToken)
const viewerInfo = await api.handleApi({ method: 'GET', headers: { authorization: 'Bearer ' + viewerToken }, socket: {} }, new URL('http://x/api/auth/session-status'), {}).then(() => true).catch(() => false)
check('前置：观察者 token 有效', viewerInfo)

// 观察者可达的只读接口：备份列表、流水、余额、监控、组合、账号（服务端仅返回本人一行）
for (const p of ['/api/backup/list', '/api/backup/ledger', '/api/query/balance', '/api/query/ledger', '/api/query/ledger-summary?sku_id=1&loc_id=1&pool=OH', '/api/monitor', '/api/combos', '/api/users']) {
  const e = await call('GET', p, viewerToken).then(() => null).catch(err => err)
  check(`观察者可访问 ${p}`, !e || e.status !== 403, e ? `status=${e.status}` : '')
}
// 观察者不可达的写接口：必须在到达处理函数前撞 requireAdmin（403）
for (const [m, p] of [
  ['POST', '/api/backup/create'], ['POST', '/api/backup/download'], ['POST', '/api/backup/local'],
  ['POST', '/api/backup/export'], ['POST', '/api/backup/verify'], ['POST', '/api/backup/restore'],
  ['POST', '/api/users'], ['POST', '/api/monitor'], ['DELETE', '/api/monitor'],
  ['POST', '/api/combos'], ['POST', '/api/periods/open'], ['POST', '/api/documents']
]) {
  const e = await call(m, p, viewerToken).then(() => null).catch(err => err)
  check(`观察者无法访问 ${m} ${p}`, e?.status === 403, e ? `status=${e.status}` : '未被拒绝！')
}
// 未登录：任何接口都 401
for (const [m, p] of [['GET', '/api/backup/list'], ['GET', '/api/bootstrap'], ['POST', '/api/backup/create']]) {
  const e = await call(m, p, '').then(() => null).catch(err => err)
  check(`未登录访问 ${m} ${p} 返回 401`, e?.status === 401, e ? `status=${e.status}` : '未被拒绝！')
}

// ============================================================
// 验证 2：listBackups 不整文件读 .dump（哈希不在列表阶段算）
// ============================================================
// 在临时备份目录放两份「假 dump」+ 一份旁挂校验结论 + 一个应被忽略的文件 + 一份坏档
const D1 = 'wms-2026-11-30T01-00-00Z-manual.dump'
const D2 = 'wms-2026-11-30T02-00-00Z-first-login.dump'
const D3 = 'wms-2026-11-30T03-00-00Z-broken.dump'
const base = Date.now() - 3600_000
// 真实代码按 mtime 的 ISO 字符串倒序；同一毫秒内连续创建的文件 mtime 相同会退化为按名字倒序，
// 所以这里显式设定：D1 最新、D2 次之、D3 最旧（故意与文件名顺序相反，证明排序依据是 mtime 而非名字）
const mt = { [D1]: base, [D2]: base - 60_000, [D3]: base - 120_000 }
for (const f of [D1, D2, D3]) {
  const p = path.join(FAKE_BACKUPS, f)
  fs.writeFileSync(p, Buffer.alloc(64, 1))
  fs.utimesSync(p, new Date(mt[f]), new Date(mt[f]))
}
fs.writeFileSync(path.join(FAKE_BACKUPS, 'ignore.txt'), 'x')
fs.writeFileSync(path.join(FAKE_BACKUPS, D1 + '.verify.json'), JSON.stringify({ name: D1, size: 64, mtime_ms: Math.round(fs.statSync(path.join(FAKE_BACKUPS, D1)).mtimeMs), ok: true, tables: 15, total_rows: 42, rows: {}, missing: [], no_data: [], problems: [] }))
const bak = await import(pathToFileURL(bakMod).href)

reads.length = 0
const listed = await bak.listBackups()
const dumpReads = reads.filter(p => String(p).endsWith('.dump'))
const sidecarReads = reads.filter(p => String(p).endsWith('.verify.json'))
check('listBackups 返回 3 行合法备份（忽略非 .dump 文件）', listed.length === 3, JSON.stringify(listed.map(r => r.name)))
check('listBackups 不整文件读取任何 .dump', dumpReads.length === 0, `读取了 ${dumpReads.length} 个 .dump`)
check('listBackups 回读旁挂校验结论（不重新校验）', sidecarReads.length === 1, `读取了 ${sidecarReads.length} 个旁挂文件`)
check('带旁挂文件的备份 verify 结论随行返回', listed.find(r => r.name === D1)?.verify?.ok === true)
check('无旁挂文件的备份 verify 为 null（前端显示「未校验」）', listed.find(r => r.name === D2)?.verify === null)
const good = listed.filter(x => x.name !== D3)
const bad = listed.find(x => x.name === D3)
check('sha256 字段保留但不在列表阶段计算（契约不漂移）', good.every(x => x.sha256 === '') && bad?.sha256 === null, JSON.stringify(listed.map(x => x.sha256)))
check('valid / schema_version 字段由 inspectBackup 填充', good.every(x => x.valid === true && /^PG·\d+$/.test(x.schema_version)), JSON.stringify(listed.map(x => x.schema_version)))
check('pg_restore 读不出目录的备份标为 valid=false 并带 error', bad?.valid === false && bad?.schema_version === null && typeof bad?.error === 'string' && bad.error.length > 0, JSON.stringify(bad))
check('kind 由文件名反解（陌生类型归 unknown，不丢行）', listed.find(r => r.name === D1)?.kind === 'manual' && listed.find(r => r.name === D2)?.kind === 'first-login' && listed.find(r => r.name === D3)?.kind === 'unknown', JSON.stringify(listed.map(r => r.kind)))
check('新的在前（按 mtime，不是按文件名）', listed.map(r => r.name).join(',') === [D1, D2, D3].join(','), JSON.stringify(listed.map(r => r.name)))

// ============================================================
// P0-1 行为验证：关期 closeBlockers 的「冻结后流水」只按本盘点单库位检查
// ============================================================
{
  const blockers = await api.closeBlockers(1)
  check('closeBlockers：A 库位盘点冻结后 B 库位的正常业务流水不阻塞关期',
    blockers.length === 0, JSON.stringify(blockers))
  const lateQs = globalThis.__B2__.closeLocs
  check('closeBlockers：冻结后流水查询带库位条件且绑定盘点单库位',
    lateQs.length === 2 &&
    lateQs.every(q => /l\.loc_id\s*=/.test(q.sql) && /d\.stocktake_id\s*=\s*(?:\?|\$4)/.test(q.sql) && q.args.length === 4) &&
    lateQs.some(q => q.args[1] === 1 && q.args[3] === 11) &&
    lateQs.some(q => q.args[1] === 2 && q.args[3] === 12),
    JSON.stringify({ lateArgs: lateQs.map(q => q.args), blockers }))
}

// ---- 清理：恢复 fs.readFileSync ----
fs.readFileSync = realReadFileSync
fs.rmSync(TMP, { recursive: true, force: true })
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
