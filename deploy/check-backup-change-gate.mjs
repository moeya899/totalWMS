#!/usr/bin/env node
// ============================================================
// 备份“变更闸门”自测（纯 Node + os.tmpdir 临时目录，不连接数据库、不读写仓库 backups/）：
//   1) 判定逻辑：无改动跳过 / 有写入备份 / 强制时段 / 上限时长 / 本地或异地不可用 / 闸门关闭
//   2) 本地备份旁挂校验与异地对象（manifest + 密文长度 + 上传成功标记）检查
//   3) 上海时段换算、环境变量解析、指纹哈希
//   4) backup.sh 静态接线：gate 必须在 createBackup 之前、commit 在异地复制之后，环境变量读取齐全
// 运行：node deploy/check-backup-change-gate.mjs
// ============================================================
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const gate = await import(pathToFileURL(path.join(ROOT, 'deploy', 'backup-change-gate.mjs')).href)
const {
  sha256Hex, shanghaiClock, parseGateConfig, normalizeFingerprint, fingerprintHash,
  evaluateGateDecision, inspectLocalBackup, inspectOffsite, FINGERPRINT_SQL, GATE_VERSION
} = gate

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-backup-gate-check-'))
const HOUR = 60 * 60 * 1000
let pass = 0
let fail = 0
function check (name, cond, detail = '') {
  if (cond) { pass++; console.log('PASS ' + name) } else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

const BASE_FP = {
  statsReset: '2027-01-01T00:00:00.000Z',
  dml: ['10', '20', '30'],
  relfp: 'a'.repeat(32),
  metaHash: 'e'.repeat(32)
}
function fpWith (patch = {}) { return { ...BASE_FP, ...patch } }
function stateWith (fp, mtimeMs, extra = {}) {
  return {
    version: GATE_VERSION,
    backup: 'wms-20270101-120000-000-cron.dump',
    backupAt: new Date(mtimeMs).toISOString(),
    backupMtimeMs: mtimeMs,
    localRetained: true,
    fingerprint: fp,
    fingerprintHash: fingerprintHash(fp),
    offsite: { configured: false, cipherSha256: null },
    committedAt: new Date(mtimeMs).toISOString(),
    ...extra
  }
}
const CFG = { enabled: true, forceHour: 3, forceMaxAgeHours: 24 }
const NOW = Date.parse('2027-01-02T06:00:00.000Z') // 上海 2027-01-02 14:00
const FRESH = NOW - 2 * HOUR

function decide (over = {}) {
  return evaluateGateDecision({
    state: stateWith(BASE_FP, FRESH),
    currentFp: BASE_FP,
    nowMs: NOW,
    config: CFG,
    localValid: true,
    localReason: '',
    offsiteConfigured: false,
    offsiteValid: true,
    offsiteReason: '',
    stateError: '',
    ...over
  })
}

// ── 1. 判定逻辑 ─────────────────────────────────────────────
let d = decide()
check('无改动 + 上次备份有效 + 未到强制时段 → 跳过', d.action === 'skip' && d.code === 'UNCHANGED', JSON.stringify(d))

d = decide({ currentFp: fpWith({ dml: ['11', '20', '30'] }) })
check('tup_inserted 变化 → 备份', d.action === 'backup' && d.code === 'FINGERPRINT_CHANGED', JSON.stringify(d))

d = decide({ currentFp: fpWith({ dml: ['10', '21', '30'] }) })
check('tup_updated 变化 → 备份', d.action === 'backup' && d.code === 'FINGERPRINT_CHANGED')

d = decide({ currentFp: fpWith({ dml: ['10', '20', '31'] }) })
check('tup_deleted 变化 → 备份', d.action === 'backup' && d.code === 'FINGERPRINT_CHANGED')

d = decide({ currentFp: fpWith({ relfp: 'b'.repeat(32) }) })
check('relfilenode 指纹变化（TRUNCATE/DDL 重写）→ 备份', d.action === 'backup' && d.code === 'FINGERPRINT_CHANGED')

d = decide({ currentFp: fpWith({ statsReset: '2027-01-02T00:00:00.000Z' }) })
check('stats_reset 变化 → 备份', d.action === 'backup' && d.code === 'FINGERPRINT_CHANGED')

d = decide({ currentFp: fpWith({ metaHash: 'f'.repeat(32) }) })
check('meta 业务配置内容变化 → 备份', d.action === 'backup' && d.code === 'FINGERPRINT_CHANGED')

d = decide({ state: null })
check('首次运行无状态 → 备份', d.action === 'backup' && d.code === 'NO_STATE')

d = decide({ state: { ...stateWith(BASE_FP, FRESH), version: 99 } })
check('状态版本不匹配 → 备份', d.action === 'backup' && d.code === 'STATE_INVALID')

d = decide({ state: { ...stateWith(BASE_FP, FRESH), fingerprintHash: 'f'.repeat(64) } })
check('状态指纹哈希被改 → 备份', d.action === 'backup' && d.code === 'STATE_INVALID')

d = decide({ localValid: false, localReason: '文件不存在' })
check('上次本地备份不可用 → 备份', d.action === 'backup' && d.code === 'LOCAL_BACKUP_INVALID' && /文件不存在/.test(d.message))

d = decide({ offsiteConfigured: true, offsiteValid: false, offsiteReason: '未找到上传标记' })
check('上次异地副本/上传未确认 → 备份', d.action === 'backup' && d.code === 'OFFSITE_NOT_CONFIRMED' && /未找到上传标记/.test(d.message))

d = decide({ offsiteConfigured: true, offsiteValid: true })
check('异地已确认且无改动 → 仍可跳过', d.action === 'skip')

// 半小时 OSS-only 通道：本地明文已删除（localRetained=false），只靠 OSS 对象 + 上传标记确认
d = decide({ state: stateWith(BASE_FP, FRESH, { localRetained: false }), localValid: false, offsiteConfigured: true, offsiteValid: true })
check('localRetained=false + 异地对象已确认 + 无改动 → 跳过（不要求本地 .dump 存在）', d.action === 'skip', JSON.stringify(d))

d = decide({ state: stateWith(BASE_FP, FRESH, { localRetained: false }), localValid: false, offsiteConfigured: true, offsiteValid: false, offsiteReason: '上传标记不存在' })
check('localRetained=false + 异地未确认 → 照常备份', d.action === 'backup' && d.code === 'OFFSITE_NOT_CONFIRMED', JSON.stringify(d))

d = decide({ state: stateWith(BASE_FP, FRESH, { localRetained: false }), localValid: false, offsiteConfigured: false })
check('localRetained=false 且未配置异地 → 不允许跳过（无法确认副本）', d.action === 'backup' && d.code === 'OFFSITE_REQUIRED', JSON.stringify(d))

d = decide({ state: stateWith(BASE_FP, FRESH, { localRetained: true }), localValid: false, offsiteConfigured: true, offsiteValid: true })
check('localRetained=true 但本地 .dump 不可用 → 照常备份', d.action === 'backup' && d.code === 'LOCAL_BACKUP_INVALID', JSON.stringify(d))

d = decide({ config: { ...CFG, enabled: false } })
check('WMS_BACKUP_CHANGE_GATE=0 → 总是备份', d.action === 'backup' && d.code === 'GATE_DISABLED')

// 每天 03:00 强制时段（上海）
const F_0300 = Date.parse('2027-01-01T19:00:00.000Z') // 上海 2027-01-02 03:00
d = decide({ nowMs: F_0300, state: stateWith(BASE_FP, F_0300 - 4 * HOUR) }) // 昨天 23:00 已备份过，今天还没
check('03:00 且今天还没备份（即使 4 小时前刚备过）→ 强制备份', d.action === 'backup' && d.code === 'DAILY_FORCE', JSON.stringify(d))

d = decide({ nowMs: F_0300 + 30 * 60 * 1000, state: stateWith(BASE_FP, F_0300) }) // 今天 03:00 已备，现在 03:30
check('03:30 且今天 03:00 已备份过 + 无改动 → 跳过（不重复强制）', d.action === 'skip', JSON.stringify(d))

d = decide({ nowMs: F_0300, state: stateWith(BASE_FP, F_0300 - 2 * HOUR) }) // 今天 01:00 已因写入备过
check('03:00 但今天凌晨已有备份 + 无改动 → 跳过', d.action === 'skip', JSON.stringify(d))

d = decide({ nowMs: Date.parse('2027-01-02T06:00:00.000Z'), state: stateWith(BASE_FP, Date.parse('2027-01-01T05:50:00.000Z')) })
check('距上次备份超过 24 小时（非 03 点）→ 按上限强制备份', d.action === 'backup' && d.code === 'FORCE_MAX_AGE', JSON.stringify(d))

d = decide({ state: stateWith(BASE_FP, NOW - 23.9 * HOUR) })
check('23.9 小时且未到 03 点 + 无改动 → 跳过', d.action === 'skip')

d = decide({ state: stateWith(BASE_FP, NOW + 10 * 60 * 1000) })
check('上次备份时间在未来超过 5 分钟 → 备份（时钟异常）', d.action === 'backup' && d.code === 'CLOCK_SKEW')

d = decide({ config: { ...CFG, forceMaxAgeHours: 12 }, state: stateWith(BASE_FP, NOW - 13 * HOUR) })
check('自定义上限 12 小时：13 小时无改动 → 强制备份', d.action === 'backup' && d.code === 'FORCE_MAX_AGE')

// ── 2. 上海时段 / 配置解析 / 指纹 ─────────────────────────────
let c = shanghaiClock(Date.parse('2027-01-01T19:00:00.000Z'))
check('上海时段：UTC 19:00 → 次日 03 点', c.hour === 3 && c.dateKey === '2027-01-02', JSON.stringify(c))
c = shanghaiClock(Date.parse('2027-01-01T15:59:00.000Z'))
check('上海时段：UTC 15:59 → 当日 23 点', c.hour === 23 && c.dateKey === '2027-01-01', JSON.stringify(c))

let cfg = parseGateConfig({})
check('默认配置：开启 / 03 点 / 24 小时', cfg.enabled === true && cfg.forceHour === 3 && cfg.forceMaxAgeHours === 24, JSON.stringify(cfg))
cfg = parseGateConfig({ WMS_BACKUP_CHANGE_GATE: '0', WMS_BACKUP_FORCE_HOUR: '4', WMS_BACKUP_FORCE_MAX_AGE_HOURS: '36' })
check('自定义配置：关闭 / 04 点 / 36 小时', cfg.enabled === false && cfg.forceHour === 4 && cfg.forceMaxAgeHours === 36, JSON.stringify(cfg))
cfg = parseGateConfig({ WMS_BACKUP_CHANGE_GATE: 'off', WMS_BACKUP_FORCE_HOUR: '99', WMS_BACKUP_FORCE_MAX_AGE_HOURS: '-1' })
check('非法配置回退默认值', cfg.enabled === false && cfg.forceHour === 3 && cfg.forceMaxAgeHours === 24, JSON.stringify(cfg))

check('指纹规范化：dml 数字转字符串', normalizeFingerprint({ ...BASE_FP, dml: [1, 2, 3] })?.dml.join(',') === '1,2,3')
check('指纹规范化：拒绝非法 relfp', normalizeFingerprint({ ...BASE_FP, relfp: 'not-md5' }) === null)
check('指纹规范化：拒绝非法 metaHash', normalizeFingerprint({ ...BASE_FP, metaHash: 'not-md5' }) === null)
check('指纹规范化：拒绝缺少 metaHash 的旧指纹', normalizeFingerprint({ statsReset: BASE_FP.statsReset, dml: BASE_FP.dml, relfp: BASE_FP.relfp }) === null)
check('指纹规范化：拒绝缺失字段', normalizeFingerprint({ statsReset: 'x', dml: ['1', '2'] }) === null)
check('指纹哈希对 dml 变化敏感', fingerprintHash(BASE_FP) !== fingerprintHash(fpWith({ dml: ['10', '20', '31'] })))
check('指纹哈希对 metaHash 变化敏感', fingerprintHash(BASE_FP) !== fingerprintHash(fpWith({ metaHash: 'f'.repeat(32) })))
check('指纹哈希对键顺序不敏感', fingerprintHash(BASE_FP) === fingerprintHash({ metaHash: BASE_FP.metaHash, relfp: BASE_FP.relfp, dml: [...BASE_FP.dml], statsReset: BASE_FP.statsReset }))

// 变更指纹范围：只统计业务表 + 业务配置内容，排除登录会话/审计/运维心跳
check('指纹 SQL：业务表 DML 统计排除 sessions / audit_log / meta',
  /FROM pg_stat_user_tables st[\s\S]*?st\.relname NOT IN \('sessions', 'audit_log', 'meta'\)/.test(FINGERPRINT_SQL))
check('指纹 SQL：relfilenode 统计排除 sessions / audit_log / meta',
  /c\.relname NOT IN \('sessions', 'audit_log', 'meta'\)/.test(FINGERPRINT_SQL))
check('指纹 SQL：meta 内容指纹排除 last_seen_at / last_auto_backup_date',
  /FROM meta[\s\S]*?key NOT IN \('last_seen_at', 'last_auto_backup_date'\)/.test(FINGERPRINT_SQL))
check('指纹版本已升级为 2（旧版全库指纹状态会重新建立一次基线）', GATE_VERSION === 2)

// ── 3. 本地备份 / 异地对象检查（临时目录）──────────────────────
const BK = path.join(TMP, 'backups')
fs.mkdirSync(BK, { recursive: true })
const BNAME = 'wms-20270101-120000-000-cron.dump'
function makeLocal (dir, name, { ok = true, at = FRESH, data = 'dump-bytes-' + name } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  const buf = Buffer.from(data)
  fs.writeFileSync(file, buf)
  fs.utimesSync(file, new Date(at), new Date(at))
  const st = fs.statSync(file)
  const side = {
    name,
    size: st.size,
    mtime_ms: Math.round(st.mtimeMs),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    checked_at: new Date(at).toISOString(),
    ok,
    problems: ok ? [] : ['模拟校验失败']
  }
  fs.writeFileSync(file + '.verify.json', JSON.stringify(side, null, 2), { mode: 0o600 })
  return { file, side }
}
makeLocal(BK, BNAME)
let r = inspectLocalBackup(BK, BNAME)
check('本地备份：旁挂 ok 且 size/mtime 匹配 → 有效', r.valid === true && r.size > 0, JSON.stringify(r))
check('本地备份：拒绝含路径分隔符的名字', inspectLocalBackup(BK, '../wms-x.dump').valid === false)
check('本地备份：拒绝不存在的文件', inspectLocalBackup(BK, 'wms-missing.dump').valid === false)

makeLocal(BK, 'wms-20270101-130000-000-cron.dump', { ok: false })
r = inspectLocalBackup(BK, 'wms-20270101-130000-000-cron.dump')
check('本地备份：旁挂 ok=false → 无效', r.valid === false && /未通过/.test(r.reason), JSON.stringify(r))

makeLocal(BK, 'wms-20270101-140000-000-cron.dump')
fs.appendFileSync(path.join(BK, 'wms-20270101-140000-000-cron.dump'), 'tampered')
r = inspectLocalBackup(BK, 'wms-20270101-140000-000-cron.dump')
check('本地备份：文件被改后 size/mtime 与旁挂不符 → 无效', r.valid === false && /不一致/.test(r.reason), JSON.stringify(r))

const OFFSITE = path.join(TMP, 'offsite')
function makeOffsite (offsiteDir, name, { size = 128, marker = true, markerSha = null, cipherExtra = 0, hook = true } = {}) {
  const objDir = path.join(offsiteDir, 'objects', `${name}.offsite`)
  fs.mkdirSync(objDir, { recursive: true })
  const cipherSha = 'b'.repeat(64)
  const manifest = { originalName: name, size, sha256: 'c'.repeat(64), cipherSha256: cipherSha, encryptedAt: new Date(FRESH).toISOString(), alg: 'aes-256-gcm' }
  fs.writeFileSync(path.join(objDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  fs.writeFileSync(path.join(objDir, 'payload.wmsenc'), Buffer.alloc(size + 48 + cipherExtra, 1))
  if (marker) {
    fs.writeFileSync(path.join(objDir, '.upload.json'), JSON.stringify({ uploadedAt: new Date(FRESH).toISOString(), cipherSha256: markerSha || cipherSha, cmdHash: 'd'.repeat(64) }))
  }
  return { objDir, cipherSha }
}
makeOffsite(OFFSITE, BNAME)
r = inspectOffsite(OFFSITE, BNAME, { uploadHookConfigured: true })
check('异地对象：密文+manifest+上传标记一致 → 有效', r.valid === true && r.cipherSha256 === 'b'.repeat(64), JSON.stringify(r))
r = inspectOffsite(OFFSITE, BNAME, { uploadHookConfigured: false })
check('异地对象：未配置上传钩子时只要求对象存在 → 有效', r.valid === true)

const N2 = 'wms-20270101-130000-000-cron.dump'
makeOffsite(OFFSITE, N2, { marker: false })
r = inspectOffsite(OFFSITE, N2, { uploadHookConfigured: true })
check('异地对象：配置了上传钩子但没有 .upload.json → 无效', r.valid === false && /上传成功标记/.test(r.reason), JSON.stringify(r))
r = inspectOffsite(OFFSITE, N2, { uploadHookConfigured: false })
check('异地对象：未配置上传钩子时可无标记 → 有效', r.valid === true)

const N3 = 'wms-20270101-140000-000-cron.dump'
makeOffsite(OFFSITE, N3, { markerSha: 'e'.repeat(64) })
r = inspectOffsite(OFFSITE, N3, { uploadHookConfigured: true })
check('异地对象：上传标记 SHA 与 manifest 不一致 → 无效', r.valid === false && /不一致/.test(r.reason), JSON.stringify(r))

const N4 = 'wms-20270101-150000-000-cron.dump'
makeOffsite(OFFSITE, N4, { cipherExtra: 1 })
r = inspectOffsite(OFFSITE, N4, { uploadHookConfigured: true })
check('异地对象：密文长度与 manifest 不匹配 → 无效', r.valid === false && /长度/.test(r.reason), JSON.stringify(r))

r = inspectOffsite(OFFSITE, 'wms-20990101-000000-000-cron.dump', { uploadHookConfigured: true })
check('异地对象：不存在 → 无效', r.valid === false)

// ── 4. backup.sh 接线静态检查 ────────────────────────────────
const sh = fs.readFileSync(path.join(ROOT, 'deploy', 'backup.sh'), 'utf8')
const iGate = sh.indexOf('node deploy/backup-change-gate.mjs check')
const iBackup = sh.indexOf('m.createBackup("cron")')
const iOffsite = sh.indexOf('node deploy/backup-offsite.mjs --latest')
const iCommit = sh.indexOf('node deploy/backup-change-gate.mjs commit')
const iHealth = sh.indexOf('node deploy/backup-health.mjs')
check('backup.sh：gate check 在 createBackup 之前', iGate > 0 && iBackup > iGate, `gate=${iGate} backup=${iBackup}`)
check('backup.sh：commit 在异地复制与 createBackup 之后、健康检查之前', iCommit > iOffsite && iCommit > iBackup && iHealth > iCommit, `backup=${iBackup} offsite=${iOffsite} commit=${iCommit} health=${iHealth}`)
check('backup.sh：GATE_RC=10 走跳过分支（不调用 createBackup）', /if \[ "\$GATE_RC" -eq 10 \]; then[\s\S]*?else[\s\S]*?createBackup\("cron"\)/.test(sh))
check('backup.sh：读取闸门三个新环境变量', ['WMS_BACKUP_CHANGE_GATE', 'WMS_BACKUP_FORCE_HOUR', 'WMS_BACKUP_FORCE_MAX_AGE_HOURS'].every(k => sh.includes(k)))
check('backup.sh：读取 WMS_OFFSITE_UPLOAD_ARGV_JSON（上传钩子）', sh.includes('WMS_OFFSITE_UPLOAD_ARGV_JSON'))
check('backup.sh：把备份结果文件名通过环境变量传给 createBackup 与 commit', /WMS_BACKUP_RESULT_FILE/.test(sh) && /writeFileSync\(process\.env\.WMS_BACKUP_RESULT_FILE/.test(sh))
check('backup.sh：核对异常（非 0/10）不会中断，按“照常备份”处理', /GATE_RC" -ne 0/.test(sh) && /照常备份/.test(sh))
check('backup.sh：支持 WMS_BACKUP_SKIP_HEALTH=1（半小时 OSS-only 通道跳过健康检查）', /WMS_BACKUP_SKIP_HEALTH:-0/.test(sh) && /由专用通道统一记录日报与巡检/.test(sh))

try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
