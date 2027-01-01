#!/usr/bin/env node
// ============================================================
// OSS 备份日报 / 工作台确认 / OSS 占用状态 / 恢复演练提醒 自测
// 纯 Node + os.tmpdir 临时目录，不连接数据库、不访问真实 OSS、不读写仓库 backups/。
// 运行：node deploy/check-oss-backup-status.mjs
// ============================================================
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(path.join(ROOT, 'server', 'oss-backup-status.js')).href)
const { recordOssBackupEvent, getOssStatus, ackDailyReport, getDailyReport, getDrillInfo, readOssUsage, writeJsonAtomic } = mod

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-oss-status-check-'))
const STATE = path.join(TMP, 'state')
let pass = 0, fail = 0
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log('PASS ' + name) } else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) } }
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8')

try {
  const DAY1 = '2027-01-01T01:00:00.000Z' // 上海 2027-01-01 09:00
  const NOW = new Date('2027-01-02T02:00:00.000Z') // 上海 2027-01-02 10:00

  // 1) 无改动跳过也生成当天日报；未确认时待办
  let r = recordOssBackupEvent({ source: 'intraday', action: 'skipped', at: DAY1, message: '自上次备份以来数据库无写入', stateDir: STATE })
  check('跳过事件生成日报：status=skipped, skipCount=1', r.date === '2027-01-01' && r.status === 'skipped' && r.skipCount === 1 && r.severity === 0, JSON.stringify(r))
  let s = getOssStatus({ stateDir: STATE, now: NOW, env: {} })
  check('未确认的跳过日报出现在 pending', s.daily.pending.length === 1 && s.daily.pending[0].date === '2027-01-01' && s.daily.pending[0].status === 'skipped')
  check('日报 lastSkip 带原因', s.daily.pending[0].lastSkip?.message.includes('无写入'))

  // 2) 管理员确认后消失
  let a = ackDailyReport('2027-01-01', 'admin', { stateDir: STATE, now: new Date('2027-01-02T02:01:00.000Z') })
  check('确认返回 ack 信息', a.ok && a.date === '2027-01-01' && a.ack.by === 'admin' && a.ack.severity === 0)
  s = getOssStatus({ stateDir: STATE, now: NOW, env: {} })
  check('确认后 pending 清空', s.daily.pending.length === 0)

  // 3) 当天后续成功备份不重新弹（级别 0 → 0）
  r = recordOssBackupEvent({ source: 'intraday', action: 'backup', at: '2027-01-01T03:00:00.000Z', backupName: 'wms-20270101-110000-000-cron.dump', uploadedAt: '2027-01-01T03:00:01.000Z', stateDir: STATE })
  s = getOssStatus({ stateDir: STATE, now: NOW, env: {} })
  check('成功备份累计：status=ok, backupCount=1, skipCount=1', r.status === 'ok' && r.backupCount === 1 && r.skipCount === 1 && r.latestBackupName === 'wms-20270101-110000-000-cron.dump', JSON.stringify(r))
  check('确认后当天又有普通成功备份：不重新出现', s.daily.pending.length === 0)

  // 4) 上传失败 → 具体原因 + 重新出现在工作台
  const errMsg = '上传命令失败（退出码 1）：ossutil: AccessDenied The bucket you access does not belong to you'
  r = recordOssBackupEvent({ source: 'intraday', action: 'error', at: '2027-01-01T04:00:00.000Z', stage: 'upload', error: errMsg, stateDir: STATE })
  s = getOssStatus({ stateDir: STATE, now: NOW, env: {} })
  check('上传失败：status=error severity=2 带 stage/message', r.status === 'error' && r.severity === 2 && r.lastError.stage === 'upload' && r.lastError.message === errMsg, JSON.stringify(r))
  check('已确认当天出现更高级别错误 → 重新进入 pending', s.daily.pending.length === 1 && s.daily.pending[0].status === 'error' && s.daily.pending[0].lastError.message === errMsg)

  // 5) 确认错误后，后续成功变 partial(1) 不高于已确认级别 2 → 不再出现
  ackDailyReport('2027-01-01', 'admin', { stateDir: STATE, now: new Date('2027-01-02T02:02:00.000Z') })
  r = recordOssBackupEvent({ source: 'intraday', action: 'backup', at: '2027-01-01T05:00:00.000Z', backupName: 'wms-20270101-130000-000-cron.dump', stateDir: STATE })
  s = getOssStatus({ stateDir: STATE, now: NOW, env: {} })
  check('有历史错误 + 最新成功 → status=partial severity=1，成功数 2 错误数 1', r.status === 'partial' && r.severity === 1 && r.backupCount === 2 && r.errorCount === 1, JSON.stringify(r))
  check('确认级别 2 后 partial(1) 不重新出现', s.daily.pending.length === 0)

  // 6) 另一天只有失败（未确认）→ pending，按日期倒序
  recordOssBackupEvent({ source: 'daily', action: 'error', at: '2027-01-02T00:30:00.000Z', stage: 'dump', error: 'pg_dump 失败：磁盘空间不足', stateDir: STATE })
  recordOssBackupEvent({ source: 'intraday', action: 'skipped', at: '2027-01-02T01:00:00.000Z', message: '无写入变化', stateDir: STATE })
  s = getOssStatus({ stateDir: STATE, now: NOW, env: {} })
  check('2027-01-02 当日失败+跳过 → pending 仅新日期', s.daily.pending.length === 1 && s.daily.pending[0].date === '2027-01-02')
  check('新日期日报 status=error（最近一次为跳过但当日有错误 -> partial）', ['partial', 'error'].includes(s.daily.pending[0].status), JSON.stringify(s.daily.pending[0]))

  // 7) 日报持久文件结构
  const raw = JSON.parse(fs.readFileSync(path.join(STATE, '.oss-daily', '2027-01-01.json'), 'utf8'))
  check('日报文件按自然日保存并累计来源统计', raw.sources.intraday.attempts === 4 && raw.sources.intraday.backups === 2 && raw.sources.intraday.skips === 1 && raw.sources.intraday.errors === 1, JSON.stringify(raw.sources))
  check('非法日期/不存在日期确认抛错', (() => { try { ackDailyReport('2027-02-01', 'admin', { stateDir: STATE }); return false } catch { return true } })() && (() => { try { ackDailyReport('bad-date', 'admin', { stateDir: STATE }); return false } catch { return true } })())

  // 8) 恢复演练提醒
  let d = getDrillInfo({ stateDir: STATE, now: NOW, env: { WMS_DRILL_MAX_AGE_DAYS: '30', WMS_DRILL_REMIND_DAYS: '12' } })
  check('无演练记录 → state=missing + 提醒', d.state === 'missing' && d.notice?.code === 'DRILL_MISSING' && d.notice.level === 'warning')
  fs.writeFileSync(path.join(STATE, '.last-restore-drill.json'), JSON.stringify({ time: '2027-01-01T00:00:00.000Z', ok: false, fullRestore: true, mode: 'full', error: '临时演练库清理失败' }))
  d = getDrillInfo({ stateDir: STATE, now: NOW, env: { WMS_DRILL_MAX_AGE_DAYS: '30', WMS_DRILL_REMIND_DAYS: '12' } })
  check('最近演练失败 → state=failed + error 提示具体原因', d.state === 'failed' && d.notice?.code === 'DRILL_FAILED' && d.notice.level === 'error' && /临时演练库清理失败/.test(d.notice.message), JSON.stringify(d))
  fs.writeFileSync(path.join(STATE, '.last-restore-drill.json'), JSON.stringify({ time: '2027-01-02T00:00:00.000Z', ok: true, fullRestore: true, mode: 'full', backupName: 'wms-x.dump', tableCount: 35, totalRows: 15044, durationMs: 1484 }))
  d = getDrillInfo({ stateDir: STATE, now: NOW, env: { WMS_DRILL_MAX_AGE_DAYS: '30', WMS_DRILL_REMIND_DAYS: '12' } })
  check('刚成功演练（1 天内）→ state=ok 无提醒', d.state === 'ok' && d.notice === null && d.last.ok === true && d.last.tableCount === 35, JSON.stringify(d))
  fs.writeFileSync(path.join(STATE, '.last-restore-drill.json'), JSON.stringify({ time: '2026-12-20T00:00:00.000Z', ok: true, fullRestore: true, mode: 'full', backupName: 'wms-old.dump' }))
  d = getDrillInfo({ stateDir: STATE, now: NOW, env: { WMS_DRILL_MAX_AGE_DAYS: '30', WMS_DRILL_REMIND_DAYS: '12' } })
  check('超过提醒天数 12 但未超 30 → state=due + 提醒', d.state === 'due' && d.notice?.code === 'DRILL_DUE' && d.notice.level === 'warning', JSON.stringify(d))
  fs.writeFileSync(path.join(STATE, '.last-restore-drill.json'), JSON.stringify({ time: '2026-11-01T00:00:00.000Z', ok: true, fullRestore: true, mode: 'full', backupName: 'wms-old.dump' }))
  d = getDrillInfo({ stateDir: STATE, now: NOW, env: { WMS_DRILL_MAX_AGE_DAYS: '30', WMS_DRILL_REMIND_DAYS: '12' } })
  check('超过 30 天 → state=overdue + error 提醒', d.state === 'overdue' && d.notice?.code === 'DRILL_OVERDUE' && d.notice.level === 'error', JSON.stringify(d))

  // 9) OSS 占用读取
  writeJsonAtomic(path.join(STATE, '.oss-usage.json'), { version: 1, ok: true, updatedAt: '2027-01-02T01:55:00.000Z', lastSuccessAt: '2027-01-02T01:55:00.000Z', bucket: 'wms-backup-0001', prefix: 'offsite/objects/', backupCount: 12, objectCount: 24, totalBytes: 3131592, latestBackupAt: '2027-01-02T01:30:00.000Z' })
  s = getOssStatus({ stateDir: STATE, now: NOW, env: {} })
  check('getOssStatus 带出 usage（份数/大小/最新备份时间）', s.usage && s.usage.backupCount === 12 && s.usage.totalBytes === 3131592 && s.usage.latestBackupAt === '2027-01-02T01:30:00.000Z')
  check('readOssUsage 无文件返回 null', readOssUsage({ stateDir: path.join(TMP, 'none') }) === null)

  // 10) 静态接线检查
  const api = read('server/api.js')
  check('API：GET /api/backup/oss-status 在鉴权后、观察者可读', /if \(path === '\/api\/backup\/oss-status' && method === 'GET'\) return ossBackupStatus\(\)/.test(api))
  check('API：POST /api/backup/oss-daily/ack 在 requireAdmin 之后', /if \(path === '\/api\/backup\/oss-daily\/ack' && method === 'POST'\) return ossDailyAck\(body, user\)/.test(api) && api.indexOf('await requireAdmin(user)') < api.indexOf('ossDailyAck(body, user)'))
  const dash = read('src/views/Dashboard.vue')
  check('工作台：展示 OSS 异地备份日报 + 确认按钮 + 演练提醒', /OSS 异地备份日报/.test(dash) && /ackOssDaily\(r\.date\)/.test(dash) && /drillNotice/.test(dash) && /确认'/.test(dash))
  check('工作台：日报文案覆盖 ok/partial/error/skipped', /r\.status === 'error'/.test(dash) && /r\.status === 'skipped'/.test(dash) && /无写入变化/.test(dash))
  const logs = read('src/views/Logs.vue')
  check('日志与备份页：新增 OSS 对象存储备份区与三项字段', /OSS 对象存储备份/.test(logs) && /最新备份时间/.test(logs) && /OSS 已有备份数量/.test(logs) && /OSS 已有备份大小/.test(logs))
  const intra = read('deploy/backup-intraday.mjs')
  check('半小时通道：临时 BACKUP_DIR + 不保留本地 + 上传成功后删除临时明文 + 记录日报', /mkdtempSync/.test(intra) && /WMS_BACKUP_GATE_LOCAL_RETAINED: '0'/.test(intra) && /rmSync\(tmpDir/.test(intra) && /source: 'intraday'/.test(intra))
  check('半小时通道：由 backup.sh + 闸门跳过（无改动不备份）', /deploy', 'backup\.sh'/.test(intra) && /skipLine/.test(intra) && /action = 'skipped'/.test(intra))
  const daily = read('deploy/backup-daily.mjs')
  check('每日通道：记录 daily 日报并按实际结果分类', /source: 'daily'/.test(daily) && /已记录成功备份与指纹/.test(daily) && /action: 'error'/.test(daily))
  const usage = read('server/oss-backup-status.js')
  check('占用查询：通过 ossutil api list-objects-v2 分页统计并聚合 payload.wmsenc 份数', /list-objects-v2/.test(usage) && /--continuation-token/.test(usage) && /payload\.wmsenc/.test(usage) && /totalBytes/.test(usage))
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
