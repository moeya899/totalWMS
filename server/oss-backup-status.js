// ============================================================
// OSS 异地备份状态：每日备份日报（免改动也记录）、管理员确认回执、OSS 占用统计、恢复演练提醒。
// 供 API（server/api.js）与备份脚本（deploy/backup-*.mjs）共用；只读写实例状态目录，
// 不访问数据库、不包含任何密钥/凭证。
//   .oss-daily/<YYYY-MM-DD>.json   每日 OSS 备份情况（上海时区自然日）
//   .oss-daily-ack.json            { [date]: { at, by, severity } } 管理员确认；只有级别升高（如出现错误）才重新出现
//   .oss-usage.json                OSS 当前对象数/备份份数/总大小（由 ossutil api list-objects-v2 统计）
//   .last-restore-drill.json       由 backup-restore-drill.mjs 写入的最近一次完整演练结果（只读）
// ============================================================
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { businessDateKey, businessDateTime } from '../src/core/time.js'

const execFileAsync = promisify(execFile)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DAY_MS = 24 * 60 * 60 * 1000

export const OSS_DAILY_DIR_NAME = '.oss-daily'
export const OSS_DAILY_ACK_FILE = '.oss-daily-ack.json'
export const OSS_USAGE_FILE = '.oss-usage.json'
export const OSS_STATUS_VERSION = 1
export const DRILL_STATE_FILE = '.last-restore-drill.json'
export const SOURCES = ['daily', 'intraday']
export const ACTIONS = ['backup', 'skipped', 'error']

const REPORT_LEVEL = { pending: 0, skipped: 0, ok: 0, partial: 1, error: 2 }

export function defaultStateDir (env = process.env) {
  return path.resolve(String(env.WMS_INSTANCE_STATE_DIR || '').trim() || String(env.BACKUP_DIR || '').trim() || path.join(ROOT, 'backups'))
}

const pad2 = n => String(n).padStart(2, '0')

function toIso (value) {
  if (value instanceof Date) return value.toISOString()
  const d = new Date(value)
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString()
}

function cleanText (value, max = 1200) {
  return String(value ?? '').replace(/\0/g, '').replace(/\r\n?/g, '\n').trim().slice(0, max)
}

function ensureDir (dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}

/** 原子写 JSON（0600）：临时文件 + fsync + rename。 */
export function writeJsonAtomic (file, obj) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(5).toString('hex')}`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(obj, null, 2) + '\n', 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(file) } catch {}
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

function readJsonIfExists (file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (e) {
    return { ok: false, missing: e?.code === 'ENOENT', error: e?.message || String(e) }
  }
}

function newReport (dateKey, nowIso) {
  const src = () => ({ attempts: 0, backups: 0, skips: 0, errors: 0, lastAt: null })
  return {
    version: OSS_STATUS_VERSION,
    date: dateKey,
    firstAt: nowIso,
    updatedAt: nowIso,
    lastAttemptAt: null,
    lastActionAt: null,
    lastAction: null,
    status: 'pending',
    severity: 0,
    backupCount: 0,
    skipCount: 0,
    errorCount: 0,
    lastSuccessAt: null,
    latestBackupName: null,
    latestUploadedAt: null,
    lastError: null,
    lastSkip: null,
    sources: { daily: src(), intraday: src() }
  }
}

function normalizeReport (raw, dateKey) {
  if (!raw || typeof raw !== 'object') return null
  const base = newReport(dateKey, toIso(new Date()))
  const r = { ...base, ...raw }
  if (r.date !== dateKey) r.date = dateKey
  r.sources = { ...base.sources, ...(raw.sources || {}) }
  for (const s of SOURCES) r.sources[s] = { ...base.sources[s], ...(r.sources[s] || {}) }
  r.status = ['pending', 'skipped', 'ok', 'partial', 'error'].includes(r.status) ? r.status : 'pending'
  r.severity = Number(r.severity) || REPORT_LEVEL[r.status] || 0
  return r
}

function reportFile (dateKey, stateDir) {
  return path.join(stateDir, OSS_DAILY_DIR_NAME, `${dateKey}.json`)
}

export function getDailyReport (dateKey, { stateDir = defaultStateDir() } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return null
  const j = readJsonIfExists(reportFile(dateKey, path.resolve(stateDir)))
  if (!j.ok) return null
  return normalizeReport(j.value, dateKey)
}

function deriveStatus (r) {
  if (r.lastAction === 'error') { r.status = 'error'; r.severity = 2; return }
  if (r.errorCount > 0) { r.status = 'partial'; r.severity = 1; return }
  if (r.backupCount > 0) { r.status = 'ok'; r.severity = 0; return }
  if (r.skipCount > 0) { r.status = 'skipped'; r.severity = 0; return }
  r.status = 'pending'; r.severity = 0
}

/**
 * 记录一次 OSS 备份通道事件（成功 / 无改动跳过 / 失败）。
 * options: { source, action, at, backupName, uploadedAt, message, error, stage, stateDir }
 */
export function recordOssBackupEvent ({
  source = 'intraday',
  action,
  at = new Date(),
  backupName = null,
  uploadedAt = null,
  message = '',
  error = null,
  stage = '',
  stateDir = defaultStateDir()
} = {}) {
  if (!SOURCES.includes(source)) throw new Error(`未知的 OSS 备份来源：${source}`)
  if (!ACTIONS.includes(action)) throw new Error(`未知的 OSS 备份事件：${action}`)
  const dir = path.resolve(stateDir)
  const atIso = toIso(at)
  const dateKey = businessDateKey(new Date(atIso))
  const nowIso = new Date().toISOString()
  const existing = getDailyReport(dateKey, { stateDir: dir })
  const r = existing || newReport(dateKey, atIso)
  r.updatedAt = nowIso
  r.lastAttemptAt = atIso
  r.lastActionAt = atIso
  r.lastAction = action
  const src = r.sources[source]
  src.attempts++
  src.lastAt = atIso

  if (action === 'backup') {
    r.backupCount++
    src.backups++
    r.lastSuccessAt = atIso
    r.latestUploadedAt = uploadedAt ? toIso(uploadedAt) : atIso
    if (backupName) r.latestBackupName = String(backupName)
  } else if (action === 'skipped') {
    r.skipCount++
    src.skips++
    r.lastSkip = { at: atIso, source, message: cleanText(message || '自上次备份以来数据库无写入变化，跳过本次备份', 500) }
  } else {
    r.errorCount++
    src.errors++
    r.lastError = {
      at: atIso,
      source,
      stage: cleanText(stage || 'backup', 40) || 'backup',
      backupName: backupName ? String(backupName) : null,
      message: cleanText(error || message || '未知错误', 1200)
    }
  }
  deriveStatus(r)
  writeJsonAtomic(reportFile(dateKey, dir), r)
  return r
}

function readAckMap (stateDir) {
  const j = readJsonIfExists(path.join(stateDir, OSS_DAILY_ACK_FILE))
  if (!j.ok || !j.value || typeof j.value !== 'object') return { version: OSS_STATUS_VERSION, acks: {} }
  if (!j.value.acks || typeof j.value.acks !== 'object') return { version: OSS_STATUS_VERSION, acks: {} }
  return j.value
}

/** 管理员确认某日日报；只有当天出现更高级别错误（severity 升高）才重新显示。 */
export function ackDailyReport (dateKey, user, { stateDir = defaultStateDir(), now = new Date() } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) throw new Error('日期格式必须为 YYYY-MM-DD')
  const dir = path.resolve(stateDir)
  const report = getDailyReport(dateKey, { stateDir: dir })
  if (!report) throw new Error('该日期的 OSS 备份日报不存在')
  const map = readAckMap(dir)
  const ack = { at: toIso(now), by: String(user || 'admin'), severity: Number(report.severity) || 0 }
  map.version = OSS_STATUS_VERSION
  map.acks[dateKey] = ack
  writeJsonAtomic(path.join(dir, OSS_DAILY_ACK_FILE), map)
  return { ok: true, date: dateKey, ack }
}

export function readOssUsage ({ stateDir = defaultStateDir() } = {}) {
  const j = readJsonIfExists(path.join(path.resolve(stateDir), OSS_USAGE_FILE))
  return j.ok && j.value && typeof j.value === 'object' ? j.value : null
}

/** 恢复演练提醒：缺失/失败/超过提醒天数/超过最大天数时给工作台提示（不要求手动确认）。 */
export function getDrillInfo ({ stateDir = defaultStateDir(), now = new Date(), env = process.env } = {}) {
  const dir = path.resolve(stateDir)
  let maxAgeDays = Number(env.WMS_DRILL_MAX_AGE_DAYS)
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) maxAgeDays = 30
  let remindDays = Number(env.WMS_DRILL_REMIND_DAYS)
  if (!Number.isFinite(remindDays) || remindDays < 0) remindDays = 12
  const scheduleText = String(env.WMS_DRILL_SCHEDULE_TEXT || '每月 1 日、16 日 04:10').trim()
  const nowMs = new Date(now).getTime()
  const j = readJsonIfExists(path.join(dir, DRILL_STATE_FILE))
  let state = 'ok'
  let notice = null
  let last = null
  let ageDays = null
  if (!j.ok && j.missing) {
    state = 'missing'
    notice = {
      level: 'warning',
      code: 'DRILL_MISSING',
      title: '需要安排恢复演练',
      message: '尚未完成过一次完整恢复演练。系统计划于' + scheduleText + ' 自动执行；如刚部署，请确认定时演练任务已启用，也可在服务器上手动运行完整演练。'
    }
  } else if (!j.ok) {
    state = 'failed'
    notice = {
      level: 'error',
      code: 'DRILL_STATE_INVALID',
      title: '恢复演练状态异常',
      message: `无法读取 ${DRILL_STATE_FILE}：${cleanText(j.error, 300)}`
    }
  } else {
    const rec = j.value || {}
    const timeMs = Date.parse(rec.time)
    last = {
      time: Number.isFinite(timeMs) ? new Date(timeMs).toISOString() : null,
      ok: rec.ok === true,
      backupName: rec.backupName || null,
      durationMs: Number.isFinite(Number(rec.durationMs)) ? Number(rec.durationMs) : null,
      tableCount: Number.isFinite(Number(rec.tableCount)) ? Number(rec.tableCount) : null,
      totalRows: Number.isFinite(Number(rec.totalRows)) ? Number(rec.totalRows) : null,
      error: rec.error ? cleanText(rec.error, 800) : null
    }
    if (!Number.isFinite(timeMs)) {
      state = 'failed'
      notice = { level: 'error', code: 'DRILL_STATE_INVALID', title: '恢复演练状态异常', message: '最近一次恢复演练记录缺少合法时间，请重新执行完整演练。' }
    } else {
      ageDays = Math.max(0, (nowMs - timeMs) / DAY_MS)
      if (rec.ok !== true) {
        state = 'failed'
        notice = {
          level: 'error',
          code: 'DRILL_FAILED',
          title: '最近一次恢复演练失败',
          message: `时间：${businessDateTime(timeMs)}；原因：${last.error || '未知错误'}。请登录服务器查看 /var/log/wms-drill.log 并重新执行完整恢复演练。`
        }
      } else if (ageDays > maxAgeDays) {
        state = 'overdue'
        notice = {
          level: 'error',
          code: 'DRILL_OVERDUE',
          title: '恢复演练已超期',
          message: `距离上次成功恢复演练（${businessDateTime(timeMs)}，${last.backupName || '未知备份'}）已 ${ageDays.toFixed(1)} 天，超过 ${maxAgeDays} 天阈值；计划任务（${scheduleText}）可能未成功执行，请尽快处理。`
        }
      } else if (ageDays >= remindDays) {
        state = 'due'
        notice = {
          level: 'warning',
          code: 'DRILL_DUE',
          title: '恢复演练提醒',
          message: `距离上次成功恢复演练（${businessDateTime(timeMs)}，${last.backupName || '未知备份'}，${last.tableCount ?? '—'} 张表 / ${last.totalRows ?? '—'} 行）已 ${ageDays.toFixed(1)} 天；系统计划于${scheduleText} 自动执行完整恢复演练。`
        }
      }
    }
  }
  return { state, ageDays: ageDays == null ? null : Number(ageDays.toFixed(2)), maxAgeDays, remindDays, scheduleText, last, notice }
}

/** 供 API 返回给工作台/日志与备份页：未确认日报（含无改动跳过）+ 最近日报 + OSS 占用 + 演练提醒。 */
export function getOssStatus ({ stateDir = defaultStateDir(), now = new Date(), env = process.env } = {}) {
  const dir = path.resolve(stateDir)
  const dailyDir = path.join(dir, OSS_DAILY_DIR_NAME)
  let files = []
  try { files = fs.readdirSync(dailyDir).filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)) } catch {}
  const acks = readAckMap(dir).acks || {}
  const reports = []
  for (const f of files) {
    const dateKey = f.slice(0, 10)
    const r = getDailyReport(dateKey, { stateDir: dir })
    if (!r) continue
    const ack = acks[dateKey]
    const pending = !ack || Number(r.severity) > Number(ack.severity || 0)
    reports.push({
      date: r.date,
      updatedAt: r.updatedAt,
      lastAttemptAt: r.lastAttemptAt,
      lastAction: r.lastAction,
      status: r.status,
      severity: r.severity,
      backupCount: r.backupCount,
      skipCount: r.skipCount,
      errorCount: r.errorCount,
      lastSuccessAt: r.lastSuccessAt,
      latestBackupName: r.latestBackupName,
      latestUploadedAt: r.latestUploadedAt,
      lastError: r.lastError,
      lastSkip: r.lastSkip,
      sources: r.sources,
      ack: ack ? { at: ack.at, by: ack.by, severity: ack.severity } : null,
      pending
    })
  }
  reports.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
  return {
    ok: true,
    now: new Date(now).toISOString(),
    usage: readOssUsage({ stateDir: dir }),
    daily: { pending: reports.filter(r => r.pending), reports: reports.slice(0, 31) },
    drill: getDrillInfo({ stateDir: dir, now, env })
  }
}

// ------------------------------------------------------------
// OSS 占用查询（ossutil api list-objects-v2，分页聚合）
// ------------------------------------------------------------

export function loadOssHookConfig (env = process.env) {
  const confPath = env.WMS_OSS_HOOK_CONF || '/etc/wms/oss-hook.conf'
  const map = {}
  try {
    for (const line of fs.readFileSync(confPath, 'utf8').split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(t)
      if (!m) continue
      let v = m[2].trim()
      if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === '\'' && v.at(-1) === '\''))) v = v.slice(1, -1)
      map[m[1]] = v
    }
  } catch {}
  const pick = (envKey, confKey, def = '') => String(env[envKey] || map[confKey] || def).trim()
  let prefix = pick('WMS_OSS_PREFIX', 'WMS_OSS_PREFIX', 'offsite/objects')
  prefix = prefix.replace(/^\/+|\/+$/g, '')
  return {
    confPath,
    bucket: pick('WMS_OSS_BUCKET', 'WMS_OSS_BUCKET'),
    prefix,
    configFile: pick('WMS_OSSUTIL_CONFIG', 'WMS_OSSUTIL_CONFIG', '/etc/wms/ossutilconfig'),
    bin: pick('WMS_OSSUTIL_BIN', 'WMS_OSSUTIL_BIN', '/usr/local/bin/ossutil')
  }
}

function extractJsonObject (stdout) {
  const s = String(stdout || '')
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) throw new Error('ossutil 输出不是合法 JSON')
  return JSON.parse(s.slice(a, b + 1))
}

async function listObjectsPage ({ bin, configFile, bucket, prefix, token }, timeoutMs = 30000) {
  const args = ['-c', configFile, 'api', 'list-objects-v2', '--bucket', bucket, '--prefix', prefix + '/', '--max-keys', '1000', '--output-format', 'json']
  if (token) args.push('--continuation-token', token)
  let stdout
  try {
    const r = await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true })
    stdout = r.stdout
  } catch (e) {
    const detail = String(e?.stderr || e?.message || e).trim().replace(/\s+/g, ' ').slice(0, 400)
    throw new Error(`ossutil 列表查询失败：${detail || '无输出'}`)
  }
  return extractJsonObject(stdout)
}

/**
 * 查询 OSS 当前前缀下的对象：备份份数（payload.wmsenc 个数）、对象数、总字节、最新备份时间。
 * 查询失败不抛出给调用方（备份本身不受影响），结果写入 .oss-usage.json（ok=false + error），返回值同文件内容。
 */
export async function refreshOssUsage ({ env = process.env, stateDir = defaultStateDir(), now = new Date() } = {}) {
  const dir = path.resolve(stateDir)
  const cfg = loadOssHookConfig(env)
  const updatedAt = new Date(now).toISOString()
  const usageFile = path.join(dir, OSS_USAGE_FILE)
  const prev = readOssUsage({ stateDir: dir })
  if (!cfg.bucket) {
    const state = { ...(prev || {}), version: OSS_STATUS_VERSION, ok: false, updatedAt, error: '未配置 WMS_OSS_BUCKET（/etc/wms/oss-hook.conf）', bucket: '', prefix: cfg.prefix }
    writeJsonAtomic(usageFile, state)
    return state
  }
  try {
    const backups = new Set()
    let objectCount = 0
    let totalBytes = 0
    let latestBackupAt = null
    let latestMs = 0
    const storageClasses = {}
    let token = ''
    let pages = 0
    for (pages = 1; pages <= 200; pages++) {
      const page = await listObjectsPage({ bin: cfg.bin, configFile: cfg.configFile, bucket: cfg.bucket, prefix: cfg.prefix, token })
      const contents = Array.isArray(page.Contents) ? page.Contents : []
      for (const it of contents) {
        const key = String(it.Key || '')
        if (!key) continue
        objectCount++
        totalBytes += Number(it.Size) || 0
        const sc = String(it.StorageClass || 'Unknown')
        storageClasses[sc] = (storageClasses[sc] || 0) + 1
        if (key.endsWith('/payload.wmsenc')) {
          backups.add(key.slice(0, -'/payload.wmsenc'.length))
          const ms = Date.parse(it.LastModified)
          if (Number.isFinite(ms) && ms > latestMs) { latestMs = ms; latestBackupAt = new Date(ms).toISOString() }
        }
      }
      const truncated = page.IsTruncated === true || String(page.IsTruncated).toLowerCase() === 'true'
      token = truncated ? String(page.NextContinuationToken || page.NextMarker || '') : ''
      if (!truncated) break
      if (!token) throw new Error('ListObjectsV2 分页缺少 NextContinuationToken')
    }
    const state = {
      version: OSS_STATUS_VERSION,
      ok: true,
      updatedAt,
      lastSuccessAt: updatedAt,
      bucket: cfg.bucket,
      prefix: cfg.prefix + '/',
      backupCount: backups.size,
      objectCount,
      totalBytes,
      latestBackupAt,
      pages,
      storageClasses,
      error: null
    }
    writeJsonAtomic(usageFile, state)
    return state
  } catch (e) {
    const state = {
      ...(prev || {}),
      version: OSS_STATUS_VERSION,
      ok: false,
      updatedAt,
      bucket: cfg.bucket,
      prefix: cfg.prefix + '/',
      error: cleanText(e?.message || e, 500)
    }
    try { writeJsonAtomic(usageFile, state) } catch {}
    return state
  }
}
