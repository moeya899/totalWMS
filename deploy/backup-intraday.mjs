#!/usr/bin/env node
// ============================================================
// 半小时 OSS-only 通道（仅在有改动时备份；本地不保留 45 天副本）：
//   1) 用临时 BACKUP_DIR 执行 deploy/backup.sh：变更闸门 → pg_dump → 全量校验 → AES-256-GCM 加密 → 上传 OSS → 记录指纹
//      （BACKUP_DIR 指向系统临时目录，上传确认后整个临时目录立即删除；OSS 为唯一长期留存）
//   2) 无改动：backup.sh 的闸门直接跳过，不 dump、不加密、不上传，只记录“今日无改动跳过”
//   3) 任何一步失败：记录具体错误原因；临时明文在 finally 中清理
//   4) 每次运行后刷新 OSS 占用（对象数/备份份数/总大小/最新备份时间）
// 由 run-with-env.sh 加载 /etc/wms/env 后运行；不打印任何密钥。
// ============================================================
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { recordOssBackupEvent, refreshOssUsage, defaultStateDir } from '../server/oss-backup-status.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ANSI_RE = /\x1b\[[0-9;]*m/g
const stripAnsi = s => String(s || '').replace(ANSI_RE, '')

function classifyStage (text) {
  if (/上传命令失败|UPLOAD_FAILED|上传钩子|oss-hook|ossutil|上传.*失败|AccessDenied|NoSuchBucket/i.test(text)) return 'upload'
  if (/backup-gate|FINGERPRINT|STATE_INVALID|NO_STATE|指纹|变更核对/.test(text)) return 'gate'
  if (/pg_dump|createBackup|备份未通过|全量校验|备份生成|\.dump|pg_restore/i.test(text)) return 'dump'
  if (/临时.*清理|清理.*临时/.test(text)) return 'cleanup'
  return 'backup'
}

function readLastOffsite (stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, '.last-offsite.json'), 'utf8'))
    return j && typeof j === 'object' ? j : null
  } catch { return null }
}

function runChild (cmd, args, { env, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { const s = d.toString('utf8'); process.stdout.write(s); out = (out + s).slice(-200000) })
    child.stderr.on('data', d => { const s = d.toString('utf8'); process.stderr.write(s); err = (err + s).slice(-200000) })
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code: code == null ? 1 : code, signal: signal || null, out: stripAnsi(out), err: stripAnsi(err) }))
  })
}

function errorMessageOf (out, err) {
  const all = out + '\n' + err
  const lines = all.split(/\r?\n/).map(x => x.trim()).filter(Boolean)
  const key = lines.filter(l => /失败|错误|异常|ERROR|Error|EACCES|ENOSPC|AccessDenied|UPLOAD_FAILED|未通过|not found|No such/i.test(l))
  return (key.slice(-6).join('\n') || lines.slice(-8).join('\n') || '无输出').slice(-1200)
}

async function main () {
  const env = process.env
  const stateDir = defaultStateDir(env)
  const dailyDir = path.resolve(String(env.WMS_BACKUP_LOCAL_ARCHIVE_DIR || '').trim() || String(env.BACKUP_DIR || '').trim() || path.join(ROOT, 'backups'))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-intraday-'))
  try { fs.chmodSync(tmpDir, 0o700) } catch {}
  const t0 = Date.now()
  let action = 'error'
  let message = ''
  let stage = ''
  let backupName = null
  let uploadedAt = null
  try {
    const childEnv = {
      ...env,
      BACKUP_DIR: tmpDir,
      BACKUP_RETENTION_DAYS: '1',
      WMS_INSTANCE_STATE_DIR: stateDir,
      WMS_BACKUP_LOCAL_ARCHIVE_DIR: dailyDir,
      WMS_BACKUP_GATE_LOCAL_RETAINED: '0',
      WMS_BACKUP_SKIP_HEALTH: '1',
      WMS_BACKUP_RESULT_FILE: path.join(stateDir, '.backup-change-gate.result.json')
    }
    const r = await runChild('/bin/bash', [path.join(ROOT, 'deploy', 'backup.sh')], { env: childEnv, cwd: ROOT })
    const out = r.out
    const all = out + '\n' + r.err
    const skipLine = /\[backup-gate\]\s*跳过：([^\n]*)/.exec(out)
    const committed = /\[backup-gate\]\s*已记录成功备份与指纹/.test(out)
    if (r.code === 0 && skipLine) {
      action = 'skipped'
      message = skipLine[1].trim()
    } else if (r.code === 0 && committed) {
      action = 'backup'
      const off = readLastOffsite(stateDir)
      backupName = off && off.ok ? off.backupName : null
      uploadedAt = off && off.ok ? off.time : null
      if (!backupName) {
        const m = /备份完成\s+(\S+)/.exec(out)
        backupName = m ? m[1] : null
      }
      message = '备份完成并已确认异地副本'
    } else {
      action = 'error'
      stage = classifyStage(all)
      message = `backup.sh 退出码 ${r.code}${r.signal ? `（信号 ${r.signal}）` : ''}：` + errorMessageOf(out, r.err)
    }
  } catch (e) {
    action = 'error'
    stage = 'exec'
    message = `执行 backup.sh 失败：${e?.message || e}`
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch (e) {
      if (action === 'backup') {
        action = 'error'
        stage = 'cleanup'
        message = `本备份已上传成功，但临时明文目录清理失败（请立即人工删除 ${tmpDir}）：${e?.message || e}`
      } else {
        console.error(`[oss-intraday] 清理临时目录失败：${tmpDir}：${e?.message || e}`)
      }
    }
  }
  try {
    recordOssBackupEvent({
      source: 'intraday', action, at: new Date(), backupName, uploadedAt, message,
      error: action === 'error' ? message : null, stage, stateDir
    })
  } catch (e) {
    console.error(`[oss-intraday] 写日报失败：${e?.message || e}`)
  }
  try {
    const u = await refreshOssUsage({ env, stateDir })
    if (!u.ok) console.error(`[oss-intraday] 刷新 OSS 占用失败：${u.error}`)
  } catch (e) {
    console.error(`[oss-intraday] 刷新 OSS 占用异常：${e?.message || e}`)
  }
  console.log(`[oss-intraday] action=${action} elapsedMs=${Date.now() - t0}`)
  return action === 'error' ? 1 : 0
}

main().then(code => { process.exitCode = code }).catch(e => {
  console.error(`[oss-intraday] 执行失败：${e?.message || e}`)
  process.exitCode = 1
})
