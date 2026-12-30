// ============================================================
// 实例级持久状态：恢复代际 data_epoch 与恢复中标记。
// 刻意放在 BACKUP_DIR（数据库之外），pg_restore 覆盖整库不会把代际一起回滚。
// 正常重启保持代际不变；每次成功恢复/回滚或发现上次恢复中断，都轮换新代际。
// ============================================================
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
export const INSTANCE_STATE_DIR = path.resolve(process.env.WMS_INSTANCE_STATE_DIR || process.env.BACKUP_DIR || path.join(ROOT, 'backups'))
const EPOCH_FILE = path.join(INSTANCE_STATE_DIR, '.data-epoch')
const RESTORE_MARKER = path.join(INSTANCE_STATE_DIR, '.restore-in-progress.json')
let cachedEpoch = ''

function ensureDir () {
  fs.mkdirSync(INSTANCE_STATE_DIR, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') { try { fs.chmodSync(INSTANCE_STATE_DIR, 0o700) } catch {} }
}

function atomicWrite (file, text) {
  ensureDir()
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, text, 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally { fs.closeSync(fd) }
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    // Windows 某些文件系统不允许 rename 覆盖已存在文件：仅用于极低频轮换，删除后重试。
    try { fs.unlinkSync(file) } catch {}
    fs.renameSync(tmp, file)
  }
  try {
    const dirFd = fs.openSync(INSTANCE_STATE_DIR, 'r')
    try { fs.fsyncSync(dirFd) } catch {}
    fs.closeSync(dirFd)
  } catch {}
}

function freshEpoch () { return crypto.randomUUID() }

/** 读取当前恢复代际；首次运行生成并持久化。 */
export function getDataEpoch () {
  if (cachedEpoch) return cachedEpoch
  try {
    const v = fs.readFileSync(EPOCH_FILE, 'utf8').trim()
    if (/^[A-Za-z0-9_-]{8,80}$/.test(v)) { cachedEpoch = v; return v }
  } catch {}
  const v = freshEpoch()
  atomicWrite(EPOCH_FILE, v + '\n')
  cachedEpoch = v
  return v
}

export function rotateDataEpoch (reason = 'manual') {
  const v = freshEpoch()
  atomicWrite(EPOCH_FILE, v + '\n')
  cachedEpoch = v
  try { console.log(`[instance] data_epoch 已轮换：${reason}`) } catch {}
  return v
}

export function restoreInProgress () {
  try { return fs.existsSync(RESTORE_MARKER) } catch { return false }
}

export function readRestoreMarker () {
  try { return JSON.parse(fs.readFileSync(RESTORE_MARKER, 'utf8')) } catch { return null }
}

export function beginRestore (info = {}) {
  ensureDir()
  atomicWrite(RESTORE_MARKER, JSON.stringify({ startedAt: new Date().toISOString(), pid: process.pid, ...info }, null, 2))
}

export function clearRestoreMarker () {
  try { fs.unlinkSync(RESTORE_MARKER) } catch {}
}

/**
 * 启动时收尾：发现上次恢复留下 marker，说明可能在 pg_restore 后、清会话/迁移前中断。
 * 先轮换恢复代际并让调用方清空 sessions；marker 由调用方完成清理后移除。
 */
export function recoverInterruptedRestore () {
  const marker = readRestoreMarker()
  if (!marker) return null
  const epoch = rotateDataEpoch('检测到上次恢复中断，启动恢复收尾')
  return { marker, epoch }
}

/** 原子写入运维状态（如 .last-restore.json）；健康检查只读消费，失败不影响主业务。 */
export function writeInstanceState (name, value) {
  if (!/^[.][A-Za-z0-9_.-]+$/.test(String(name || ''))) throw new Error('非法实例状态文件名')
  atomicWrite(path.join(INSTANCE_STATE_DIR, name), JSON.stringify(value, null, 2) + '\n')
}
