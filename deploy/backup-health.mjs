#!/usr/bin/env node
// ============================================================
// 备份健康检查 CLI（纯 Node 内置模块，无任何 npm 依赖；只读，不写任何文件）
//
// 用法：
//   node deploy/backup-health.mjs          # 人类可读报告
//   node deploy/backup-health.mjs --json   # 机器可读 JSON
//
// 退出码（固定）：
//   0 healthy   全部通过
//   1 warning   降级：未配置异地目录、尚无异地成功记录、异地/本地存在无效文件、
//               完整恢复演练缺失/过期/失败（默认警告，可用 WMS_DRILL_REQUIRED=1 升级为 critical）、
//               磁盘容量读取失败、可选 .last-restore.json 异常等；或阈值配置非法（使用默认值并警告）
//   2 critical  无有效本地备份 / 最近已验证备份太旧 / 磁盘可用空间低于阈值 /
//               最近一次异地复制失败 / 已配置异地但目录不可用、记录无效、密文损坏、异地副本太旧
//
// 读取（全部只读）：
//   BACKUP_DIR/*.dump + *.dump.verify.json   sidecar 必须 ok=true 且 name/size/mtime_ms/sha256 匹配
//   <实例状态目录>/.last-offsite.json        最近一次异地加密复制结果（时间/ok/密文 sha/大小/错误）
//   <实例状态目录>/.last-restore-drill.json  最近一次“完整”恢复演练结果（verify-only 不会写它）
//   <实例状态目录>/.last-restore.json        可选：最近恢复耗时，仅报告/异常时警告
//   WMS_OFFSITE_DIR/objects/*.offsite/      manifest + payload 头部/大小；最近一次成功记录对应密文
//                                            额外流式计算整文件 SHA-256 与 manifest/状态核对（不验 GCM，无密钥）
//   磁盘容量：fs.statfsSync（默认注入 fs.statfsSync，测试可注入假函数）
//
// 阈值（环境变量）：
//   WMS_BACKUP_MAX_AGE_HOURS      最近有效本地备份最大年龄，默认 36 小时（超过即 critical）
//   WMS_BACKUP_MIN_FREE_MB        BACKUP_DIR 所在卷最小可用空间，默认 1024 MB（低于即 critical）
//   WMS_BACKUP_MIN_FREE_PERCENT   同一卷最小可用比例，默认 5%（低于即 critical；与 MB 条件为“或”）
//   WMS_OFFSITE_MAX_AGE_HOURS     已配置异地时，最近一次成功加密复制最大年龄，默认 36 小时（超过即 critical）
//   WMS_DRILL_MAX_AGE_DAYS        最近一次完整恢复演练最大年龄，默认 30 天（超过即 warning）
//   WMS_DRILL_REQUIRED            设为 1/true 时，演练缺失/过期/失败从 warning 升级为 critical
//
// “最近已验证备份”年龄按 .dump 文件自身 mtime 计算（要求当前旁挂校验仍 ok 且 size/mtime/sha 格式匹配），
// 这样对旧备份重新点“校验”不会把已停摆的备份任务伪装成新鲜备份。健康检查不做全量重哈希本地 dump
// （避免每次巡检读满整盘）；异地最近成功密文会读一遍做整文件 SHA 核对。
// ============================================================
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BACKUP_DIR,
  OFFSITE_OBJECT_SUFFIX,
  OFFSITE_STATE_FILE,
  RESTORE_DRILL_STATE_FILE,
  inspectLocalBackup,
  isSafeBackupName,
  listOffsiteArtifacts,
  inspectOffsiteArtifactFiles,
  sha256File,
  errorMessage
} from '../server/backup-offsite.js'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const LEVEL_NAME = ['healthy', 'warning', 'critical']
const LEVEL_RANK = { healthy: 0, warning: 1, critical: 2 }
const RESTORE_STATE_FILE = '.last-restore.json'

const round2 = n => Math.round(n * 100) / 100

function parseArgs (argv) {
  const out = { json: false, help: false }
  for (const a of argv) {
    if (a === '--json') out.json = true
    else if (a === '-h' || a === '--help') out.help = true
    else throw new Error(`未知参数：${a}`)
  }
  return out
}

function readJsonIfExists (file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, value: null, error: null }
    return { exists: true, value: null, error: `无法读取（${e.code || errorMessage(e)}）` }
  }
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { exists: true, value: null, error: '不是 JSON 对象' }
    return { exists: true, value, error: null }
  } catch { return { exists: true, value: null, error: 'JSON 无法解析' } }
}

function pickDateMs (obj, keys) {
  for (const k of keys) {
    const v = obj[k]
    if (v === undefined || v === null || v === '') continue
    if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v
    if (typeof v === 'string') {
      const ms = Date.parse(v)
      if (Number.isFinite(ms)) return ms
    }
  }
  return null
}

function pickDurationMs (obj, timeKeys) {
  for (const k of ['durationMs', 'duration_ms', 'elapsedMs', 'elapsed_ms', 'tookMs', 'took_ms', 'ms']) {
    const v = obj[k]
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
  }
  const started = pickDateMs(obj, ['startedAt', 'started_at', 'startTime', 'beginAt'])
  const ended = pickDateMs(obj, timeKeys)
  if (started !== null && ended !== null && ended >= started) return ended - started
  return null
}

function nearestExistingPath (p) {
  let cur = path.resolve(p)
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(cur)) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

/**
 * 计算健康报告。可注入 env、now 与 statfsSync，便于测试完全脱离真实环境/磁盘。
 * 返回 { checkedAt,status,exitCode,ok,summary,checks:{backup,disk,restore,offsite,drill},issues,... }
 */
export async function evaluateBackupHealth (options = {}) {
  const env = options.env || process.env
  const nowInput = options.now !== undefined ? (typeof options.now === 'function' ? options.now() : options.now) : Date.now()
  const nowMs = nowInput instanceof Date ? nowInput.getTime() : Number(nowInput)
  if (!Number.isFinite(nowMs)) throw new Error('evaluateBackupHealth: now 无效')
  const statfsSync = options.statfsSync || fs.statfsSync

  const issues = []
  let worst = 0
  const add = (level, code, message, check = null) => {
    const name = LEVEL_NAME[level]
    issues.push({ level: name, code, message })
    if (level > worst) worst = level
    if (check && level > LEVEL_RANK[check.status]) check.status = name
  }
  const cfgNumber = (name, def, { allowZero = false, max = Infinity } = {}) => {
    const raw = env[name]
    if (raw === undefined || raw === null || String(raw).trim() === '') return def
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0) || n > max) {
      add(1, 'INVALID_CONFIG', `环境变量 ${name}=${JSON.stringify(String(raw))} 非法，已使用默认值 ${def}`)
      return def
    }
    return n
  }
  const backupMaxAgeHours = cfgNumber('WMS_BACKUP_MAX_AGE_HOURS', 36)
  const offsiteMaxAgeHours = cfgNumber('WMS_OFFSITE_MAX_AGE_HOURS', 36)
  const drillMaxAgeDays = cfgNumber('WMS_DRILL_MAX_AGE_DAYS', 30)
  const minFreeMb = cfgNumber('WMS_BACKUP_MIN_FREE_MB', 1024, { allowZero: true })
  const minFreePercent = cfgNumber('WMS_BACKUP_MIN_FREE_PERCENT', 5, { allowZero: true, max: 100 })
  const drillRequired = ['1', 'true', 'yes', 'on'].includes(String(env.WMS_DRILL_REQUIRED || '').trim().toLowerCase())
  const drillSeverity = drillRequired ? 2 : 1

  const backupDir = path.resolve(String(env.BACKUP_DIR || '').trim() || (options.backupDir ? String(options.backupDir) : DEFAULT_BACKUP_DIR))
  const stateDir = path.resolve(String(env.WMS_INSTANCE_STATE_DIR || '').trim() || (options.stateDir ? String(options.stateDir) : backupDir))
  const offsiteRaw = String(env.WMS_OFFSITE_DIR || '').trim()
  const offsiteDir = offsiteRaw ? path.resolve(offsiteRaw) : null
  const thresholds = { backupMaxAgeHours, offsiteMaxAgeHours, drillMaxAgeDays, minFreeMb, minFreePercent, drillRequired }

  // ── 1. 本地备份：有效/无效/验证失败计数与最新已验证年龄 ───────────────
  const backup = {
    status: 'healthy',
    dir: backupDir,
    dirExists: false,
    maxAgeHours: backupMaxAgeHours,
    totalDumps: 0,
    validCount: 0,
    invalidCount: 0,
    verificationFailedCount: 0,
    latest: null,
    tooOld: false,
    invalidDumps: []
  }
  try {
    const entries = fs.readdirSync(backupDir, { withFileTypes: true })
    backup.dirExists = true
    let latestStat = null
    for (const ent of entries) {
      const name = ent.name
      if (name.startsWith('.') || !name.endsWith('.dump')) continue
      backup.totalDumps++
      if (!isSafeBackupName(name)) {
        backup.invalidCount++
        backup.invalidDumps.push({ name, reason: '备份文件名不符合命名白名单', verificationFailed: false })
        continue
      }
      const info = inspectLocalBackup(backupDir, name)
      if (info.valid) {
        backup.validCount++
        const mtimeMs = info.stat.mtimeMs
        if (!latestStat || mtimeMs > latestStat.mtimeMs || (mtimeMs === latestStat.mtimeMs && name.localeCompare(latestStat.name) > 0)) {
          latestStat = { name, mtimeMs }
          backup.latest = {
            name,
            mtime: new Date(mtimeMs).toISOString(),
            mtimeMs,
            size: info.stat.size,
            sha256: info.sha256,
            checkedAt: typeof info.sidecar?.checked_at === 'string' && Number.isFinite(Date.parse(info.sidecar.checked_at)) ? info.sidecar.checked_at : null,
            ageHours: null
          }
        }
      } else {
        backup.invalidCount++
        if (info.verificationFailed) backup.verificationFailedCount++
        backup.invalidDumps.push({ name, reason: info.reason, verificationFailed: !!info.verificationFailed })
      }
    }
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) backup.dirError = errorMessage(e)
  }
  if (backup.validCount === 0) {
    add(2, 'NO_VALID_BACKUP', backup.dirExists ? `BACKUP_DIR 中没有通过旁挂校验且 size/mtime 匹配的本地备份：${backupDir}` : `BACKUP_DIR 不存在或不可读：${backupDir}${backup.dirError ? `（${backup.dirError}）` : ''}`, backup)
  } else {
    const ageHours = Math.max(0, (nowMs - backup.latest.mtimeMs) / HOUR_MS)
    backup.latest.ageHours = round2(ageHours)
    if (ageHours > backupMaxAgeHours) {
      backup.tooOld = true
      add(2, 'BACKUP_TOO_OLD', `最近有效本地备份 ${backup.latest.name} 已 ${backup.latest.ageHours} 小时未更新，超过阈值 ${backupMaxAgeHours} 小时`, backup)
    }
  }
  if (backup.invalidCount > 0) {
    const sample = backup.invalidDumps.slice(0, 3).map(d => `${d.name}（${d.reason}）`).join('；')
    add(1, 'INVALID_BACKUPS', `发现 ${backup.invalidCount} 个未通过校验/不可用的 .dump（其中旁挂验证失败 ${backup.verificationFailedCount} 个）：${sample}${backup.invalidCount > 3 ? ' …' : ''}`, backup)
  }

  // ── 2. 磁盘容量：BACKUP_DIR 所在卷（不存在则向上找最近存在的父目录读同一卷）────
  const disk = {
    status: 'healthy',
    path: backupDir,
    fsPath: null,
    totalBytes: null,
    freeBytes: null,
    freeMb: null,
    freePercent: null,
    minFreeMb,
    minFreePercent,
    low: false
  }
  try {
    const target = nearestExistingPath(backupDir)
    if (!target) throw new Error('找不到可用于读取磁盘容量的已存在目录')
    disk.fsPath = target
    const s = statfsSync(target)
    const bsize = Number(s.bsize)
    const blocks = Number(s.blocks)
    const availBlocks = Number(s.bavail !== undefined ? s.bavail : s.bfree)
    const total = blocks * bsize
    const free = availBlocks * bsize
    if (!(Number.isFinite(total) && Number.isFinite(free) && total > 0 && free >= 0)) throw new Error('statfs 返回值非法')
    const freeMb = free / (1024 * 1024)
    const freePercent = (free / total) * 100
    disk.totalBytes = Math.round(total)
    disk.freeBytes = Math.round(free)
    disk.freeMb = round2(freeMb)
    disk.freePercent = round2(freePercent)
    if (freeMb < minFreeMb || freePercent < minFreePercent) {
      disk.low = true
      add(2, 'DISK_LOW', `备份卷可用空间 ${disk.freeMb} MB（${disk.freePercent}%），低于阈值 ${minFreeMb} MB 或 ${minFreePercent}%`, disk)
    }
  } catch (e) {
    add(1, 'DISK_UNREADABLE', `无法读取备份卷容量：${errorMessage(e)}`, disk)
  }

  // ── 3. 可选 .last-restore.json：仅报告最近恢复耗时/状态 ─────────────────
  const restore = { status: 'healthy', present: false, ok: null, time: null, ageHours: null, durationMs: null, parseError: null }
  const restoreState = readJsonIfExists(path.join(stateDir, RESTORE_STATE_FILE))
  if (restoreState.exists) {
    restore.present = true
    if (!restoreState.value) {
      restore.parseError = restoreState.error
      add(1, 'RESTORE_STATE_INVALID', `${RESTORE_STATE_FILE} 无法解析：${restoreState.error}`, restore)
    } else {
      const obj = restoreState.value
      const timeMs = pickDateMs(obj, ['time', 'finishedAt', 'finished_at', 'at', 'timestamp', 'createdAt', 'endTime', 'endedAt'])
      if (timeMs !== null) {
        restore.time = new Date(timeMs).toISOString()
        restore.ageHours = round2(Math.max(0, (nowMs - timeMs) / HOUR_MS))
      }
      restore.durationMs = pickDurationMs(obj, ['time', 'finishedAt', 'finished_at', 'at', 'timestamp', 'createdAt', 'endTime', 'endedAt'])
      if (obj.ok === false || obj.success === false) restore.ok = false
      else if (obj.ok === true || obj.success === true) restore.ok = true
      if (restore.ok === false) add(1, 'RECENT_RESTORE_FAILED', `${RESTORE_STATE_FILE} 记录的最近一次恢复结果为失败`, restore)
    }
  }

  // ── 4. 异地加密复制：最近成功状态 + 年龄 + 密文实际完整性 ───────────────
  const offsite = {
    configured: !!offsiteDir,
    dir: offsiteDir,
    status: 'healthy',
    maxAgeHours: offsiteMaxAgeHours,
    last: null,
    ageHours: null,
    artifactCount: 0,
    invalidArtifactCount: 0,
    invalidArtifacts: [],
    artifact: null,
    verifiedBy: null
  }
  if (!offsiteDir) {
    add(1, 'OFFSITE_NOT_CONFIGURED', '未配置 WMS_OFFSITE_DIR：异地加密副本未启用（离线容灾缺失）', offsite)
  } else {
    let dirOk = false
    try {
      const st = fs.statSync(offsiteDir)
      dirOk = st.isDirectory()
      if (!dirOk) add(2, 'OFFSITE_UNAVAILABLE', `WMS_OFFSITE_DIR 不是目录：${offsiteDir}`, offsite)
    } catch (e) {
      add(2, 'OFFSITE_UNAVAILABLE', `WMS_OFFSITE_DIR 不存在或不可访问：${offsiteDir}（${e.code || errorMessage(e)}）`, offsite)
    }
    if (dirOk) {
      // 4a. 扫描托管对象（轻量结构检查：manifest + payload 大小/头部）。
      try {
        const artifacts = await listOffsiteArtifacts(offsiteDir)
        offsite.artifactCount = artifacts.length
        for (const a of artifacts) {
          try {
            await inspectOffsiteArtifactFiles(a.objectDir)
          } catch (e) {
            offsite.invalidArtifactCount++
            offsite.invalidArtifacts.push({ name: a.backupName, reason: errorMessage(e) })
          }
        }
        if (offsite.invalidArtifactCount > 0) {
          const sample = offsite.invalidArtifacts.slice(0, 3).map(x => `${x.name}（${x.reason}）`).join('；')
          add(1, 'OFFSITE_INVALID_ARTIFACTS', `异地目录有 ${offsite.invalidArtifactCount} 个密文对象未通过结构检查：${sample}${offsite.invalidArtifactCount > 3 ? ' …' : ''}`, offsite)
        }
      } catch (e) {
        add(2, 'OFFSITE_UNAVAILABLE', `读取异地密文目录失败：${errorMessage(e)}`, offsite)
      }
      // 4b. .last-offsite.json
      const stRead = readJsonIfExists(path.join(stateDir, OFFSITE_STATE_FILE))
      if (!stRead.exists) {
        add(1, 'OFFSITE_NEVER_COPIED', `已配置异地目录，但尚无 ${OFFSITE_STATE_FILE} 成功复制记录`, offsite)
      } else if (!stRead.value) {
        add(1, 'OFFSITE_STATE_INVALID', `${OFFSITE_STATE_FILE} 无法解析：${stRead.error}`, offsite)
      } else {
        const s = stRead.value
        offsite.last = {
          time: typeof s.time === 'string' ? s.time : null,
          ok: s.ok === true ? true : (s.ok === false ? false : null),
          backupName: typeof s.backupName === 'string' ? s.backupName : null,
          cipherSha256: typeof s.cipherSha256 === 'string' ? s.cipherSha256 : null,
          cipherSize: typeof s.cipherSize === 'number' ? s.cipherSize : null,
          durationMs: typeof s.durationMs === 'number' ? s.durationMs : null,
          error: s.error == null ? null : String(s.error)
        }
        if (s.ok !== true) {
          add(2, 'OFFSITE_LAST_FAILED', `最近一次异地加密复制失败（${s.time || '时间未知'}，备份 ${s.backupName || '未知'}）：${s.error || '状态 ok 不为 true'}`, offsite)
        } else {
          const timeMs = parseStateTime(s.time)
          if (timeMs === null) {
            add(1, 'OFFSITE_STATE_INVALID', `${OFFSITE_STATE_FILE} 的 time 缺失或非法，无法判断最近成功复制年龄`, offsite)
          } else {
            const ageHours = Math.max(0, (nowMs - timeMs) / HOUR_MS)
            offsite.ageHours = round2(ageHours)
            if (ageHours > offsiteMaxAgeHours) {
              add(2, 'OFFSITE_TOO_OLD', `最近一次成功的异地加密复制在 ${offsite.ageHours} 小时前（备份 ${s.backupName || '未知'}），超过阈值 ${offsiteMaxAgeHours} 小时`, offsite)
            }
          }
          // 交叉核对：状态声称成功的密文必须仍在、大小/头部/SHA-256 与 manifest/状态一致。
          try {
            if (!s.backupName || !isSafeBackupName(s.backupName)) throw new Error('状态里的 backupName 非法')
            const objectDir = path.join(offsiteDir, 'objects', s.backupName + OFFSITE_OBJECT_SUFFIX)
            const info = await inspectOffsiteArtifactFiles(objectDir)
            if (info.manifest.originalName !== s.backupName) throw new Error('manifest.originalName 与状态 backupName 不一致')
            if (!s.cipherSha256 || info.manifest.cipherSha256 !== String(s.cipherSha256).toLowerCase()) throw new Error('manifest.cipherSha256 与状态记录不一致')
            if (s.cipherSize !== info.cipherSize) throw new Error(`状态 cipherSize=${s.cipherSize} 与密文实际大小 ${info.cipherSize} 不一致`)
            const actualSha = await sha256File(info.cipherPath)
            if (actualSha !== info.manifest.cipherSha256) throw new Error(`密文实际 SHA-256 ${actualSha} 与 manifest ${info.manifest.cipherSha256} 不一致`)
            offsite.artifact = { valid: true, backupName: s.backupName, objectDir, cipherPath: info.cipherPath, cipherSha256: actualSha, cipherSize: info.cipherSize }
            offsite.verifiedBy = 'cipher-file-sha256+header（健康检查无密钥，不做 GCM 解密）'
          } catch (e) {
            offsite.artifact = { valid: false, backupName: s.backupName && isSafeBackupName(s.backupName) ? s.backupName : null, reason: errorMessage(e) }
            add(2, 'OFFSITE_ARTIFACT_INVALID', `最近一次成功的异地密文不存在或已损坏/被替换：${errorMessage(e)}`, offsite)
          }
        }
      }
    }
  }

  // ── 5. 最近完整恢复演练（.last-restore-drill.json）──────────────────────
  const drill = { status: 'healthy', required: drillRequired, severity: LEVEL_NAME[drillSeverity], maxAgeDays: drillMaxAgeDays, last: null, ageDays: null, fullRestore: null }
  const drillRead = readJsonIfExists(path.join(stateDir, RESTORE_DRILL_STATE_FILE))
  if (!drillRead.exists) {
    add(drillSeverity, 'DRILL_MISSING', `尚无完整恢复演练记录（${RESTORE_DRILL_STATE_FILE} 不存在；--verify-only 不算完整演练）`, drill)
  } else if (!drillRead.value) {
    add(drillSeverity, 'DRILL_STATE_INVALID', `${RESTORE_DRILL_STATE_FILE} 无法解析：${drillRead.error}`, drill)
  } else {
    const d = drillRead.value
    drill.last = {
      time: typeof d.time === 'string' ? d.time : null,
      ok: d.ok === true ? true : (d.ok === false ? false : null),
      mode: typeof d.mode === 'string' ? d.mode : null,
      fullRestore: d.fullRestore === true ? true : (d.fullRestore === false ? false : null),
      cipher: typeof d.cipher === 'string' ? d.cipher : null,
      backupName: typeof d.backupName === 'string' ? d.backupName : null,
      durationMs: typeof d.durationMs === 'number' ? d.durationMs : null,
      tableCount: typeof d.tableCount === 'number' ? d.tableCount : null,
      totalRows: typeof d.totalRows === 'number' ? d.totalRows : null,
      database: typeof d.database === 'string' ? d.database : null,
      dropped: typeof d.dropped === 'boolean' ? d.dropped : null,
      error: d.error == null ? null : String(d.error)
    }
    const isFull = !(d.mode === 'verify-only' || d.fullRestore === false)
    drill.fullRestore = isFull
    if (!isFull) add(drillSeverity, 'DRILL_NOT_FULL', '最近演练记录是 verify-only/非完整恢复，不计为有效恢复演练', drill)
    if (d.ok !== true) {
      add(drillSeverity, 'DRILL_FAILED', `最近一次完整恢复演练失败（${d.time || '时间未知'}）：${d.error || '状态 ok 不为 true'}`, drill)
    } else {
      const timeMs = parseStateTime(d.time)
      if (timeMs === null) {
        add(drillSeverity, 'DRILL_STATE_INVALID', `${RESTORE_DRILL_STATE_FILE} 的 time 缺失或非法，无法判断演练是否过期`, drill)
      } else {
        const ageDays = Math.max(0, (nowMs - timeMs) / DAY_MS)
        drill.ageDays = round2(ageDays)
        if (ageDays > drillMaxAgeDays) {
          add(drillSeverity, 'DRILL_STALE', `最近一次完整恢复演练在 ${drill.ageDays} 天前，超过阈值 ${drillMaxAgeDays} 天`, drill)
        }
      }
    }
  }

  const status = LEVEL_NAME[worst]
  const exitCode = worst
  const criticals = issues.filter(i => i.level === 'critical')
  const warnings = issues.filter(i => i.level === 'warning')
  const summary = exitCode === 0
    ? '全部备份运维检查通过'
    : (criticals[0]?.message || warnings[0]?.message || '存在异常')
  return {
    checkedAt: new Date(nowMs).toISOString(),
    status,
    exitCode,
    ok: exitCode === 0,
    summary,
    backupDir,
    instanceStateDir: stateDir,
    offsiteDir,
    thresholds,
    checks: { backup, disk, restore, offsite, drill },
    counts: { critical: criticals.length, warning: warnings.length },
    issues
  }
}

function parseStateTime (v) {
  if (typeof v !== 'string' || !v.trim()) return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? ms : null
}

const statusLabel = s => ({ healthy: '健康', warning: '警告', critical: '严重' }[s] || s)
const fmtBytes = n => {
  if (!Number.isFinite(n)) return '未知'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 10 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

export function formatHealthReport (r) {
  const { backup, disk, restore, offsite, drill } = r.checks
  const lines = []
  lines.push(`仓储备份健康检查：${statusLabel(r.status)}（exit ${r.exitCode}）  ${r.checkedAt}`)
  lines.push(`  概览：${r.summary}`)
  lines.push(`  目录：BACKUP_DIR=${r.backupDir}；实例状态=${r.instanceStateDir}；异地=${r.offsiteDir || '未配置'}`)
  lines.push('')
  lines.push(`[本地备份] ${statusLabel(backup.status)}  有效 ${backup.validCount} / 无效 ${backup.invalidCount}（其中旁挂验证失败 ${backup.verificationFailedCount}），阈值 ${backup.maxAgeHours} 小时`)
  if (backup.latest) {
    lines.push(`  最近有效：${backup.latest.name}，${backup.latest.ageHours} 小时前生成，${fmtBytes(backup.latest.size)}，已通过旁挂校验${backup.latest.tooOld ? '（已超过年龄阈值）' : ''}`)
  } else lines.push('  最近有效：无')
  for (const d of backup.invalidDumps.slice(0, 5)) lines.push(`  无效：${d.name} — ${d.reason}`)
  if (backup.invalidDumps.length > 5) lines.push(`  … 另有 ${backup.invalidDumps.length - 5} 个无效备份`)
  lines.push(`[磁盘容量] ${statusLabel(disk.status)}  ${disk.freeMb === null ? '读取失败' : `可用 ${fmtBytes(disk.freeBytes)}（${disk.freeMb} MB，${disk.freePercent}%），阈值 ≥${disk.minFreeMb} MB 且 ≥${disk.minFreePercent}%`}${disk.low ? '（容量不足）' : ''}`)
  lines.push(`[异地加密副本] ${offsite.configured ? statusLabel(offsite.status) : '未启用（警告）'}  ${offsite.configured ? `目录 ${offsite.dir}；托管对象 ${offsite.artifactCount} 个，结构异常 ${offsite.invalidArtifactCount} 个` : '未配置 WMS_OFFSITE_DIR'}`)
  if (offsite.configured) {
    if (offsite.last) {
      lines.push(`  最近复制：${offsite.last.ok === true ? '成功' : '失败'}，${offsite.last.time || '时间未知'}${offsite.ageHours !== null ? `（${offsite.ageHours} 小时前，阈值 ${offsite.maxAgeHours} 小时）` : ''}，备份 ${offsite.last.backupName || '未知'}${offsite.last.error ? `，错误：${offsite.last.error}` : ''}`)
    } else lines.push('  最近复制：无记录')
    if (offsite.artifact) lines.push(`  密文核对：${offsite.artifact.valid ? `通过（整文件 SHA-256 ${offsite.artifact.cipherSha256}，${fmtBytes(offsite.artifact.cipherSize)}）` : `失败（${offsite.artifact.reason}）`}`)
  } else lines.push('  提示：异地副本未启用，仅本地备份无法抵御整机/机房级故障。')
  lines.push(`[恢复演练] ${statusLabel(drill.status)}  最近完整演练：${drill.last ? `${drill.last.ok === true ? '成功' : '失败'}，${drill.last.time || '时间未知'}${drill.ageDays !== null ? `（${drill.ageDays} 天前）` : ''}${drill.last.tableCount !== null ? `，${drill.last.tableCount} 表 / ${drill.last.totalRows ?? '—'} 行` : ''}${drill.last.error ? `，错误：${drill.last.error}` : ''}` : '无记录'}；阈值 ${drill.maxAgeDays} 天${drill.required ? '，必需（critical）' : '，默认仅警告'}（verify-only 不算）`)
  lines.push(`[最近恢复耗时] ${restore.present ? `${restore.ok === false ? '失败' : (restore.ok === true ? '成功' : '状态未知')}，${restore.time || '时间未知'}，耗时 ${restore.durationMs !== null ? `${restore.durationMs} ms` : '未知'}${restore.parseError ? `（解析失败：${restore.parseError}）` : ''}` : '无 .last-restore.json（可选，不影响状态）'}`)
  if (r.issues.length) {
    lines.push('')
    lines.push('问题列表：')
    for (const i of r.issues) lines.push(`  [${i.level === 'critical' ? '严重' : '警告'}] ${i.code}：${i.message}`)
  }
  lines.push('')
  lines.push(`结论：${statusLabel(r.status)}（exit ${r.exitCode}：0 健康 / 1 警告降级 / 2 严重）`)
  return lines.join('\n')
}

const USAGE = `用法：node deploy/backup-health.mjs [--json]
只读检查本地备份、异地加密副本、恢复演练记录、可选恢复耗时与备份卷容量。
退出码：0 healthy；1 warning/degraded；2 critical。阈值见脚本头部注释。`

async function main () {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) {
    console.error(`参数错误：${errorMessage(e)}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (args.help) { console.log(USAGE); return }
  try {
    const report = await evaluateBackupHealth({ env: process.env })
    if (args.json) console.log(JSON.stringify(report, null, 2))
    else console.log(formatHealthReport(report))
    process.exitCode = report.exitCode
  } catch (e) {
    const msg = errorMessage(e)
    if (args.json) console.log(JSON.stringify({ checkedAt: new Date().toISOString(), status: 'critical', exitCode: 2, ok: false, summary: `健康检查执行失败：${msg}`, error: msg, issues: [{ level: 'critical', code: 'HEALTH_CHECK_ERROR', message: msg }] }, null, 2))
    else console.error(`健康检查执行失败：${msg}`)
    process.exitCode = 2
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
if (isMain) await main()
