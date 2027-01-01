import crypto from 'node:crypto'
import {
  ApiError, DOC_TYPES, STATUS_LABEL, SCALE, parseQty, fmtQty, nowIso,
  createDeltas, confirmDeltas, assertTransferBalanced, assertConvertBalanced, showTime
} from './domain.js'
import {
  db, all, get, run, withTx, applyLedger, reverseNetEntries, audit, dbRecoveryNotice,
  nextDocNo, hashPin, verifyPin, migrateCompat
} from './db.js'
import { assertPinStrength, assertInitialPin, isPinStrong } from './pin-policy.js'
import {
  resetDatabase, BACKUP_DIR, RETENTION_DAYS, createBackup, listBackups,
  restoreDatabase, rollbackToSafety, safeBackupPath, dumpToTempFile, backupFileName,
  verifyAndStamp, verifySummary, cleanupExpiredBackups, readSidecar, pinBackupForTransfer
} from './backup.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getDataEpoch, clearRestoreMarker, restoreInProgress, writeInstanceState } from './instance-state.js'
import { getOssStatus, ackDailyReport, getDailyReport } from './oss-backup-status.js'
import { checkClock } from './clock.js'
import {
  assetState, assetMasters, createAsset, editAsset, reviewAssetInspection, createAssetDoc, returnAsset,
  createAssetStocktake, saveAssetStocktake, confirmAssetStocktake, deleteAssetStocktake,
  createAssetCategory, updateAssetCategory, createAssetItem, updateAssetItem, reorderAssetItems,
  uploadAssetPhoto, getAssetPhoto, deleteAssetPhoto, parsePhotoPayload,
  uploadAssetItemPhoto, getAssetItemPhoto, deleteAssetItemPhoto
} from './asset.js'
import {
  BUSINESS_TIME_ZONE, businessDateKey, businessDateTimeIso, businessFileStamp,
  parseInstantStrict, toEpochMillis
} from '../src/core/time.js'

// ============================================================
// 会话（v1.0.51）：持久化到 sessions 表，token 只存 SHA-256 哈希。
// 默认 30 分钟无操作失效；登录时勾选「记住登录」则 30 天滑动有效期。
// 服务重启 / 部署升级不再清空登录态；改密、停用、降级、备份恢复仍作废会话。
// ============================================================
export const SESSION_TTL_MS = 30 * 60 * 1000
export const SESSION_REMEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000
// 记住登录会话的滑动续期节流：30 天有效期，少写几分钟库不影响体验。
const SESSION_TOUCH_THROTTLE_MS = 5 * 60 * 1000
const isoAt = ms => new Date(ms).toISOString()
const msOf = v => {
  if (v instanceof Date) return v.getTime()
  const n = typeof v === 'number' ? v : Date.parse(String(v ?? ''))
  return Number.isFinite(n) ? n : 0
}
const hashToken = token => crypto.createHash('sha256').update(String(token)).digest('hex')
const sessionTtlMs = s => (s.remember ? SESSION_REMEMBER_TTL_MS : SESSION_TTL_MS)
const sessionExpiredMessage = s => (s.remember
  ? '登录已过期（超过 30 天未使用），请重新登录'
  : '会话已超时（30 分钟无操作），请重新登录')

function rowToSession (row, tokenHash = row.token_hash) {
  return {
    tokenHash,
    id: Number(row.user_id),
    username: row.username,
    display_name: row.display_name,
    role: row.role,
    // 老库补列前取不到 tier，按 tier1 处理（升级不会把现有账号挡在系统外）。
    tier: row.tier === 'tier2' ? 'tier2' : 'tier1',
    must_change_pin: row.must_change_pin === true || Number(row.must_change_pin) === 1,
    remember: row.remember === true || Number(row.remember) === 1,
    created_at: msOf(row.created_at),
    last_active_at: msOf(row.last_active_at),
    expires_at: msOf(row.expires_at)
  }
}

// 对外返回的会话用户形状（不暴露 token_hash 等内部字段）
const publicSession = s => ({
  id: s.id, username: s.username, display_name: s.display_name, role: s.role, tier: s.tier,
  must_change_pin: !!s.must_change_pin
})
// 备份恢复期间进程内维护态：整库替换 + 迁移未完成前，所有业务接口快速失败 503，避免读到半恢复库。
let restoring = false
export function isRestoring () { return restoring }
// 登录失败时对不存在的账号也执行一次等价 PBKDF2，避免响应时序泄漏账号是否存在。
// 每次进程启动用随机盐与随机口令现算，源码和仓库中不保存任何固定口令哈希。
const DUMMY_PIN_HASH = await hashPin(crypto.randomBytes(18).toString('hex'))
// 库存写事务的统一锁命名空间（两参数 advisory lock 与 nextDocNo 的单参数空间不重叠）。
const STOCK_LOCK_NS = Object.freeze({ gate: 761001, location: 761002, adminGuard: 761003 })
// tier2 会话唯一放行的接口：改密、登出，以及中转页自己的项目清单。
// /api/auth/session-status 在 auth() 之前就已拦截，不受这条限制。
// 其余一律 404（不是 403）：tier2 不该从状态码里看出「这里有东西但不给你」。
const TIER2_PATHS = [/^\/api\/auth\/(change-pin|logout)$/, /^\/api\/portal\/items(\/\d+)?$/]
// 敏感口令确认桶（目前用于管理员操作前的当前口令复核）。按账号计数，进程内 Map。
const loginFails = new Map()
const LOGIN_MAX_FAIL = 5
const LOGIN_LOCK_MS = 60 * 1000
const failKey = (bucket, username) => `${bucket}:${String(username || '').trim().toLowerCase()}`

/** 断言敏感口令确认桶未处于锁定状态。命中时抛 429。 */
function assertNotLocked (bucket, username) {
  const lock = loginFails.get(failKey(bucket, username))
  if (lock && lock.until > Date.now()) {
    const left = lock.until - Date.now()
    throw new ApiError(`口令连续错误次数过多，请 ${Math.ceil(left / 1000)} 秒后再试`, 429, { code: 'PIN_THROTTLED', retry_after_ms: left })
  }
}

/** 记一次失败；达到阈值即锁定并写审计。auditAction 区分 login / gate。detail 用于带上来源 IP。 */
async function recordFail (bucket, username, auditAction, actorId = '', detail = {}) {
  const key = failKey(bucket, username)
  const prev = loginFails.get(key) || { count: 0, until: 0 }
  const now = Date.now()
  if (prev.until > now) return // 锁定期内不重复累加
  // 上一轮锁定已自然到期：从 1 重新计数；旧实现沿用 count=5，下一次失败立即再次锁定。
  const count = (prev.until > 0 && prev.until <= now) ? 1 : prev.count + 1
  loginFails.set(key, { count, until: count >= LOGIN_MAX_FAIL ? now + LOGIN_LOCK_MS : 0, at: now })
  if (count >= LOGIN_MAX_FAIL) await audit(username, auditAction, 'session', actorId, { count, ...detail })
}

/** 校验成功后清掉该桶的失败计数。 */
function clearFails (bucket, username) {
  loginFails.delete(failKey(bucket, username))
}

// ============================================================
// 登录限速分两层：
//   1) 来源 IP 滑动窗口：同一 IP 无论试多少账号，每分钟最多 LOGIN_IP_MAX 次；
//   2) 来源 IP × 账号 的指数退避：同一来源连错 5 次只冻结这一对组合 1 分钟，
//      连续再犯翻倍（最多 15 分钟），成功登录立即清零。
// 不再因任意来源的 5 次错误全局锁死某个账号，避免未登录攻击者仅凭用户名就拒绝管理员登录。
// 同一账号跨多个 IP 的失败会进入异常告警审计（LOGIN_BURST_ALERT），供管理员/监控处置。
// 进程内状态适用于当前单实例部署；若未来横向扩多实例，需迁移到共享存储。
// ============================================================
const loginIpHits = new Map() // ip -> [timestamp, ...]
const LOGIN_IP_WINDOW_MS = 60 * 1000
const LOGIN_IP_MAX = 20
const loginPairFails = new Map() // `${ip}|${username}` -> { count, level, until, at }
const LOGIN_PAIR_MAX_FAIL = 5
const LOGIN_PAIR_BASE_LOCK_MS = 60 * 1000
const LOGIN_PAIR_MAX_LOCK_MS = 15 * 60 * 1000
const LOGIN_PAIR_DECAY_MS = 30 * 60 * 1000
const loginBurstFails = new Map() // username -> [失败时间戳...]，只用于跨 IP 异常告警
const LOGIN_BURST_WINDOW_MS = 10 * 60 * 1000
const LOGIN_BURST_ALERT_AT = 20
const loginPairKey = (ip, username) => `${String(ip || '')}|${String(username || '').trim().toLowerCase()}`

/** 纯状态转移（导出供自检）：达到阈值才冻结该 IP×账号，并按连续锁定次数指数退避。 */
export function nextLoginPairState (prev, now = Date.now()) {
  let base = prev
  if (base && now - Number(base.at || 0) > LOGIN_PAIR_DECAY_MS) base = null
  if (base?.until > now) return base
  const count = (base?.until > 0 && base.until <= now) ? 1 : Number(base?.count || 0) + 1
  let level = Number(base?.level || 0)
  let until = 0
  if (count >= LOGIN_PAIR_MAX_FAIL) {
    level += 1
    const lockMs = Math.min(LOGIN_PAIR_MAX_LOCK_MS, LOGIN_PAIR_BASE_LOCK_MS * (2 ** (level - 1)))
    until = now + lockMs
  }
  return { count, level, until, at: now }
}

export function assertLoginNotThrottled (ip, username, now = Date.now()) {
  const state = loginPairFails.get(loginPairKey(ip, username))
  if (state && state.until > now) {
    const left = state.until - now
    throw new ApiError(`该来源对此账号的口令连续错误，请 ${Math.ceil(left / 1000)} 秒后再试`, 429, {
      code: 'LOGIN_THROTTLED', retry_after_ms: left
    })
  }
}

async function recordLoginFailure (ip, username, auditAction, actorId = '', detail = {}) {
  const now = Date.now()
  const key = loginPairKey(ip, username)
  const prev = loginPairFails.get(key)
  if (prev?.until > now) return // 锁定期内不重复累加
  const next = nextLoginPairState(prev, now)
  loginPairFails.set(key, next)

  const burstKey = String(username || '').trim().toLowerCase()
  const hits = (loginBurstFails.get(burstKey) || []).filter(t => now - t < LOGIN_BURST_WINDOW_MS)
  hits.push(now)
  loginBurstFails.set(burstKey, hits)

  if (next.until > now) {
    await audit(username, auditAction, 'session', actorId, {
      count: next.count, backoff_level: next.level, lock_ms: next.until - now, ...detail
    })
  }
  // 只在跨过阈值的那一次告警；同一 IP 连续猛试仍会被每 IP 20 次/分和 IP×账号退避挡住。
  if (hits.length === LOGIN_BURST_ALERT_AT) {
    await audit(username, 'LOGIN_BURST_ALERT', 'session', actorId, {
      attempts: hits.length, window_min: LOGIN_BURST_WINDOW_MS / 60000, ip, ...detail
    })
  }
}

function clearLoginFailures (ip, username) {
  loginPairFails.delete(loginPairKey(ip, username))
}

/**
 * 客户端 IP：仅当请求来自本机回环（云端经 Nginx 反代，socket 恒为 127.0.0.1）时采信
 * X-Forwarded-For 第一段，否则一律用 socket 地址。
 * 早先无条件取 XFF 首段：Nginx 用 $proxy_add_x_forwarded_for 追加，客户端伪造的值留在第一段，
 * 伪造一个 XFF 就能绕过 20 次/分的限速；把它写成公司出口 IP 还能让全员登录 429。
 */
export function clientIp (req) {
  const sock = String(req?.socket?.remoteAddress || '')
  const loopback = sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1'
  if (loopback) {
    const xff = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim()
    if (xff) return xff
  }
  return sock
}

/**
 * 记一次登录类请求并断言未超限。超限抛 429。
 * 窗口过期条目在每次调用时顺手清理，Map 里只留最近一分钟的活跃 IP。
 * 导出仅为行为自检（deploy/check-login-guard.mjs）能直接驱动它，不是对外接口。
 */
export function assertIpNotFlooding (ip, now = Date.now()) {
  const hits = (loginIpHits.get(ip) || []).filter(t => now - t < LOGIN_IP_WINDOW_MS)
  if (hits.length >= LOGIN_IP_MAX) {
    loginIpHits.set(ip, hits)
    const left = Math.max(1000, Number(hits[0] || now) + LOGIN_IP_WINDOW_MS - now)
    throw new ApiError('来自该网络的登录尝试过于频繁，请一分钟后再试', 429, { code: 'IP_LOGIN_FLOOD', retry_after_ms: left })
  }
  hits.push(now)
  loginIpHits.set(ip, hits)
}

/**
 * 清扫限速 Map，防止随机 IP / 随机用户名使内存单调增长。
 * loginFails（敏感口令确认）保留 10 分钟；登录 IP×账号状态超过 30 分钟无失败自动回收，
 * 大于 15 分钟最大锁定期，不会提前释放仍在退避中的记录。跨 IP 告警窗口只保留最近 10 分钟。
 * 导出仅为行为自检（deploy/check-login-guard.mjs）能直接驱动它。
 */
const LOGIN_FAIL_KEEP_MS = 10 * 60 * 1000
export function sweepRateLimits (now = Date.now()) {
  let removed = 0
  for (const [ip, hits] of loginIpHits) {
    if (!hits.some(t => now - t < LOGIN_IP_WINDOW_MS)) { loginIpHits.delete(ip); removed++ }
  }
  for (const [key, f] of loginFails) {
    if (now - (f.at || 0) > LOGIN_FAIL_KEEP_MS) { loginFails.delete(key); removed++ }
  }
  for (const [key, f] of loginPairFails) {
    if (now - Number(f.at || 0) > LOGIN_PAIR_DECAY_MS) { loginPairFails.delete(key); removed++ }
  }
  for (const [key, hits] of loginBurstFails) {
    const alive = hits.filter(t => now - t < LOGIN_BURST_WINDOW_MS)
    if (!alive.length) { loginBurstFails.delete(key); removed++ } else loginBurstFails.set(key, alive)
  }
  return removed
}

const MAX_SESSIONS_PER_USER = 8
/**
 * 单账号并发会话上限：登录每次都 INSERT 一行，只靠过期清扫时，记住登录（30 天滑动）的会话
 * 在反复登录下会无限累积。每次签发后按最近活跃时间保留最新 N 条（含刚签发的这条），其余删掉。
 * 只清最久未用的，不踢当前设备；比这更新的会话原样保留。
 */
async function pruneUserSessions (current) {
  const rows = await all(
    'SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY last_active_at DESC, id DESC', current.id)
  if (!Array.isArray(rows) || rows.length <= MAX_SESSIONS_PER_USER) return 0
  const keep = new Set(rows.slice(0, MAX_SESSIONS_PER_USER).map(r => r.token_hash))
  keep.add(current.tokenHash)
  let removed = 0
  for (const r of rows) {
    if (keep.has(r.token_hash)) continue
    await run('DELETE FROM sessions WHERE token_hash = ? AND user_id = ?', r.token_hash, current.id)
    removed++
  }
  return removed
}

async function issueToken (u, mustChangePin = false, remember = false) {
  const token = crypto.randomBytes(24).toString('hex')
  const now = Date.now()
  const isRemember = !!remember && !mustChangePin
  const ttl = isRemember ? SESSION_REMEMBER_TTL_MS : SESSION_TTL_MS
  const session = {
    tokenHash: hashToken(token),
    id: Number(u.id), username: u.username, display_name: u.display_name, role: u.role,
    // 组别随会话走：tier2 的会话在 handleApi 里被整体挡在 WMS 之外。
    tier: u.tier === 'tier2' ? 'tier2' : 'tier1',
    must_change_pin: !!mustChangePin, remember: isRemember,
    created_at: now, last_active_at: now, expires_at: now + ttl
  }
  await run(
    `INSERT INTO sessions (token_hash, user_id, username, display_name, role, tier, must_change_pin, remember, created_at, last_active_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    session.tokenHash, session.id, session.username, session.display_name, session.role, session.tier,
    session.must_change_pin, session.remember, isoAt(session.created_at), isoAt(session.last_active_at), isoAt(session.expires_at))
  await pruneUserSessions(session)
  return { token, session }
}

async function touchSession (s) {
  const now = Date.now()
  // 记住登录的滑动续期做节流；普通 30 分钟会话每次都精确续期，保持原有超时口径。
  if (s.remember && now - s.last_active_at < SESSION_TOUCH_THROTTLE_MS) return
  const expiresAt = now + sessionTtlMs(s)
  await run('UPDATE sessions SET last_active_at = ?, expires_at = ? WHERE token_hash = ?',
    isoAt(now), isoAt(expiresAt), s.tokenHash)
  s.last_active_at = now
  s.expires_at = expiresAt
}

async function findSession (token) {
  if (!token) return { status: 'missing' }
  const tokenHash = hashToken(token)
  const row = await get('SELECT * FROM sessions WHERE token_hash = ?', tokenHash)
  if (!row) return { status: 'missing' }
  const session = rowToSession(row, tokenHash)
  if (session.expires_at <= Date.now()) {
    await run('DELETE FROM sessions WHERE token_hash = ?', tokenHash)
    return { status: 'expired', session }
  }
  return { status: 'ok', session }
}

/**
 * 定期清扫过期会话。
 * 过期会话此前只在该 token「再次被使用时」才删除：用户关掉浏览器不再回来，那条会话就
 * 永远留在表里。这里主动按 expires_at 清扫；返回被清掉的条数，便于自检与日志观察。
 */
export async function sweepExpiredSessions (now = Date.now()) {
  const r = await run('DELETE FROM sessions WHERE expires_at <= ?', isoAt(now))
  return Number(r?.changes || 0)
}

// 每 10 分钟扫一次；unref 让定时器不拖住进程退出（与 index.js 的 retainTimer 同款）。
// 定时器模块加载即启动，自检脚本 import api.js 时也会跟着跑，所以只记日志不抛错。
const sweepTimer = setInterval(async () => {
  try {
    const n = await sweepExpiredSessions()
    if (n) console.log(`[session] 已清理 ${n} 个过期会话`)
  } catch (e) { console.error('[session sweep failed]', e?.message || e) }
}, 10 * 60 * 1000)
sweepTimer.unref?.()

// 限速 Map 同样每 10 分钟扫一次（同款 unref + 只记日志）。
const rateSweepTimer = setInterval(() => {
  try {
    const n = sweepRateLimits()
    if (n) console.log(`[ratelimit] 已清理 ${n} 条过期限速记录`)
  } catch (e) { console.error('[ratelimit sweep failed]', e?.message || e) }
}, 10 * 60 * 1000)
rateSweepTimer.unref?.()

// 「每天首次登录」自动备份：认领日期存 meta 表，跨进程重启、跨机器共享。
// 曾把日期放进程内存（let lastBackupDate），服务每次重启都会漏一次 → 同一天备份多遍。
const AUTO_BACKUP_KEY = 'last_auto_backup_date'
/** 北京时间（UTC+8）的 YYYY-MM-DD：不用服务器本地时区，也不用 UTC（UTC 日界会让
 *  北京 00:00–08:00 的登录算成前一天，同一自然日备份两次）。 */
function backupDay () {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/**
 * 每天至多自动备份一遍。用 meta 做原子认领：只有日期严格递增时 changes=1，
 * 两台设备同时登录也只有一台抢到，抢不到的直接跳过。
 * 认领在备份之前（否则并发会各备份一次）；备份失败则撤销认领，下次登录还能重试。
 *
 * 返回 { created, backup }：
 *   created=true  本次登录真正生成了服务器备份
 *   created=false 今天已被别的设备备份过，backup 是当天那份（供「保存到本机」用）
 */
async function maybeFirstLoginBackup (username) {
  const today = backupDay()
  try {
    const prev = (await get('SELECT value FROM meta WHERE key = ?', AUTO_BACKUP_KEY))?.value ?? null
    if (prev === today) {
      // 今天已被别的设备认领：绝不重复备份，但把当天那份回读给前端，
      // 这样「电脑已登录过、手机再登录」时手机仍能选择保存一份到本机。
      const exist = await todaysFirstLoginBackup(today)
      return exist ? { created: false, backup: exist } : null
    }
    const claim = await run(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE meta.value < excluded.value`, AUTO_BACKUP_KEY, today)
    if (Number(claim?.changes) !== 1) {
      // 并发认领落空：另一个会话刚抢到，等它落盘后再回读（拿不到也没关系）
      const exist = await todaysFirstLoginBackup(today)
      return exist ? { created: false, backup: exist } : null
    }

    let b
    try { b = await createBackup('first-login') } catch (e) {
      // 备份失败：撤销认领（带旧值条件，不覆盖别人的新认领），下次登录仍可补做
      if (prev === null) await run('DELETE FROM meta WHERE key = ? AND value = ?', AUTO_BACKUP_KEY, today)
      else await run('UPDATE meta SET value = ? WHERE key = ? AND value = ?', prev, AUTO_BACKUP_KEY, today)
      console.error('[first-login backup failed]', e?.message || e)
      return null // 失败不阻断登录
    }
    // 备份文件已落盘才算完成；审计写失败不影响「今天已备份」的事实，避免重复
    try { await audit(username, 'BACKUP_FIRST_LOGIN', 'backup', b.name, { sha256: b.sha256, size: b.size }) }
    catch (e) { console.error('[first-login audit failed]', e?.message || e) }
    return { created: true, backup: { name: b.name, size: b.size, kind: b.kind, kind_label: b.kind_label, mtime: b.mtime } }
  } catch (e) {
    console.error('[first-login backup check failed]', e?.message || e)
    return null
  }
}

/** Cookie 恢复的已有会话不会再次走 POST /login；初始化时由前端调用本接口补做/领取当天首次登录备份。 */
async function claimDailyBackup (user) {
  const row = await get('SELECT id, username, role FROM users WHERE id = ?', user.id)
  if (!row) throw new ApiError('账号不存在，请重新登录', 401)
  // 观察者只读：不得新增服务器备份（包括登录自动备份 / 每日补领）。
  if (row.role !== 'admin') return { first_login_backup: null, local_backup_allowed: false }
  const backup = await maybeFirstLoginBackup(row.username)
  return {
    first_login_backup: backup ? { ...backup.backup, created: backup.created } : null,
    local_backup_allowed: row.role === 'admin'
  }
}

/** 任一时刻 → 北京自然日 YYYY-MM-DD（与 backupDay 同口径，用于判断备份是不是"今天的"） */
function dayOf (iso) {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const b = new Date(d.getTime() + 8 * 3600 * 1000)
  return `${b.getUTCFullYear()}-${String(b.getUTCMonth() + 1).padStart(2, '0')}-${String(b.getUTCDate()).padStart(2, '0')}`
}

/** 找出"今天"那份登录自动备份（listBackups 已按时间倒序，取第一条即可） */
async function todaysFirstLoginBackup (today) {
  try {
    const rows = await listBackups()
    const hit = rows.find(b => b.kind === 'first-login' && b.mtime && dayOf(b.mtime) === today)
    return hit ? { name: hit.name, size: hit.size, kind: hit.kind, kind_label: hit.kind_label, mtime: hit.mtime } : null
  } catch (e) {
    console.error('[first-login lookup failed]', e?.message || e)
    return null
  }
}

async function login (body, req = null) {
  // 账号必须 trim：前端手输时极易带首尾空格，而建号/改名时是 trim 后入库的，
  // 不 trim 会出现「账号明明没错却提示账号或口令不正确」。大小写也做兼容。
  const username = String(body.username ?? '').trim()
  const pin = String(body.pin ?? '')
  // 来源限速在账号锁定之前：被限速的请求连「账号是否存在」都不该探到
  const ip = clientIp(req)
  assertIpNotFlooding(ip)
  assertLoginNotThrottled(ip, username)
  const u = await get('SELECT * FROM users WHERE LOWER(username) = LOWER(?)', username)
  // 查无账号也走同一次数/同样的 PBKDF2（固定哑哈希），再一起判断，避免快的那个分支泄漏账号是否存在。
  const pinOk = await verifyPin(pin, u?.pin || DUMMY_PIN_HASH)
  if (!u || !pinOk) {
    // 诊断日志（绝不记录口令本身）：区分「查无此账号」与「口令不匹配」，
    // 否则线上只能看到一句 401，无法判断是改名没生效还是密码没写进去。
    console.error(`[login failed] user="${username}" ip=${ip} reason=${u ? 'pin_mismatch' : 'no_such_user'}`)
    await recordLoginFailure(ip, username, 'LOGIN_LOCKED', u?.id ?? '', { ip })
    throw new ApiError('账号或口令不正确', 401)
  }
  if (u.banned) throw new ApiError('该账号已被停用或禁用，请联系管理员', 403)
  clearLoginFailures(ip, username)
  // 管理员发放的初始/重置密码必须首次登录强制修改：
  //   1) pin_is_default=TRUE（管理员新建账号、或管理员为他人重置密码）直接进入强制改密；
  //   2) 兼容历史账号：已验证通过的当前口令本身不满足现行强度（如 000000）同样强制改密，
  //      即使早期迁移曾清空 pin_is_default 也不会漏掉；顺手补回标记。
  const remember = body.remember === true || body.remember === 1 || body.remember === 'true'
  // 凭据校验在事务外做慢哈希；签发会话必须回到短事务里锁用户行并复核最新状态。
  // 与封禁/重置/降组/删改口令共用 users 行锁：先改状态者提交后，这里会看到新 pin/banned/tier 并拒绝；
  // 先签发者提交后，状态变更随后 DELETE sessions 会把新会话一并吊销。
  const issued = await withTx(async () => {
    const fresh = await get('SELECT * FROM users WHERE id = ? FOR UPDATE', u.id)
    const freshTier = fresh?.tier === 'tier2' ? 'tier2' : 'tier1'
    const loginTier = u.tier === 'tier2' ? 'tier2' : 'tier1'
    if (!fresh || fresh.pin !== u.pin || fresh.banned || fresh.role !== u.role || freshTier !== loginTier) {
      throw new ApiError('账号或口令不正确', 401)
    }
    const flagged = fresh.pin_is_default === true || Number(fresh.pin_is_default) === 1
    const must = flagged || !isPinStrong(pin, fresh.username)
    if (must && !flagged) {
      await run('UPDATE users SET pin_is_default = TRUE WHERE id = ?', fresh.id)
      fresh.pin_is_default = true
    }
    return { ...(await issueToken(fresh, must, remember)), mustChangePin: must }
  })
  const { token, session, mustChangePin } = issued
  await audit(u.username, 'LOGIN', 'session', u.id, { remember: session.remember })
  // 只有管理员登录才触发每日首次自动备份；观察者不得以任何方式向服务器新增备份。
  const backup = (!mustChangePin && u.role === 'admin') ? await maybeFirstLoginBackup(u.username) : null
  return {
    token,
    user: publicSession(session),
    remember: session.remember,
    ttl_ms: sessionTtlMs(session),
    must_change_pin: !!mustChangePin,
    // 服务器端当天是否新生成、以及那条备份的元信息（前端据此提示并询问是否存到本机）
    first_login_backup: backup ? { ...backup.backup, created: backup.created } : null,
    backup_retention_days: RETENTION_DAYS,
    // 「保存到本机」要下载完整快照（含 users 表口令哈希），只对管理员开放
    local_backup_allowed: u.role === 'admin'
  }
}

/**
 * 管理员敏感操作前的二次验证：校验操作者当前口令，并复用 'pin' 失败桶做锁定。
 * 以前 setUserPin / renameUser 只认会话 token，会话被劫持即可直接改他人口令或账号名。
 */
async function verifyOperatorPin (body, user, auditAction) {
  const row = await get('SELECT * FROM users WHERE id = ?', user.id)
  if (!row) throw new ApiError('账号不存在，请重新登录后再试', 401)
  assertNotLocked('pin', row.username)
  if (!await verifyPin(body.current_pin ?? '', row.pin)) {
    await recordFail('pin', row.username, auditAction, row.id, {})
    throw new ApiError('当前口令不正确', 403)
  }
  clearFails('pin', row.username)
  return row
}

/** 强制/主动改密：校验当前会话用户旧口令，新口令须满足统一强度规则。成功后清除初始标记。 */
async function changePin (body, user) {
  const u = await get('SELECT * FROM users WHERE id = ?', user.id)
  if (!u) throw new ApiError('账号不存在，请重新登录后再试', 401)
  // 旧口令校验也计失败次数：以前只有 login / 门禁有锁定，拿到会话的人可以对 old_pin
  // 无限尝试（8 位以下的纯数字口令几十分钟就能试穿），试出来就能改密把真用户锁在门外。
  assertNotLocked('pin', u.username)
  if (!await verifyPin(body.old_pin ?? '', u.pin)) {
    await recordFail('pin', u.username, 'PIN_CHANGE_FAILED', u.id)
    throw new ApiError('当前口令不正确', 403)
  }
  clearFails('pin', u.username)
  const next = String(body.new_pin ?? '')
  // 两次输入一致：界面已经拦过一遍，服务端再拦一遍，避免任何客户端绕过。
  if (body.confirm_pin !== undefined && String(body.confirm_pin) !== next) {
    throw new ApiError('两次输入的新口令不一致')
  }
  assertPinStrength(next, u.username)
  if (await verifyPin(next, u.pin)) throw new ApiError('新口令不能与当前口令相同')
  // 写入后必须自检：UPDATE 命中 0 行（会话里的 id 与库里不一致）时旧代码会静默返回成功，
  // 于是「提示已修改、实际没改、新口令登不进去」。这里把静默失败变成明确报错。
  return withTx(async () => {
    const fresh = await get('SELECT * FROM users WHERE id = ? FOR UPDATE', u.id)
    if (!fresh || fresh.pin !== u.pin || fresh.banned) {
      throw new ApiError('账号状态已变化，请重新登录后再试', 409)
    }
    const w = await run('UPDATE users SET pin = ?, pin_is_default = FALSE WHERE id = ?', await hashPin(next), fresh.id)
    if (!w.changes) {
      console.error(`[pin-change] 0 rows updated user="${fresh.username}" id=${fresh.id}`)
      throw new ApiError('口令写入失败：数据库中找不到该账号，请重新登录后再试', 409)
    }
    const after = await get('SELECT pin FROM users WHERE id = ?', fresh.id)
    if (!await verifyPin(next, after?.pin)) {
      console.error(`[pin-change] verify-after-write failed user="${fresh.username}" id=${fresh.id}`)
      throw new ApiError('口令写入校验失败，请刷新页面后重试', 500)
    }
    // 改密、写后自检、吊销全部会话同一事务提交；与登录签发共用用户行锁。
    await run('DELETE FROM sessions WHERE user_id = ?', fresh.id)
    await audit(fresh.username, 'PIN_CHANGE', 'user', fresh.id, {})
    return { ok: true, relogin_required: true, message: '密码已修改，请用新密码重新登录' }
  })
}

// ============================================================
// 账号管理：管理员查看账号、新增账号（管理员/观察者）、编辑账号
//   · UID 直接使用用户表已有的自增主键 id：全局唯一、只读，任何接口都不更新它。
//   · 管理员新建账号、为他人设置/重置密码时写入的是「临时初始密码」（6–64 位，可简单如 000000），
//     对应 pin_is_default=TRUE；对方首次登录必须改成满足强度规则的新密码后才能进入系统。
//   · 管理员修改自己的密码要求现行强度规则，且不进入强制改密。
// ============================================================
const ROLE_LABEL = { admin: '管理员', viewer: '观察者' }

/** 新增账号请求里的初始密码：兼容 pin / new_pin / password / initial_pin / initial_password，未提供返回空串。 */
function createPinOf (body) {
  const src = body || {}
  const v = src.pin ?? src.new_pin ?? src.password ?? src.initial_pin ?? src.initial_password ?? ''
  return v === null || v === undefined ? '' : String(v)
}
/** 编辑账号请求里的新密码：兼容 new_pin / pin / password / new_password，留空表示不修改。 */
function updatePinOf (body) {
  const src = body || {}
  const v = src.new_pin ?? src.pin ?? src.password ?? src.new_password ?? ''
  return v === null || v === undefined ? '' : String(v)
}

async function listUsers (user) {
  // 管理员看全部账号；观察者只能看自己的账号（行级限制在服务端，不能靠前端隐藏）。
  // 观察者修改密码走统一的 /api/auth/change-pin，只认会话用户本人，绝不经过账号编辑接口。
  const rows = user?.role === 'admin'
    ? await all(`SELECT id, username, display_name, role, tier, banned FROM users ORDER BY id`)
    : await all(`SELECT id, username, display_name, role, tier, banned FROM users WHERE id = ?`, user.id)
  return {
    users: rows.map(u => ({
      // uid 与 id 同值：优先使用数据库里已有的主键，不另造一套编号。
      uid: Number(u.id),
      id: Number(u.id),
      username: u.username,
      display_name: u.display_name,
      role: u.role,
      tier: u.tier === 'tier2' ? 'tier2' : 'tier1',
      banned: u.banned === true || Number(u.banned) === 1
    }))
  }
}

/** 新增账号：账号、显示名、权限组、组别、初始密码全部由管理员在对话框中指定。 */
async function createUser (body, user) {
  await requireAdmin(user)
  const src = body || {}
  const username = String(src.username ?? '').trim()
  // 账号会出现在登录框里手输，限制为常见安全字符，避免空格/中文带来的同形混淆。
  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) {
    throw new ApiError('账号需 2–32 位，只能用字母、数字、下划线、点、短横')
  }
  // 未传权限组时按最小权限默认观察者（兼容旧调用方）；显式传入管理员/观察者以外的一律拒绝。
  const role = src.role === undefined || src.role === null || src.role === '' ? 'viewer' : String(src.role).trim()
  if (role !== 'admin' && role !== 'viewer') {
    throw new ApiError('请选择权限组（管理员或观察者）')
  }
  const tier = src.tier === undefined || src.tier === null || src.tier === '' ? 'tier1' : String(src.tier)
  if (tier !== 'tier1' && tier !== 'tier2') throw new ApiError('组别只能是 tier1 或 tier2')
  const displayName = String(src.display_name ?? '').trim() || username
  if (displayName.length > 40) throw new ApiError('显示名不能超过 40 个字符')
  const pin = createPinOf(src)
  if (!pin) throw new ApiError('请手动输入初始密码，系统不会自动生成')
  assertInitialPin(pin)
  if (src.confirm_pin !== undefined && String(src.confirm_pin) !== pin) {
    throw new ApiError('两次输入的密码不一致')
  }
  if (await get('SELECT id FROM users WHERE LOWER(username) = LOWER(?)', username)) {
    throw new ApiError('该账号已存在', 409)
  }
  let created
  try {
    // 管理员发放的初始密码：标记 pin_is_default=TRUE，首次登录强制修改。
    created = await run(
      'INSERT INTO users (username, display_name, role, tier, pin, pin_is_default, banned) VALUES (?, ?, ?, ?, ?, TRUE, FALSE)',
      username, displayName, role, tier, await hashPin(pin))
  } catch (e) {
    if (e?.code === '23505') throw new ApiError('该账号已存在', 409)
    throw e
  }
  const newId = Number(created?.lastInsertRowid ?? 0)
  await audit(user.username, 'USER_CREATE', 'user', newId || username, { username, role, tier })
  return {
    ok: true,
    uid: newId || null,
    id: newId || null,
    message: `已新增${ROLE_LABEL[role]}账号「${username}」，首次登录须修改初始密码`
  }
}

/**
 * 统一编辑账号（PUT /api/users/:id）：编辑对话框一次提交，同一事务内生效。
 * 可编辑项：账号、显示名、组别、密码、停用/禁用状态。
 * 不可编辑：UID（主键 id）、权限组 role —— 请求试图改动时直接拒绝。
 * 安全规则沿用原有约束：
 *   · 改管理员账号名或管理员密码 → 必须再次校验操作者当前口令；观察者改密码不要求操作者口令。
 *   · 管理员改名 / 改密 / 改组别 / 停用 → 作废该账号全部会话，需重新登录。
 *   · 不能停用自己；停用后已激活管理员不得少于 2 个；tier2 管理员降组后仍要有可进 WMS 的管理员。
 */
async function updateUser (id, body, user) {
  await requireAdmin(user)
  const src = body || {}
  const has = k => Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined && src[k] !== null
  // UID / 主键只读：带了与路径不一致的 uid 或 id 直接拒绝（相同值忽略）。
  if (has('uid') && String(src.uid).trim() !== '' && Number(src.uid) !== Number(id)) {
    throw new ApiError('UID 不可修改', 400)
  }
  if (has('id') && String(src.id).trim() !== '' && Number(src.id) !== Number(id)) {
    throw new ApiError('UID 不可修改', 400)
  }
  const pre = await get('SELECT id, username, display_name, role, tier, banned, pin FROM users WHERE id = ?', id)
  if (!pre) throw new ApiError('账号不存在', 404)
  const isSelfTarget = Number(id) === Number(user.id)
  // 权限组创建后不可修改；未变化的值允许随表单一起回传。
  if (has('role') && String(src.role ?? '') !== '' && src.role !== pre.role) {
    throw new ApiError('权限组不可修改', 400)
  }
  const preTier = pre.tier === 'tier2' ? 'tier2' : 'tier1'
  const preBanned = pre.banned === true || Number(pre.banned) === 1

  const providedUsername = has('username')
  let wantedUsername = ''
  if (providedUsername) {
    wantedUsername = String(src.username).trim()
    if (!/^[A-Za-z0-9_.-]{2,32}$/.test(wantedUsername)) {
      throw new ApiError('账号需 2–32 位，只能用字母、数字、下划线、点、短横')
    }
  }
  const usernameAfter = providedUsername ? wantedUsername : pre.username

  const providedDisplay = has('display_name')
  let wantedDisplay = ''
  if (providedDisplay) {
    wantedDisplay = String(src.display_name).trim() || usernameAfter
    if (wantedDisplay.length > 40) throw new ApiError('显示名不能超过 40 个字符')
  }

  const providedTier = has('tier') && String(src.tier).trim() !== ''
  let wantedTier = preTier
  if (providedTier) {
    wantedTier = String(src.tier).trim()
    if (wantedTier !== 'tier1' && wantedTier !== 'tier2') throw new ApiError('组别只能是 tier1 或 tier2')
  }

  const providedBanned = has('banned') && String(src.banned).trim() !== ''
  let wantedBanned = preBanned
  if (providedBanned) {
    const v = src.banned
    if (v === true || v === 1 || v === '1' || v === 'true') wantedBanned = true
    else if (v === false || v === 0 || v === '0' || v === 'false') wantedBanned = false
    else throw new ApiError('banned 必须是布尔值（true/false）', 400)
  }

  const rawNewPin = updatePinOf(src)
  const wantsPassword = rawNewPin !== ''

  // 管理员账号改名或改密：慢哈希校验放在事务外，错误口令的失败审计才不会随回滚丢失。
  if (pre.role === 'admin' && ((providedUsername && wantedUsername !== pre.username) || wantsPassword)) {
    await verifyOperatorPin(src, user, 'USER_UPDATE_PIN_FAILED')
  }
  if (wantsPassword) {
    if (src.confirm_pin !== undefined && String(src.confirm_pin) !== rawNewPin) {
      throw new ApiError('两次输入的新密码不一致')
    }
    // 管理员给他人设置的是临时密码（可简单，首次登录强制修改）；给自己改密仍要求强密码。
    if (isSelfTarget) assertPinStrength(rawNewPin, usernameAfter)
    else assertInitialPin(rawNewPin)
  }
  const newPinHash = wantsPassword ? await hashPin(rawNewPin) : null

  return withTx(async () => {
    // 停用/启用与改组别会改变管理员集合，必须先拿管理员集合的串行化锁，再锁目标用户行。
    if (providedBanned || providedTier) await lockAdminGuard()
    const target = await get('SELECT id, username, display_name, role, tier, banned, pin, pin_is_default FROM users WHERE id = ? FOR UPDATE', id)
    if (!target) throw new ApiError('账号不存在', 404)
    const targetTier = target.tier === 'tier2' ? 'tier2' : 'tier1'
    const targetBanned = target.banned === true || Number(target.banned) === 1
    const targetFlagged = target.pin_is_default === true || Number(target.pin_is_default) === 1

    // 未随表单提交的字段保持库里当前值，避免并发编辑时把别人的改动覆盖回旧值。
    const finalUsername = providedUsername ? wantedUsername : target.username
    const finalDisplay = providedDisplay ? (String(src.display_name).trim() || finalUsername) : target.display_name
    const finalTier = providedTier ? wantedTier : targetTier
    const finalBanned = providedBanned ? wantedBanned : targetBanned
    const usernameChanged = finalUsername !== target.username
    const displayChanged = finalDisplay !== target.display_name
    const tierChanged = finalTier !== targetTier
    const bannedChanged = finalBanned !== targetBanned
    const isAdminTarget = target.role === 'admin'

    if (!usernameChanged && !displayChanged && !tierChanged && !bannedChanged && !wantsPassword) {
      return {
        ok: true, changed: false, changes: [], uid: Number(target.id), username: target.username,
        relogin_required: false, forced_relogin: false, message: '没有需要保存的修改'
      }
    }
    if (wantsPassword && isSelfTarget) assertPinStrength(rawNewPin, finalUsername)
    if (usernameChanged &&
        await get('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id <> ?', finalUsername, id)) {
      throw new ApiError('该账号名已被占用', 409)
    }
    if (bannedChanged && finalBanned && isAdminTarget) {
      if (Number(id) === Number(user.id)) throw new ApiError('不能停用当前登录的管理员账号', 403)
      const row = await get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND banned = FALSE")
      const active = Number(row?.n || 0)
      if (active - 1 < 2) {
        throw new ApiError(`停用后已激活的管理员将只剩 ${active - 1} 个，不得少于 2 个`, 409)
      }
    }
    if (tierChanged && finalTier === 'tier2' && isAdminTarget) {
      const row = await get(
        "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND banned = FALSE AND tier <> 'tier2' AND id <> ?", id)
      if (Number(row?.n || 0) < 1) {
        throw new ApiError('改为 tier2 后将没有管理员能进入仓储系统，请先确认另一个管理员账号', 409)
      }
    }

    let w
    try {
      // 未改密时保留原 pin_is_default（不能因为改显示名/组别就把待改密标记清掉）；
      // 给他人设密 → TRUE（首次登录强制改密）；给自己改密 → FALSE（正常口令）。
      const pinIsDefault = wantsPassword ? !isSelfTarget : targetFlagged
      w = await run(
        'UPDATE users SET username = ?, display_name = ?, tier = ?, banned = ?, pin = ?, pin_is_default = ? WHERE id = ?',
        finalUsername, finalDisplay, finalTier, finalBanned, wantsPassword ? newPinHash : target.pin, pinIsDefault, id)
    } catch (e) {
      // LOWER(username) 唯一索引兜底并发交叉改名（先查重后写入仍有窗口）；冲突统一映射 409 并让事务整体回滚。
      if (e?.code === '23505') throw new ApiError('该账号名已被占用（不区分大小写）', 409, { code: 'USERNAME_TAKEN' })
      throw e
    }
    if (!w.changes) throw new ApiError('账号更新失败：数据库中找不到该账号', 409)

    // 作废会话的变更：管理员改名、任何角色改密、改组别、停用/禁用账号。
    // 观察者改名与仅修改显示名不作废会话，只把会话里的展示字段同步成新值。
    const revoke = wantsPassword || tierChanged || (bannedChanged && finalBanned) || (usernameChanged && isAdminTarget)
    if (revoke) {
      await run('DELETE FROM sessions WHERE user_id = ?', id)
    } else if (usernameChanged || displayChanged) {
      const sets = []
      const args = []
      if (usernameChanged) { sets.push('username = ?'); args.push(finalUsername) }
      if (displayChanged) { sets.push('display_name = ?'); args.push(finalDisplay) }
      await run(`UPDATE sessions SET ${sets.join(', ')} WHERE user_id = ?`, ...args, id)
    }

    const actor = user.username
    if (usernameChanged) {
      await audit(actor, 'USER_RENAME_BY_ADMIN', 'user', id, { from: target.username, to: finalUsername, role: target.role })
    }
    if (displayChanged) {
      await audit(actor, 'USER_SET_DISPLAY_NAME', 'user', id, { username: finalUsername, from: target.display_name, to: finalDisplay })
    }
    if (wantsPassword) {
      await audit(actor, isAdminTarget ? 'USER_SET_PIN' : 'USER_RESET_PIN', 'user', id, { username: finalUsername, must_change_pin: !isSelfTarget })
    }
    if (tierChanged) {
      await audit(actor, 'USER_SET_TIER', 'user', id, { username: finalUsername, from: targetTier, to: finalTier })
    }
    if (bannedChanged) {
      await audit(actor, finalBanned ? 'USER_BAN' : 'USER_UNBAN', 'user', id, { username: finalUsername, role: target.role })
    }

    const parts = []
    if (usernameChanged) parts.push(`账号名改为「${finalUsername}」`)
    if (displayChanged) parts.push('显示名已更新')
    if (tierChanged) parts.push(`组别改为 ${finalTier}`)
    if (wantsPassword) parts.push(isAdminTarget ? '密码已修改' : '密码已重置')
    if (wantsPassword && !isSelfTarget) parts.push('首次登录须修改该临时密码')
    if (bannedChanged) {
      parts.push(isAdminTarget ? (finalBanned ? '账号已停用' : '账号已启用') : (finalBanned ? '账号已禁用' : '账号已解除禁用'))
    }
    let message = `已保存「${finalUsername}」的修改：${parts.join('、')}`
    if (revoke) message += isAdminTarget ? '，该账号需重新登录' : '，该账号需用新密码重新登录'
    return {
      ok: true,
      changed: true,
      changes: [
        usernameChanged && 'username', displayChanged && 'display_name', tierChanged && 'tier',
        wantsPassword && 'password', bannedChanged && 'banned'
      ].filter(Boolean),
      uid: Number(target.id),
      username: finalUsername,
      relogin_required: revoke,
      forced_relogin: revoke,
      message
    }
  })
}

/**
 * 重置观察者密码（兼容旧接口 POST /api/users/:id/reset-pin）。
 * 管理员手动指定临时密码（6–64 位，可简单如 000000），账号首次登录必须修改；不自动生成随机口令。
 */
async function resetUserPin (id, body, user) {
  await requireAdmin(user)
  const target = await get('SELECT id, username, role FROM users WHERE id = ?', id)
  if (!target) throw new ApiError('账号不存在', 404)
  if (target.role === 'admin') throw new ApiError('管理员账号请用「更改密码」', 403)
  const next = updatePinOf(body || {})
  if (!next) throw new ApiError('请手动指定观察者的新密码，系统不再生成初始密码', 400)
  return updateUser(id, {
    new_pin: next,
    ...(body?.confirm_pin !== undefined ? { confirm_pin: body.confirm_pin } : {})
  }, user)
}

/** 管理员修改自己的账号名 / 显示名：必须再次校验当前口令，避免会话被劫持后直接改名。 */
async function updateSelf (body, user) {
  await requireAdmin(user)
  const row = await verifyOperatorPin(body, user, 'SELF_UPDATE_PIN_FAILED')
  const username = String(body.username || '').trim()
  const displayName = String(body.display_name || '').trim() || username
  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) {
    throw new ApiError('账号需 2–32 位，只能用字母、数字、下划线、点、短横')
  }
  if (await get('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id <> ?', username, user.id)) {
    throw new ApiError('该账号名已被占用', 409)
  }
  // 写入前确认会话里的 id 在库中确实存在；命中 0 行说明会话已与库脱节（例如换过库），
  // 必须报错，不能提示「已更新」却什么都没改。
  const w = await run('UPDATE users SET username = ?, display_name = ? WHERE id = ?', username, displayName, user.id)
  if (!w.changes) throw new ApiError('账号更新失败：数据库中找不到该账号，请重新登录后再试', 409)
  // 当前会话与其它已登录会话同步改名，避免「改完自己的账号立刻被踢下线」。
  await run('UPDATE sessions SET username = ?, display_name = ? WHERE user_id = ?', username, displayName, user.id)
  await audit(username, 'USER_RENAME', 'user', user.id, { from: row.username, to: username })
  return {
    ok: true,
    message: `账号已更新为「${username}」，下次登录请使用新账号名`,
    user: { id: Number(row.id), username, display_name: displayName, role: row.role }
  }
}

/**
 * 管理员改名（管理员/观察者都可以改，改的是别人，也可能是自己）。
 * 规则：
 *   · 观察者改名 → 会话里的 username 同步更新，不强制下线（下次登录用新名）。
 *   · 管理员改名 → 作废该账号全部会话，必须用新账号名重新登录；
 *     如果改的是自己，调用方会立刻被锁回登录页。
 */
async function renameUser (id, body, user) {
  await requireAdmin(user)
  const target = await get('SELECT id, username, role, display_name FROM users WHERE id = ?', id)
  if (!target) throw new ApiError('账号不存在', 404)
  const username = String(body.username || '').trim()
  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) {
    throw new ApiError('账号需 2–32 位，只能用字母、数字、下划线、点、短横')
  }
  if (String(target.username) === username) {
    return { ok: true, changed: false, forced_relogin: false, username, message: '账号名没有变化' }
  }
  // 改管理员账号名（含改自己）：账号名是登录凭据的一部分，必须重新输入操作者当前口令。
  if (target.role === 'admin' || Number(target.id) === Number(user.id)) {
    await verifyOperatorPin(body, user, 'USER_RENAME_PIN_FAILED')
  }
  if (await get('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id <> ?', username, id)) {
    throw new ApiError('该账号名已被占用', 409)
  }
  const w = await run('UPDATE users SET username = ? WHERE id = ?', username, id)
  if (!w.changes) throw new ApiError('改名失败：数据库中找不到该账号', 409)
  const forced = target.role === 'admin'
  if (forced) await run('DELETE FROM sessions WHERE user_id = ?', id)
  else await run('UPDATE sessions SET username = ? WHERE user_id = ?', username, id)
  await audit(user.username, 'USER_RENAME_BY_ADMIN', 'user', id, { from: target.username, to: username, role: target.role })
  return {
    ok: true,
    changed: true,
    forced_relogin: forced,
    username,
    message: `账号「${target.username}」已更名为「${username}」${forced ? '，该账号需用新账号名重新登录' : '，下次登录请使用新账号名'}`
  }
}

/**
 * 管理员改密码（只针对管理员账号；观察者走「重置密码」）。
 * 先校验操作者当前口令，再做两次输入一致 + 新密码强度 + 写后回读校验，成功后作废该账号全部会话。
 */
async function setUserPin (id, body, user) {
  await requireAdmin(user)
  // 当前管理员口令是慢哈希校验，失败还要写独立审计；放在事务外，避免错误口令的审计随 ROLLBACK 一起丢失。
  await verifyOperatorPin(body, user, 'USER_SET_PIN_FAILED')
  return withTx(async () => {
    const target = await get('SELECT id, username, role FROM users WHERE id = ? FOR UPDATE', id)
    if (!target) throw new ApiError('账号不存在', 404)
    if (target.role !== 'admin') {
      throw new ApiError('观察者账号请用「重置密码」（生成一次性临时口令）', 400)
    }
    const next = String(body.new_pin ?? '')
    if (body.confirm_pin !== undefined && String(body.confirm_pin) !== next) {
      throw new ApiError('两次输入的新密码不一致')
    }
    // 与 changePin 同一套规则：长度、重复字符、不得等于账号名
    assertPinStrength(next, target.username)
    const w = await run('UPDATE users SET pin = ?, pin_is_default = FALSE WHERE id = ?', await hashPin(next), id)
    if (!w.changes) throw new ApiError('密码写入失败：数据库中找不到该账号', 409)
    const after = await get('SELECT pin FROM users WHERE id = ?', id)
    if (!await verifyPin(next, after?.pin)) {
      console.error(`[set-pin] verify-after-write failed user="${target.username}" id=${id}`)
      throw new ApiError('密码写入校验失败，请重试', 500)
    }
    await run('DELETE FROM sessions WHERE user_id = ?', id)
    await audit(user.username, 'USER_SET_PIN', 'user', id, { username: target.username })
    return { ok: true, forced_relogin: true, message: `已更新「${target.username}」的密码，该账号需用新密码重新登录` }
  })
}

/**
 * 管理员停用 / 启用账号（管理员叫停用 / 启用，观察者叫禁用 / 解除禁用）。
 * 停用管理员的三条硬约束（后端强制，不依赖界面禁用）：
 *   1. 只有管理员能停用管理员——本函数已在 requireAdmin 之后；
 *   2. 当前登录账号不得停用自己；
 *   3. 停用后仍处于「已激活」的管理员不得少于 2 个。
 */
async function setUserBanned (id, body, user) {
  await requireAdmin(user)
  let banned
  if (body.banned === true || body.banned === 1 || body.banned === '1' || body.banned === 'true') banned = true
  else if (body.banned === false || body.banned === 0 || body.banned === '0' || body.banned === 'false') banned = false
  else throw new ApiError('banned 必须是布尔值（true/false）', 400)
  return withTx(async () => {
    await lockAdminGuard()
    const target = await get('SELECT id, username, role, banned FROM users WHERE id = ? FOR UPDATE', id)
    if (!target) throw new ApiError('账号不存在', 404)
    const isAdminTarget = target.role === 'admin'
    if (!!target.banned === banned) {
      return { ok: true, message: `「${target.username}」已经是${banned ? '停用/禁用' : '启用'}状态` }
    }
    if (isAdminTarget) {
      if (banned && Number(id) === Number(user.id)) {
        throw new ApiError('不能停用当前登录的管理员账号', 403)
      }
      if (banned) {
        const row = await get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND banned = FALSE")
        const active = Number(row?.n || 0)
        if (active - 1 < 2) {
          throw new ApiError(`停用后已激活的管理员将只剩 ${active - 1} 个，不得少于 2 个`, 409)
        }
      }
    }
    const w = await run('UPDATE users SET banned = ? WHERE id = ?', banned, id)
    if (!w.changes) throw new ApiError('操作失败：账号写入未命中任何行', 409)
    if (banned) await run('DELETE FROM sessions WHERE user_id = ?', id)
    await audit(user.username, banned ? 'USER_BAN' : 'USER_UNBAN', 'user', id, { username: target.username, role: target.role })
    const verb = isAdminTarget ? (banned ? '停用' : '启用') : (banned ? '禁用' : '解除禁用')
    return {
      ok: true,
      message: banned
        ? `已${verb}「${target.username}」，该账号将无法登录`
        : `已${verb}「${target.username}」，该账号可以正常登录`
    }
  })
}

/**
 * 管理员改账号组别（tier1 = 完整仓储系统；tier2 = 只进中转页）。
 * 硬约束：把管理员降为 tier2 后，库里必须还剩至少一个「已激活 + tier1」的管理员，
 * 否则没人能再进账号列表把组别改回来 —— 系统等于把自己锁在门外。
 * 组别一变就作废该账号全部会话：被降级的人手里的旧 token 不能继续读写 WMS。
 */
async function setUserTier (id, body, user) {
  await requireAdmin(user)
  const tier = String(body.tier || '')
  if (tier !== 'tier1' && tier !== 'tier2') throw new ApiError('组别只能是 tier1 或 tier2')
  return withTx(async () => {
    await lockAdminGuard()
    const target = await get('SELECT id, username, role, tier FROM users WHERE id = ? FOR UPDATE', id)
    if (!target) throw new ApiError('账号不存在', 404)
    const from = target.tier === 'tier2' ? 'tier2' : 'tier1'
    if (from === tier) {
      return { ok: true, changed: false, message: `「${target.username}」已经是 ${tier}` }
    }
    if (tier === 'tier2' && target.role === 'admin') {
      const row = await get(
        "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND banned = FALSE AND tier <> 'tier2' AND id <> ?", id)
      if (Number(row?.n || 0) < 1) {
        throw new ApiError('改为 tier2 后将没有管理员能进入仓储系统，请先确认另一个管理员账号', 409)
      }
    }
    const w = await run('UPDATE users SET tier = ? WHERE id = ?', tier, id)
    if (!w.changes) throw new ApiError('组别更新失败：数据库中找不到该账号', 409)
    await run('DELETE FROM sessions WHERE user_id = ?', id)
    await audit(user.username, 'USER_SET_TIER', 'user', id, { username: target.username, from, to: tier })
    return { ok: true, changed: true, message: `已将「${target.username}」的组别改为 ${tier}，该账号需重新登录` }
  })
}

// ============================================================
// 中转页项目清单（tier2 登录后唯一可用的业务接口；tier1 也能读写）
// ============================================================
const PORTAL_DEFAULT_ITEM = { name: '小企业WMS示例', url: '/showcase.html' }

/** 清单永远至少一行：表空时补种默认行（WHERE NOT EXISTS 防止并发各插一行）。 */
async function portalItems () {
  let rows = await all('SELECT id, name, url FROM portal_items ORDER BY sort_order, id')
  if (!rows.length) {
    await run(
      `INSERT INTO portal_items (name, url, sort_order, created_at, created_by)
       SELECT ?, ?, 0, ?, 'system' WHERE NOT EXISTS (SELECT 1 FROM portal_items)`,
      PORTAL_DEFAULT_ITEM.name, PORTAL_DEFAULT_ITEM.url, nowIso())
    rows = await all('SELECT id, name, url FROM portal_items ORDER BY sort_order, id')
  }
  return { items: rows.map(r => ({ id: Number(r.id), name: r.name, url: r.url })) }
}

async function createPortalItem (body, user) {
  const name = String(body.name || '').trim()
  const url = String(body.url || '').trim()
  if (!name) throw new ApiError('请填写项目名称')
  if (name.length > 60) throw new ApiError('项目名称不能超过 60 个字符')
  if (!url) throw new ApiError('请填写项目链接地址')
  if (url.length > 500) throw new ApiError('链接地址过长')
  // 只放行 http(s) 与站内相对路径：javascript: 这类伪协议会被渲染成可执行链接；
  // //evil.com 与 /\evil.com 会被浏览器当成协议相对地址跳出本站，同样拒绝。
  if (/^https?:\/\//i.test(url)) {
    try { new URL(url) } catch { throw new ApiError('链接地址不是合法的 http(s) URL') }
  } else if (!(url.startsWith('/') && !url.startsWith('//') && !url.includes('\\') && !/[\u0000-\u001f]/.test(url))) {
    throw new ApiError('链接地址必须以 http://、https:// 或 / 开头')
  }
  const max = await get('SELECT COALESCE(MAX(sort_order), -1) AS m FROM portal_items')
  const w = await run(
    'INSERT INTO portal_items (name, url, sort_order, created_at, created_by) VALUES (?, ?, ?, ?, ?)',
    name, url, Number(max?.m ?? -1) + 1, nowIso(), user.username)
  await audit(user.username, 'PORTAL_ITEM_CREATE', 'portal_item', w.lastInsertRowid, { name, url })
  return { ok: true, message: `已增加项目「${name}」` }
}

async function deletePortalItem (id, user) {
  const row = await get('SELECT id, name FROM portal_items WHERE id = ?', id)
  if (!row) throw new ApiError('项目不存在', 404)
  const n = Number((await get('SELECT COUNT(*) AS n FROM portal_items'))?.n || 0)
  if (n <= 1) throw new ApiError('至少保留一行，不能删除最后一行', 409)
  const w = await run('DELETE FROM portal_items WHERE id = ?', id)
  if (!w.changes) throw new ApiError('删除失败：项目已不存在', 409)
  await audit(user.username, 'PORTAL_ITEM_DELETE', 'portal_item', id, { name: row.name })
  return { ok: true, message: `已删除项目「${row.name}」` }
}

function tokenFrom (headers) {
  const raw = headers.authorization || ''
  if (raw.startsWith('Bearer ')) return raw.slice(7)
  // 浏览器走 HttpOnly + SameSite=Lax 会话 Cookie；脚本/自动化仍可显式用 Bearer。
  const m = String(headers.cookie || '').match(/(?:^|;\s*)wms_session=([^;]+)/)
  if (!m) return ''
  try { return decodeURIComponent(m[1]) } catch { return '' }
}

/**
 * 只读鉴权预检：供 HTTP 层在读取大 body 之前判断 token 是否有效。
 * 与 auth() 的区别只有一点——**不 touch 会话**，否则 15 秒探针那套超时逻辑会被破坏。
 * 错误码与 auth() 逐字一致，前端收到后会走同一条会话失效流程。
 * @returns {{ok:true,user:object}|{ok:false,error:string,extra:object}}
 */
export async function preflightAuth (headers) {
  const token = tokenFrom(headers)
  const found = await findSession(token)
  if (found.status === 'missing') return { ok: false, error: '未登录或会话已失效', extra: { code: 'SESSION_MISSING' } }
  if (found.status === 'expired') {
    return { ok: false, error: sessionExpiredMessage(found.session), extra: { code: 'SESSION_EXPIRED' } }
  }
  return { ok: true, user: publicSession(found.session), token, session: found.session }
}

async function auth (headers) {
  const pre = await preflightAuth(headers)
  if (!pre.ok) throw new ApiError(pre.error, 401, pre.extra)
  await touchSession(pre.session)
  return pre.user
}

/**
 * 会话状态探针：只读剩余时间，绝不 touch。
 * 必须在 handleApi 的 auth() 之前拦截——否则前端每 15 秒探一次就把会话无限续期，
 * 「无操作自动锁定」形同虚设。错误码与 auth() 一致。
 */
async function sessionStatus (headers) {
  const token = tokenFrom(headers)
  const found = await findSession(token)
  if (found.status === 'missing') throw new ApiError('未登录或会话已失效', 401, { code: 'SESSION_MISSING' })
  if (found.status === 'expired') {
    throw new ApiError(sessionExpiredMessage(found.session), 401, { code: 'SESSION_EXPIRED' })
  }
  const s = found.session
  return {
    ok: true, remaining_ms: Math.max(0, s.expires_at - Date.now()), ttl_ms: sessionTtlMs(s), remember: s.remember,
    // 前端初始化时据此判断该进哪个入口（tier1 进 WMS，tier2 跳中转页），
    // 不必先打一次会被 tier2 挡掉的 bootstrap。
    user: publicSession(s)
  }
}

/**
 * 静态页登录门禁：只看 token 是否还有效，**不 touch**（静态页加载不该给会话续期）。
 * 供 server/index.js 判断 portal.html / showcase.html 能否下发。
 */
export async function sessionAlive (token) {
  if (!token) return false
  const found = await findSession(token)
  // 兼容历史字段：v1.0.75 起 must_change_pin 恒为 false，迁移也会清理旧会话里的历史标记。
  return found.status === 'ok' && !found.session.must_change_pin
}

/**
 * 静态门禁的组别判定：只给安卓安装包用。tier2 看不到任何 WMS 资源，
 * 与接口口径一致（tier2 访问 WMS 接口一律 404），下载也回 404 而不是 403。
 * 同样 **不 touch**：下载不该给会话续期。
 */
export async function sessionCanEnterWms (token) {
  if (!token) return false
  const found = await findSession(token)
  return found.status === 'ok' && !found.session.must_change_pin && found.session.tier !== 'tier2'
}

async function logout (req, user) {
  const token = tokenFrom(req.headers || {})
  if (token) await run('DELETE FROM sessions WHERE token_hash = ?', hashToken(token))
  await audit(user.username, 'LOGOUT', 'session', user.id, {})
  return { ok: true, message: '已退出登录' }
}

async function requireAdmin (user) {
  if (user.role !== 'admin') throw new ApiError('观察者权限：只读，无法执行写操作', 403)
}

// ============================================================
// 公共查询与校验
// ============================================================
async function activePeriod () {
  const p = await get("SELECT * FROM periods WHERE status = 'active'")
  if (!p) throw new ApiError('当前没有激活的期间，禁止录单（规则16）', 409)
  return p
}

// ============================================================
// 库存写事务统一锁序（v1.0.61）
//   1) 期间闸门：普通库存写事务持共享锁；关期持排他锁。关期会等在途写入结束，新写入等关期提交后再读 activePeriod。
//   2) 库位：同一批库位按 id 升序取事务级 advisory 排他锁；盘点创建/确认/删除与所有过账共用，冻结判断不再有窗口。
//   3) SKU：正常建单按 sku id 升序 FOR UPDATE；盘点创建锁全部在用 SKU；updateSku 先锁自身 SKU 行再查用途。
// 锁都随事务 COMMIT/ROLLBACK 自动释放；任何库存写路径必须先拿期间共享锁，再拿库位锁。
// ============================================================
async function lockStockWriteGate () {
  await run('SELECT pg_advisory_xact_lock_shared(?,?)', STOCK_LOCK_NS.gate, 0)
}
async function lockPeriodTransition () {
  await run('SELECT pg_advisory_xact_lock(?,?)', STOCK_LOCK_NS.gate, 0)
}
/** 管理员集合约束（至少保留 N 个可进入 WMS 的管理员）的串行化锁；所有会减少管理员数量的路径共用。 */
async function lockAdminGuard () {
  await run('SELECT pg_advisory_xact_lock(?,?)', STOCK_LOCK_NS.adminGuard, 0)
}
function positiveIntIds (values) {
  return [...new Set((values || []).map(Number).filter(n => Number.isInteger(n) && n > 0))]
    .sort((a, b) => a - b)
}
function requestedLocationIds (body) {
  const ids = [body?.loc_id, body?.to_loc_id]
  for (const l of (Array.isArray(body?.lines) ? body.lines : [])) {
    ids.push(l?.line_loc_id, l?.loc_id, l?.to_loc_id, l?.loc)
  }
  return positiveIntIds(ids)
}
function documentLocationIds (d, lines = []) {
  return positiveIntIds([
    d?.loc_id, d?.to_loc_id,
    ...(lines || []).flatMap(l => [l.loc_id, l.to_loc_id, l.line_loc_id])
  ])
}
async function lockStockLocations (locIds) {
  for (const id of positiveIntIds(locIds)) {
    await run('SELECT pg_advisory_xact_lock(?,?)', STOCK_LOCK_NS.location, id)
  }
}
async function lockSkuRowsForWrite (skuIds) {
  for (const id of positiveIntIds(skuIds)) {
    await get('SELECT id FROM skus WHERE id = ? FOR UPDATE', id)
  }
}
function requestedSkuIds (body) {
  return positiveIntIds((Array.isArray(body?.lines) ? body.lines : []).map(l => l?.sku_id))
}

async function frozenLocIds (periodId) {
  return (await all(`SELECT DISTINCT loc_id FROM documents
              WHERE doc_type = 'PDD' AND status IN ('draft','confirmed') AND period_id = ?`, periodId))
    .map(r => Number(r.loc_id))
}

async function assertWritable (locIds, periodId) {
  const frozen = new Set(await frozenLocIds(periodId))
  for (const id of locIds.filter(Boolean)) {
    if (frozen.has(Number(id))) {
      const l = await get('SELECT name FROM locations WHERE id = ?', id)
      throw new ApiError(`「${l?.name ?? id}」已生成盘点单，库位冻结：禁止新录单，直到盘点单删除或下一期间开启（硬冻结）`, 409)
    }
  }
}

/**
 * 盘点调整单（PDTZD）：必须绑定已确认盘点单，库位一致，数量非 0。
 * 冻结豁免仅限「当前期间该库位的冻结源正是所绑定的盘点单」：
 * 绑定上期盘点单做前期差错更正时，若本期该库位未被冻结则放行；若本期另有盘点单冻结则仍拒绝。
 */
async function assertPdtzdWritable (locId, periodId, stocktakeId, lines = null) {
  const st = await get('SELECT * FROM documents WHERE id = ? AND doc_type = ? AND status = ?',
    Number(stocktakeId || 0), 'PDD', 'confirmed')
  if (!st) throw new ApiError('盘点调整单必须绑定一张已确认的盘点单（规则5），不可单独存在')
  if (Number(st.loc_id) !== Number(locId)) throw new ApiError('盘点调整单的库位必须与被绑定盘点单一致')
  if (Array.isArray(lines)) {
    if (lines.some(l => Number(l.loc_id) !== Number(st.loc_id))) {
      throw new ApiError('盘点调整单的库位必须与被绑定盘点单一致')
    }
    if (lines.some(l => Number(l.qty_i) === 0)) throw new ApiError('盘点调整数量不能为 0')
  }
  const frozen = await all(`SELECT id FROM documents
    WHERE doc_type = 'PDD' AND status IN ('draft','confirmed') AND period_id = ? AND loc_id = ?`, periodId, locId)
  if (frozen.length && !(frozen.length === 1 && Number(frozen[0].id) === Number(st.id))) {
    const l = await get('SELECT name FROM locations WHERE id = ?', locId)
    throw new ApiError(`「${l?.name ?? locId}」已生成盘点单，库位冻结：禁止新录单，直到盘点单删除或下一期间开启（硬冻结）`, 409)
  }
  return st
}

/**
 * 事务内锁单据头（带行锁的 SELECT），必须在 withTx 内调用。
 * 「读状态 → 判断 → 施加/冲回流水」的入口（编辑/确认/悬置/转期/作废）都要先锁再判：
 * 不锁的话，两个请求同时读到 draft、都通过判断，同一张单的流水会被施加或冲回两次。
 * 锁到 COMMIT 才释放，后来的请求会等前一个提交后重新读到最新状态，再被状态判断挡住。
 */
async function lockDocument (id) {
  const d = await get('SELECT * FROM documents WHERE id = ? FOR UPDATE', Number(id))
  if (!d) throw new ApiError('单据不存在', 404)
  return d
}

/** 乐观并发令牌：请求必须携带页面打开/上次成功保存时看到的 expected_version。 */
function expectedVersionOf (source) {
  const raw = source?.expected_version
  const n = Number(raw)
  if (raw === undefined || raw === null || raw === '' || !Number.isSafeInteger(n) || n < 1) {
    throw new ApiError('缺少有效的 expected_version：请基于页面加载到的最新版本保存', 428, { code: 'VERSION_REQUIRED' })
  }
  return n
}

function assertDocumentVersion (d, expectedVersion) {
  const current = Number(d?.version || 0)
  if (current !== Number(expectedVersion)) {
    throw new ApiError(
      `保存被拒绝：该单据已被他人修改（页面版本 ${expectedVersion}，当前版本 ${current}）。本地输入尚未提交，请人工合并或重新加载最新数据`,
      409,
      { code: 'VERSION_CONFLICT', current_version: current, expected_version: Number(expectedVersion), doc_id: Number(d.id), doc_no: d.doc_no }
    )
  }
}

async function assertActivePeriodWritable (periodId) {
  const p = await get('SELECT id FROM periods WHERE id = ? AND status = ?', periodId, 'active')
  if (!p) throw new ApiError('单据所属期间已关闭，无法操作', 409)
}

/**
 * 转换单单行解析（v0.14）：与其余单据不同——每行自带库位与借/贷方向。
 *   side=debit（借/转入）→ OH +q；side=credit（贷/转出）→ OH -q。
 *   数量恒为正：方向由 side 表达，不接受负数（负数在此取绝对值并注明）。
 *   单据级 loc_id 对转换单无意义，置空；库位全部存 line_loc_id。
 */
async function parseConvertLine (r) {
  const sku_id = Number(r.sku_id)
  const sku = await get('SELECT * FROM skus WHERE id = ?', sku_id)
  if (!sku) throw new ApiError(`商品 ${r.sku_id} 不存在或已删除`)
  const side = String(r.side || '').toLowerCase()
  if (side !== 'debit' && side !== 'credit') throw new ApiError('转换单每行必须标明「借」或「贷」')
  const line_loc_id = Number(r.line_loc_id ?? r.loc_id ?? r.loc)
  if (!line_loc_id) throw new ApiError('转换单每行都必须指定库位')
  if (!await get('SELECT id FROM locations WHERE id = ?', line_loc_id)) throw new ApiError(`库位 ${line_loc_id} 不存在`)
  let qty_i = parseQty(r.qty)
  if (qty_i < 0) qty_i = -qty_i
  if (!qty_i) throw new ApiError('转换单每行数量必须大于 0')
  return { sku_id, loc_id: null, to_loc_id: null, line_loc_id, side, qty_i, counted_qty_i: null }
}

/**
 * v0.25 多父级：父子边视作无向边，沿边连通的商品同族。
 * 返回该商品所在连通分量的唯一 id（取分量内最小 sku id），供 domain 层比较。
 * 例：A、B 同为 C 的父 → A/B/C 连通 → 三者同族，可在一张转换单里 1A+1B→1C。
 * 孤立商品（无任何父子边）的族号就是自己。
 */
async function buildFamilyMap () {
  // 并查集：一次读边、一次合并、一次路径压缩，得到所有 sku 的族号。
  // 族号仍取分量内最小 sku id，与改前的 BFS 口径完全一致。
  const parent = new Map()
  const find = x => {
    if (!parent.has(x)) parent.set(x, x)
    let r = x
    while (parent.get(r) !== r) r = parent.get(r)
    while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n }
    return r
  }
  const union = (a, b) => {
    const ra = find(a), rb = find(b)
    if (ra === rb) return
    parent.set(Math.max(ra, rb), Math.min(ra, rb))
  }
  for (const e of await all('SELECT child_id, parent_id FROM sku_parents')) {
    union(Number(e.child_id), Number(e.parent_id))
  }
  const minOfRoot = new Map()
  for (const x of parent.keys()) {
    const r = find(x)
    minOfRoot.set(r, Math.min(minOfRoot.get(r) ?? r, x))
  }
  const out = new Map()
  for (const x of parent.keys()) out.set(x, minOfRoot.get(find(x)))
  return out
}
// 已移除全局 familyMap 缓存：父级表规模很小，每次 ZHD 校验直接读当前已提交图，
// 不再存在“旧查询在失效后回填旧值”的时序窗口。保留同名空函数兼容旧调用/自检。
export function invalidateFamilyCache () {}
async function assertConvertWithFreshFamily (lines) {
  const graph = await buildFamilyMap()
  return assertConvertBalanced(lines, id => graph.get(Number(id)) ?? Number(id))
}

/** 读某商品的全部父 id（多父）；兼容旧库仅有 skus.parent_id 的情形由 migrate 已 INSERT 补齐 */
const parentIdsOf = async id => (await all('SELECT parent_id FROM sku_parents WHERE child_id = ? ORDER BY parent_id', Number(id))).map(r => Number(r.parent_id))

/** 写某商品的父级集合：只增删 sku_parents 这张新表的行，不动 skus 旧字段 */
async function setParentIds (childId, ids) {
  await run('DELETE FROM sku_parents WHERE child_id = ?', childId)
  for (const pid of ids) await run('INSERT INTO sku_parents (child_id, parent_id) VALUES (?, ?) ON CONFLICT DO NOTHING', childId, pid)
  // skus.parent_id 保留为「主父级」镜像，供只读展示与旧前端兼容；多父真相在 sku_parents。
  await run('UPDATE skus SET parent_id = ? WHERE id = ?', ids.length ? ids[0] : null, childId)
}

/** 明细行不再接受界面传库位：一律由单据「主库位」注入。
 * 调货单的目标库位是整单级字段（body.to_loc_id），同样注入每一行，
 * 这样 createDeltas / 守恒公式完全不用改，界面却只剩一个库位要选。
 * v0.14 转换单是唯一例外：每行独立库位，走 parseConvertLine。
 */
async function parseLines (raw, docType, defaultLoc, defaultToLoc) {
  if (!Array.isArray(raw) || raw.length === 0) throw new ApiError('单据至少需要一行明细')
  const seen = new Set()
  return Promise.all(raw.map(async r => {
    if (docType === 'ZHD') return parseConvertLine(r)
    const sku_id = Number(r.sku_id)
    // active（活跃/不活跃）只是「新建单据下拉框的显示开关」，不是数据有效性开关：
    // 停用项照样保有库存、照样能被盘点 / 导入 / 查询 / 历史单据引用。
    // 停用商品仍可用于历史 / 导入；已删除商品（soft delete）一律拒绝新单据引用。
    const sku = await get('SELECT * FROM skus WHERE id = ?', sku_id)
    if (!sku) throw new ApiError(`商品 ${r.sku_id} 不存在或已删除`)
    const loc_id = Number(defaultLoc)
    if (!loc_id) throw new ApiError('请先选择主库位：一张单据只对应一个库位')
    // v0.29：调货单目标库位是「整单级」，只允许 body.to_loc_id。
    // 旧版会从行里猜一个目标库位，导致同一张单多行被静默改到同一库位；不再接受行级字段。
    const to_loc_id = docType === 'DHD' && defaultToLoc ? Number(defaultToLoc) : null
    const loc = await get('SELECT * FROM locations WHERE id = ?', loc_id)
    if (!loc) throw new ApiError(`库位 ${loc_id} 不存在`)
    if (to_loc_id) {
      const to = await get('SELECT * FROM locations WHERE id = ?', to_loc_id)
      if (!to) throw new ApiError(`目标库位 ${to_loc_id} 不存在`)
      if (Number(to_loc_id) === Number(loc_id)) throw new ApiError('调出库位与目标库位不能相同')
    }
    const qtyRaw = (r.qty !== undefined && r.qty !== null && r.qty !== '')
      ? r.qty
      : (r.qty_i !== undefined ? fmtQty(r.qty_i) : '0')
    const qty_i = docType === 'PDD' ? 0 : parseQty(qtyRaw)
    // v0.29：调入数量恒等于调出数量，不再接受也不存储 to_qty。
    const counted_qty_i = docType === 'PDD'
      ? (r.counted_qty === '' || r.counted_qty == null ? null : parseQty(r.counted_qty))
      : null
    if (counted_qty_i != null && counted_qty_i < 0) throw new ApiError('实盘数量不能为负数')
    if (docType === 'PDD') {
      if (seen.has(sku_id)) throw new ApiError('盘点单同一商品只能出现一行')
      seen.add(sku_id)
    }
    return { sku_id, loc_id, to_loc_id, qty_i, counted_qty_i }
  }))
}

async function insertLines (docId, lines, docType, balanceSnapshot = false) {
  for (const l of lines) {
    // 所有写入 doc_lines 的路径都经过这里，是禁止 0 数量的唯一收口。
    // PDD 盘点单例外：账面数量恒为 0，真实数在 counted_qty_i；其余单据（含冲销负数）不得为 0。
    if (docType !== 'PDD' && Number(l.qty_i) === 0) {
      throw new ApiError('入库 / 出库 / 调货 / 转换明细的数量不能为 0，请填实际数量或删除该行')
    }
    let book = null
    if (balanceSnapshot) {
      const b = await get('SELECT oh_i FROM stock_balance WHERE sku_id = ? AND loc_id = ?', l.sku_id, l.loc_id)
      book = Number(b?.oh_i || 0)
    }
    await run(`INSERT INTO doc_lines (document_id, sku_id, loc_id, to_loc_id, qty_i, book_qty_i, counted_qty_i, side, line_loc_id)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      docId, l.sku_id, l.loc_id, l.to_loc_id, l.qty_i, book, l.counted_qty_i, l.side || '', l.line_loc_id || null)
  }
}

async function linesOf (docId) {
  return Promise.all((await all('SELECT * FROM doc_lines WHERE document_id = ? ORDER BY id', docId)).map(lineView))
}

/** v0.29 性能优化：单据明细的字段映射只有这一份，单条与批量共用，避免口径漂移。 */
async function lineView (l) {
  return {
    id: Number(l.id), sku_id: Number(l.sku_id), loc_id: l.loc_id == null ? null : Number(l.loc_id),
    to_loc_id: l.to_loc_id == null ? null : Number(l.to_loc_id),
    qty_i: Number(l.qty_i), qty: fmtQty(l.qty_i),
    book_qty_i: l.book_qty_i == null ? null : Number(l.book_qty_i),
    book_qty: l.book_qty_i == null ? null : fmtQty(l.book_qty_i),
    counted_qty_i: l.counted_qty_i == null ? null : Number(l.counted_qty_i),
    counted_qty: l.counted_qty_i == null ? null : fmtQty(l.counted_qty_i),
    side: l.side || '', line_loc_id: l.line_loc_id == null ? null : Number(l.line_loc_id)
  }
}

/** ctx 由 bootstrap 预建（lines/partners/docNo 三张 Map）；单条调用时不传，行为与改前完全一致。 */
async function docView (d, ctx = null) {
  const partner = ctx
    ? (d.partner_id ? (ctx.partners.get(Number(d.partner_id)) || null) : null)
    : (d.partner_id ? await get('SELECT * FROM partners WHERE id = ?', d.partner_id) : null)
  return {
    id: Number(d.id), doc_no: d.doc_no, doc_type: d.doc_type,
    type_label: DOC_TYPES[d.doc_type]?.label ?? d.doc_type,
    period_id: Number(d.period_id), loc_id: d.loc_id == null ? null : Number(d.loc_id),
    to_loc_id: d.to_loc_id == null ? null : Number(d.to_loc_id),
    partner_id: d.partner_id == null ? null : Number(d.partner_id),
    partner_name: partner?.name || '', partner_kind: partner?.kind || '',
    status: d.status, status_label: STATUS_LABEL[d.status],
    created_at: d.created_at, created_at_text: showTime(d.created_at),
    created_by: Number(d.created_by), confirmed_at: d.confirmed_at,
    confirmed_at_text: showTime(d.confirmed_at), frozen_at: d.frozen_at,
    stocktake_id: d.stocktake_id == null ? null : Number(d.stocktake_id),
    effective_period_id: d.effective_period_id == null ? null : Number(d.effective_period_id),
    link_doc_id: d.link_doc_id == null ? null : Number(d.link_doc_id),
    link_doc_no: d.link_doc_id
      ? (ctx ? (ctx.docNo.get(Number(d.link_doc_id)) || null) : (await get('SELECT doc_no FROM documents WHERE id = ?', d.link_doc_id))?.doc_no)
      : null,
    auto_generated: !!d.auto_generated, note: d.note, version: Number(d.version),
    lines: await Promise.all(ctx ? (ctx.lines.get(Number(d.id)) || []).map(lineView) : await linesOf(d.id))
  }
}

/** 批量预建 bootstrap 所需的三张索引，查询次数与单据数无关（每 400 张一批，控制单条 SQL 参数规模）。 */
async function bootstrapIndex (docRows) {
  const ids = docRows.map(d => Number(d.id))
  const lines = new Map()
  for (let i = 0; i < ids.length; i += 400) {
    const batch = ids.slice(i, i + 400)
    const ph = batch.map(() => '?').join(',')
    for (const l of await all(`SELECT * FROM doc_lines WHERE document_id IN (${ph}) ORDER BY document_id, id`, ...batch)) {
      const k = Number(l.document_id)
      if (!lines.has(k)) lines.set(k, [])
      lines.get(k).push(l)
    }
  }
  return {
    lines,
    partners: new Map((await all('SELECT * FROM partners')).map(p => [Number(p.id), p])),
    docNo: new Map(docRows.map(d => [Number(d.id), d.doc_no]))
  }
}

/** 关期兜底检查（冗余但保留，第五轮第4条）：返回阻塞项清单 */
export async function closeBlockers (periodId) {
  const blockers = []
  // 关期锚定按「全部库位」检查：停用只是不出现在下拉框，库存仍在该库位上
  const locs = await all('SELECT * FROM locations')
  for (const loc of locs) {
    const takes = await all(`SELECT * FROM documents WHERE doc_type = 'PDD' AND period_id = ? AND loc_id = ? AND status = 'confirmed'`, periodId, loc.id)
    if (takes.length === 0) blockers.push(`库位「${loc.name}」缺少已确认的盘点单`)
    if (takes.length > 1) blockers.push(`库位「${loc.name}」存在 ${takes.length} 张已确认盘点单，应为 1 张`)
  }
  const drafts = await all(`SELECT id, doc_no FROM documents WHERE period_id = ? AND status = 'draft' AND doc_type <> 'PDD'`, periodId)
  for (const d of drafts) blockers.push(`单据 ${d.doc_no} 仍未确认或悬置`)
  const draftTakes = await all(`SELECT id, doc_no FROM documents WHERE period_id = ? AND status = 'draft' AND doc_type = 'PDD'`, periodId)
  for (const d of draftTakes) blockers.push(`盘点单 ${d.doc_no} 未确认`)
  // 冻结点之后发生的业务流水（排除盘点自动生成的调整单）
  // v1.0.25：加上 d.status NOT IN ('voided','suspended')。
  // 作废 / 悬置的单据，其冲回流水的时间戳同样晚于 frozen_at，旧写法会一条条查出来，
  // 而它们的净影响是 0 —— 提示用户「须逐单处理」，但已确认单不能删、作废后仍然被查出，
  // 这个阻塞项对用户是条死路。按状态排除后才是真正"还留在账上的变动"。
  for (const t of await all(`SELECT * FROM documents WHERE doc_type = 'PDD' AND period_id = ? AND status = 'confirmed'`, periodId)) {
    const late = await all(`SELECT l.id FROM stock_ledger l JOIN documents d ON d.id = l.document_id
                      WHERE l.at > ? AND l.loc_id = ? AND d.period_id = ? AND d.auto_generated = FALSE AND d.doc_type <> 'PDD'
                        AND d.status NOT IN ('voided','suspended')
                        AND NOT (d.doc_type = 'PDTZD' AND d.stocktake_id = ?)`,
      t.frozen_at, t.loc_id, periodId, Number(t.id))
    if (late.length) blockers.push(`盘点单 ${t.doc_no} 冻结之后仍有 ${late.length} 条业务流水，须逐单处理`)
  }
  // 三池：盘点时不应存在待入库 / 待出库
  const pools = await all(`SELECT b.sku_id, b.loc_id, b.po_i, b.so_i,
                            s.name AS sku_name, s.code AS sku_code, l.name AS loc_name
                     FROM stock_balance b
                     JOIN skus s ON s.id = b.sku_id
                     JOIN locations l ON l.id = b.loc_id
                     WHERE b.po_i <> 0 OR b.so_i <> 0`)
  for (const p of pools) {
    blockers.push(`仍存在待入库/待出库库存（${p.sku_name}（${p.sku_code}） @ ${p.loc_name}），须先确认或悬置相关单据`)
  }
  return blockers
}

/**
 * 期间概览：当前期间的「期初锚定」文档与「本期对上期期末的修改」。
 *
 * 事实来源是已经确认的上期期末盘点单（PDD）；period_anchors 是开期时保存的索引快照。
 * 老库可能是在期初锚点落库之前开的期，因此索引为空时回退到「上一期间已确认的 PDD」，
 * 不能因为 period_anchors / period_opening 为空就按首期「期初开账单」展示或把表格留空。
 *
 * 盘点调整单（PDTZD）绑定的是 stocktake_id（盘点单外键），不是通用的 link_doc_id。
 * 本期手工调整仅在与锚定盘点单绑定时列入，并且始终与期末盘点单分开展示；
 * 系统自动生成的差额凭证已经计入实盘结果，不属于本期对上期期末数的修改。
 */
export async function periodOpeningOverview (period) {
  const empty = {
    kind: 'none', current_period_id: null, current_seq: null,
    anchor_period_id: null, anchor_period_seq: null,
    anchor_basis: 'none', stocktakes: [], adjustments: []
  }
  if (!period) return empty
  const base = {
    ...empty,
    current_period_id: Number(period.id),
    current_seq: Number(period.seq)
  }
  const prev = await get('SELECT id, seq FROM periods WHERE seq = ?', Number(period.seq) - 1)
  if (!prev) return { ...base, kind: 'initial' }
  const prevId = Number(prev.id)
  const prevSeq = Number(prev.seq)

  // 正常开期：期初锚点里存着 N 张已确认 PDD 的 id。老库缺失快照时按上一期间的已确认 PDD 还原。
  const snapshotRows = await all(
    'SELECT stocktake_id FROM period_anchors WHERE period_id = ? ORDER BY loc_id, stocktake_id', period.id)
  let stocktakeIds = [...new Set(snapshotRows.map(r => Number(r.stocktake_id)).filter(Boolean))]
  let anchorBasis = 'period_anchors'
  if (!stocktakeIds.length) {
    const legacyRows = await all(`SELECT id FROM documents
      WHERE doc_type = 'PDD' AND status = 'confirmed' AND period_id = ? ORDER BY loc_id, id`, prevId)
    stocktakeIds = legacyRows.map(r => Number(r.id))
    anchorBasis = stocktakeIds.length ? 'previous_stocktakes' : 'none'
  }
  if (!stocktakeIds.length) {
    return { ...base, kind: 'missing', anchor_period_id: prevId, anchor_period_seq: prevSeq, anchor_basis: anchorBasis }
  }

  const ph = stocktakeIds.map(() => '?').join(',')
  const takeRows = await all(`SELECT d.id, d.doc_no, d.period_id, d.loc_id, d.status, d.confirmed_at,
             l.code AS loc_code, l.name AS loc_name,
             COUNT(dl.id)::int AS line_count, COUNT(dl.counted_qty_i)::int AS counted_lines
        FROM documents d
        JOIN locations l ON l.id = d.loc_id
        LEFT JOIN doc_lines dl ON dl.document_id = d.id
       WHERE d.id IN (${ph}) AND d.doc_type = 'PDD' AND d.status = 'confirmed'
       GROUP BY d.id, l.code, l.name
       ORDER BY d.loc_id, d.id`, ...stocktakeIds)
  if (!takeRows.length) {
    return { ...base, kind: 'missing', anchor_period_id: prevId, anchor_period_seq: prevSeq, anchor_basis: 'none' }
  }
  const stocktakes = takeRows.map(t => ({
    id: Number(t.id), doc_no: t.doc_no, period_id: Number(t.period_id), period_seq: prevSeq,
    loc_id: Number(t.loc_id), loc_code: t.loc_code, loc_name: t.loc_name,
    status: t.status, status_label: STATUS_LABEL[t.status] || t.status,
    confirmed_at: t.confirmed_at, confirmed_at_text: showTime(t.confirmed_at),
    line_count: Number(t.line_count), counted_lines: Number(t.counted_lines)
  }))
  const confirmedIds = stocktakes.map(t => t.id)
  const aph = confirmedIds.map(() => '?').join(',')
  const adjustmentRows = await all(`SELECT d.id, d.doc_no, d.period_id, d.loc_id, d.status,
             d.stocktake_id, d.created_at, d.confirmed_at, d.note, d.auto_generated,
             l.code AS loc_code, l.name AS loc_name, st.doc_no AS stocktake_no
        FROM documents d
        JOIN locations l ON l.id = d.loc_id
        JOIN documents st ON st.id = d.stocktake_id
       WHERE d.doc_type = 'PDTZD' AND d.auto_generated = FALSE AND d.status <> 'voided'
         AND d.period_id = ? AND d.stocktake_id IN (${aph})
       ORDER BY d.id`, period.id, ...confirmedIds)
  const adjustments = []
  for (const a of adjustmentRows) {
    const lineRows = await all(`SELECT dl.sku_id, dl.qty_i, s.code AS sku_code, s.name AS sku_name, s.unit
          FROM doc_lines dl LEFT JOIN skus s ON s.id = dl.sku_id
         WHERE dl.document_id = ? ORDER BY dl.id`, a.id)
    adjustments.push({
      id: Number(a.id), doc_no: a.doc_no, period_id: Number(a.period_id), period_seq: Number(period.seq),
      loc_id: Number(a.loc_id), loc_code: a.loc_code, loc_name: a.loc_name,
      status: a.status, status_label: STATUS_LABEL[a.status] || a.status,
      stocktake_id: Number(a.stocktake_id), stocktake_no: a.stocktake_no,
      created_at: a.created_at, created_at_text: showTime(a.created_at),
      confirmed_at: a.confirmed_at, confirmed_at_text: showTime(a.confirmed_at),
      note: a.note || '',
      lines: lineRows.map(l => ({
        sku_id: Number(l.sku_id), sku_code: l.sku_code || '', sku_name: l.sku_name || `#${l.sku_id}`,
        unit: l.unit || '', qty_i: Number(l.qty_i), qty: fmtQty(l.qty_i)
      }))
    })
  }
  return {
    ...base,
    kind: 'anchored',
    anchor_period_id: prevId,
    anchor_period_seq: prevSeq,
    anchor_basis: anchorBasis,
    stocktakes,
    adjustments
  }
}

// ============================================================
// 全量读取（10 人规模，一次拉全量最简单，也便于导出备份）
// ============================================================
// 【库存口径对照表 —— 改这块代码前必须先看这里】v1.0.31，需求方 2026-12-08
//
// 界面上用的是新口径（4 个名字），数据库里存的是旧字段名。二者对应关系：
//
//   界面名称      │ 数据库字段            │ 含义
//   ─────────────┼──────────────────────┼──────────────────────────────────
//   待入库数量    │ stock_balance.po_i   │ 已录入但未确认的入库单数量（在途）
//   可用库存      │ stock_balance.oh_i   │ 可以使用的净额（出库单录入时已扣）
//   已分配数量    │ stock_balance.so_i   │ 已录入但未确认的出库单数量
//   总库存        │ 无此列，= oh_i+so_i  │ 可用库存 + 已分配数量，**不含待入库**
//
// 流水表 stock_ledger.pool 的取值同理仍是 'PO' / 'OH' / 'SO'：
//   'PO' → 待入库数量   'OH' → 可用库存   'SO' → 已分配数量
//
// 为什么不改字段名（需求方 2026-12-08 拍板）：改列名要动生产库（RENAME COLUMN +
// 把 pool 的 'PO'/'OH'/'SO' 批量改值 + 重建 CHECK 约束），一次失败就是全站 42703，
// 而收益只是"代码好看"。所以**保持旧字段名，只在展示层翻译**。
// 翻译的唯一入口在前端 src/core/format.js（POOL_TERM / POOL_LABEL / stockTerms）。
//
// 换句话说：这份代码里看到 po_i/oh_i/so_i 不要以为是遗留垃圾，它们是有意保留的存储层命名。
// ============================================================

/**
 * 库存监控行（v0.15，口径 2026-12-08 调整）。
 *
 * 告警判据 = 可支配量 = oh_i + po_i（可用库存 + 待入库数量），与旧代码完全一致。
 * 【千万别改成只看 oh_i】：新口径的「可用库存」不含在途货，货还在路上时 oh 可能是 0 甚至负数，
 * 拿它直接判缺货会让所有在途商品天天报警。
 *
 * 注意：旧注释写的是「可用 = 在手 + 待入库」，其中「可用」指的不是今天界面上那个
 * 「可用库存」（= oh_i），而是这里这个把在途也算进去的合计值。为避免歧义，
 * 前端把它显示为「可支配量」。avail_i / avail 这两个字段名保持不变，前端按原名读取。
 */
async function monitorRows () {
  const rows = await all(`SELECT m.*, s.code AS sku_code, s.name AS sku_name, s.spec, s.unit, s.sort_order,
                           l.code AS loc_code, l.name AS loc_name,
                           COALESCE(b.oh_i, 0) AS oh_i, COALESCE(b.po_i, 0) AS po_i, COALESCE(b.so_i, 0) AS so_i
                    FROM stock_monitor m
                    JOIN skus s ON s.id = m.sku_id
                    JOIN locations l ON l.id = m.loc_id
                    LEFT JOIN stock_balance b ON b.sku_id = m.sku_id AND b.loc_id = m.loc_id
                    ORDER BY l.id, s.sort_order, s.id`)
  return rows.map(r => {
    const minI = Number(r.min_qty_i)
    const ohI = Number(r.oh_i), poI = Number(r.po_i), soI = Number(r.so_i)
    const availI = ohI + poI
    return {
      sku_id: Number(r.sku_id), sku_code: r.sku_code, sku_name: r.sku_name, spec: r.spec, unit: r.unit,
      loc_id: Number(r.loc_id), loc_code: r.loc_code, loc_name: r.loc_name,
      min_i: minI, min: fmtQty(minI),
      oh_i: ohI, po_i: poI, so_i: soI, oh: fmtQty(ohI), po: fmtQty(poI), so: fmtQty(soI),
      avail_i: availI, avail: fmtQty(availI),
      gap_i: minI - availI, gap: fmtQty(minI - availI),
      alert: availI <= minI,
      updated_at: r.updated_at
    }
  })
}

// ============================================================
// 商品组合模式（v0.22）：命名的商品集合，合并拣货单 / 库存查询共用。
// 只存 sku_id，不存名称快照；商品改名 / 停用后模式自动跟随主表。
// 不涉及库存余额与流水，观察者可读，增删改管理员专属。
// ============================================================
async function comboView (r) {
  let ids = []
  try { const v = JSON.parse(r.sku_ids); if (Array.isArray(v)) ids = v.map(Number).filter(Boolean) } catch {}
  const skus = []
  for (const id of ids) {
    const s = await get('SELECT id, code, name, spec, unit, active FROM skus WHERE id = ?', id)
    if (s) skus.push({
      id: Number(s.id), code: s.code, name: s.name, spec: s.spec, unit: s.unit,
      active: s.active === undefined || s.active === true || Number(s.active) === 1,
      deleted_at: null
    })
  }
  return {
    id: Number(r.id), name: r.name, sku_ids: ids, skus,
    created_by: Number(r.created_by), created_at: r.created_at, updated_at: r.updated_at
  }
}
async function listCombos () { return Promise.all((await all('SELECT * FROM product_combo ORDER BY name')).map(comboView)) }
async function normalizeComboSkus (v) {
  const ids = [...new Set((Array.isArray(v) ? v : []).map(x => Number(x)).filter(Boolean))]
  for (const id of ids) if (!await get('SELECT id FROM skus WHERE id = ?', id)) throw new ApiError(`商品 #${id} 不存在`)
  return ids
}
async function createCombo (body, user) {
  const name = String(body?.name || '').trim()
  if (!name) throw new ApiError('请填写模式名称')
  if (await get('SELECT id FROM product_combo WHERE name = ?', name)) throw new ApiError(`模式「${name}」已存在`)
  const ids = await normalizeComboSkus(body?.sku_ids)
  const at = nowIso()
  await run('INSERT INTO product_combo (name, sku_ids, created_by, created_at, updated_at) VALUES (?,?,?,?,?)',
    name, JSON.stringify(ids), user.id, at, at)
  await audit(user.username, 'CREATE', 'product_combo', name, { sku_count: ids.length })
  return listCombos()
}
async function updateCombo (id, body, user) {
  const row = await get('SELECT * FROM product_combo WHERE id = ?', id)
  if (!row) throw new ApiError('模式不存在', 404)
  const name = String(body?.name ?? row.name).trim()
  if (!name) throw new ApiError('请填写模式名称')
  if (await get('SELECT id FROM product_combo WHERE name = ? AND id <> ?', name, id)) throw new ApiError(`模式「${name}」已存在`)
  let old = []
  try { const v = JSON.parse(row.sku_ids); if (Array.isArray(v)) old = v } catch {}
  const ids = await normalizeComboSkus(body?.sku_ids !== undefined ? body.sku_ids : old)
  await run('UPDATE product_combo SET name = ?, sku_ids = ?, updated_at = ? WHERE id = ?', name, JSON.stringify(ids), nowIso(), id)
  await audit(user.username, 'UPDATE', 'product_combo', name, { sku_count: ids.length })
  return listCombos()
}
async function deleteCombo (id, user) {
  const row = await get('SELECT name FROM product_combo WHERE id = ?', id)
  if (!row) throw new ApiError('模式不存在', 404)
  await run('DELETE FROM product_combo WHERE id = ?', id)
  await audit(user.username, 'DELETE', 'product_combo', row.name, {})
  return listCombos()
}

async function bootstrap (user) {
  const period = await get("SELECT * FROM periods WHERE status = 'active'")
  const periodId = period ? Number(period.id) : null
  const openingOverview = await periodOpeningOverview(period)
  // v0.29：父子关系一次读完（与 parentIdsOf 一样按 parent_id 升序），84 次查询降为 1 次。
  const parentMap = new Map()
  for (const e of await all('SELECT child_id, parent_id FROM sku_parents ORDER BY parent_id')) {
    const c = Number(e.child_id)
    if (!parentMap.has(c)) parentMap.set(c, [])
    parentMap.get(c).push(Number(e.parent_id))
  }
  const monitor = await monitorRows()
  // v1.0.62：bootstrap 不再无界下发全部历史。未结束工作项全量保留；已结束历史只取最近 N 张，
  // 更早的已确认/作废单据按需走 /api/documents/archive 游标加载（响应显式带完整性元数据）。
  const docLimit = Math.min(5000, Math.max(100, Number(process.env.BOOTSTRAP_DOC_LIMIT || 2000) || 2000))
  const docRows = await all(`SELECT * FROM documents
    WHERE status IN ('draft','suspended') OR id IN (SELECT id FROM documents ORDER BY id DESC LIMIT ?)
    ORDER BY id DESC`, docLimit)
  const docTotal = Number((await get('SELECT COUNT(*) AS n FROM documents'))?.n || 0)
  const bootCtx = await bootstrapIndex(docRows)
  const docs = await Promise.all(docRows.map(d => docView(d, bootCtx)))
  const balance = (await all(`SELECT b.*, s.name AS sku_name, s.spec, s.unit, l.name AS loc_name
                       FROM stock_balance b JOIN skus s ON s.id = b.sku_id JOIN locations l ON l.id = b.loc_id
                       WHERE b.po_i <> 0 OR b.oh_i <> 0 OR b.so_i <> 0
                       ORDER BY l.id, s.id`)).map(b => ({
    // 对外仍用 po/oh/so 这套旧键名（前端很多地方按它读），语义见文件上方「库存口径对照表」：
    //   po → 待入库数量   oh → 可用库存   so → 已分配数量
    // 前端 format.js 的 stockTerms() 会再补出 pendingIn/available/allocated/total 四个新名字。
    sku_id: Number(b.sku_id), loc_id: Number(b.loc_id),
    sku_name: b.sku_name, spec: b.spec, unit: b.unit, loc_name: b.loc_name,
    po_i: Number(b.po_i), oh_i: Number(b.oh_i), so_i: Number(b.so_i),
    po: fmtQty(b.po_i), oh: fmtQty(b.oh_i), so: fmtQty(b.so_i)
  }))
  const suspended = docs.filter(d => d.status === 'suspended')
  // v0.18：小公司允许负库存后，工作台需要持续提示「哪些商品×库位的在手 OH 是负的」。
  // 口径只看 OH（PO/SO 负数属正常冲销，不重复报），明细直接复用 balance 的展示字段。
  const negativeRows = balance.filter(b => b.oh_i < 0)
  return {
    server_time: nowIso(),
    // 恢复代际存于数据库之外的实例目录：每次恢复/回滚轮换，本机拣货进度按此隔离。
    data_epoch: getDataEpoch(),
    user,
    db_recovery_notice: dbRecoveryNotice,
    clock_warning: await checkClock(get, run),
    doc_types: DOC_TYPES,
    documents_total: docTotal,
    documents_limit: docLimit,
    documents_truncated: docTotal > docRows.length,
    documents_terminal_oldest_id: (() => {
      const ids = docRows.filter(d => d.status === 'confirmed' || d.status === 'voided').map(d => Number(d.id))
      return ids.length ? Math.min(...ids) : null
    })(),
    period: period ? { ...period, id: Number(period.id), start_at_text: showTime(period.start_at), end_at_text: showTime(period.end_at), opened_at_text: showTime(period.opened_at) } : null,
    periods: (await all('SELECT * FROM periods ORDER BY seq')).map(p => ({ ...p, id: Number(p.id), start_at_text: showTime(p.start_at), end_at_text: showTime(p.end_at), opened_at_text: showTime(p.opened_at) })),
    // v1.0.10：不再向所有已登录会话下发全量账号名（观察者也能拿到）。
    // 门禁爆破需要猜账号，把账号名白送出去等于帮攻击者省一步；账号列表走
    // 管理员专属的 GET /api/users，前端也不消费 bootstrap.users。
    // 商品按 sort_order 下发。v0.10 起删除=物理删除，库里只有正常 / 不活跃商品，
    // deleted_at 恒为 null（仅兼容旧备份字段）。视图层的过滤保留作防御，恒不触发。
    skus: (await all('SELECT * FROM skus ORDER BY sort_order, id')).map(s => ({
      ...s, id: Number(s.id), sort_order: Number(s.sort_order ?? 0), active: Number(s.active ?? 1),
      category_id: s.category_id == null ? null : Number(s.category_id),
      parent_id: s.parent_id == null ? null : Number(s.parent_id),
      parent_ids: parentMap.get(Number(s.id)) || [],
      deleted_at: null
    })),
    // 商品图片元数据（v1.0.53）：二进制数据只在鉴权图片接口回传，bootstrap 不带 data。
    sku_photos: (await all(`SELECT id, sku_id, mime, size, width, height, original_name, created_by, created_at
                             FROM sku_photos ORDER BY sku_id, id`)).map(p => ({
      ...p, id: Number(p.id), sku_id: Number(p.sku_id), size: Number(p.size),
      width: Number(p.width), height: Number(p.height),
      created_at_text: showTime(p.created_at), created_at: undefined
    })),
    locations: (await all('SELECT * FROM locations ORDER BY id')).map(l => ({ ...l, id: Number(l.id), active: Number(l.active ?? 1) })),
    // 基础资料全量下发（含停用项与软删除项），前端按 active / deleted_at 在
    // 「新建单据下拉框、基础资料列表、Excel 导入对照」里过滤；库存、历史单据、
    // 合并拣货与流水仍能看到全部资料，保证历史导出可复现。
    // 类别按 sort_order（可手工调整）排序 —— 合并拣货单的列顺序以此为准
    categories: (await all('SELECT * FROM categories ORDER BY sort_order, id')).map(c => ({ ...c, id: Number(c.id), sort_order: Number(c.sort_order ?? 0), active: Number(c.active ?? 1) })),
    partners: (await all('SELECT * FROM partners ORDER BY id')).map(p => ({ ...p, id: Number(p.id), active: Number(p.active ?? 1) })),
    // 司机（v1.0.27）：每日报告「出货详情」分组用。全量下发（含不活跃），
    // 前端只在「可选司机」里过滤 active，历史报告里的司机名仍能显示。
    drivers: (await all('SELECT * FROM drivers ORDER BY id')).map(d => ({
      ...d, id: Number(d.id), active: Number(d.active ?? 1),
      plate_no: d.plate_no || '', phone: d.phone || ''
    })),
    balance,
    documents: docs,
    frozen_loc_ids: periodId ? await frozenLocIds(periodId) : [],
    suspended_count: suspended.length,
    suspended_prev_count: periodId ? suspended.filter(d => d.period_id !== periodId).length : suspended.length,
    // 当前激活期间实际锚定的盘点单数。旧写法统计全表：历史期间有锚点、当前期间缺快照时仍会误显示为已锚定。
    anchor_count: openingOverview.stocktakes.length,
    // 期间概览专用：期末盘点单与本期手工调整分列；不依赖 bootstrap 的单据分页窗口。
    period_overview: openingOverview,
    closing_blockers: periodId ? await closeBlockers(periodId) : ['无激活期间'],
    // 只下发当前激活期间的期初；历史期间期初仍完整保存在库中（关期/对账按需查询），不随每次 bootstrap 膨胀。
    opening: (periodId ? await all('SELECT * FROM period_opening WHERE period_id = ? ORDER BY loc_id, sku_id', periodId) : []).map(o => ({
      ...o,
      period_id: Number(o.period_id), sku_id: Number(o.sku_id), loc_id: Number(o.loc_id),
      source_stocktake_id: o.source_stocktake_id == null ? null : Number(o.source_stocktake_id),
      qty_i: Number(o.qty_i), qty: fmtQty(o.qty_i)
    })),
    // 首页「最近流水」：按时间倒序（不按 id —— 补录/恢复备份时 id 与 at 会脱节，
    // 按 id 排会让补录的老单据排到最新一条，看着像新发生的事）
    ledger: (await all('SELECT * FROM stock_ledger ORDER BY at DESC, id DESC LIMIT 120')).map(l => ({
      ...l, delta_i: Number(l.delta_i), delta: fmtQty(l.delta_i), at_text: showTime(l.at),
      doc_no: bootCtx.docNo.get(Number(l.document_id)) || null
    })),
    monitor_rows: monitor,
    monitor_alert_count: monitor.filter(m => m.alert).length,
    combos: await listCombos(),
    negative_rows: negativeRows,
    negative_count: negativeRows.length,
    // 审计含全部用户名、失败登录 IP 等管理信息，只下发给管理员；观察者拿到空数组。
    // 单独给前端一个明确的能力标志，避免把“无权限”渲染成“暂无日志/系统没记录”。
    audit_restricted: user.role !== 'admin',
    audit: user.role === 'admin'
      ? (await all('SELECT * FROM audit_log ORDER BY id DESC LIMIT 120')).map(a => ({ ...a, at_text: showTime(a.at) }))
      : []
  }
}

/** 分页加载 bootstrap 窗口之外的更早已结束单据（确认/作废）；草稿与悬置已全量在 bootstrap 中。 */
async function documentsArchive (url) {
  const before = Number(url.searchParams.get('before_id'))
  const limitRaw = Number(url.searchParams.get('limit') || 200)
  if (!Number.isSafeInteger(before) || before <= 0) throw new ApiError('before_id 不合法', 400)
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 500) throw new ApiError('limit 必须是 1 到 500 的整数', 400)
  const rows = await all(`SELECT * FROM documents
    WHERE status IN ('confirmed','voided') AND id < ? ORDER BY id DESC LIMIT ?`, before, limitRaw + 1)
  const hasMore = rows.length > limitRaw
  const pageRows = rows.slice(0, limitRaw)
  const ctx = await bootstrapIndex(pageRows)
  const documents = await Promise.all(pageRows.map(d => docView(d, ctx)))
  return {
    documents, has_more: hasMore,
    next_before_id: pageRows.length ? Math.min(...pageRows.map(d => Number(d.id))) : before
  }
}

// ============================================================
// 写操作
// ============================================================
/** 对外：一次建单 = 一个事务 */
const STOCKTAKE_ONLY_MSG = '盘点单只能在「盘点工作台」操作，请前往盘点工作台处理'

async function createDocument (body, user) {
  if (String(body?.doc_type || '') === 'PDD') throw new ApiError(STOCKTAKE_ONLY_MSG, 409)
  return withTx(async () => {
    await lockStockWriteGate()
    return createDocumentTx(body, user, await activePeriod())
  })
}

/** 盘点工作台专用建单入口：不接受任意 doc_type，通用单据接口不再承载盘点单。 */
async function createStocktake (body, user) {
  const payload = { doc_type: 'PDD', loc_id: body?.loc_id, note: body?.note, skip_zero: body?.skip_zero }
  return withTx(async () => {
    await lockStockWriteGate()
    return createDocumentTx(payload, user, await activePeriod())
  })
}

/** 入库单必须挂供应商、出库单必须挂客户；服务端强校验，不靠前端禁用按钮 */
async function resolvePartner (docType, body) {
  if (docType !== 'RKD' && docType !== 'CKD') return null
  const need = docType === 'RKD' ? 'supplier' : 'customer'
  const label = need === 'supplier' ? '供应商' : '客户'
  const id = Number(body.partner_id || 0)
  if (!id) throw new ApiError(`${DOC_TYPES[docType].label}必须选择${label}`)
  const p = await get('SELECT * FROM partners WHERE id = ?', id)
  if (!p || p.kind !== need) throw new ApiError(`所选往来单位不是有效的${label}（${DOC_TYPES[docType].label}要求${label}）`)
  return Number(p.id)
}

/** 事务内的建单实现：批量导入时复用，保证整批一个事务、要么全成要么全回滚 */
async function createDocumentTx (body, user, p) {
  const docType = String(body.doc_type || '')
  if (!DOC_TYPES[docType]) throw new ApiError('未知单据类型')
  const at = nowIso()
  {
    // 转换单据级库位恒为 null：库位逐行存在 line_loc_id。界面旧版可能传 Number(null)=0，
    // 0 不是有效库位 id，写进 documents.loc_id 会触发 FOREIGN KEY constraint failed。
    const locId = docType === 'ZHD' ? null : (body.loc_id == null || body.loc_id === '' ? null : Number(body.loc_id))
    // v0.29：调货目标库位严格取自整单字段，不再从明细行猜。
    // 若请求行里夹带 to_loc_id 而整单没给，明确拒绝，避免「界面没选、后端却静默用第一行」。
    const toLocId = (body.to_loc_id != null && body.to_loc_id !== '')
      ? Number(body.to_loc_id) : null
    if (docType === 'DHD' && !toLocId && Array.isArray(body.lines) &&
        body.lines.some(l => l.to_loc_id != null && l.to_loc_id !== '')) {
      throw new ApiError('请在单据顶部选择目标库位；调货单不支持逐行指定库位')
    }
    // 锁序：期间共享锁（外层入口已拿）→ 库位升序 → SKU 升序。
    // 盘点创建与普通过账共用库位锁；建单与改单位/比例共用 SKU 行锁。
    await lockStockLocations([locId, toLocId, ...requestedLocationIds(body)])
    if (docType === 'PDD') {
      // 盘点会为全部在用商品固化快照行，锁住同一批 SKU，避免与主数据改单位并发。
      await all('SELECT id FROM skus ORDER BY id FOR UPDATE')
    } else {
      await lockSkuRowsForWrite(requestedSkuIds(body))
    }
    const partnerId = await resolvePartner(docType, body)
    // 盘点单不接收明细：由服务端按该库位全部商品自动生成并固化账面快照
    let lines = docType === 'PDD' ? [] : await parseLines(body.lines, docType, locId, toLocId)
    // v0.14 转换单每行独立库位（line_loc_id），同样要做冻结检查
    const affectedLocs = [...new Set([
      locId, toLocId,
      ...lines.flatMap(l => [l.loc_id, l.to_loc_id, l.line_loc_id])
    ].filter(Boolean))]
    if (docType !== 'PDD') {
      if (docType === 'PDTZD') await assertPdtzdWritable(locId, p.id, body.stocktake_id, lines)
      else await assertWritable(affectedLocs, p.id) // 盘点单自身就是冻结源，单独判重
    }

    // 盘点单：一个库位一张；该库位本期间单据必须全部已确认或悬置；PO/SO 必须为 0
    if (docType === 'PDD') {
      if (!locId) throw new ApiError('盘点单必须指定一个库位（规则12）')
      const dup = await get(`SELECT doc_no FROM documents WHERE doc_type = 'PDD' AND period_id = ? AND loc_id = ? AND status IN ('draft','confirmed')`, p.id, locId)
      if (dup) throw new ApiError(`库位已存在盘点单 ${dup.doc_no}，不可重复创建`)
      // 转换单（ZHD）据级 loc_id 恒为 null，库位逐行存在 line_loc_id；少了这一项，
      // 带草稿转换单的库位也能建盘点单，盘点期间的转换会动到被盘点库位的账。
      const pending = await all(`SELECT d.doc_no FROM documents d
        WHERE d.period_id = ? AND d.status = 'draft' AND d.doc_type <> 'PDD'
          AND (d.loc_id = ? OR EXISTS (SELECT 1 FROM doc_lines dl WHERE dl.document_id = d.id AND (dl.loc_id = ? OR dl.to_loc_id = ? OR dl.line_loc_id = ?)))`,
      p.id, locId, locId, locId, locId)
      if (pending.length) throw new ApiError(`该库位本期间仍有 ${pending.length} 张未处理单据（${pending.slice(0, 3).map(x => x.doc_no).join('、')}${pending.length > 3 ? '…' : ''}），须逐单确认或悬置后才能盘点`, 409, { docs: pending })
      const pools = await all('SELECT * FROM stock_balance WHERE loc_id = ? AND (po_i <> 0 OR so_i <> 0)', locId)
      if (pools.length) throw new ApiError('该库位仍存在待入库/待出库库存，盘点时不允许存在（规则3）', 409)
      // 盘点范围：默认全部商品（含 0 余额、含停用商品），账面数在创建瞬间固化为快照。
      // skip_zero=true 时跳过该库位在手 OH=0 的商品（用户勾选「不盘点库存为0的商品」），
      // 这类商品仍可在建单后用「添加商品」手工补入（应对账上 0、实物存在的场景）。
      // 注意：停用商品若有库存仍必须盘点，漏盘会让期初对不上账——所以不能按 active 过滤。
      const skipZero = body.skip_zero === true || body.skip_zero === 'true' || Number(body.skip_zero) === 1
      const allSkus = skipZero
        ? await all(`SELECT s.id FROM skus s
                     LEFT JOIN stock_balance b ON b.sku_id = s.id AND b.loc_id = ?
                     WHERE COALESCE(b.oh_i, 0) <> 0
                     ORDER BY s.sort_order, s.id`, locId)
        : await all('SELECT id FROM skus ORDER BY sort_order, id')
      lines.length = 0
      for (const s of allSkus) lines.push({ sku_id: Number(s.id), loc_id: locId, to_loc_id: null, qty_i: 0, counted_qty_i: null })
    }

    if (docType === 'DHD') assertTransferBalanced(lines)
    if (docType === 'ZHD') await assertConvertWithFreshFamily(lines)

    // 盘点调整单：必须绑定一张已确认盘点单，不可单独存在（绑定与冻结豁免已在受影响库位检查前完成）
    if (docType === 'PDTZD' && !body.stocktake_id) {
      throw new ApiError('盘点调整单必须绑定一张已确认的盘点单（规则5），不可单独存在')
    }

    let linkDocId = null
    if (body.link_doc_id) {
      const target = await get('SELECT id FROM documents WHERE id = ?', Number(body.link_doc_id))
      if (!target) throw new ApiError('被链接的单据不存在')
      linkDocId = Number(target.id)
    }

    const docNo = await nextDocNo(docType, at)
    const docId = Number((await run(`INSERT INTO documents
      (doc_no, doc_type, period_id, loc_id, to_loc_id, partner_id, status, created_at, created_by, frozen_at,
       stocktake_id, effective_period_id, link_doc_id, note)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      docNo, docType, p.id, locId, docType === 'DHD' && toLocId ? Number(toLocId) : null,
      partnerId, 'draft', at, user.id,
      docType === 'PDD' ? at : null,
      docType === 'PDTZD' ? Number(body.stocktake_id) : null,
      docType === 'PDTZD' ? p.id : null,
      linkDocId, String(body.note || ''))).lastInsertRowid)

    await insertLines(docId, lines, docType, docType === 'PDD')
    const freshLines = await linesOf(docId)
    if (docType !== 'PDD') {
      for (const l of freshLines) {
        const lineId = l.id
        await applyLedger({ documentId: docId, lineId, deltas: createDeltas(docType, l), reason: 'doc_create', at, actor: user.username })
      }
    }
    await audit(user.username, 'DOC_CREATE', 'document', docId, { doc_no: docNo, doc_type: docType, lines: freshLines.length })
    return { ok: true, doc_no: docNo, id: docId, message: `${DOC_TYPES[docType].label} ${docNo} 已录入` }
  }
}

/**
 * 批量导入：一个事务内逐张建普通单据；任一行不合法则整批回滚（不留半截数据）。
 * 盘点单 PDD 一律走盘点工作台专用接口；本入口发现 PDD 在任何写入前整批 409。
 */
async function importDocuments (body, user) {
  const groups = body.groups
  if (!Array.isArray(groups) || !groups.length) throw new ApiError('导入内容为空，没有可创建的单据')
  if (groups.length > 200) throw new ApiError('单次最多导入 200 张单据，请分批')
  return withTx(async () => {
    await lockStockWriteGate()
    const p = await activePeriod()
    // 盘点单只能在盘点工作台创建；这里保留整批守卫，禁止任何 PDD/混合批次进入写入循环。
    if (groups.some(g => g.doc_type === 'PDD')) throw new ApiError(STOCKTAKE_ONLY_MSG, 409)
    // 整批先按统一顺序拿全部库位与 SKU 锁，避免批次内分组顺序不同与另一批并发时形成锁环。
    await lockStockLocations(groups.flatMap(g => requestedLocationIds(g)))
    await lockSkuRowsForWrite(groups.flatMap(g => (Array.isArray(g.lines) ? g.lines : []).map(l => l?.sku_id)))
    const created = []
    for (const g of groups) {
      if (!DOC_TYPES[g.doc_type]) throw new ApiError(`导入组 ${g.key}：未知单据类型 ${g.doc_type}`)
      if (!Array.isArray(g.lines) || !g.lines.length) throw new ApiError(`导入组 ${g.key}：没有明细行`)

      const payload = {
        doc_type: g.doc_type,
        loc_id: g.doc_type === 'ZHD' ? null : Number(g.loc_id),
        partner_id: g.partner_id || null,
        to_loc_id: g.to_loc_id || null,
        note: g.note || '由 Excel 批量导入',
        link_doc_id: g.link_doc_id || null,
        stocktake_id: g.stocktake_id || null,
        lines: g.lines.map(l => ({
          sku_id: Number(l.sku_id), qty: l.qty,
          ...(g.doc_type === 'DHD' ? { to_loc_id: l.to_loc_id ? Number(l.to_loc_id) : null } : {}),
          ...(g.doc_type === 'ZHD' ? { line_loc_id: l.line_loc_id ? Number(l.line_loc_id) : null, side: l.side } : {})
        }))
      }
      const made = await createDocumentTx(payload, user, p)
      created.push(made.doc_no)
    }
    await audit(user.username, 'DOC_IMPORT', 'document', '', { groups: groups.length, created: created.length })
    return {
      ok: true, created,
      message: `导入完成：新建 ${created.length} 张草稿单据（单事务，任一行失败即整批回滚）`
    }
  })
}

async function updateDraft (id, body, user, { stocktake = false } = {}) {
  // 读单据头必须在事务内加锁：以前先在事务外读一次状态、再进事务改，两个编辑请求
  //（或编辑与确认同时发生）都能通过外面的 draft 判断，冲回/重施加流水会跑两遍。
  const at = nowIso()
  const expectedVersion = expectedVersionOf(body)
  return withTx(async () => {
    await lockStockWriteGate()
    const d = await lockDocument(id)
    assertDocumentVersion(d, expectedVersion)
    if (d.status !== 'draft') throw new ApiError('只有「已录入未确认」的单据可以修改；已确认单据须另开单据冲销（规则23）', 409)
    await assertActivePeriodWritable(d.period_id)
    if (d.doc_type === 'PDD' && !stocktake) throw new ApiError(STOCKTAKE_ONLY_MSG, 409)
    // 锁序：期间共享锁 → 单据行 → 受影响库位升序（旧明细+新请求），锁内再做冻结/类型/库位校验。
    const existingLines = await linesOf(d.id)
    await lockStockLocations([...documentLocationIds(d, existingLines), ...requestedLocationIds(body)])
    // 编辑可能把从未用过的商品加进明细，同样按 SKU id 升序锁行，堵住与 updateSku 改单位/比例的并发窗口。
    if (d.doc_type !== 'PDD') await lockSkuRowsForWrite(requestedSkuIds(body))
    if (d.doc_type === 'PDD') {
      // 盘点单：只允许填实盘数 + 补加商品，已存在行的账面快照永不改动。
      // 补加的商品用 insertLines 写入并固化「当前」账面快照（冻结期间余额不变，与建单时点一致）。
      let pddChanged = false
      if (Array.isArray(body.add_skus) && body.add_skus.length) {
        const seen = new Set((await all('SELECT sku_id FROM doc_lines WHERE document_id = ?', d.id)).map(x => Number(x.sku_id)))
        const adding = []
        for (const raw of body.add_skus) {
          const sid = Number(raw)
          if (!Number.isInteger(sid) || sid <= 0) throw new ApiError('添加的商品编号不合法')
          if (seen.has(sid)) throw new ApiError('该商品已在本盘点单上，不能重复添加')
          const sku = await get('SELECT id FROM skus WHERE id = ?', sid)
          if (!sku) throw new ApiError('商品不存在或已删除')
          seen.add(sid)
          adding.push({ sku_id: sid, loc_id: Number(d.loc_id), to_loc_id: null, qty_i: 0, counted_qty_i: null })
        }
        await lockSkuRowsForWrite(adding.map(l => l.sku_id))
        await insertLines(d.id, adding, 'PDD', true)
        pddChanged = true
      }
      const counted = body.counted || {}
      for (const [lineId, val] of Object.entries(counted)) {
        const line = await get('SELECT * FROM doc_lines WHERE id = ? AND document_id = ?', Number(lineId), d.id)
        if (!line) {
          throw new ApiError(`盘点明细行 ${lineId} 不存在或不属于当前盘点单，整批保存已拒绝`, 400, { code: 'INVALID_STOCKTAKE_LINE', invalid_line_ids: [Number(lineId)] })
        }
        const q = val === '' || val == null ? null : parseQty(val)
        if (q != null && q < 0) throw new ApiError('实盘数量不能为负数')
        const oldQ = line.counted_qty_i == null ? null : Number(line.counted_qty_i)
        if (oldQ !== q) {
          await run('UPDATE doc_lines SET counted_qty_i = ? WHERE id = ?', q, line.id)
          pddChanged = true
        }
      }
      // 只有调用方明确带了 note 才更新：saveCounted / addSku 只发 counted / add_skus，
      // 不带 note。若按旧写法 String(undefined||'') 会得到 ''，把原有备注悄悄清空。
      // v1.0.13：盘点单也允许「编辑时补链接单据」，与 note 同样按「带了才更新」处理。
      if (body.note !== undefined && String(body.note) !== (d.note ?? '')) {
        await run('UPDATE documents SET note = ? WHERE id = ?', String(body.note), d.id)
        pddChanged = true
      }
      if (body.link_doc_id !== undefined && Number(body.link_doc_id || 0) !== Number(d.link_doc_id || 0)) {
        const linkId = body.link_doc_id ? Number(body.link_doc_id) : null
        if (linkId != null) {
          const target = await get('SELECT id FROM documents WHERE id = ?', linkId)
          if (!target) throw new ApiError('链接的单据不存在', 400)
          if (Number(target.id) === Number(d.id)) throw new ApiError('单据不能链接自己', 400)
        }
        await run('UPDATE documents SET link_doc_id = ? WHERE id = ?', linkId, d.id)
        pddChanged = true
      }
      // 实盘、补商品、备注、链接均在同一事务末尾统一 +1；空保存不涨版本。
      if (pddChanged) await run('UPDATE documents SET version = version + 1 WHERE id = ?', d.id)
    } else {
      // 草稿编辑沿用原单头的类型和库位：前端编辑态已锁定，服务端仍显式拒绝被改写或伪造的请求，
      // 否则请求里的新库位会被静默忽略、却返回成功，负库存预检和实际过账还会按不同库位计算。
      if (body.doc_type !== undefined && String(body.doc_type) !== d.doc_type)
        throw new ApiError('编辑草稿时不可修改单据类型；如需更换类型，请删除草稿后重新开单', 409)
      if (body.loc_id !== undefined && Number(body.loc_id) !== Number(d.loc_id))
        throw new ApiError('编辑草稿时不可修改库位；如需更换库位，请删除草稿后重新开单', 409)
      const toLocId = body.to_loc_id !== undefined ? body.to_loc_id : d.to_loc_id
      const lines = await parseLines(body.lines, d.doc_type, d.loc_id, toLocId)
      // 草稿编辑会立刻冲回并重施加流水，所以冻结校验必须在这里做，不能只留给确认：
      // 否则把草稿调货单的目标库位改成已盘点库位，盘点确认时的「账面 = 实盘」自检就会回滚，
      // 那张盘点单永远确认不了，关期被 closeBlockers 卡死。口径与建单（affectedLocs）一致。
      const affected = [...new Set([
        d.loc_id, toLocId,
        ...lines.flatMap(l => [l.loc_id, l.to_loc_id, l.line_loc_id])
      ].filter(Boolean))]
      if (d.doc_type === 'PDTZD') await assertPdtzdWritable(d.loc_id, d.period_id, d.stocktake_id, lines)
      else await assertWritable(affected, d.period_id)
      if (d.doc_type === 'DHD') assertTransferBalanced(lines)
      if (d.doc_type === 'ZHD') await assertConvertWithFreshFamily(lines)
      // 草稿可改往来单位：传入就重新校验类型；不传则保留原值（兼容历史单据）
      const partnerId = body.partner_id !== undefined
        ? await resolvePartner(d.doc_type, body) : (d.partner_id == null ? null : Number(d.partner_id))
      await reverseNetEntries({ documentId: d.id, reason: 'draft_edit_reverse', at, actor: user.username })
      await run('DELETE FROM doc_lines WHERE document_id = ?', d.id)
      await insertLines(d.id, lines, d.doc_type)
      for (const l of await linesOf(d.id)) {
        await applyLedger({ documentId: d.id, lineId: l.id, deltas: createDeltas(d.doc_type, l), reason: 'draft_edit_apply', at, actor: user.username })
      }
      // v1.0.13：草稿编辑必须能改「链接单据」。以前这里漏了 link_doc_id，
      // 建单时填的链接能存、编辑时补的链接却悄悄丢失，且详情里的链接单号对不上。
      const linkId = body.link_doc_id !== undefined
        ? (body.link_doc_id ? Number(body.link_doc_id) : null)
        : (d.link_doc_id == null ? null : Number(d.link_doc_id))
      if (linkId != null) {
        const target = await get('SELECT id FROM documents WHERE id = ?', linkId)
        if (!target) throw new ApiError('链接的单据不存在', 400)
        if (Number(target.id) === Number(d.id)) throw new ApiError('单据不能链接自己', 400)
      }
      // 与盘点分支同口径：没带 note 的调用（改明细/改往来单位）不能把原备注清空
      const note = body.note !== undefined ? String(body.note) : (d.note ?? '')
      await run('UPDATE documents SET note = ?, partner_id = ?, to_loc_id = ?, link_doc_id = ?, version = version + 1 WHERE id = ?',
        note, partnerId, d.doc_type === 'DHD' && toLocId ? Number(toLocId) : null, linkId, d.id)
    }
    await audit(user.username, 'DOC_EDIT', 'document', d.id, { doc_no: d.doc_no })
    return { ok: true, message: `${d.doc_no} 已修改（原库存影响已反向冲回后重新施加）` }
  })
}

async function updateStocktake (id, body, user) {
  return updateDraft(id, body, user, { stocktake: true })
}

async function confirmDocument (id, user, { stocktake = false, expectedVersion = null } = {}) {
  return withTx(async () => {
    await lockStockWriteGate()
    const d = await lockDocument(id)
    assertDocumentVersion(d, expectedVersion)
    if (d.status !== 'draft') throw new ApiError(`单据状态为「${STATUS_LABEL[d.status]}」，不可确认`, 409)
    await assertActivePeriodWritable(d.period_id)
    if (d.doc_type === 'PDD' && !stocktake) throw new ApiError(STOCKTAKE_ONLY_MSG, 409)
    const at = nowIso()
    const lines = await linesOf(d.id)
    // 确认/盘点确认都会过账或调整 OH，先按库位升序拿锁，再判断冻结与做账实自检。
    await lockStockLocations(documentLocationIds(d, lines))

    if (d.doc_type !== 'PDD') {
      if (d.doc_type === 'PDTZD') await assertPdtzdWritable(d.loc_id, d.period_id, d.stocktake_id, lines)
      else {
        // 转换单（ZHD）据级 loc_id 恒为 null，库位逐行存在 line_loc_id；不带上它，
        // 冻结库位上的草稿转换单就能确认，盘点快照之后还在动账，盘点确认时这笔就被实盘数覆盖。
        await assertWritable([d.loc_id, d.to_loc_id, ...lines.map(l => l.to_loc_id), ...lines.map(l => l.line_loc_id)].filter(Boolean), d.period_id)
      }
    }

    if (d.doc_type === 'PDD') {
      const missing = lines.filter(l => l.counted_qty_i == null)
      if (missing.length) throw new ApiError(`还有 ${missing.length} 个商品未录入实际盘点数`)
      // 自动生成盘点调整单：差额 = 实盘 − 账面快照，作为一笔可追溯流水（规则5/13）
      const diffs = lines
        .map(l => ({ sku_id: l.sku_id, loc_id: l.loc_id, qty_i: l.counted_qty_i - l.book_qty_i }))
        .filter(x => x.qty_i !== 0)
      let adjNo = null
      if (diffs.length) {
        adjNo = await nextDocNo('PDTZD', at)
        const adjId = Number((await run(`INSERT INTO documents
          (doc_no, doc_type, period_id, loc_id, status, created_at, created_by, confirmed_at, confirmed_by,
           stocktake_id, effective_period_id, auto_generated, note)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,true,?)`,
          adjNo, 'PDTZD', d.period_id, d.loc_id, 'confirmed', at, user.id, at, user.id,
          d.id, d.period_id, `由盘点单 ${d.doc_no} 自动生成的差额凭证`)).lastInsertRowid)
        for (const line of diffs) {
          const lineId = Number((await run('INSERT INTO doc_lines (document_id, sku_id, loc_id, qty_i) VALUES (?,?,?,?)',
            adjId, line.sku_id, line.loc_id, line.qty_i)).lastInsertRowid)
          await applyLedger({ documentId: adjId, lineId, deltas: [{ sku: line.sku_id, loc: line.loc_id, pool: 'OH', delta: line.qty_i }], reason: 'doc_create', at, actor: user.username })
        }
      }
      // 一致性自检无条件执行：即使实盘等于快照（diffs=0），也要确认当前 OH 未被并发/旁路篡改。
      for (const l of lines) {
        const b = await get('SELECT oh_i FROM stock_balance WHERE sku_id = ? AND loc_id = ?', l.sku_id, l.loc_id)
        if (Number(b?.oh_i || 0) !== l.counted_qty_i) throw new ApiError('盘点差额调整后账面与实盘不一致，已回滚')
      }
      await run('UPDATE documents SET status = ?, confirmed_at = ?, confirmed_by = ? WHERE id = ?', 'confirmed', at, user.id, d.id)
      await audit(user.username, 'STOCKTAKE_CONFIRM', 'document', d.id, { doc_no: d.doc_no, adjustment: adjNo, diffs: diffs.length })
      return { ok: true, message: `${d.doc_no} 已确认${adjNo ? `，自动生成调整单 ${adjNo}` : '，账实相符无差额'}。盘点单一经确认不可反确认` }
    }

    for (const l of lines) {
      await applyLedger({ documentId: d.id, lineId: l.id, deltas: confirmDeltas(d.doc_type, l), reason: 'doc_confirm', at, actor: user.username })
    }
    await run('UPDATE documents SET status = ?, confirmed_at = ?, confirmed_by = ? WHERE id = ?', 'confirmed', at, user.id, d.id)
    await audit(user.username, 'DOC_CONFIRM', 'document', d.id, { doc_no: d.doc_no })
    return { ok: true, message: `${d.doc_no} 已确认` }
  })
}

async function confirmStocktake (id, user, expectedVersion = null) {
  return confirmDocument(id, user, { stocktake: true, expectedVersion })
}

async function suspendDocument (id, user, { expectedVersion = null } = {}) {
  return withTx(async () => {
    await lockStockWriteGate()
    const d = await lockDocument(id)
    assertDocumentVersion(d, expectedVersion)
    if (d.status !== 'draft') throw new ApiError('仅「已录入未确认」的单据可以悬置', 409)
    if (!DOC_TYPES[d.doc_type].suspendable) throw new ApiError(`${DOC_TYPES[d.doc_type].label} 不可悬置（仅入库/出库/调货单可悬置）`, 409)
    await assertActivePeriodWritable(d.period_id)
    // 悬置会冲回录入时造成的库存影响。冻结库位上做这件事，盘点快照就与账面脱节：
    // 快照已固化，之后账面被改，盘点确认时的自检却只比对快照 → 报「账实相符」而实际不符。
    // 正常流程不受影响：建单闸要求先清干净草稿才能盘点，悬置发生在冻结之前。
    const lines = await linesOf(d.id)
    await lockStockLocations(documentLocationIds(d, lines))
    await assertWritable(
      [d.loc_id, d.to_loc_id,
        ...lines.map(l => l.loc_id), ...lines.map(l => l.to_loc_id), ...lines.map(l => l.line_loc_id)
      ].filter(Boolean),
      d.period_id)
    const at = nowIso()
    // 悬置 = 系统内视作该单不存在：自动把录入时造成的库存影响全部反向冲回（不删原流水）
    await reverseNetEntries({ documentId: d.id, reason: 'suspend_reverse', at, actor: user.username })
    await run('UPDATE documents SET status = ? WHERE id = ?', 'suspended', d.id)
    await audit(user.username, 'DOC_SUSPEND', 'document', d.id, { doc_no: d.doc_no, note: '悬置：实物在现场计入实盘，系统内视作不存在' })
    return { ok: true, message: `${d.doc_no} 已悬置（库存影响已冲回）。悬置不可取消，只能转期` }
  })
}

async function transferDocument (id, user, { expectedVersion = null } = {}) {
  return withTx(async () => {
    await lockStockWriteGate()
    const d = await lockDocument(id)
    assertDocumentVersion(d, expectedVersion)
    if (d.status !== 'suspended') throw new ApiError('仅悬置单据可以转期', 409)
    const p = await activePeriod()
    if (Number(d.period_id) === Number(p.id)) throw new ApiError('当前期间尚未开启下一期间，无法转期')
    const at = nowIso()
    // 转期会把录入影响重新施加到新期间，所以必须先过冻结检查：
    // 本期若已对该库位生成盘点单（快照已固化），这笔转入会动到已被盘过的账，
    // 之后要么被盘点确认的差额覆盖，要么把关期卡死。
    const lines = await linesOf(d.id)
    await lockStockLocations(documentLocationIds(d, lines))
    await assertWritable(
      [d.loc_id, d.to_loc_id,
        ...lines.map(l => l.loc_id), ...lines.map(l => l.to_loc_id), ...lines.map(l => l.line_loc_id)
      ].filter(Boolean),
      p.id)
    // 转期后重新施加录入影响；单号不变，只改 period_id
    await run('UPDATE documents SET period_id = ?, status = ? WHERE id = ?', p.id, 'draft', d.id)
    for (const l of lines) {
      await applyLedger({ documentId: d.id, lineId: l.id, deltas: createDeltas(d.doc_type, l), reason: 'transfer_reapply', at, actor: user.username })
    }
    await audit(user.username, 'DOC_TRANSFER', 'document', d.id, { doc_no: d.doc_no, to_period: p.seq })
    return { ok: true, message: `${d.doc_no} 已转入第 ${p.seq} 期，重新施加库存影响，单号不变` }
  })
}

async function removeDraft (id, user, { stocktake = false, expectedVersion = null } = {}) {
  return withTx(async () => {
    await lockStockWriteGate()
    const d = await lockDocument(id)
    assertDocumentVersion(d, expectedVersion)
    if (d.status !== 'draft') throw new ApiError('已确认单据禁止删除；如需更正请另开一张单据并链接原单（规则23）', 409)
    await assertActivePeriodWritable(d.period_id)
    if (d.doc_type === 'PDD' && !stocktake) throw new ApiError(STOCKTAKE_ONLY_MSG, 409)
    const at = nowIso()
    // 盘点草稿删除=解冻、普通草稿删除=冲回流水，都必须先锁库位再判断/写入。
    const existingLines = await linesOf(d.id)
    await lockStockLocations(documentLocationIds(d, existingLines))
    if (d.doc_type === 'PDD') {
      // 未确认盘点单可删除：没有产生过库存流水，删除即解冻该库位
      await run('DELETE FROM doc_lines WHERE document_id = ?', d.id)
      await run('DELETE FROM documents WHERE id = ?', d.id)
      await audit(user.username, 'STOCKTAKE_DELETE', 'document', d.id, { doc_no: d.doc_no, note: 'draft 盘点单删除，库位解冻' })
      return { ok: true, message: `盘点单 ${d.doc_no} 已删除，该库位解冻` }
    }
    // 界面叫「删除」，库内实为作废留痕：反向流水 + voided，不做物理删除
    // 同悬置：作废也冲回库存影响，冻结库位上必须拒绝。
    // 这道闸必须放在上面 PDD 分支之后：放到函数开头的话，删未确认盘点单（= 解冻库位）
    // 会被它自己那条 PDD 记录当成冻结源而 409，盘点单就永远删不掉了。
    const lines = existingLines
    if (d.doc_type === 'PDTZD') {
      // 与新建/编辑/确认同一豁免：绑定本盘点单的手工调整草稿可以撤回并冲回。
      await assertPdtzdWritable(d.loc_id, d.period_id, d.stocktake_id, lines)
    } else {
      await assertWritable(
        [d.loc_id, d.to_loc_id,
          ...lines.map(l => l.loc_id), ...lines.map(l => l.to_loc_id), ...lines.map(l => l.line_loc_id)
        ].filter(Boolean),
        d.period_id)
    }
    await reverseNetEntries({ documentId: d.id, reason: 'void_reverse', at, actor: user.username })
    await run('UPDATE documents SET status = ? WHERE id = ?', 'voided', d.id)
    await audit(user.username, 'DOC_VOID', 'document', d.id, { doc_no: d.doc_no })
    return { ok: true, message: `${d.doc_no} 已作废（保留痕迹，库存影响已冲回）` }
  })
}

async function removeStocktake (id, user, expectedVersion = null) {
  return removeDraft(id, user, { stocktake: true, expectedVersion })
}

/**
 * 校验并解析商品的父级列表（v0.25：废除单父/两层限制）。
 * 现实中的礼盒由多个商品组成（1A+1B→1C），所以：
 *   - 一个子商品可同时有多个父；
 *   - 父本身也可以有自己的父（任意层）；
 *   - 仍禁止「自己是自己的父」与重复父，防止自环/脏数据。
 * 入参兼容：parent_ids 数组、parent_id 单值、空值（=不绑父）。
 */
async function resolveParentIds (raw, selfId = null) {
  const list = Array.isArray(raw) ? raw : (raw == null || raw === '' ? [] : [raw])
  const out = []
  for (const v of list) {
    const pid = Number(v)
    if (!pid) continue
    if (selfId != null && pid === Number(selfId)) throw new ApiError('商品不能把自己的父级设为自己')
    if (out.includes(pid)) continue
    const p = await get('SELECT id FROM skus WHERE id = ?', pid)
    if (!p) throw new ApiError('所选父级商品不存在')
    out.push(pid)
  }
  // 防环：若这些父级已经（直接或间接）是当前商品的后代，形成圈会让同族判定失控
  if (selfId != null && out.length) {
    const adj = new Map()
    for (const e of await all('SELECT child_id, parent_id FROM sku_parents')) {
      const a = Number(e.child_id), b = Number(e.parent_id)
      if (!adj.has(b)) adj.set(b, [])
      adj.get(b).push(a)
    }
    const seen = new Set(), stack = [Number(selfId)]
    while (stack.length) {
      const cur = stack.pop()
      for (const child of adj.get(cur) || []) {
        if (!seen.has(child)) { seen.add(child); stack.push(child) }
      }
    }
    if (out.some(pid => seen.has(pid))) throw new ApiError('父级不能选自己的后代：会形成循环父子关系')
  }
  return out
}

async function createMaster (kind, body, user) {
  const at = nowIso()
  const result = await withTx(async () => {
    const code = String(body.code || '').trim()
    const name = String(body.name || '').trim()
    // 司机没有「编码」概念：只有姓名、车牌号、电话三项，所以不参与 code 必填校验。
    if (kind !== 'drivers' && !code) throw new ApiError('编码与名称不能为空')
    if (!name) throw new ApiError(kind === 'drivers' ? '司机姓名不能为空' : '编码与名称不能为空')

    if (kind === 'categories') {
      if (await get('SELECT id FROM categories WHERE code = ? OR name = ?', code, name)) throw new ApiError('类别编码或名称已存在')
      const next = Number((await get('SELECT COALESCE(MAX(sort_order), 0) AS m FROM categories'))?.m || 0) + 1
      const id = (await run('INSERT INTO categories (code, name, sort_order, active, created_at) VALUES (?,?,?,true,?)', code, name, next, at)).lastInsertRowid
      await audit(user.username, 'CATEGORY_CREATE', 'category', id, { code, name, sort_order: next })
      return { ok: true, message: `类别「${name}」已创建，默认排在末尾；可在基础资料里调整顺序` }
    }

    if (kind === 'partners') {
      const pk = String(body.kind || '')
      if (!['supplier', 'customer'].includes(pk)) throw new ApiError('往来单位类型必须是供应商或客户')
      if (await get('SELECT id FROM partners WHERE code = ?', code)) throw new ApiError('往来单位编码已存在')
      if (await get('SELECT id FROM partners WHERE name = ? AND kind = ?', name, pk)) throw new ApiError('该名称已存在于同类型往来单位中')
      const id = (await run('INSERT INTO partners (code, name, kind, active, created_at) VALUES (?,?,?,true,?)', code, name, pk, at)).lastInsertRowid
      await audit(user.username, 'PARTNER_CREATE', 'partner', id, { code, name, kind: pk })
      return { ok: true, message: `${pk === 'supplier' ? '供应商' : '客户'}「${name}」已创建` }
    }

    if (kind === 'drivers') {
      const plateNo = String(body.plate_no || '').trim().toUpperCase()
      const phone = String(body.phone || '').trim()
      // 名称唯一（跑同一条线的两个「老王」必须能区分，重名会让报告分组歧义）；
      // 车牌号留空不算冲突，填了就必须唯一，否则同一辆车会挂两个司机。
      if (await get('SELECT id FROM drivers WHERE name = ?', name)) throw new ApiError('司机姓名已存在')
      if (plateNo && await get('SELECT id FROM drivers WHERE plate_no = ?', plateNo)) throw new ApiError('该车牌号已被其他司机使用')
      const id = (await run('INSERT INTO drivers (name, plate_no, phone, active, created_at) VALUES (?,?,?,true,?)', name, plateNo, phone, at)).lastInsertRowid
      await audit(user.username, 'DRIVER_CREATE', 'driver', id, { name, plate_no: plateNo, phone })
      return { ok: true, message: `司机「${name}」已创建` }
    }

    if (kind === 'skus') {
      const spec = String(body.spec || '').trim()
      const unit = String(body.unit || '').trim()
      if (!unit) throw new ApiError('最小销售单元不能为空')
      if (await get('SELECT id FROM skus WHERE code = ?', code)) throw new ApiError('商品编码已存在')
      if (await get('SELECT id FROM skus WHERE name = ? AND spec = ?', name, spec)) throw new ApiError('同名同规格商品已存在，请调整名称或规格后重试')

      // 双单位：作业单元与换算比例必须同时给；比例是「1 作业单元 = N 最小销售单元」的整数倍
      const workUnit = String(body.work_unit || '').trim()
      const ratioRaw = String(body.pack_ratio ?? '').trim()
      if (!!workUnit !== !!ratioRaw) throw new ApiError('作业单元与换算比例必须同时填写，或同时留空')
      let ratio = 1
      if (workUnit) {
        ratio = Number(ratioRaw)
        if (!Number.isInteger(ratio) || ratio < 1 || ratio > 1000000) {
          throw new ApiError('换算比例必须是 1~1000000 的整数（1 作业单元 = N 最小销售单元）')
        }
      }

      let categoryId = null
      if (body.category_id != null && body.category_id !== '') {
        const c = await get('SELECT id FROM categories WHERE id = ?', Number(body.category_id))
        if (!c) throw new ApiError('所选类别不存在')
        categoryId = Number(c.id)
      }
      const parentIds = await resolveParentIds(body.parent_ids ?? body.parent_id)
      // 新商品默认排在末尾；用户可在基础资料里上移/下移调整类别内顺序
      const next = Number((await get('SELECT COALESCE(MAX(sort_order), 0) AS m FROM skus'))?.m || 0) + 1
      const id = (await run(`INSERT INTO skus (code, name, spec, unit, work_unit, pack_ratio, category_id, parent_id, sort_order, active, created_at)
                      VALUES (?,?,?,?,?,?,?,?,?,true,?)`,
        code, name, spec, unit, workUnit, ratio, categoryId, parentIds[0] ?? null, next, at)).lastInsertRowid
      await setParentIds(id, parentIds)
      await audit(user.username, 'SKU_CREATE', 'sku', id, { code, name, spec, unit, work_unit: workUnit, pack_ratio: ratio, category_id: categoryId, parent_ids: parentIds, parent_id: parentIds[0] ?? null, sort_order: next })
      const baseMsg = workUnit
        ? `商品「${name} ${spec}」已创建，1 ${workUnit} = ${ratio} ${unit}（账面按 ${unit} 记）`
        : `商品「${name} ${spec}」已创建，${unit} 为最小销售单元`
      const parentRows = await Promise.all(parentIds.map(pid => get('SELECT name FROM skus WHERE id = ?', pid)))
      const parentNames = parentRows.map((r, i) => r?.name || parentIds[i]).join('、')
      return {
        ok: true,
        id: Number(id),
        message: baseMsg + (parentNames ? `，父级为「${parentNames}」` : '') + '；默认排在末尾，可调整顺序'
      }
    }

    // v0.12：名称也查重，与批量导入同口径（编码 / 名称均不可占用）
    if (await get('SELECT id FROM locations WHERE code = ?', code)) throw new ApiError('库位编码已存在')
    if (await get('SELECT id FROM locations WHERE name = ?', name)) throw new ApiError('库位名称已存在')
    await run('INSERT INTO locations (code, name, active, created_at) VALUES (?,?,true,?)', code, name, at)
    await audit(user.username, 'LOC_CREATE', 'location', code, { name })
    return { ok: true, message: `库位「${name}」已创建（本期关期前须补一张已确认盘点单）` }
  })
  // 父子边只在事务真正提交后才失效缓存；回滚或提交前的并发读不会把旧图写回缓存并长期保留。
  if (kind === 'skus') invalidateFamilyCache()
  return result
}

/**
 * 基础资料批量导入（v0.12）：管理员专属（路由层 requireAdmin）。
 *
 * 核心规则（与手写新增完全同口径，避免「网页能加、Excel 加不进」）：
 *   「编码」和「名称」都不能与系统现有资料冲突，且同一批内也不能互相冲突。
 *   名称的判定维度按各类现有唯一约束：
 *     categories / locations → name
 *     skus                   → (name, spec)   同名不同规格允许
 *     suppliers / customers  → (name, kind)   同名可分别属于供应商与客户
 *   注意：编码占用但名称没占用 → 拒绝；编码没占用但名称占用 → 同样拒绝。
 *
 * 全部行先校验、收集所有问题，再在一个事务内写入；任一行不合法则整批不写。
 */
async function importMasters (kind, rows, user) {
  const KINDS = {
    categories: { label: '类别', table: 'categories', action: 'CATEGORY_IMPORT' },
    skus: { label: '商品', table: 'skus', action: 'SKU_IMPORT' },
    suppliers: { label: '供应商', table: 'partners', pk: 'supplier', action: 'PARTNER_IMPORT' },
    customers: { label: '客户', table: 'partners', pk: 'customer', action: 'PARTNER_IMPORT' },
    locations: { label: '库位', table: 'locations', action: 'LOC_IMPORT' }
  }
  const k = KINDS[String(kind || '')]
  if (!k) throw new ApiError('未知的基础资料导入类型')
  if (!Array.isArray(rows) || !rows.length) throw new ApiError('没有可导入的数据行')
  if (rows.length > 1000) throw new ApiError('单次导入最多 1000 行，请分批导入')

  return withTx(async () => {
    const at = nowIso()
    // 名称键带维度后缀：商品带规格、往来单位带类型，保证与手写新增的唯一口径一致
    // 往来单位用每行自身的 kind（现有资料同时含供应商 / 客户），保证「同名可分属两类」
    const nameKey = r => k.table === 'skus'
      ? `${String(r.name ?? '').trim()}\u0000${String(r.spec ?? '').trim()}`
      : k.table === 'partners'
        ? `${String(r.name ?? '').trim()}\u0000${r.kind || k.pk}`
        : String(r.name ?? '').trim()

    const allRows = k.table === 'skus' ? await all('SELECT code, name, spec FROM skus')
      : k.table === 'partners' ? await all('SELECT code, name, kind FROM partners')
        : await all(`SELECT code, name FROM ${k.table}`)
    const existCodes = new Set(allRows.map(x => String(x.code)))
    const existNames = new Set(allRows.map(nameKey))

    // 校验循环里一律「记一笔 + continue」：不能用 return —— 那会从 withTx 回调直接返回
    // undefined，绕过末尾的 errors 汇总，handleApi 拿到 undefined 后 sendJson 抛 TypeError → 500，
    // 用户看不到「第 N 行哪里有问题」。任一行非法 → 整批不写，由末尾统一抛出。
    const errors = []
    const seenCodes = new Set()
    const seenNames = new Set()
    const norms = []
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const rowNo = Number(r?.__row) || i + 1
      const code = String(r?.code ?? '').trim()
      const name = String(r?.name ?? '').trim()
      if (!code || !name) { errors.push({ row: rowNo, msg: '编码与名称均为必填' }); continue }
      if (existCodes.has(code) || seenCodes.has(code)) {
        errors.push({ row: rowNo, msg: `编码「${code}」已被占用（${existCodes.has(code) ? '系统已存在' : '本批内重复'}）` }); continue
      }
      const nk = nameKey(r || {})
      if (existNames.has(nk) || seenNames.has(nk)) {
        const dim = k.table === 'skus' ? `+规格「${String(r.spec ?? '').trim()}」` : (k.table === 'partners' ? `（${k.label}）` : '')
        errors.push({ row: rowNo, msg: `名称「${name}」${dim}已被占用（${existNames.has(nk) ? '系统已存在' : '本批内重复'}）` }); continue
      }

      const n = { code, name, spec: '', unit: '', work_unit: '', ratio: 1, categoryId: null }
      if (k.table === 'skus') {
        n.spec = String(r.spec ?? '').trim()
        n.unit = String(r.unit ?? '').trim()
        if (!n.unit) { errors.push({ row: rowNo, msg: '最小销售单元为必填' }); continue }
        n.work_unit = String(r.work_unit ?? '').trim()
        const ratioRaw = String(r.pack_ratio ?? '').trim()
        if (!!n.work_unit !== !!ratioRaw) {
          errors.push({ row: rowNo, msg: '作业单元与换算比例必须同时填写，或同时留空' }); continue
        }
        if (n.work_unit) {
          n.ratio = Number(ratioRaw)
          if (!Number.isInteger(n.ratio) || n.ratio < 1 || n.ratio > 1000000) {
            errors.push({ row: rowNo, msg: '换算比例必须是 1~1000000 的整数' }); continue
          }
        }
        const catRaw = String(r.category_id ?? '').trim()
        if (catRaw) {
          const c = await get('SELECT id FROM categories WHERE code = ?', catRaw) || await get('SELECT id FROM categories WHERE name = ?', catRaw)
          if (!c) { errors.push({ row: rowNo, msg: `所属类别「${catRaw}」不存在` }); continue }
          n.categoryId = Number(c.id)
        }
      }
      seenCodes.add(code); seenNames.add(nk)
      norms.push(n)
    }

    if (errors.length) {
      throw new ApiError(`导入校验未通过：${errors.length} 行有问题，整批未写入`, 400, { errors })
    }

    const created = []
    for (const n of norms) {
      let id
      if (k.table === 'categories') {
        const next = Number((await get('SELECT COALESCE(MAX(sort_order), 0) AS m FROM categories'))?.m || 0) + 1
        id = (await run('INSERT INTO categories (code, name, sort_order, active, created_at) VALUES (?,?,?,true,?)', n.code, n.name, next, at)).lastInsertRowid
        await audit(user.username, k.action, 'category', id, { ...n, sort_order: next })
      } else if (k.table === 'partners') {
        id = (await run('INSERT INTO partners (code, name, kind, active, created_at) VALUES (?,?,?,true,?)', n.code, n.name, k.pk, at)).lastInsertRowid
        await audit(user.username, k.action, 'partner', id, { ...n, kind: k.pk })
      } else if (k.table === 'skus') {
        const next = Number((await get('SELECT COALESCE(MAX(sort_order), 0) AS m FROM skus'))?.m || 0) + 1
        id = (await run(`INSERT INTO skus (code, name, spec, unit, work_unit, pack_ratio, category_id, sort_order, active, created_at)
                  VALUES (?,?,?,?,?,?,?,?,true,?)`,
          n.code, n.name, n.spec, n.unit, n.work_unit, n.ratio, n.categoryId, next, at)).lastInsertRowid
        await audit(user.username, k.action, 'sku', id, { ...n, sort_order: next })
      } else {
        id = (await run('INSERT INTO locations (code, name, active, created_at) VALUES (?,?,true,?)', n.code, n.name, at)).lastInsertRowid
        await audit(user.username, k.action, 'location', id, { ...n })
      }
      created.push({ id: Number(id), code: n.code, name: n.name })
    }
    await audit(user.username, 'MASTER_IMPORT', k.table, '', { kind, count: created.length })
    return {
      ok: true,
      count: created.length,
      created,
      message: `成功导入 ${created.length} 条${k.label}。全部写入同一事务；编码 / 名称均与系统现有资料不冲突。`
    }
  })
}

/**
 * 活跃 / 不活跃标签（v0.4）
 * 语义严格限定：只作为「新建单据下拉框」的显示开关，不删除、不冻结、不改写任何数据。
 * 因此停用项仍保有库存、仍出现在盘点清单 / 库存查询 / 合并拣货 / 导入导出 / 历史单据中，
 * 服务端各写接口都不再按 active 过滤（见 parseLines / createDocumentTx / queryBalance）。
 */
async function setMasterActive (body, user) {
  const KINDS = {
    categories: { table: 'categories', label: '类别', action: 'CATEGORY_ACTIVE' },
    locations: { table: 'locations', label: '库位', action: 'LOC_ACTIVE' },
    skus: { table: 'skus', label: '商品', action: 'SKU_ACTIVE' },
    partners: { table: 'partners', label: '往来单位', action: 'PARTNER_ACTIVE' },
    drivers: { table: 'drivers', label: '司机', action: 'DRIVER_ACTIVE' }
  }
  const k = KINDS[String(body.kind || '')]
  if (!k) throw new ApiError('未知基础资料类型')
  const id = Number(body.id)
  const active = (body.active === true || body.active === 1 || body.active === '1') ? 1 : 0
  return withTx(async () => {
    const row = await get(`SELECT * FROM ${k.table} WHERE id = ?`, id)
    if (!row) throw new ApiError(`${k.label}不存在`)
    const wasActive = row.active === true || Number(row.active) === 1
    await run(`UPDATE ${k.table} SET active = ? WHERE id = ?`, active, id)
    await audit(user.username, k.action, k.table, id, { code: row.code, name: row.name, active })
    if (k.table === 'skus' && wasActive !== !!active) {
      await recordSkuChange(id, user, [{
        field: 'active', label: '状态',
        before: wasActive ? '启用' : '停用', after: active ? '启用' : '停用'
      }], '启用状态')
    }
    return { ok: true, message: `${k.label}「${row.name}」已设为${active ? '活跃' : '不活跃'}（仅影响新建单据下拉框）` }
  })
}

/**
 * 类别重排（v0.7）：接收全部类别 id 的一个完整排列，事务内整体重写 sort_order。
 * 要求「全量且唯一」而非局部交换，避免并发下出现重复序号或漏项；停用类别也在列表里，一并保留其位置。
 */
async function reorderCategories (body, user) {
  const ids = Array.isArray(body.ids) ? body.ids.map(Number) : []
  return withTx(async () => {
    const allRows = await all('SELECT id, name FROM categories ORDER BY sort_order, id')
    const valid = new Set(allRows.map(r => Number(r.id)))
    if (ids.length !== valid.size || new Set(ids).size !== ids.length || ids.some(id => !valid.has(id))) {
      throw new ApiError('类别顺序提交不完整：必须给出全部类别且不能有重复')
    }
    for (let i = 0; i < ids.length; i++) await run('UPDATE categories SET sort_order = ? WHERE id = ?', i + 1, ids[i])
    const orderText = ids.map(id => allRows.find(r => Number(r.id) === id)?.name).join(' → ')
    await audit(user.username, 'CATEGORY_REORDER', 'categories', '', { ids, order: orderText })
    // 完成提示不再把整串序列塞给前端弹窗；完整顺序仍保留在 audit_log 供追溯。
    return { ok: true, message: '类别顺序已更新', order: orderText }
  })
}

/**
 * 商品重排（v0.9）：与类别重排同口径——接收全部「未删除商品」id 的完整排列。
 * 已软删除商品保留原 sort_order，不参与新单据与拣货列，也不要求前端提交。
 * 全局连续编号保证展示、合并拣货单列顺序、Excel 对照表三处完全一致。
 */
async function reorderSkus (body, user) {
  const ids = Array.isArray(body.ids) ? body.ids.map(Number) : []
  return withTx(async () => {
    const live = await all('SELECT id, name, spec FROM skus ORDER BY sort_order, id')
    const valid = new Set(live.map(r => Number(r.id)))
    if (ids.length !== valid.size || new Set(ids).size !== ids.length || ids.some(id => !valid.has(id))) {
      throw new ApiError('商品顺序提交不完整：必须给出全部未删除商品且不能有重复')
    }
    for (let i = 0; i < ids.length; i++) await run('UPDATE skus SET sort_order = ? WHERE id = ?', i + 1, ids[i])
    const orderText = ids.map(id => {
      const r = live.find(x => Number(x.id) === id)
      return `${r.name}${r.spec ? ' ' + r.spec : ''}`
    }).join(' → ')
    await audit(user.username, 'SKU_REORDER', 'skus', '', { ids, order: orderText })
    // 完成提示不再把整串序列塞给前端弹窗；完整顺序仍保留在 audit_log 供追溯。
    return { ok: true, message: '商品顺序已更新', order: orderText }
  })
}

/** 期间标签 / 改动人快照：写进更改记录后，即使后续改名也能还原当时是谁、在哪个期间改的。 */
async function recordSkuChange (skuId, user, changes, summary = '') {
  const list = (Array.isArray(changes) ? changes : []).filter(Boolean)
  if (!list.length) return false
  const p = await get("SELECT id, seq FROM periods WHERE status = 'active'")
  await run(
    `INSERT INTO sku_change_log (sku_id, changed_at, actor_username, actor_name, period_id, period_seq, changes, summary)
     VALUES (?,?,?,?,?,?,?,?)`,
    Number(skuId), nowIso(), String(user?.username || ''), String(user?.display_name || user?.username || '系统'),
    p ? Number(p.id) : null, p ? Number(p.seq) : null, JSON.stringify(list), String(summary || list.map(c => c.label).join('、')))
  return true
}
async function skuCategoryLabel (id) {
  if (id == null || id === '') return '未分类'
  const c = await get('SELECT name FROM categories WHERE id = ?', Number(id))
  return c?.name || `#${Number(id)}`
}
async function skuParentLabels (ids) {
  const names = []
  for (const pid of ids || []) {
    const p = await get('SELECT name FROM skus WHERE id = ?', Number(pid))
    names.push(p?.name || `#${Number(pid)}`)
  }
  return names.length ? names.join('、') : '无'
}
/** 管理员编辑对话框下方「更改记录」数据源；只读、按时间倒序。 */
async function skuHistory (id) {
  const skuId = Number(id)
  const sku = await get('SELECT id, code FROM skus WHERE id = ?', skuId)
  if (!sku) throw new ApiError('商品不存在', 404)
  const rows = await all('SELECT * FROM sku_change_log WHERE sku_id = ? ORDER BY changed_at DESC, id DESC', skuId)
  return {
    sku_id: skuId,
    rows: rows.map(r => {
      let changes = []
      try { changes = JSON.parse(r.changes || '[]') } catch { changes = [] }
      return {
        id: Number(r.id), sku_id: Number(r.sku_id),
        changed_at: r.changed_at, changed_at_text: showTime(r.changed_at),
        actor_username: r.actor_username || '', actor_name: r.actor_name || r.actor_username || '',
        period_id: r.period_id == null ? null : Number(r.period_id),
        period_seq: r.period_seq == null ? null : Number(r.period_seq),
        period_label: r.period_seq == null ? '无激活期间' : `第 ${Number(r.period_seq)} 期`,
        changes, summary: r.summary || ''
      }
    })
  }
}

/**
 * 商品编辑（管理员专属，路由层已 requireAdmin）：
 *   1) 编码：创建后永久锁定；请求里带 code 且与库内不同一律 409，UPDATE 语句不写 code。
 *   2) 名称 / 规格 / 所属类别 / 最小销售单元 / 作业单元 / 换算比例 / 父级商品：均可编辑，
 *      其中名称 + 规格仍保持全表唯一；作业单元与换算比例仍需同时填写或同时留空。
 *   3) 每次实际发生字段变化，都在同一事务内写入 sku_change_log：
 *      改动人、改动时间、当时激活期间、逐字段改动前后内容；未变化不产生空记录。
 * 入参兼容：字段可省略（省略 = 保持主档原值）；不改 sort_order / active / 图片（各有专门接口）。
 */
async function updateSku (id, user, body) {
  const result = await withTx(async () => {
    const skuId = Number(id)
    // 先锁 SKU 行：串行化同一商品并发编辑，保证 before 快照与更改记录准确。
    const row = await get('SELECT * FROM skus WHERE id = ? FOR UPDATE', skuId)
    if (!row) throw new ApiError('商品不存在', 404)
    const has = key => Object.prototype.hasOwnProperty.call(body || {}, key) && body[key] !== undefined
    const norm = v => String(v ?? '').trim()

    // ---- 唯一永久锁定字段：编码 ----
    const codeBefore = norm(row.code)
    if (has('code') && norm(body.code) !== codeBefore) {
      throw new ApiError('商品编码一经创建不可更改（仅编码锁定，其余商品资料可编辑并记入更改记录）', 409)
    }

    // ---- 名称 / 规格 / 所属类别：可编辑 ----
    const nameBefore = norm(row.name)
    const specBefore = norm(row.spec)
    const categoryBefore = row.category_id == null ? null : Number(row.category_id)
    const name = has('name') ? norm(body.name) : nameBefore
    if (!name) throw new ApiError('商品名称不能为空')
    const spec = has('spec') ? norm(body.spec) : specBefore
    let categoryId = categoryBefore
    if (has('category_id')) {
      if (body.category_id == null || body.category_id === '') categoryId = null
      else {
        const cat = await get('SELECT id FROM categories WHERE id = ?', Number(body.category_id))
        if (!cat) throw new ApiError('所选类别不存在')
        categoryId = Number(cat.id)
      }
    }
    if ((name !== nameBefore || spec !== specBefore) &&
        await get('SELECT id FROM skus WHERE name = ? AND spec = ? AND id <> ?', name, spec, skuId)) {
      throw new ApiError('同名同规格商品已存在，请调整名称或规格后重试', 409)
    }

    // ---- 最小销售单元 / 作业单元 / 换算比例：可编辑（已有历史单据的显示口径随主档更新，改动全程留痕） ----
    const unitBefore = norm(row.unit)
    const workBefore = norm(row.work_unit)
    const ratioBefore = Number(row.pack_ratio ?? 1) || 1
    const unit = has('unit') ? norm(body.unit) : unitBefore
    if (!unit) throw new ApiError('最小销售单元不能为空')
    let workUnit = workBefore
    let ratio = ratioBefore
    if (has('work_unit') || has('pack_ratio')) {
      workUnit = has('work_unit') ? norm(body.work_unit) : workBefore
      const ratioRaw = has('pack_ratio') ? norm(body.pack_ratio) : (workBefore ? String(ratioBefore) : '')
      if (!!workUnit !== !!ratioRaw) throw new ApiError('作业单元与换算比例必须同时填写，或同时留空')
      ratio = 1
      if (workUnit) {
        ratio = Number(ratioRaw)
        if (!Number.isInteger(ratio) || ratio < 1 || ratio > 1000000) {
          throw new ApiError('换算比例必须是 1~1000000 的整数（1 作业单元 = N 最小销售单元）')
        }
      }
    }

    // 父级可改；v0.25 支持多父、任意层。未传 = 保持原父级。
    const oldParentIds = await parentIdsOf(skuId)
    const parentIds = (has('parent_ids') || has('parent_id'))
      ? await resolveParentIds(body.parent_ids ?? body.parent_id, skuId)
      : oldParentIds

    const before = {
      code: codeBefore, name: nameBefore, spec: specBefore, unit: unitBefore,
      work_unit: workBefore, pack_ratio: ratioBefore, category_id: categoryBefore,
      parent_ids: oldParentIds, parent_id: row.parent_id == null ? null : Number(row.parent_id)
    }
    // UPDATE 不包含 code：编码是唯一不可改字段，旧前端 / 手改请求都绕不过。
    await run('UPDATE skus SET name = ?, spec = ?, category_id = ?, unit = ?, work_unit = ?, pack_ratio = ?, parent_id = ? WHERE id = ?',
      name, spec, categoryId, unit, workUnit, ratio, parentIds[0] ?? null, skuId)
    await setParentIds(skuId, parentIds)
    const after = {
      code: codeBefore, name, spec, unit, work_unit: workUnit, pack_ratio: ratio, category_id: categoryId,
      parent_ids: parentIds, parent_id: parentIds[0] ?? null
    }

    // 逐字段对比，只记录真实发生的变化；改动内容保存可读的前后值。
    const changes = []
    const addChange = (field, label, b, a) => {
      if (String(b ?? '') !== String(a ?? '')) changes.push({ field, label, before: String(b ?? ''), after: String(a ?? '') })
    }
    addChange('name', '名称', nameBefore, name)
    addChange('spec', '规格', specBefore, spec)
    if (categoryId !== categoryBefore) {
      changes.push({ field: 'category_id', label: '所属类别', before: await skuCategoryLabel(categoryBefore), after: await skuCategoryLabel(categoryId) })
    }
    addChange('unit', '最小销售单元', unitBefore, unit)
    addChange('work_unit', '作业单元', workBefore, workUnit)
    addChange('pack_ratio', '换算比例', ratioBefore, ratio)
    const oldSorted = oldParentIds.map(Number).sort((a, b) => a - b)
    const newSorted = parentIds.map(Number).sort((a, b) => a - b)
    if (oldSorted.join(',') !== newSorted.join(',')) {
      changes.push({ field: 'parent_ids', label: '父级商品', before: await skuParentLabels(oldSorted), after: await skuParentLabels(newSorted) })
    }
    if (changes.length) await recordSkuChange(skuId, user, changes)
    await audit(user.username, 'SKU_UPDATE', 'sku', skuId, { before, after, changes })
    return {
      ok: true,
      after,
      changed: changes.length,
      changes,
      message: changes.length
        ? `商品「${name}${spec ? ' ' + spec : ''}」已更新：${changes.map(c => c.label).join('、')}（已记入更改记录）。`
        : `商品「${name}${spec ? ' ' + spec : ''}」资料未发生变化。`
    }
  })
  // 父子边在主数据事务提交后才失效族号缓存，避免并发请求缓存到未提交前的旧关系。
  invalidateFamilyCache()
  return result
}

/**
 * 商品删除（v0.11）：已撤销。商品创建后一律不可删除 —— 用户拍板：
 * 删除已使用过的商品会让历史单据指向不存在的商品，风险不可接受。
 * 编码一经创建永久不可改（见 updateSku）；名称 / 规格 / 类别 / 单位等其余资料可编辑并写入更改记录。
 * 保留此路由仅用于给出明确提示，防止旧版前端 / 残留调用误以为还能删。
 */
async function deleteSku (id, user) {
  const row = await get('SELECT name FROM skus WHERE id = ?', Number(id))
  throw new ApiError(
    `商品「${row?.name ?? id}」不可删除。商品创建后不支持删除；如不再使用，可设为「不活跃」。`,
    409
  )
}

// ---------- 商品图片（v1.0.53） ----------
// 与资产照片同口径：上传前客户端压到约 100KB（WebP，回退 JPEG），服务端复用同一套 base64 / 大小 / 魔术字节校验。
export async function uploadSkuPhoto (body, user) {
  const { buf, mime } = parsePhotoPayload(body?.data)
  const skuId = Number(body?.skuId)
  if (!Number.isInteger(skuId) || skuId <= 0) throw new ApiError('缺少商品 ID', 400)
  const width = Number.isFinite(Number(body?.width)) && Number(body.width) > 0 ? Math.round(Number(body.width)) : 0
  const height = Number.isFinite(Number(body?.height)) && Number(body.height) > 0 ? Math.round(Number(body.height)) : 0
  const originalName = String(body?.name || '').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').trim().slice(0, 120)
  return withTx(async q => {
    const sku = await q.get('SELECT id, code, name FROM skus WHERE id = ?', skuId)
    if (!sku) throw new ApiError('商品不存在')
    const at = nowIso()
    const actor = user?.display_name || user?.username || '系统'
    const row = await q.run(
      `INSERT INTO sku_photos (sku_id, mime, size, width, height, original_name, data, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      skuId, mime, buf.length, width, height, originalName, buf, actor, at)
    const id = Number(row.lastInsertRowid)
    await audit(user.username, 'SKU_PHOTO_UPLOAD', 'sku_photo', id, {
      sku_id: skuId, sku_code: sku.code, sku_name: sku.name, size: buf.length, mime
    })
    await recordSkuChange(skuId, user, [{
      field: 'photos', label: '商品图片', text: `新增图片${originalName ? '「' + originalName + '」' : ''}`
    }], '新增商品图片')
    return {
      photo: {
        id, sku_id: skuId, mime, size: buf.length, width, height,
        original_name: originalName, created_by: actor, created_at_text: showTime(at)
      }
    }
  })
}

export async function getSkuPhoto (id) {
  const row = await get('SELECT id, mime, data FROM sku_photos WHERE id = ?', Number(id))
  if (!row) throw new ApiError('商品图片不存在', 404)
  const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data || '')
  return {
    __raw: buf,
    __headers: {
      'Content-Type': row.mime,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    }
  }
}

export async function deleteSkuPhoto (id, user) {
  return withTx(async q => {
    const photoId = Number(id)
    const row = await q.get(
      `SELECT p.id, p.sku_id, p.original_name, s.code AS sku_code, s.name AS sku_name
         FROM sku_photos p JOIN skus s ON s.id = p.sku_id
        WHERE p.id = ?`, photoId)
    if (!row) throw new ApiError('商品图片不存在', 404)
    await q.run('DELETE FROM sku_photos WHERE id = ?', photoId)
    await audit(user.username, 'SKU_PHOTO_DELETE', 'sku_photo', photoId, {
      sku_id: Number(row.sku_id), sku_code: row.sku_code, sku_name: row.sku_name, original_name: row.original_name
    })
    await recordSkuChange(Number(row.sku_id), user, [{
      field: 'photos', label: '商品图片', text: `删除图片${row.original_name ? '「' + row.original_name + '」' : ''}`
    }], '删除商品图片')
    return { ok: true, message: '商品图片已删除' }
  })
}

/**
 * 司机编辑（v1.0.27）：姓名 / 车牌号 / 电话三项。
 * 司机资料不被任何单据快照引用（报告是每次现算的），所以改这三个字段没有回溯风险；
 * 商品档案只有编码创建即锁定；名称 / 规格等其余资料可改并记入更改记录。司机自身仍需排除唯一性校验。
 */
async function updateDriver (id, body, user) {
  return withTx(async () => {
    const did = Number(id)
    const row = await get('SELECT * FROM drivers WHERE id = ?', did)
    if (!row) throw new ApiError('司机不存在', 404)
    const name = String(body.name ?? '').trim()
    const plateNo = String(body.plate_no ?? '').trim().toUpperCase()
    const phone = String(body.phone ?? '').trim()
    if (!name) throw new ApiError('司机姓名不能为空')
    if (await get('SELECT id FROM drivers WHERE name = ? AND id <> ?', name, did)) throw new ApiError('司机姓名已被其他司机使用')
    if (plateNo && await get('SELECT id FROM drivers WHERE plate_no = ? AND id <> ?', plateNo, did)) throw new ApiError('该车牌号已被其他司机使用')
    await run('UPDATE drivers SET name = ?, plate_no = ?, phone = ? WHERE id = ?', name, plateNo, phone, did)
    await audit(user.username, 'DRIVER_UPDATE', 'driver', did, { before: { name: row.name, plate_no: row.plate_no, phone: row.phone }, after: { name, plate_no: plateNo, phone } })
    return { ok: true, message: `司机「${name}」已更新` }
  })
}

/** 关期 + 开新期间：同一个事务内完成，杜绝「P1 已关、P2 未建」的真空期 */
async function openNextPeriod (body, user) {
  return withTx(async () => {
    // 关期排他闸门：等在途库存写事务全部提交/回滚；新写事务在共享闸门处排队，提交后才读取到新 active 期间。
    await lockPeriodTransition()
    const p1 = await activePeriod()
    const blockers = await closeBlockers(p1.id)
    if (blockers.length) throw new ApiError('关期检查未通过，请逐单处理后再结账', 409, { blockers })

    const at = nowIso()
    let endAt = at
    if (body.end_at) {
      let endMs
      try { endMs = parseInstantStrict(body.end_at) } catch { throw new ApiError('期间结束时刻格式不合法，应为带时区的 ISO 时间', 400) }
      endAt = new Date(endMs).toISOString()
    }
    if (toEpochMillis(endAt) > toEpochMillis(at)) {
      throw new ApiError('期间结束时刻不得晚于当前服务端时间', 400)
    }
    const lastFlow = await get('SELECT MAX(at) AS m FROM stock_ledger')
    if (lastFlow?.m && new Date(endAt) < new Date(lastFlow.m)) {
      throw new ApiError('期间结束时刻不得早于最后一条库存流水时刻')
    }
    if (new Date(endAt) < new Date(p1.start_at)) throw new ApiError('期间结束时刻不得早于开始时刻')

    // 期初自检/写入批量取数（v1.0.62）：原实现对每条盘点行查调整单+余额、每个余额行再查 anchor，
    // 盘点行多时是 N+1 查询。先一次性读完本期间确认盘点、明细、手工调整与当前余额，再在内存按 key 汇总。
    const confirmedPdd = await all(
      "SELECT * FROM documents WHERE doc_type='PDD' AND period_id=? AND status='confirmed' ORDER BY id", p1.id)
    const allPddLines = await all(`SELECT dl.* FROM doc_lines dl JOIN documents d ON d.id = dl.document_id
      WHERE d.doc_type='PDD' AND d.period_id=? AND d.status='confirmed' ORDER BY dl.id`, p1.id)
    const pddLinesByDoc = new Map()
    for (const l of allPddLines) {
      const k = Number(l.document_id)
      if (!pddLinesByDoc.has(k)) pddLinesByDoc.set(k, [])
      pddLinesByDoc.get(k).push(l)
    }
    const adjRows = await all(`SELECT d.stocktake_id, dl.sku_id, SUM(dl.qty_i) AS q
      FROM doc_lines dl JOIN documents d ON d.id = dl.document_id
      WHERE d.doc_type='PDTZD' AND d.auto_generated = FALSE AND d.status = 'confirmed'
        AND d.period_id = ? AND d.stocktake_id IS NOT NULL
      GROUP BY d.stocktake_id, dl.sku_id`, p1.id)
    const adjMap = new Map(adjRows.map(x => [`${Number(x.stocktake_id)}|${Number(x.sku_id)}`, Number(x.q || 0)]))
    // 关期时点 OH 应等于「实盘数 + 事后手工调整单差额」；自动生成的差额凭证已把账面调到 count，不重复加。
    const currentBalances = await all('SELECT sku_id, loc_id, oh_i FROM stock_balance')
    const balanceMap = new Map(currentBalances.map(b => [`${Number(b.sku_id)}|${Number(b.loc_id)}`, Number(b.oh_i || 0)]))
    for (const t of confirmedPdd) {
      for (const l of (pddLinesByDoc.get(Number(t.id)) || [])) {
        const expected = Number(l.counted_qty_i) + (adjMap.get(`${Number(t.id)}|${Number(l.sku_id)}`) || 0)
        const actual = balanceMap.get(`${Number(l.sku_id)}|${Number(l.loc_id)}`) || 0
        if (actual !== expected) {
          throw new ApiError(`期初一致性自检失败：${t.doc_no} 的商品 ${l.sku_id} 账面 ${fmtQty(actual)} ≠ 实盘+调整 ${fmtQty(expected)}`)
        }
      }
    }

    await run("UPDATE periods SET status = 'closed', end_at = ? WHERE id = ?", endAt, p1.id)
    const seq = Number(p1.seq) + 1
    let p2Id
    try {
      p2Id = Number((await run(`INSERT INTO periods (seq, start_at, end_at, opened_at, status, note)
        VALUES (?, ?, NULL, ?, 'active', ?)`, seq, endAt, at, String(body.note || `第 ${seq} 期`))).lastInsertRowid)
    } catch (e) {
      // 数据库兜底：one_active_period 唯一索引冲突（多实例/绕过闸门）应是可重试的业务冲突，不是 500。
      if (e?.code === '23505' && String(e?.constraint || '').includes('one_active_period')) {
        throw new ApiError('当前期间状态已变化，可能有其他关期操作刚完成，请刷新后重试', 409)
      }
      throw e
    }

    // 期初在开期这一刻一次性冻结：取关期时点账面 OH（= 实盘数 + 调整单差额）
    const anchorByLoc = new Map(confirmedPdd.map(t => [Number(t.loc_id), t]))
    for (const b of currentBalances) {
      if (!Number(b.oh_i)) continue
      const anchor = anchorByLoc.get(Number(b.loc_id))
      await run(`INSERT INTO period_opening (period_id, sku_id, loc_id, qty_i, source_stocktake_id)
           VALUES (?,?,?,?,?)`, p2Id, b.sku_id, b.loc_id, Number(b.oh_i), anchor ? Number(anchor.id) : null)
    }
    // 锚定 N 张盘点单：counted 行数直接由已加载明细计算，不再逐单 COUNT。
    for (const t of confirmedPdd) {
      const total = (pddLinesByDoc.get(Number(t.id)) || []).filter(l => l.counted_qty_i != null).length
      await run('INSERT INTO period_anchors (period_id, loc_id, stocktake_id, counted_lines) VALUES (?,?,?,?)',
        p2Id, t.loc_id, t.id, total)
    }
    await audit(user.username, 'PERIOD_CLOSE_OPEN', 'period', p2Id, {
      closed_period: p1.seq, end_at: endAt, opened_at: at, anchors: (await all('SELECT COUNT(*) AS c FROM period_anchors WHERE period_id = ?', p2Id))[0].c
    })
    return { ok: true, message: `第 ${p1.seq} 期已结账，第 ${seq} 期已开启：start_at 严格接续、期初已冻结、各库位解冻` }
  })
}

// ============================================================
// 库存查询：观察者亦可查询（规则22）；导出算查询，不改动核心库
// ============================================================
/** 当前余额：直接读 stock_balance；历史时点：按 stock_ledger 流水回放累加 */
/** 设置/更新某商品某库位的最低库存量（UPSERT：同一 sku×loc 覆盖阈值，不产生重复配置） */
async function setMonitor (body, user) {
  const skuId = Number(body.sku_id || 0)
  const locId = Number(body.loc_id || 0)
  if (!skuId || !await get('SELECT id FROM skus WHERE id = ?', skuId)) throw new ApiError('商品不存在或已删除')
  if (!locId || !await get('SELECT id FROM locations WHERE id = ?', locId)) throw new ApiError('库位不存在')
  const minI = parseQty(body.min_qty)
  if (minI < 0) throw new ApiError('最低库存量不能为负数')
  const before = await get('SELECT min_qty_i FROM stock_monitor WHERE sku_id = ? AND loc_id = ?', skuId, locId)
  const at = nowIso()
  await withTx(async () => {
    await run(`INSERT INTO stock_monitor (sku_id, loc_id, min_qty_i, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sku_id, loc_id) DO UPDATE SET min_qty_i = excluded.min_qty_i, updated_at = excluded.updated_at`,
      skuId, locId, minI, at, at)
    await audit(user.username, 'MONITOR_SET', 'stock_monitor', `${skuId}|${locId}`, {
      before: before == null ? null : fmtQty(Number(before.min_qty_i)), after: fmtQty(minI)
    })
  })
  return { ok: true, message: '最低库存量已保存' }
}

/** 取消某商品某库位的监控配置（只删配置行，绝不动库存/流水/单据） */
async function removeMonitor (body, user) {
  const skuId = Number(body.sku_id || 0)
  const locId = Number(body.loc_id || 0)
  const before = await get('SELECT min_qty_i FROM stock_monitor WHERE sku_id = ? AND loc_id = ?', skuId, locId)
  if (!before) throw new ApiError('该监控配置不存在', 404)
  await withTx(async () => {
    await run('DELETE FROM stock_monitor WHERE sku_id = ? AND loc_id = ?', skuId, locId)
    await audit(user.username, 'MONITOR_DELETE', 'stock_monitor', `${skuId}|${locId}`, { before: fmtQty(Number(before.min_qty_i)) })
  })
  return { ok: true, message: '监控已取消' }
}

/**
 * 查询串里的可选时间参数：空 → null；合法 → 规范 ISO（UTC）；非法 → 400。
 * 以前原样拼进 SQL，PostgreSQL 报 invalid input syntax 会冒成 500。
 */
function optionalTimeParam (value, label) {
  if (value == null || value === '') return null
  try {
    return new Date(parseInstantStrict(value)).toISOString()
  } catch {
    throw new ApiError(`${label}格式不合法：应为带时区的 ISO 时间（如 2026-12-17T00:00:00+08:00 或 ...Z）`, 400)
  }
}

/** 查询串里的正整数 ID：空值可选，其余必须是规范的十进制正整数，绝不把 NaN/小数/科学计数法交给数据库。 */
function strictPositiveIntParam (value, label, { required = false } = {}) {
  const raw = String(value ?? '').trim()
  if (!raw) {
    if (required) throw new ApiError(`${label}不能为空`, 400)
    return null
  }
  if (!/^[1-9]\d*$/.test(raw)) throw new ApiError(`${label}必须是正整数`, 400)
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) throw new ApiError(`${label}超出可处理范围`, 400)
  return n
}

function optionalEnumParam (value, allowed, label) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  if (!allowed.includes(raw)) throw new ApiError(`${label}不合法`, 400)
  return raw
}

async function queryBalance (url) {
  const at = optionalTimeParam(url.searchParams.get('at'), '查询时间点 at')
  const nonzeroRaw = String(url.searchParams.get('nonzero') ?? '').trim()
  if (nonzeroRaw && nonzeroRaw !== '0' && nonzeroRaw !== '1') throw new ApiError('nonzero 只能是 0 或 1', 400)
  const nonzero = nonzeroRaw === '1'
  const limitRaw = url.searchParams.get('limit')
  const limit = (limitRaw == null || limitRaw === '') ? null : strictPositiveIntParam(limitRaw, 'limit')
  if (limit != null && limit > 5000) throw new ApiError('limit 不能超过 5000', 400)
  const offsetRaw = url.searchParams.get('offset')
  const offset = (offsetRaw == null || offsetRaw === '' || offsetRaw === '0') ? 0 : strictPositiveIntParam(offsetRaw, 'offset')
  if (offsetRaw != null && offsetRaw !== '' && !/^\d+$/.test(String(offsetRaw))) throw new ApiError('offset 必须是非负整数', 400)
  const sums = at
    ? await all('SELECT sku_id, loc_id, pool, SUM(delta_i) AS q FROM stock_ledger WHERE at <= ? GROUP BY sku_id, loc_id, pool', at)
    : await all(`SELECT sku_id, loc_id, 'PO' AS pool, po_i AS q FROM stock_balance
           UNION ALL SELECT sku_id, loc_id, 'OH', oh_i FROM stock_balance
           UNION ALL SELECT sku_id, loc_id, 'SO', so_i FROM stock_balance`)
  const col = { PO: 'po_i', OH: 'oh_i', SO: 'so_i' }
  const map = new Map()
  for (const r of sums) {
    const key = `${r.sku_id}|${r.loc_id}`
    if (!map.has(key)) map.set(key, { po_i: 0, oh_i: 0, so_i: 0 })
    map.get(key)[col[r.pool]] = Number(r.q || 0)
  }
  // 停用项仍保有库存，库存查询必须把它们算进来
  const skus = await all('SELECT * FROM skus ORDER BY id')
  const locs = await all('SELECT * FROM locations ORDER BY id')
  const rows = []
  let matched = 0
  for (const s of skus) {
    for (const l of locs) {
      const b = map.get(`${s.id}|${l.id}`) || { po_i: 0, oh_i: 0, so_i: 0 }
      if (nonzero && !b.po_i && !b.oh_i && !b.so_i) continue
      const idx = matched++
      if (idx < offset || (limit != null && rows.length >= limit)) continue
      rows.push({
        sku_id: Number(s.id), sku_code: s.code, sku_name: s.name, spec: s.spec, unit: s.unit,
        deleted_at: null,
        loc_id: Number(l.id), loc_code: l.code, loc_name: l.name,
        po_i: b.po_i, oh_i: b.oh_i, so_i: b.so_i,
        po: fmtQty(b.po_i), oh: fmtQty(b.oh_i), so: fmtQty(b.so_i),
        physical_i: b.oh_i + b.so_i, physical: fmtQty(b.oh_i + b.so_i)
      })
    }
  }
  return {
    at, generated_at: nowIso(), rows,
    total: matched, returned: rows.length, limit, offset, nonzero,
    truncated: offset + rows.length < matched
  }
}

// ============================================================
// 净额口径（v1.0.6）：把「机械流水」还原成「业务上真正发生过的动作」。
// 规则（需求方 2026-12-01 定）：
//   1) 单据当前状态是 作废(voided) / 悬置(suspended) → 它的所有流水都不计；
//   2) 每张单在同一「商品 × 库位 × 池」上只保留最后一次实质性动作
//      （录入 / 编辑重施 / 转期重施），数量取该组净额；
//      被后续编辑覆盖的旧录入、以及所有冲回流水都不再单列。
// 关键点：净额必须按单据的**完整历史**算，不能只看查询窗口——
// 否则「上周录入、本周编辑」会把本周的冲回+重施抹成 0，数据就错了。
// 这样得到的集合是闭合的：期末 = 期初 + 增 − 减 仍恒成立。
// ============================================================
// 实质性动作（录入/编辑重施/转期重施）：每组挑最后一次作为代表行。
// 与 db.js 的 NET_ENTRY_REASONS 不同——净额白名单还含所有 reverse 流水。
const SUBSTANTIVE_ACTION_REASONS = new Set(['doc_create', 'draft_edit_apply', 'transfer_reapply'])
const NOISE_DOC_STATUS = new Set(['voided', 'suspended'])
const netGroupKey = r => `${r.document_id}|${r.sku_id}|${r.loc_id}|${r.pool}`

/**
 * 时间一律转毫秒再比。
 * stock_ledger.at 是 TIMESTAMPTZ，node-pg 会解析成 Date 对象：
 * 一旦把它硬转成字符串去和 '2026-12-01 00:00:00' 比，得到的是
 * "Tue Dec 01 2026…"，'T'(84) > '2'(50)，所有区间判断会静默失效 → 四段全 0。
 */
const atMs = v => {
  const t = new Date(v ?? 0).getTime()
  return Number.isFinite(t) ? t : 0
}

/** 增量折叠：只保留净额、最后一次实质动作与最新行，不把整张单据的历史常驻数组。 */
function foldNetLedgerGroups (map, rows) {
  for (const r of rows) {
    const k = netGroupKey(r)
    let g = map.get(k)
    if (!g) { g = { status: r.doc_status, net: 0, entry: null, latest: null }; map.set(k, g) }
    g.net += Number(r.delta_i) || 0
    if (SUBSTANTIVE_ACTION_REASONS.has(r.reason) && (!g.entry || Number(r.id) > Number(g.entry.id))) g.entry = r
    if (!g.latest || Number(r.id) > Number(g.latest.id)) g.latest = r
  }
  return map
}

/** 把流水行按 单据×商品×库位×池 归并成净额组，返回每组一条代表行（含净额） */
function netLedgerGroups (rows) {
  const map = foldNetLedgerGroups(new Map(), rows)
  const out = []
  for (const g of map.values()) {
    if (NOISE_DOC_STATUS.has(g.status)) continue // 作废/悬置：整单不计
    if (!g.net) continue                          // 净额为零：这笔业务没留下影响
    const rep = g.entry || g.latest
    out.push({ ...rep, delta_i: g.net, at: rep.at, net_view: true })
  }
  return out
}

/** 净额组 → 四段汇总。边界：期初 = at < from；本期 = [from, to]；期末 = at <= to。 */
function summarizeNetGroups (groups, from, to) {
  const fromMs = from ? atMs(from) : 0
  const toMs = to ? atMs(to) : 0
  let opening = 0, plus = 0, minus = 0, closing = 0
  for (const g of groups) {
    const t = atMs(g.at)
    // 注意：netLedgerGroups 把净额写在 delta_i 上（沿用流水行字段名），不是 net
    const net = Number(g.delta_i ?? g.net) || 0
    if (fromMs && t < fromMs) opening += net
    if ((!fromMs || t >= fromMs) && (!toMs || t <= toMs)) {
      if (net > 0) plus += net
      else minus -= net
    }
    if (!toMs || t <= toMs) closing += net
  }
  return { opening, plus, minus, closing, balanced: closing === opening + plus - minus }
}

const LEDGER_SELECT = `SELECT l.*, d.doc_no, d.doc_type, d.status AS doc_status,
                              p.name AS partner_name, p.kind AS partner_kind,
                              s.code AS sku_code, s.name AS sku_name,
                              s.unit, s.spec, lc.code AS loc_code, lc.name AS loc_name
                       FROM stock_ledger l
                       JOIN documents d ON d.id = l.document_id
                       LEFT JOIN partners p ON p.id = d.partner_id
                       JOIN skus s ON s.id = l.sku_id
                       JOIN locations lc ON lc.id = l.loc_id`
const LEDGER_NET_DOC_BATCH = 200
const LEDGER_NET_ROW_BATCH = 1000

/**
 * 净额口径的流水列表：
 * ① 先按窗口条件取候选行（确定哪些单据/商品/库位/池在窗口里出现过）；
 * ② 再把这些单据的**完整历史**取回来做净额归并；
 * ③ 只保留「最后一次实质性动作」落在窗口内的组。
 */
async function queryLedgerNet (q) {
  const conds = [], args = []
  const add = (c, v) => { conds.push(c); args.push(v) }
  const fromIso = optionalTimeParam(q.get('from'), '开始时间 from')
  const toIso = optionalTimeParam(q.get('to'), '结束时间 to')
  const skuId = strictPositiveIntParam(q.get('sku_id'), '商品 ID')
  const locId = strictPositiveIntParam(q.get('loc_id'), '库位 ID')
  const pool = optionalEnumParam(q.get('pool'), ['PO', 'OH', 'SO'], '库存池')
  const docType = optionalEnumParam(q.get('doc_type'), Object.keys(DOC_TYPES), '单据类型')
  if (fromIso) add('l.at >= ?', fromIso)
  if (toIso) add('l.at <= ?', toIso)
  if (skuId != null) add('l.sku_id = ?', skuId)
  if (locId != null) add('l.loc_id = ?', locId)
  if (pool) add('l.pool = ?', pool)
  if (docType) add('d.doc_type = ?', docType)

  const heads = await all(
    `SELECT l.document_id, l.sku_id, l.loc_id, l.pool
       FROM stock_ledger l JOIN documents d ON d.id = l.document_id
       ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''}
       ORDER BY l.at DESC, l.id DESC
       LIMIT 5000`, ...args)
  if (!heads.length) return { rows: [], total: 0, returned: 0, limit: 5000, truncated: false, note: '' }
  const headsTruncated = heads.length === 5000

  const docIds = [...new Set(heads.map(r => Number(r.document_id)))]
  const combos = new Set(heads.map(r => `${r.sku_id}|${r.loc_id}|${r.pool}`))
  // 不一次拉回最多 5000 张单据的全部历史：单据分批（限制 IN 长度），每批再按主键 keyset 分页，
  // 边读边折叠成净额。完整历史仍全部参与计算，内存只随“净额组数量”增长而不是历史行数。
  const folded = new Map()
  for (let d = 0; d < docIds.length; d += LEDGER_NET_DOC_BATCH) {
    const batch = docIds.slice(d, d + LEDGER_NET_DOC_BATCH)
    const ph = batch.map(() => '?').join(',')
    let lastId = 0
    for (;;) {
      const page = await all(`${LEDGER_SELECT}
        WHERE l.document_id IN (${ph}) AND l.id > ?
        ORDER BY l.id LIMIT ?`, ...batch, lastId, LEDGER_NET_ROW_BATCH)
      if (!page.length) break
      foldNetLedgerGroups(folded, page)
      lastId = Number(page[page.length - 1].id)
      if (page.length < LEDGER_NET_ROW_BATCH) break
    }
  }

  const from = q.get('from') || ''
  const to = q.get('to') || ''
  const fromMs = from ? atMs(from) : 0
  const toMs = to ? atMs(to) : 0
  const reason = q.get('reason') || ''
  const matched = [...folded.values()]
    .filter(g => !NOISE_DOC_STATUS.has(g.status) && g.net)
    .map(g => {
      const rep = g.entry || g.latest
      return { ...rep, delta_i: g.net, at: rep.at, net_view: true }
    })
    .filter(g => combos.has(`${g.sku_id}|${g.loc_id}|${g.pool}`))
    .filter(g => {
      const t = atMs(g.at)
      if (fromMs && t < fromMs) return false
      if (toMs && t > toMs) return false
      // 动作筛选作用在「最终生效的那个动作」上，而不是中间冲回
      if (reason && g.reason !== reason) return false
      return true
    })
    // 时间倒序（新的在上），同一时刻按 id 倒序（后录入的在上）。
    //
    // ⚠️ 必须用 atMs() 转毫秒再比，**绝对不能 String(a.at) 比字符串**。
    // stock_ledger.at 是 TIMESTAMPTZ，node-pg 解析成 Date 对象，
    // String(date) 得到的是 "Tue Dec 01 2026 15:44:56 GMT+0800 (中国标准时间)"，
    // 按字符串比较等于**按星期几的英文首字母排序**：
    //   W(ed) > T(ue) > S(un) > M(on) > F(ri) > S(at)
    // 需求方 2026-12-09 报的「流水明细乱序」就是它 —— 12-09(周三)、12-02(周二)、
    // 12-08(周日)、12-01(周一) 恰好按 Wed>Tue>Sun>Mon 排，看着毫无规律。
    // 这个坑在 atMs() 的注释里已经警告过一次（区间判断会静默失效），
    // 排序这里是第二个作案现场。
    .sort((a, b) => {
      const d = atMs(b.at) - atMs(a.at)
      if (d !== 0) return d
      return Number(b.id) - Number(a.id)
    })
  const total = matched.length
  const rows = matched.slice(0, 5000)

  return {
    rows: rows.map(r => ({ ...r, delta_i: Number(r.delta_i), delta: fmtQty(r.delta_i), at_text: showTime(r.at) })),
    total,
    returned: rows.length,
    limit: 5000,
    truncated: headsTruncated || total > rows.length,
    note: headsTruncated || total > rows.length
      ? '候选/结果已达 5000 条上限，部分流水可能未显示，请缩小时间区间或增加筛选'
      : ''
  }
}

/** 变动流水：支持时间区间、商品、库位、池、单据类型、动作过滤 */
async function queryLedger (url) {
  const q = url.searchParams
  if (q.get('exclude_noise') === '1') return queryLedgerNet(q)
  const conds = [], args = []
  const add = (c, v) => { conds.push(c); args.push(v) }
  const from = optionalTimeParam(q.get('from'), '开始时间 from')
  const to = optionalTimeParam(q.get('to'), '结束时间 to')
  const skuId = strictPositiveIntParam(q.get('sku_id'), '商品 ID')
  const locId = strictPositiveIntParam(q.get('loc_id'), '库位 ID')
  const pool = optionalEnumParam(q.get('pool'), ['PO', 'OH', 'SO'], '库存池')
  const docType = optionalEnumParam(q.get('doc_type'), Object.keys(DOC_TYPES), '单据类型')
  if (from) add('l.at >= ?', from)
  if (to) add('l.at <= ?', to)
  if (skuId != null) add('l.sku_id = ?', skuId)
  if (locId != null) add('l.loc_id = ?', locId)
  if (pool) add('l.pool = ?', pool)
  if (docType) add('d.doc_type = ?', docType)
  if (q.get('reason')) add('l.reason = ?', q.get('reason'))
  const rows = await all(`SELECT l.*, d.doc_no, d.doc_type, p.name AS partner_name, p.kind AS partner_kind,
                           s.code AS sku_code, s.name AS sku_name,
                           s.unit, s.spec, lc.code AS loc_code, lc.name AS loc_name
                    FROM stock_ledger l
                    JOIN documents d ON d.id = l.document_id
                    LEFT JOIN partners p ON p.id = d.partner_id
                    JOIN skus s ON s.id = l.sku_id
                    JOIN locations lc ON lc.id = l.loc_id
                    ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''}
                    ORDER BY l.at DESC, l.id DESC LIMIT 5000`, ...args)
  return {
    rows: rows.map(r => ({ ...r, delta_i: Number(r.delta_i), delta: fmtQty(r.delta_i), at_text: showTime(r.at) })),
    total: rows.length,
    note: rows.length === 5000 ? '结果已达 5000 条上限，请缩小时间区间' : ''
  }
}

/**
 * 流水四段汇总（v1.0.10）：期初 / 本期增加 / 本期减少 / 期末。
 * 全部走 SQL SUM 聚合，不受 queryLedger 的 5000 条上限影响。
 * 边界口径：期初 = at < from；期末 = at <= to（未给 to 则取 stock_balance 当前值）；
 *           增减 = [from, to] 区间的正 / 负流水。故 期末 = 期初 + 增 − 减 恒成立。
 */
async function queryLedgerSummary (url) {
  const q = url.searchParams
  const skuId = strictPositiveIntParam(q.get('sku_id'), '商品 ID', { required: true })
  const locId = strictPositiveIntParam(q.get('loc_id'), '库位 ID', { required: true })
  const pool = optionalEnumParam(q.get('pool'), ['PO', 'OH', 'SO'], '库存池')
  if (!pool) throw new ApiError('四段汇总必须指定商品、库位和库存池', 400)
  const from = optionalTimeParam(q.get('from'), '开始时间 from') || ''
  const to = optionalTimeParam(q.get('to'), '结束时间 to') || ''
  const docType = optionalEnumParam(q.get('doc_type'), Object.keys(DOC_TYPES), '单据类型')
  const reason = String(q.get('reason') || '').trim()

  // 净额口径：四段与列表共用同一套「完整历史→净额组→代表行动作」规则；
  // 单据类型与动作筛选也必须作用在同一组代表行上，否则旁边等式会混入列表已过滤掉的单据。
  if (q.get('exclude_noise') === '1') {
    const rows = await all(`${LEDGER_SELECT} WHERE l.sku_id = ? AND l.loc_id = ? AND l.pool = ? ORDER BY l.id`, skuId, locId, pool)
    let groups = netLedgerGroups(rows)
    if (docType) groups = groups.filter(g => g.doc_type === docType)
    if (reason) groups = groups.filter(g => g.reason === reason)
    const s = summarizeNetGroups(groups, from, to)
    return {
      sku_id: skuId, loc_id: locId, pool, from, to,
      doc_type: docType, reason,
      opening_i: s.opening, plus_i: s.plus, minus_i: s.minus, closing_i: s.closing,
      balanced: s.balanced,
      basis: 'net',
      groups: groups.length,
      generated_at: nowIso()
    }
  }
  // 原始流水口径：列表按 l.* + d.doc_type + l.reason 过滤，汇总的期初/增减/期末必须套用完全相同的条件。
  const base = ['l.sku_id = ?', 'l.loc_id = ?', 'l.pool = ?']
  const baseArgs = [skuId, locId, pool]
  if (docType) { base.push('d.doc_type = ?'); baseArgs.push(docType) }
  if (reason) { base.push('l.reason = ?'); baseArgs.push(reason) }
  const sum = async (expr, conds, args) => Number((await get(
    `SELECT COALESCE(SUM(${expr}),0) n FROM stock_ledger l JOIN documents d ON d.id = l.document_id WHERE ${[...base, ...conds].join(' AND ')}`,
    ...baseArgs, ...args))?.n || 0)
  const range = [], rangeArgs = []
  if (from) { range.push('l.at >= ?'); rangeArgs.push(from) }
  if (to) { range.push('l.at <= ?'); rangeArgs.push(to) }
  const opening = from ? await sum('l.delta_i', ['l.at < ?'], [from]) : 0
  const closing = to
    ? await sum('l.delta_i', ['l.at <= ?'], [to])
    : (docType || reason
      ? await sum('l.delta_i', [], [])
      : Number((await get(`SELECT COALESCE(${ { PO: 'po_i', OH: 'oh_i', SO: 'so_i' }[pool] },0) n FROM stock_balance WHERE sku_id=? AND loc_id=?`, skuId, locId))?.n || 0))
  const plus = await sum('l.delta_i', [...range, 'l.delta_i > 0'], rangeArgs)
  const minus = -(await sum('l.delta_i', [...range, 'l.delta_i < 0'], rangeArgs))
  return {
    sku_id: skuId, loc_id: locId, pool, from, to,
    doc_type: docType, reason,
    opening_i: opening, plus_i: plus, minus_i: minus, closing_i: closing,
    balanced: closing === opening + plus - minus,
    basis: 'raw',
    generated_at: nowIso()
  }
}

// ============================================================
// 备份：呼应「本地反向拉取」设计，观察者亦可下载（规则22）
// ============================================================
const EXPORT_TABLES = ['meta', 'categories', 'partners', 'drivers', 'skus', 'locations', 'users', 'periods', 'period_opening',
  'period_anchors', 'documents', 'doc_lines', 'stock_ledger', 'stock_balance', 'audit_log',
  // v1.0.62：补齐此前遗漏的 14 张表（仅 sessions 因登录会话敏感且不可归档而有意排除）
  'sku_parents', 'sku_photos', 'sku_change_log', 'stock_monitor', 'product_combo', 'portal_items',
  'asset_categories', 'asset_items', 'asset_item_photos', 'assets', 'asset_docs', 'asset_doc_lines',
  'asset_ledger', 'asset_changes', 'asset_photos', 'asset_seq',
  'asset_stocktakes', 'asset_stocktake_lines', 'asset_inspection_reviews']
const SNAPSHOT_PAGE_SIZE = Math.max(20, Math.min(1000, Number(process.env.SNAPSHOT_PAGE_SIZE || 200)))
const SNAPSHOT_MAX_BYTES = Math.max(1024 * 1024, Number(process.env.WMS_SNAPSHOT_MAX_BYTES || 256 * 1024 * 1024))
// 复合主键/业务键表的稳定 keyset 分页；其余表均按 id。
const SNAPSHOT_KEYS = {
  meta: ['key'],
  sku_parents: ['child_id', 'parent_id'],
  stock_balance: ['sku_id', 'loc_id'],
  stock_monitor: ['sku_id', 'loc_id'],
  period_opening: ['period_id', 'sku_id', 'loc_id'],
  period_anchors: ['period_id', 'loc_id'],
  asset_seq: ['key']
}
const SNAPSHOT_PHOTOS = new Set(['sku_photos', 'asset_photos', 'asset_item_photos'])
const SNAPSHOT_PHOTO_KEYS = { sku_photos: 'sku_id', asset_photos: 'asset_id', asset_item_photos: 'item_id' }

function snapshotRowOut (table, row) {
  const out = {}
  for (const [k, v] of Object.entries(row)) {
    // TIMESTAMPTZ → 带 +08:00 的上海时间文本；其余值原样。照片 BYTEA 不进入 JSON（见查询列）。
    out[k] = (v != null && (k === 'at' || k.endsWith('_at'))) ? businessDateTimeIso(v) : v
  }
  if (SNAPSHOT_PHOTOS.has(table)) { out.data_omitted = true; out.data_bytes = Number(row.size || 0) }
  return out
}

/**
 * 流式 JSON 归档：
 *   - 独立 REPEATABLE READ READ ONLY 事务 + 每表 keyset 分页，避免跨表不同时点与一次性全表载入；
 *   - 边查边写临时文件、边算 SHA-256，单次只保留一页与单行字符串，内存与数据库总量解耦；
 *   - 照片只导出元数据（data_omitted），二进制原图请用 .dump 恢复/归档；总字节有硬上限。
 */
async function exportSnapshot () {
  const generatedAt = nowIso()
  const filenameStamp = businessFileStamp(generatedAt)
  const tmp = path.join(os.tmpdir(), `wms-snapshot-${process.pid}-${crypto.randomBytes(8).toString('hex')}.json`)
  const cleanup = () => { try { fs.rmSync(tmp, { force: true, maxRetries: 3, retryDelay: 50 }) } catch {} }
  const hash = crypto.createHash('sha256')
  let size = 0
  const stream = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600, highWaterMark: 64 * 1024 })
  let streamErr = null
  stream.on('error', e => { streamErr = e })
  const write = async text => {
    if (streamErr) throw streamErr
    const n = Buffer.byteLength(text, 'utf8')
    if (size + n > SNAPSHOT_MAX_BYTES) {
      throw new ApiError(`JSON 归档超过上限 ${Math.round(SNAPSHOT_MAX_BYTES / 1048576)}MB：请改用完整 .dump 备份/恢复`, 413, { code: 'SNAPSHOT_TOO_LARGE', max_bytes: SNAPSHOT_MAX_BYTES })
    }
    size += n
    hash.update(text, 'utf8')
    await new Promise((resolve, reject) => stream.write(text, err => err ? reject(err) : resolve()))
  }
  let client = null
  try {
    client = await db.connect()
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await write('{\n  "format": "warehouse-snapshot/v2",\n  "timezone": ' + JSON.stringify(BUSINESS_TIME_ZONE) +
      ',\n  "generated_at": ' + JSON.stringify(businessDateTimeIso(generatedAt)) +
      ',\n  "note": ' + JSON.stringify('全量业务表只读归档（不含 sessions；users 仅 4 个非敏感字段；sku_photos/asset_photos/asset_item_photos 仅元数据并标记 data_omitted，不包含图片字节）。仅供查阅/归档，不能用于恢复；完整恢复及图片归档请使用 .dump。') +
      ',\n  "data": {\n')
    for (let ti = 0; ti < EXPORT_TABLES.length; ti++) {
      const table = EXPORT_TABLES[ti]
      if (ti) await write(',\n')
      await write('    ' + JSON.stringify(table) + ': [')
      const cols = table === 'users'
        ? 'id, username, display_name, role'
        : SNAPSHOT_PHOTOS.has(table)
            ? `id, ${SNAPSHOT_PHOTO_KEYS[table] || 'sku_id'}, mime, size, width, height, original_name, created_by, created_at`
            : '*'
      const keys = SNAPSHOT_KEYS[table] || ['id']
      let pageNo = 0
      let last = null
      while (true) {
        let sql, args
        if (!last) {
          sql = `SELECT ${cols} FROM ${table} ORDER BY ${keys.join(', ')} LIMIT $1`
          args = [SNAPSHOT_PAGE_SIZE]
        } else if (keys.length === 1) {
          sql = `SELECT ${cols} FROM ${table} WHERE ${keys[0]} > $1 ORDER BY ${keys[0]} LIMIT $2`
          args = [last[0], SNAPSHOT_PAGE_SIZE]
        } else {
          const ph = keys.map((_, i) => `$${i + 1}`).join(', ')
          sql = `SELECT ${cols} FROM ${table} WHERE (${keys.join(', ')}) > (${ph}) ORDER BY ${keys.join(', ')} LIMIT $${keys.length + 1}`
          args = [...last, SNAPSHOT_PAGE_SIZE]
        }
        const r = await client.query(sql, args)
        const rows = r.rows || []
        if (!rows.length) break
        for (const row of rows) {
          await write((pageNo === 0 ? '\n      ' : ',\n      ') + JSON.stringify(snapshotRowOut(table, row)))
          pageNo++
        }
        const tail = rows[rows.length - 1]
        last = keys.map(k => tail[k])
        if (rows.length < SNAPSHOT_PAGE_SIZE) break
      }
      await write(pageNo ? '\n    ]' : ']')
    }
    await write('\n  }\n}\n')
    await new Promise((resolve, reject) => stream.end(err => err ? reject(err) : resolve()))
    await client.query('COMMIT')
    return { path: tmp, size, sha256: hash.digest('hex'), generatedAt, filenameStamp, cleanup }
  } catch (e) {
    try { stream.destroy() } catch {}
    if (client) { try { await client.query('ROLLBACK') } catch {} }
    cleanup()
    throw e
  } finally {
    if (client) client.release()
  }
}

// ---- v0.8：物理快照备份 / 恢复 ----
// 完整数据库 dump 与 JSON 快照包含凭证/全量业务数据：备份到本地/服务器、下载、校验、恢复全部管理员专属；
// 观察者只可在日志页查看备份列表元数据，不触发 pg_dump，也不能领取每日自动备份（login / daily-backup 已按角色拦截）。
async function backupCreate (user) {
  const b = await createBackup('manual')
  await audit(user.username, 'BACKUP_CREATE', 'backup', b.name, {
    kind: b.kind, size: b.size, sha256: b.sha256, verify: verifySummary(b.verify)
  })
  return {
    ok: true,
    message: `已备份到服务器：${b.name}（${(b.size / 1024).toFixed(1)} KB，${verifySummary(b.verify)}）`,
    backup: b
  }
}

/** 给已有备份补做全量校验（历史备份、或怀疑某份文件时手动触发） */
async function backupVerify (body, user) {
  const file = await safeBackupPath(String(body.name || ''))
  if (!file) throw new ApiError('备份文件名不合法')
  const v = await verifyAndStamp(file)
  await audit(user.username, 'BACKUP_VERIFY', 'backup', body.name, {
    ok: v.ok, tables: v.tables, total_rows: v.total_rows, problems: v.problems.slice(0, 3)
  })
  return { ok: true, verify: v, message: `${body.name}：${verifySummary(v)}` }
}

async function backupList () {
  return { ok: true, backups: await listBackups(), dir: BACKUP_DIR, retention_days: RETENTION_DAYS }
}

async function backupDownload (body, user) {
  const file = await safeBackupPath(String(body.name || ''))
  if (!file) throw new ApiError('备份文件名不合法')
  if (!fs.existsSync(file)) throw new ApiError('备份文件不存在', 404)
  // 只交付通过校验的完整备份；历史无旁挂先补校验，半成品/损坏件 409 拒绝。
  let side = readSidecar(file)
  if (!side?.ok) {
    const verified = await verifyAndStamp(file)
    if (!verified.ok) throw new ApiError(`该备份未通过校验，拒绝下载：${verifySummary(verified)}`, 409, { code: 'BACKUP_INVALID' })
    side = readSidecar(file)
  }
  const st = fs.statSync(file)
  if (!st.isFile() || !st.size) throw new ApiError('备份文件为空或不可读取', 409)
  const unpin = pinBackupForTransfer(body.name)
  try {
    await audit(user.username, 'BACKUP_DOWNLOAD', 'backup', body.name, { size: st.size, sha256: side?.sha256 || '' })
  } catch (e) { unpin(); throw e }
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${body.name}"`,
    'Cache-Control': 'no-store',
    ...(side?.sha256 ? { 'X-Backup-SHA256': side.sha256, 'X-Content-Integrity': `sha256=${side.sha256}` } : {})
  }
  // 流式发送：不再整文件读入 Node 内存；响应结束/中断时释放 pin。
  return { __streamFile: file, __size: st.size, __cleanup: unpin, __headers: headers }
}

const LEDGER_LIMIT_DEFAULT = 500
const LEDGER_LIMIT_MAX = 1000
const LEDGER_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

function parseLedgerTime (raw, label) {
  const text = String(raw ?? '').trim()
  if (!LEDGER_ISO_RE.test(text)) throw new ApiError(`${label} 必须是带时区的 ISO 时间（如 2026-12-01T00:00:00.000Z 或 +08:00）`, 400)
  try { return new Date(parseInstantStrict(text)).toISOString() } catch { throw new ApiError(`${label} 不是合法时间`, 400) }
}

function encodeLedgerCursor (row) {
  const at = row?.at instanceof Date ? row.at.toISOString() : new Date(String(row?.at)).toISOString()
  const id = Number(row?.id)
  return 'c1.' + Buffer.from(JSON.stringify([at, id]), 'utf8').toString('base64url')
}

function parseLedgerCursor (raw, label) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  if (!text.startsWith('c1.')) return { at: parseLedgerTime(text, label), id: null }
  let arr
  try {
    arr = JSON.parse(Buffer.from(text.slice(3), 'base64url').toString('utf8'))
  } catch {
    throw new ApiError(`${label} 游标不合法`, 400)
  }
  if (!Array.isArray(arr) || arr.length !== 2) throw new ApiError(`${label} 游标不合法`, 400)
  const [atRaw, idRaw] = arr
  const at = parseLedgerTime(atRaw, label)
  const id = Number(idRaw)
  if (!Number.isSafeInteger(id) || id < 0) throw new ApiError(`${label} 游标不合法`, 400)
  return { at, id }
}

export function parseLedgerQuery (searchParams) {
  const sinceRaw = searchParams.get('since')
  const since = sinceRaw == null || sinceRaw.trim() === '' ? null : parseLedgerTime(sinceRaw, 'since')
  const limitRaw = searchParams.get('limit')
  let limit = LEDGER_LIMIT_DEFAULT
  if (limitRaw != null && limitRaw.trim() !== '') {
    const text = limitRaw.trim()
    if (!/^\d+$/.test(text)) throw new ApiError('limit 必须是 1 到 1000 的整数', 400)
    limit = Number(text)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LEDGER_LIMIT_MAX) {
      throw new ApiError('limit 必须是 1 到 1000 的整数', 400)
    }
  }
  return {
    since,
    after: parseLedgerCursor(searchParams.get('after'), 'after'),
    before: parseLedgerCursor(searchParams.get('before'), 'before'),
    limit
  }
}

async function backupLedger (url) {
  const q = parseLedgerQuery(url.searchParams)
  const where = [], args = []
  if (q.since) { where.push('at > ?'); args.push(q.since) }
  if (q.after) {
    if (q.after.id == null) { where.push('at > ?'); args.push(q.after.at) }
    else { where.push('(at > ? OR (at = ? AND id > ?))'); args.push(q.after.at, q.after.at, q.after.id) }
  }
  if (q.before) {
    if (q.before.id == null) { where.push('at < ?'); args.push(q.before.at) }
    else { where.push('(at < ? OR (at = ? AND id < ?))'); args.push(q.before.at, q.before.at, q.before.id) }
  }
  const backward = Boolean(q.before && !q.after)
  const sql = `SELECT * FROM stock_ledger${where.length ? ' WHERE ' + where.join(' AND ') : ''}
    ORDER BY at ${backward ? 'DESC' : 'ASC'}, id ${backward ? 'DESC' : 'ASC'} LIMIT ?`
  const raw = await all(sql, ...args, q.limit + 1)
  const hasMore = raw.length > q.limit
  let rows = raw.slice(0, q.limit)
  if (backward) rows = rows.slice().reverse()
  return {
    rows,
    limit: q.limit,
    has_more: hasMore,
    next_after: rows.length ? encodeLedgerCursor(rows[rows.length - 1]) : null,
    next_before: rows.length ? encodeLedgerCursor(rows[0]) : null
  }
}

async function backupRestore (body, user) {
  // 互斥、在途请求排空与跨进程 advisory 栅栏由 handleApi 外层统一抢占；此处只执行业务恢复。
  {
    const file = await safeBackupPath(String(body.name || ''))
    if (!file) throw new ApiError('备份文件名不合法')
    // 恢复会替换主库连接，审计日志必须在重开后写，否则这条 write 会随旧连接丢失
    invalidateFamilyCache() // 新库的父子关系可能完全不同
    // 恢复前把全量校验结论落一次盘：不过就直接 409 拒绝，不能让残缺备份覆盖生产
    const verify = await verifyAndStamp(file)
    if (!verify.ok) {
      throw new ApiError(`备份未通过全量校验，拒绝恢复：${verifySummary(verify)}`, 409)
    }
    // 上面已做过全量校验；把条目数一并传入，restoreDatabase 不再重复 inspect + verifyAndStamp。
    const r = await restoreDatabase(file, { preverified: true, entries: verify.entries || 0, verify })
    // 恢复把口令、角色、封禁状态一起换回了备份时点，但库里持久化的会话还是按旧库发的：
    // 备份后被改过密 / 封禁 / 降权的账号，不注销的话还能凭旧会话继续操作到过期为止。
    // 整库被替换，没有哪个旧会话可信，全部作废（包括操作者自己），一律重新登录。
    // 必须紧跟恢复、排在 migrateCompat 之前：迁移一旦抛错（更旧的备份缺列），
    // 库已经换了而旧会话全部存活，等于给旧口令留了后门。
    const dropped = await clearAllSessions()
    try {
      // 备份里的表结构是备份时点的：恢复旧备份后可能缺 users.banned 这类后来加的列，
      // 不补的话登录 / 账号列表会当场 42703，而界面已经提示「恢复成功」。
      await migrateCompat()
    } catch (e) {
      await rollbackAfterRestoreFailure(r, e)
      // 回滚把恢复前的库（连同旧会话表）换了回来，同样必须清掉，否则旧 token 复活
      await clearAllSessions()
      throw new ApiError(`恢复后数据结构迁移失败，已自动回滚到恢复前状态：${e.message}`, 500)
    }
    await audit(user.username, 'BACKUP_RESTORE', 'backup', body.name, {
      schema_version: r.info.schema_version, safety_backup: r.safety.name, sessions_cleared: dropped,
      verify: r.verify_summary
    })
    return { ok: true, message: `已从「${body.name}」恢复（${r.verify_summary}）；恢复前的库已另存为 ${r.safety.name}。所有账号需重新登录`, info: r.info, safety: r.safety, verify: r.verify, relogin_required: true }
  }
}

async function rollbackAfterRestoreFailure (r, cause) {
  try {
    await rollbackToSafety(r.safety.name)
  } catch (e) {
    throw new ApiError(`恢复后数据结构迁移失败，且自动回滚失败，请立即用 ${r.safety.name} 手工回滚：${e.message}（原错误：${cause.message}）`, 500)
  }
}

/** 清空 sessions 表（恢复备份 / 回滚后用）。老备份可能还没有 sessions 表，视为 0 条。 */
async function clearAllSessions () {
  try {
    const r = await run('DELETE FROM sessions')
    return Number(r?.changes || 0)
  } catch (e) {
    if (e?.code === '42P01') return 0 // undefined_table：老备份没有 sessions 表
    throw e
  }
}

// ============================================================
// 备份到本地：直接把 pg_dump 的字节流回给浏览器，服务器不留文件
// ------------------------------------------------------------
// 用户的诉求是「本机要一份」，服务器不需要为此多一份再占 45 天留存额度，
// 所以这里走 stdout 而不是 createBackup()——落盘的只有服务器端备份。
// 只保留 PostgreSQL 自定义格式 .dump；旧双格式导出与 zip 中转已整体删除。
// ============================================================
async function backupDownloadLocal (user) {
  // 不落盘的备份同样要过全量校验，不过就抛错，绝不把残缺文件交给用户
  const dump = await dumpToTempFile()
  const name = backupFileName('local')
  try {
    await audit(user.username, 'BACKUP_LOCAL', 'backup', name, { size: dump.size, sha256: dump.sha256, verify: verifySummary(dump.verify) })
    return { __streamFile: dump.path, __size: dump.size, __cleanup: dump.cleanup, __headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
      ...(dump.sha256 ? { 'X-Backup-SHA256': dump.sha256, 'X-Content-Integrity': `sha256=${dump.sha256}` } : {}),
      // 响应头只能是 ASCII，中文结论放审计日志与前端文案里
      'X-Backup-Verify': dump.verify.ok ? `ok; tables=${dump.verify.tables}; rows=${dump.verify.total_rows}` : 'fail'
    } }
  } catch (e) {
    dump.cleanup()
    throw e
  }
}

// ---- OSS 异地备份状态：每日备份日报（含无改动跳过与失败原因）+ OSS 占用 + 恢复演练提醒 ----
async function ossBackupStatus () {
  return getOssStatus({ env: process.env })
}

async function ossDailyAck (body, user) {
  const date = String(body?.date || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ApiError('日期格式应为 YYYY-MM-DD')
  if (!getDailyReport(date, { stateDir: process.env.WMS_INSTANCE_STATE_DIR || process.env.BACKUP_DIR || undefined })) {
    throw new ApiError('该日期的 OSS 备份日报不存在', 404)
  }
  const out = ackDailyReport(date, user.username, { now: new Date() })
  await audit(user.username, 'OSS_DAILY_ACK', 'backup', date, { date, severity: out.ack.severity })
  return { ok: true, message: `已确认 ${date} 的 OSS 备份日报`, date, ack: out.ack }
}

// ============================================================
// 路由分发
// ============================================================
async function handleApiInner (req, url, body) {
  const method = req.method
  const path = url.pathname
  const publicPath = path === '/api/login'
  // Cookie 会自动随同源请求发送：写操作额外校验 Origin / Sec-Fetch-Site，Bearer 脚本调用不受影响。
  assertSameOriginWrite(req, { exempt: publicPath })
  // 必须在 auth() 之前：auth() 会 touch 会话，探针自身不能续期。
  if (path === '/api/auth/session-status' && method === 'GET') return sessionStatus(req.headers)
  const user = publicPath ? null : await auth(req.headers)
  let m

  // tier2 只进中转页：WMS 的任何接口对 tier2 一律「不存在」。
  // 故意回 404 而不是 403 —— 403 等于告诉对方「这里有资源，只是你不能看」。
  if (user?.tier === 'tier2' && !TIER2_PATHS.some(re => re.test(path))) {
    throw new ApiError(`未知接口 ${path}`, 404)
  }

  if (path === '/api/login' && method === 'POST') return login(body, req)
  // 改密接口：任何已登录用户可改自己口令（管理员首登尚未改密时必须能调用）
  if (path === '/api/auth/change-pin' && method === 'POST') return changePin(body, user)
  if (path === '/api/auth/logout' && method === 'POST') return logout(req, user)
  // 后端硬锁：管理员仍用初始口令时，除改密外任何接口都拒绝——「否则不允许其他操作」
  if (user?.must_change_pin) throw new ApiError('必须先修改初始口令才能继续操作', 428)
  if (path === '/api/auth/daily-backup' && method === 'POST') return claimDailyBackup(user)

  // 中转页项目清单：tier2 唯一的业务入口；放在 requireAdmin 之前，tier2 没有管理员权限也要能用。
  // 读：所有已登录账号（含 tier1 观察者）；写（增 / 删）：管理员或 tier2 —— 普通观察者只读，不能改清单。
  if (path === '/api/portal/items' && method === 'GET') return portalItems()
  if ((path === '/api/portal/items' && method === 'POST') ||
      (/^\/api\/portal\/items\/\d+$/.test(path) && method === 'DELETE')) {
    if (!(user.role === 'admin' || user.tier === 'tier2')) {
      throw new ApiError('观察者权限：只读，无法修改中转页项目', 403)
    }
  }
  if (path === '/api/portal/items' && method === 'POST') return createPortalItem(body, user)
  if ((m = path.match(/^\/api\/portal\/items\/(\d+)$/)) && method === 'DELETE') {
    return deletePortalItem(Number(m[1]), user)
  }

  if (path === '/api/bootstrap' && method === 'GET') return await bootstrap(user)
  if (path === '/api/documents/archive' && method === 'GET') return documentsArchive(url)
  // 备份列表 / 流水查询 = 只读元数据，观察者可用。
  // 但「生成 / 下载 / 导出」会写出或取走完整快照（含 users 表 PIN 哈希），管理员专属，
  // 已移到下方 requireAdmin 之后——只读账号不得触发 pg_dump 或拿走转储。
  if (path === '/api/backup/list' && method === 'GET') return backupList()
  if (path === '/api/backup/ledger' && method === 'GET') return backupLedger(url)
  // OSS 异地备份状态（日报/占用/演练提醒）只读，所有已登录账号可查看；确认回执在 requireAdmin 之后。
  if (path === '/api/backup/oss-status' && method === 'GET') return ossBackupStatus()
  // 账号读取：管理员读取全部；观察者仅返回本人这一行（listUsers 内部按角色行级限制）。
  if (path === '/api/users' && method === 'GET') return listUsers(user)
  if (path === '/api/query/balance' && method === 'GET') return queryBalance(url)
  if (path === '/api/query/ledger' && method === 'GET') return queryLedger(url)
  if (path === '/api/query/ledger-summary' && method === 'GET') return queryLedgerSummary(url)
  // 监控 / 商品组合模式查询 = 只读，观察者可用（同导出口径）
  if (path === '/api/monitor' && method === 'GET') return { rows: await monitorRows() }
  if (path === '/api/combos' && method === 'GET') return listCombos()
  // 资产模块全量读取：观察者也可看（只读）
  if (path === '/api/assets/state' && method === 'GET') return assetState(user)
  // 资产类别 / 资产名称（基础资料）：观察者也可看（只读）
  if (path === '/api/assets/masters' && method === 'GET') return assetMasters()
  if ((m = path.match(/^\/api\/assets\/item-photos\/(\d+)$/)) && method === 'GET') return getAssetItemPhoto(Number(m[1]))
  // 资产照片原图：观察者同样可看（只读），鉴权仍走 Bearer
  if ((m = path.match(/^\/api\/assets\/photos\/(\d+)$/)) && method === 'GET') return getAssetPhoto(Number(m[1]))
  if ((m = path.match(/^\/api\/skus\/photos\/(\d+)$/)) && method === 'GET') return getSkuPhoto(Number(m[1]))
  // 管理员专属的 GET 只保留纯读取接口（商品更改记录）；备份导出 / 下载 / 本地转储
  // 会触发 pg_dump 或写审计，已统一改为 POST，由上面的 Cookie CSRF 校验覆盖。
  const adminGetPatterns = [/^\/api\/masters\/sku\/\d+\/history$/]
  if (method === 'GET' && !adminGetPatterns.some(re => re.test(path))) {
    throw new ApiError(`未知接口 ${path}`, 404)
  }

  await requireAdmin(user)

  // 商品更改记录（管理员编辑对话框下方时间线）：改动人 / 时间 / 期间 / 改动内容。
  if ((m = path.match(/^\/api\/masters\/sku\/(\d+)\/history$/)) && method === 'GET') return skuHistory(Number(m[1]))

  // 账号管理写操作：新增 / 编辑 / 停用 / 重置密码 / 改组别全部管理员专属（观察者改自己密码走 /api/auth/change-pin）
  if (path === '/api/users' && method === 'POST') return createUser(body, user)
  // 旧的 updateSelf / renameUser 非事务兼容路由已退场：所有账号编辑统一走下方 updateUser 事务实现。
  if ((m = path.match(/^\/api\/users\/(\d+)$/)) && method === 'PUT') {
    return updateUser(Number(m[1]), body, user)
  }
  if ((m = path.match(/^\/api\/users\/(\d+)\/ban$/)) && method === 'POST') {
    return setUserBanned(Number(m[1]), body, user)
  }
  if ((m = path.match(/^\/api\/users\/(\d+)\/reset-pin$/)) && method === 'POST') {
    return resetUserPin(Number(m[1]), body, user)
  }
  if ((m = path.match(/^\/api\/users\/(\d+)\/pin$/)) && method === 'POST') {
    return setUserPin(Number(m[1]), body, user)
  }
  if ((m = path.match(/^\/api\/users\/(\d+)\/tier$/)) && method === 'POST') {
    return setUserTier(Number(m[1]), body, user)
  }

  // 备份生成 / 下载 / 导出：会取走完整快照（含凭证表），管理员专属
  // 这三个接口有真实资源副作用（pg_dump / 全量快照 / 写审计），禁止 GET：
  // Cookie 鉴权的跨站顶层 GET 导航会携带 SameSite=Lax Cookie，且浏览器不要求预检。
  if (path === '/api/backup/export' && method === 'POST') {
    const s = await exportSnapshot()
    try {
      await audit(user.username, 'BACKUP_EXPORT', 'backup', '', { sha256: s.sha256, size: s.size, format: 'warehouse-snapshot/v2-stream' })
    } catch (e) { s.cleanup(); throw e }
    return { __streamFile: s.path, __size: s.size, __cleanup: s.cleanup, __headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="warehouse-snapshot-${s.filenameStamp}.json"`,
      'Cache-Control': 'no-store',
      'X-Generated-At': s.generatedAt,
      'X-Checksum-SHA256': s.sha256,
      'X-Snapshot-Format': 'warehouse-snapshot/v2-stream'
    } }
  }
  if (path === '/api/backup/create' && method === 'POST') return backupCreate(user)
  // 给历史备份补做全量校验（老备份没有校验结论，界面「校验」按钮触发）
  if (path === '/api/backup/verify' && method === 'POST') return backupVerify(body, user)
  if (path === '/api/backup/download' && method === 'POST') return backupDownload(body, user)
  // 备份到本地：只回字节、不落服务器盘（工作台「备份管理 → 备份到本地」）
  if (path === '/api/backup/local' && method === 'POST') return backupDownloadLocal(user)
  // 恢复会改变核心库，管理员专属。（上传 / 载入接口已下线）
  if (path === '/api/backup/restore' && method === 'POST') return backupRestore(body, user)
  if (path === '/api/backup/oss-daily/ack' && method === 'POST') return ossDailyAck(body, user)

  if ((m = path.match(/^\/api\/(skus|locations|categories|partners|drivers)$/)) && method === 'POST') {
    return createMaster(m[1], body, user)
  }
  // v1.0.27：司机编辑（姓名 / 车牌号 / 电话）。报告不存司机快照，改这三项没有历史回溯风险。
  if ((m = path.match(/^\/api\/drivers\/(\d+)$/)) && method === 'PUT') {
    return updateDriver(Number(m[1]), body, user)
  }
  // v0.12：基础资料批量导入（管理员专属，观察者走不到这里）
  // v0.15 库存监控：写操作管理员专属（观察者已在上方 requireAdmin 处被拦下）
  if (path === '/api/monitor' && method === 'POST') return setMonitor(body, user)
  if (path === '/api/monitor' && method === 'DELETE') return removeMonitor(body, user)
  // 商品组合模式：管理员增删改
  if (path === '/api/combos' && method === 'POST') return createCombo(body, user)
  if ((m = path.match(/^\/api\/combos\/(\d+)$/))) {
    const id = Number(m[1])
    if (method === 'PUT') return updateCombo(id, body, user)
    if (method === 'DELETE') return deleteCombo(id, user)
  }

  if (path === '/api/masters/import' && method === 'POST') return importMasters(body.kind, body.rows, user)
  if (path === '/api/masters/active' && method === 'POST') return setMasterActive(body, user)
  if (path === '/api/masters/categories/reorder' && method === 'POST') return reorderCategories(body, user)
  if (path === '/api/masters/skus/reorder' && method === 'POST') return reorderSkus(body, user)
  if ((m = path.match(/^\/api\/masters\/sku\/(\d+)$/))) {
    const skuId = Number(m[1])
    if (method === 'PUT') return updateSku(skuId, user, body)
    if (method === 'DELETE') return deleteSku(skuId, user)
  }
  // 资产模块写操作：管理员专属（观察者在上方 requireAdmin 已被拦下）
  if (path === '/api/assets' && method === 'POST') return createAsset(body, user)
  if ((m = path.match(/^\/api\/assets\/(\d+)$/)) && method === 'PATCH') {
    return editAsset(Number(m[1]), body.set || {}, body.reason, user)
  }
  if ((m = path.match(/^\/api\/assets\/(\d+)\/inspection-review$/)) && method === 'POST') {
    return reviewAssetInspection(Number(m[1]), body, user)
  }
  if (path === '/api/assets/docs' && method === 'POST') return createAssetDoc(body, user)
  if ((m = path.match(/^\/api\/assets\/(\d+)\/return$/)) && method === 'POST') {
    return returnAsset({ ...body, assetId: Number(m[1]) }, user)
  }
  if (path === '/api/assets/stocktakes' && method === 'POST') return createAssetStocktake(body, user)
  if ((m = path.match(/^\/api\/assets\/stocktakes\/(\d+)$/)) && method === 'PATCH') {
    return saveAssetStocktake(Number(m[1]), body, user)
  }
  if ((m = path.match(/^\/api\/assets\/stocktakes\/(\d+)\/confirm$/)) && method === 'POST') {
    return confirmAssetStocktake(Number(m[1]), user)
  }
  if ((m = path.match(/^\/api\/assets\/stocktakes\/(\d+)$/)) && method === 'DELETE') {
    return deleteAssetStocktake(Number(m[1]), user)
  }
  if (path === '/api/assets/categories' && method === 'POST') return createAssetCategory(body, user)
  if ((m = path.match(/^\/api\/assets\/categories\/(\d+)$/)) && method === 'PATCH') {
    return updateAssetCategory(Number(m[1]), body, user)
  }
  if (path === '/api/assets/items' && method === 'POST') return createAssetItem(body, user)
  if (path === '/api/assets/items/reorder' && method === 'POST') return reorderAssetItems(body, user)
  if ((m = path.match(/^\/api\/assets\/items\/(\d+)$/)) && method === 'PATCH') {
    return updateAssetItem(Number(m[1]), body, user)
  }
  if (path === '/api/assets/item-photos' && method === 'POST') return uploadAssetItemPhoto(body, user)
  if ((m = path.match(/^\/api\/assets\/item-photos\/(\d+)$/)) && method === 'DELETE') {
    return deleteAssetItemPhoto(Number(m[1]), user)
  }
  if (path === '/api/assets/photos' && method === 'POST') return uploadAssetPhoto(body, user)
  if ((m = path.match(/^\/api\/assets\/photos\/(\d+)$/)) && method === 'DELETE') {
    return deleteAssetPhoto(Number(m[1]), user)
  }
  // 商品图片：上传 / 删除管理员专属；读取在 requireAdmin 之前的 GET 路由
  if (path === '/api/skus/photos' && method === 'POST') return uploadSkuPhoto(body, user)
  if ((m = path.match(/^\/api\/skus\/photos\/(\d+)$/)) && method === 'DELETE') {
    return deleteSkuPhoto(Number(m[1]), user)
  }

  // 盘点工作台专用写入口：PDD 的创建、实盘保存/补商品、确认、删草稿只从这里进入。
  if (path === '/api/stocktakes' && method === 'POST') return createStocktake(body, user)
  if ((m = path.match(/^\/api\/stocktakes\/(\d+)\/counted$/)) && method === 'PUT') {
    return updateStocktake(Number(m[1]), body, user)
  }
  if ((m = path.match(/^\/api\/stocktakes\/(\d+)\/confirm$/)) && method === 'POST') {
    return confirmStocktake(Number(m[1]), user, expectedVersionOf(body))
  }
  if ((m = path.match(/^\/api\/stocktakes\/(\d+)$/)) && method === 'DELETE') {
    return removeStocktake(Number(m[1]), user, expectedVersionOf(body))
  }

  if (path === '/api/documents' && method === 'POST') return createDocument(body, user)
  if (path === '/api/documents/import' && method === 'POST') return importDocuments(body, user)
  if ((m = path.match(/^\/api\/documents\/(\d+)$/))) {
    const id = Number(m[1])
    if (method === 'PUT') return updateDraft(id, body, user)
    if (method === 'DELETE') return removeDraft(id, user, { expectedVersion: expectedVersionOf(body) })
  }
  if ((m = path.match(/^\/api\/documents\/(\d+)\/(confirm|suspend|transfer)$/)) && method === 'POST') {
    const id = Number(m[1])
    return ({ confirm: confirmDocument, suspend: suspendDocument, transfer: transferDocument })[m[2]](id, user, { expectedVersion: expectedVersionOf(body) })
  }
  if (path === '/api/periods/open' && method === 'POST') return openNextPeriod(body, user)

  throw new ApiError(`未知接口 ${method} ${path}`, 404)
}

// ============================================================
// 恢复写栅栏（进程内 + PostgreSQL advisory）：
//   1) 先做鉴权/角色/跨站校验与备份名检查（全部在栅栏之外，未授权请求绝不触碰 restoring 与实例状态文件）；
//   2) 同步复查并抢栅栏 restoring=true，之后到达的普通请求全部 503；
//   3) 已在途的普通 API 请求排空到 activeApiRequests===0（带超时，超时释放栅栏并返回可重试的 503 RESTORE_BUSY）；
//   4) 再取会话级排他 advisory gate，等待其它进程持共享 gate 的库存写事务结束；
//   5) 整个恢复/留底/校验阶段都占住栅栏，完成后清 marker、释放锁并做延迟清理。
// 普通库存写仍持共享事务锁，因此此栅栏不会与既有锁序冲突（恢复不拿其它业务行锁）。
// 注意：从「复查 restoring」到「restoring = true」之间不得出现任何 await，否则会重新打开抢占窗口。
// ============================================================
const RESTORE_DRAIN_TIMEOUT_MS = Math.max(1000, Number(process.env.RESTORE_DRAIN_TIMEOUT_MS || 30000))
let activeApiRequests = 0
let drainWaiters = [] // [{ resolve }]；超时的 waiter 会把自己从队列摘除
function waitForActiveApiDrain (timeoutMs = RESTORE_DRAIN_TIMEOUT_MS) {
  if (activeApiRequests === 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const waiter = { resolve: null }
    const timer = setTimeout(() => {
      const i = drainWaiters.indexOf(waiter)
      if (i >= 0) drainWaiters.splice(i, 1)
      reject(new ApiError('系统有长时操作在途，恢复排空等待超时，请稍后重试', 503, { code: 'RESTORE_BUSY', retryable: true }))
    }, timeoutMs)
    timer.unref?.()
    waiter.resolve = () => { clearTimeout(timer); resolve() }
    drainWaiters.push(waiter)
  })
}
function releaseDrainWaiters () {
  if (activeApiRequests !== 0) return
  const list = drainWaiters
  drainWaiters = []
  for (const w of list) w.resolve()
}

/**
 * Cookie 写请求的同源校验（handleApiInner 与恢复入口前置鉴权共用）。
 * P1-2：缺 Origin 且缺 Sec-Fetch-Site 时默认拒绝（不再默认放行）。
 * Bearer 脚本调用不受影响；同源 WebView / 浏览器写请求必带 Origin 或 Sec-Fetch-Site: same-origin。
 */
function assertSameOriginWrite (req, { exempt = false } = {}) {
  if (exempt) return
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return
  if (String(req.headers.authorization || '').startsWith('Bearer ')) return
  if (!/(?:^|;\s*)wms_session=/.test(String(req.headers.cookie || ''))) return
  const origin = String(req.headers.origin || '')
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase()
  let sameOrigin = false
  if (origin) {
    try { sameOrigin = new URL(origin).host === String(req.headers.host || '') } catch { sameOrigin = false }
  } else if (site) sameOrigin = site === 'same-origin' || site === 'none'
  if (!sameOrigin) throw new ApiError('跨站写请求被拒绝', 403)
}

/**
 * 恢复入口前置鉴权：只读预检（不 touch 会话）、不写实例状态、不碰 restoring。
 * 错误码/顺序与 handleApiInner 同口径：跨站 403 → 未登录 401 → tier2 404 → 待改密 428 → 非管理员 403。
 */
async function authorizeRestoreRequest (req, url) {
  assertSameOriginWrite(req)
  const pre = await preflightAuth(req.headers)
  if (!pre.ok) throw new ApiError(pre.error, 401, pre.extra)
  const user = pre.user
  if (user.tier === 'tier2') throw new ApiError(`未知接口 ${url.pathname}`, 404)
  if (user.must_change_pin) throw new ApiError('必须先修改初始口令才能继续操作', 428)
  if (user.role !== 'admin') throw new ApiError('观察者权限：只读，无法执行写操作', 403)
  return user
}

export async function handleApi (req, url, body) {
  const method = req.method
  const path = url.pathname
  const isRestore = method === 'POST' && path === '/api/backup/restore'
  if (!isRestore) {
    if (restoring) throw new ApiError('系统正在恢复备份，请稍后重试', 503, { maintenance: true, code: 'MAINTENANCE' })
    activeApiRequests++
    try { return await handleApiInner(req, url, body) } finally {
      activeApiRequests--
      releaseDrainWaiters()
    }
  }
  // ① 先鉴权、再碰全局状态：未登录 / 跨站 / 观察者 / tier2 在栅栏之外就被拒，
  //    既不会让普通请求 503，也不会写 .last-restore.json / 清 marker。
  await authorizeRestoreRequest(req, url)
  // ② 备份名合法性是纯本地检查，同样放在栅栏外。
  if (!safeBackupPath(String(body?.name || ''))) throw new ApiError('备份文件名不合法')
  // ③ 上面的 await 期间可能已有别的恢复在跑：同步复查并抢栅栏（到 restoring = true 之间不得有任何 await）。
  if (restoring) throw new ApiError('系统正在恢复备份，请稍后重试', 503, { maintenance: true, code: 'MAINTENANCE' })
  if (restoreInProgress()) throw new ApiError('检测到未收尾的恢复操作，请重启服务完成恢复收尾后再试', 503, { maintenance: true, code: 'RESTORE_INCOMPLETE' })
  restoring = true
  let gate = null
  let succeeded = false
  let runError = null
  const restoreStartedAt = Date.now()
  try {
    await waitForActiveApiDrain(RESTORE_DRAIN_TIMEOUT_MS)
    gate = await db.connect()
    await gate.query('SET statement_timeout = 0')
    await gate.query('SELECT pg_advisory_lock($1, $2)', [STOCK_LOCK_NS.gate, 0])
    // 栅栏内仍走 handleApiInner：保留 auth()/requireAdmin() 作纵深防御，并照常 touch 会话。
    const out = await handleApiInner(req, url, body)
    succeeded = true
    return out
  } catch (e) {
    runError = e
    throw e
  } finally {
    if (gate) {
      try { await gate.query('SELECT pg_advisory_unlock($1, $2)', [STOCK_LOCK_NS.gate, 0]) } catch {}
      try { await gate.query('RESET statement_timeout') } catch {}
      try { gate.release() } catch {}
    }
    clearRestoreMarker()
    restoring = false
    try {
      writeInstanceState('.last-restore.json', {
        time: new Date().toISOString(), finishedAt: new Date().toISOString(),
        ok: succeeded, durationMs: Date.now() - restoreStartedAt,
        backup: String(body?.name || ''), error: runError ? String(runError.message || runError).slice(0, 500) : ''
      })
    } catch (e) { console.error('[instance] 写恢复耗时状态失败：', e?.message || e) }
    if (succeeded) {
      try { cleanupExpiredBackups() } catch (e) { console.error('[backup] 恢复后延迟清理失败：', e?.message || e) }
    }
  }
}
