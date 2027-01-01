#!/usr/bin/env node
// ============================================================
// 备份“变更闸门”：定时备份前先核对数据库自上次成功备份以来有没有写入。
//   没写入（指纹一致）且上次备份的本地/异地副本都有效、未到强制备份时段 → 跳过本次
//   dump 与异地复制（只跑健康检查）；否则照常备份，成功后由 commit 记录新指纹。
//
// 用法（只给 deploy/backup.sh 的 cron 通道用；页面手动备份/恢复前留底不经过这里）：
//   node deploy/backup-change-gate.mjs check   退出码 0=需要备份（已写 pending 指纹），10=可跳过，其余=核对异常（调用方按需要备份处理）
//   node deploy/backup-change-gate.mjs commit  在本地校验通过且（若配置了异地）上传成功后记录新指纹/备份名；失败退出 1
//
// 环境变量：
//   DATABASE_URL                     必填（check 用）
//   BACKUP_DIR / WMS_INSTANCE_STATE_DIR / WMS_BACKUP_RESULT_FILE
//   WMS_BACKUP_CHANGE_GATE           默认 1；设 0 关闭闸门（每次都备份）
//   WMS_BACKUP_FORCE_HOUR            每天强制备份的小时（Asia/Shanghai，默认 3）
//   WMS_BACKUP_FORCE_MAX_AGE_HOURS   距上次成功备份超过多少小时强制备份（默认 24）
//   WMS_OFFSITE_DIR / WMS_OFFSITE_UPLOAD_ARGV_JSON / WMS_OFFSITE_UPLOAD_CMD
//   WMS_BACKUP_LOCAL_ARCHIVE_DIR     校验「上次本地保留的备份」时查看的目录（默认 BACKUP_DIR）；
//                                    OSS-only 半小时通道的 BACKUP_DIR 是临时目录，需把它指向每天本地备份目录
//   WMS_BACKUP_GATE_LOCAL_RETAINED   仅 commit 使用：0 表示本次备份上传成功后本地明文会被删除（状态记 localRetained=false）
//
// 指纹 = 业务表（排除 sessions / audit_log / meta）的 pg_stat_user_tables 增删改计数
//        + 业务表 (oid, relfilenode, relpersistence) 聚合 md5
//        + meta 中业务配置内容 md5（排除 last_seen_at / last_auto_backup_date 两个运维心跳键）
//        + stats_reset。
//       只读查询不增加元组计数；业务表 INSERT/UPDATE/DELETE/DDL 会增加；TRUNCATE/重写换 relfilenode。
//       登录会话续期（sessions.last_active_at）、登录/退出/日报确认审计（audit_log）、
//       访问心跳（meta.last_seen_at）虽然会写库，但不代表业务数据变化，明确排除。
//       指纹在 pg_dump 开始前截取，备份期间的新写入会让下一轮判定为“有变化”（宁可多备，不漏备）。
// ============================================================
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOUR_MS = 60 * 60 * 1000
export const GATE_STATE_FILE = '.backup-change-gate.json'
export const GATE_PENDING_FILE = '.backup-change-gate.pending.json'
export const GATE_RESULT_FILE = '.backup-change-gate.result.json'
export const GATE_VERSION = 2
// 只记录登录会话/审计/运维心跳的表，不计入“业务数据变更”指纹。
export const GATE_EXCLUDED_TABLES = ['sessions', 'audit_log', 'meta']
// meta 里只用于访问心跳/备份认领的键，不参与业务配置内容指纹。
export const GATE_IGNORED_META_KEYS = ['last_seen_at', 'last_auto_backup_date']
export const EXIT_BACKUP = 0
export const EXIT_SKIP = 10
export const EXIT_ERROR = 1

const USAGE = `用法：node deploy/backup-change-gate.mjs <check|commit>
  check   核对数据库是否自上次成功备份以来有写入；0=需要备份（已写 pending 指纹），10=可跳过
  commit  本次备份已成功（本地校验通过 + 已配置异地时副本/上传标记确认成功）后，记录备份名与指纹`

const SHA256_RE = /^[0-9a-f]{64}$/i
const BACKUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.dump$/

export const sha256Hex = s => crypto.createHash('sha256').update(String(s)).digest('hex')

export function resolvePaths (env = process.env) {
  const backupDir = path.resolve(String(env.BACKUP_DIR || '').trim() || path.join(ROOT, 'backups'))
  const localArchiveDir = path.resolve(String(env.WMS_BACKUP_LOCAL_ARCHIVE_DIR || '').trim() || backupDir)
  const stateDir = path.resolve(String(env.WMS_INSTANCE_STATE_DIR || '').trim() || backupDir)
  const resultFile = env.WMS_BACKUP_RESULT_FILE
    ? path.resolve(String(env.WMS_BACKUP_RESULT_FILE))
    : path.join(stateDir, GATE_RESULT_FILE)
  return {
    backupDir,
    localArchiveDir,
    stateDir,
    stateFile: path.join(stateDir, GATE_STATE_FILE),
    pendingFile: path.join(stateDir, GATE_PENDING_FILE),
    resultFile
  }
}

export function parseGateConfig (env = process.env) {
  const rawEnabled = String(env.WMS_BACKUP_CHANGE_GATE ?? '1').trim().toLowerCase()
  const enabled = !['0', 'false', 'off', 'no'].includes(rawEnabled)
  let forceHour = Number.parseInt(String(env.WMS_BACKUP_FORCE_HOUR ?? '3').trim(), 10)
  if (!Number.isInteger(forceHour) || forceHour < 0 || forceHour > 23) forceHour = 3
  let forceMaxAgeHours = Number(String(env.WMS_BACKUP_FORCE_MAX_AGE_HOURS ?? '24').trim())
  if (!Number.isFinite(forceMaxAgeHours) || forceMaxAgeHours <= 0) forceMaxAgeHours = 24
  return { enabled, forceHour, forceMaxAgeHours }
}

const SHANGHAI_CLOCK_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23'
})

/** 上海时间的日期与小时（无夏令时）。 */
export function shanghaiClock (ms) {
  const parts = Object.fromEntries(
    SHANGHAI_CLOCK_FMT.formatToParts(new Date(ms)).filter(p => p.type !== 'literal').map(p => [p.type, p.value])
  )
  return { dateKey: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) }
}

export function normalizeFingerprint (fp) {
  if (!fp || typeof fp !== 'object') return null
  if (typeof fp.statsReset !== 'string' || typeof fp.relfp !== 'string' || typeof fp.metaHash !== 'string') return null
  if (!Array.isArray(fp.dml) || fp.dml.length !== 3) return null
  const dml = fp.dml.map(x => String(x))
  if (dml.some(x => !/^\d+$/.test(x))) return null
  if (!/^[0-9a-f]{32}$/.test(fp.relfp)) return null
  if (!/^[0-9a-f]{32}$/.test(fp.metaHash)) return null
  return { statsReset: fp.statsReset, dml, relfp: fp.relfp, metaHash: fp.metaHash }
}

export function fingerprintHash (fp) {
  const n = normalizeFingerprint(fp)
  if (!n) return null
  return sha256Hex(JSON.stringify(n))
}

export const FINGERPRINT_SQL = `
WITH s AS (
  SELECT stats_reset
  FROM pg_stat_database
  WHERE datname = current_database()
), t AS (
  SELECT md5(coalesce(string_agg(c.oid::text || ':' || c.relfilenode::text || ':' || c.relpersistence::text, ',' ORDER BY c.oid), '')) AS relfp
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p')
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
    AND n.nspname NOT LIKE 'pg_temp%'
    AND c.relname NOT IN ('sessions', 'audit_log', 'meta')
), d AS (
  SELECT coalesce(sum(st.n_tup_ins), 0)::text AS ins,
         coalesce(sum(st.n_tup_upd), 0)::text AS upd,
         coalesce(sum(st.n_tup_del), 0)::text AS del
  FROM pg_stat_user_tables st
  WHERE st.schemaname NOT LIKE 'pg_%'
    AND st.schemaname <> 'information_schema'
    AND st.relname NOT IN ('sessions', 'audit_log', 'meta')
), m AS (
  SELECT md5(coalesce(string_agg(key || '=' || value, chr(10) ORDER BY key), '')) AS metahash
  FROM meta
  WHERE key NOT IN ('last_seen_at', 'last_auto_backup_date')
)
SELECT json_build_object(
  'statsReset', coalesce(to_char(s.stats_reset AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), ''),
  'dml', json_build_array(d.ins, d.upd, d.del),
  'relfp', t.relfp,
  'metaHash', m.metahash
)::text AS fingerprint
FROM s, t, d, m
`

/** 读取当前数据库的变更指纹（只读查询）。连接/查询失败即抛错，由调用方按“照常备份”处理。 */
export async function computeFingerprint (connectionString) {
  if (!String(connectionString || '').trim()) throw new Error('缺少 DATABASE_URL')
  const { default: pg } = await import('pg')
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 5000,
    query_timeout: 10000,
    statement_timeout: 8000,
    application_name: 'wms-backup-gate'
  })
  await client.connect()
  try {
    const r = await client.query(FINGERPRINT_SQL)
    const raw = r.rows?.[0]?.fingerprint
    const fp = normalizeFingerprint(JSON.parse(raw))
    if (!fp) throw new Error('数据库返回的变更指纹字段不完整')
    return fp
  } finally {
    try { await client.end() } catch {}
  }
}

function readJson (file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (e) {
    return { ok: false, missing: e?.code === 'ENOENT', error: e?.message || String(e) }
  }
}

function writeJsonAtomic (file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

/** 校验本地备份：文件存在、非空、旁挂 .verify.json 结论 ok 且 size/mtime 与文件一致。 */
export function inspectLocalBackup (backupDir, name) {
  try {
    if (typeof name !== 'string' || !BACKUP_NAME_RE.test(name) || name.includes('..')) {
      return { valid: false, reason: '备份文件名不合法' }
    }
    const dir = path.resolve(backupDir)
    const file = path.join(dir, name)
    if (path.dirname(file) !== dir) return { valid: false, reason: '备份路径越界' }
    const st = fs.statSync(file)
    if (!st.isFile() || st.size <= 0) return { valid: false, reason: '本地备份文件为空或不是普通文件' }
    const side = JSON.parse(fs.readFileSync(`${file}.verify.json`, 'utf8'))
    if (!side || side.ok !== true) return { valid: false, reason: '旁挂校验结论未通过' }
    if (side.name !== name) return { valid: false, reason: '旁挂文件名不一致' }
    if (side.size !== st.size || side.mtime_ms !== Math.round(st.mtimeMs)) {
      return { valid: false, reason: '文件大小或修改时间与旁挂校验结论不一致' }
    }
    return { valid: true, file, size: st.size, mtimeMs: Math.round(st.mtimeMs), sha256: side.sha256 }
  } catch (e) {
    return { valid: false, reason: e?.code === 'ENOENT' ? '本地备份或其旁挂校验文件不存在' : (e?.message || String(e)) }
  }
}

/**
 * 校验某份备份的异地密文对象是否已确认存在并可上传生效：
 *   objects/<name>.offsite/{payload.wmsenc, manifest.json} 必须存在且自洽；
 *   若配置了上传钩子（ARGV_JSON / CMD），还必须有对应的 .upload.json 成功标记（cipherSha256 一致）。
 */
export function inspectOffsite (offsiteDir, backupName, { uploadHookConfigured = false } = {}) {
  try {
    if (typeof backupName !== 'string' || !BACKUP_NAME_RE.test(backupName) || backupName.includes('..')) {
      return { valid: false, reason: '备份文件名不合法' }
    }
    const base = path.resolve(String(offsiteDir || ''))
    const objectsDir = path.join(base, 'objects')
    const objDir = path.join(objectsDir, `${backupName}.offsite`)
    if (path.dirname(objDir) !== objectsDir) return { valid: false, reason: '异地对象路径越界' }
    const manifest = JSON.parse(fs.readFileSync(path.join(objDir, 'manifest.json'), 'utf8'))
    if (!manifest || manifest.originalName !== backupName) return { valid: false, reason: '异地 manifest 与备份名不一致' }
    if (!SHA256_RE.test(String(manifest.cipherSha256 || ''))) return { valid: false, reason: '异地 manifest.cipherSha256 不合法' }
    if (!Number.isFinite(manifest.size) || manifest.size <= 0) return { valid: false, reason: '异地 manifest.size 不合法' }
    const cipherPath = path.join(objDir, 'payload.wmsenc')
    const cst = fs.statSync(cipherPath)
    if (!cst.isFile() || cst.size <= 0) return { valid: false, reason: '异地密文文件不存在或为空' }
    if (cst.size !== manifest.size + 48) return { valid: false, reason: '异地密文长度与 manifest 不一致' }
    if (uploadHookConfigured) {
      const marker = JSON.parse(fs.readFileSync(path.join(objDir, '.upload.json'), 'utf8'))
      if (!marker || String(marker.cipherSha256 || '').toLowerCase() !== manifest.cipherSha256.toLowerCase()) {
        return { valid: false, reason: '上传成功标记与密文 SHA-256 不一致' }
      }
      if (!Number.isFinite(Date.parse(marker.uploadedAt))) return { valid: false, reason: '上传成功标记缺少合法 uploadedAt' }
    }
    return { valid: true, objectDir: objDir, cipherSha256: manifest.cipherSha256.toLowerCase() }
  } catch (e) {
    return { valid: false, reason: e?.code === 'ENOENT' ? '异地密文对象、清单或上传成功标记不存在' : (e?.message || String(e)) }
  }
}

/**
 * 纯判定函数：返回 { action: 'skip' | 'backup', code, message }。
 * 任何必要信息缺失/无效都落到 backup（宁可多备一份，不漏备）。
 */
export function evaluateGateDecision ({
  state,
  currentFp,
  nowMs,
  config,
  localValid,
  localReason = '',
  offsiteConfigured = false,
  offsiteValid = true,
  offsiteReason = '',
  stateError = ''
}) {
  const backup = (code, message) => ({ action: 'backup', code, message })
  if (!config?.enabled) return backup('GATE_DISABLED', '变更闸门已关闭（WMS_BACKUP_CHANGE_GATE=0），照常备份')
  const curHash = fingerprintHash(currentFp)
  if (!curHash) return backup('FINGERPRINT_INVALID', '当前数据库变更指纹无效，照常备份')
  if (!state || typeof state !== 'object') {
    return backup('NO_STATE', stateError ? `读取上次成功备份记录失败（${stateError}），照常备份` : '还没有成功备份记录，首次备份')
  }
  if (state.version !== GATE_VERSION) return backup('STATE_INVALID', '上次成功备份记录版本不匹配，照常备份')
  const savedFp = normalizeFingerprint(state.fingerprint)
  const savedHash = fingerprintHash(savedFp)
  if (!savedHash || state.fingerprintHash !== savedHash) return backup('STATE_INVALID', '上次成功备份记录里的指纹无效，照常备份')
  const localRetained = state.localRetained !== false
  if (localRetained && !localValid) return backup('LOCAL_BACKUP_INVALID', `上次备份文件不可用（${localReason || '未知原因'}），照常备份`)
  if (!localRetained && !offsiteConfigured) {
    return backup('OFFSITE_REQUIRED', '上次备份是仅 OSS 备份（本地明文已清理），且当前未配置异地存储，无法确认副本存在，照常备份')
  }
  if (offsiteConfigured && !offsiteValid) {
    return backup('OFFSITE_NOT_CONFIRMED', `上次备份的异地副本/上传结果未确认（${offsiteReason || '未知原因'}），照常备份`)
  }
  if (savedHash !== curHash) return backup('FINGERPRINT_CHANGED', '自上次成功备份以来业务数据有写入变化')
  const backupMs = Number(state.backupMtimeMs)
  if (!Number.isFinite(backupMs) || backupMs <= 0) return backup('STATE_INVALID', '上次成功备份记录缺少合法时间，照常备份')
  const ageMs = nowMs - backupMs
  if (ageMs < -5 * 60 * 1000) return backup('CLOCK_SKEW', '上次备份时间晚于当前时间超过 5 分钟（时钟异常），照常备份')
  const nowClock = shanghaiClock(nowMs)
  const backupClock = shanghaiClock(backupMs)
  const forceHH = String(config.forceHour).padStart(2, '0')
  if (nowClock.hour === config.forceHour && nowClock.dateKey !== backupClock.dateKey) {
    return backup('DAILY_FORCE', `进入每天 ${forceHH}:00 的强制备份时段（今天 ${nowClock.dateKey} 还没有备份），照常备份`)
  }
  if (ageMs >= config.forceMaxAgeHours * HOUR_MS) {
    return backup('FORCE_MAX_AGE', `距上次成功备份已 ${(ageMs / HOUR_MS).toFixed(2)} 小时，达到强制备份上限 ${config.forceMaxAgeHours} 小时`)
  }
  const ageH = Math.max(0, ageMs / HOUR_MS)
  return {
    action: 'skip',
    code: 'UNCHANGED',
    message: `自 ${state.backupAt} 的成功备份 ${state.backup} 以来业务数据无写入（不含登录会话/审计心跳；距上次 ${ageH.toFixed(2)} 小时，未到每天 ${forceHH}:00 强制备份时段），跳过本次备份`
  }
}

function offsiteConfigFromEnv (env) {
  const configured = Boolean(String(env.WMS_OFFSITE_DIR || '').trim())
  const hookConfigured = Boolean(String(env.WMS_OFFSITE_UPLOAD_ARGV_JSON || '').trim() || String(env.WMS_OFFSITE_UPLOAD_CMD || '').trim())
  return { configured, hookConfigured }
}

async function cmdCheck () {
  const env = process.env
  const config = parseGateConfig(env)
  const paths = resolvePaths(env)
  const nowMs = Date.now()
  const currentFp = await computeFingerprint(env.DATABASE_URL)
  const curHash = fingerprintHash(currentFp)
  if (!curHash) throw new Error('当前数据库变更指纹无效')

  const st = readJson(paths.stateFile)
  const state = st.ok ? st.value : null
  const stateError = st.ok || st.missing ? '' : st.error
  let local = { valid: false, reason: '还没有上次成功备份' }
  if (state?.backup) {
    if (state.localRetained === false) {
      // 半小时 OSS-only 通道：上传确认成功后本地明文会被删除，状态由异地对象 + .upload.json 确认
      local = { valid: true, reason: '' }
    } else {
      local = inspectLocalBackup(paths.localArchiveDir, state.backup)
    }
  }
  const { configured: offsiteConfigured, hookConfigured } = offsiteConfigFromEnv(env)
  let offsiteValid = true
  let offsiteReason = ''
  if (offsiteConfigured) {
    if (!state?.backup) {
      offsiteValid = false
      offsiteReason = '还没有上次成功备份'
    } else {
      const o = inspectOffsite(env.WMS_OFFSITE_DIR, state.backup, { uploadHookConfigured: hookConfigured })
      offsiteValid = o.valid
      offsiteReason = o.reason || ''
    }
  }

  const decision = evaluateGateDecision({
    state,
    currentFp,
    nowMs,
    config,
    localValid: local.valid,
    localReason: local.reason || '',
    offsiteConfigured,
    offsiteValid,
    offsiteReason,
    stateError
  })

  if (decision.action === 'skip') {
    console.log(`[backup-gate] 跳过：${decision.message}`)
    return EXIT_SKIP
  }
  writeJsonAtomic(paths.pendingFile, {
    version: GATE_VERSION,
    createdAt: new Date(nowMs).toISOString(),
    trigger: decision.code,
    fingerprint: currentFp,
    fingerprintHash: curHash
  })
  console.log(`[backup-gate] 需要备份（${decision.code}）：${decision.message}`)
  return EXIT_BACKUP
}

async function cmdCommit () {
  const env = process.env
  const paths = resolvePaths(env)
  const nowMs = Date.now()
  const pendingRead = readJson(paths.pendingFile)
  if (!pendingRead.ok) throw new Error(`缺少本次备份前的指纹记录（${pendingRead.error}），不更新闸门状态`)
  const pending = pendingRead.value
  if (!pending || pending.version !== GATE_VERSION) throw new Error('指纹记录版本不匹配')
  const createdAt = Date.parse(pending.createdAt)
  if (!Number.isFinite(createdAt) || createdAt > nowMs + 5 * 60 * 1000 || nowMs - createdAt > 3 * HOUR_MS) {
    throw new Error('指纹记录已过期或时间异常，不更新闸门状态')
  }
  const fp = normalizeFingerprint(pending.fingerprint)
  const fpHash = fingerprintHash(fp)
  if (!fp || fpHash !== pending.fingerprintHash) throw new Error('指纹记录内容与其哈希不一致')

  const resultRead = readJson(paths.resultFile)
  if (!resultRead.ok) throw new Error(`缺少本次备份结果文件（${resultRead.error}）`)
  const name = resultRead.value?.name
  const local = inspectLocalBackup(paths.backupDir, name)
  if (!local.valid) throw new Error(`本次备份的本地文件未通过校验：${local.reason}`)

  const { configured: offsiteConfigured, hookConfigured } = offsiteConfigFromEnv(env)
  let offsiteInfo = { configured: false, cipherSha256: null }
  if (offsiteConfigured) {
    const o = inspectOffsite(env.WMS_OFFSITE_DIR, name, { uploadHookConfigured: hookConfigured })
    if (!o.valid) throw new Error(`异地副本/上传结果尚未确认成功：${o.reason}`)
    offsiteInfo = { configured: true, hookConfigured, cipherSha256: o.cipherSha256 }
  }

  const state = {
    version: GATE_VERSION,
    backup: name,
    backupAt: new Date(local.mtimeMs).toISOString(),
    backupMtimeMs: local.mtimeMs,
    localRetained: String(env.WMS_BACKUP_GATE_LOCAL_RETAINED ?? '1').trim() !== '0',
    fingerprint: fp,
    fingerprintHash: fpHash,
    offsite: offsiteInfo,
    committedAt: new Date(nowMs).toISOString()
  }
  writeJsonAtomic(paths.stateFile, state)
  try { fs.unlinkSync(paths.pendingFile) } catch {}
  try { fs.unlinkSync(paths.resultFile) } catch {}
  console.log(`[backup-gate] 已记录成功备份与指纹：${name}${offsiteConfigured ? '（异地副本已确认）' : '（未配置异地）'}`)
  return 0
}

async function main () {
  const cmd = process.argv[2] || ''
  if (cmd === 'check') return await cmdCheck()
  if (cmd === 'commit') return await cmdCommit()
  if (cmd === '-h' || cmd === '--help') { console.log(USAGE); return 0 }
  console.error(`未知子命令：${cmd || '(空)'}\n${USAGE}`)
  return 2
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  main().then(code => { process.exitCode = code }).catch(e => {
    console.error(`[backup-gate] 失败：${e?.message || e}`)
    process.exitCode = EXIT_ERROR
  })
}
