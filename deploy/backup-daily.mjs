#!/usr/bin/env node
// ============================================================
// 每天 03:00 的备份通道（保留 45 天本地备份 + 加密上传 OSS）：
//   1) 以 wms 身份执行 deploy/backup.sh（原逻辑：变更闸门 → pg_dump 本地备份 → 加密异地副本 → 健康检查）
//   2) 把本次结果写入当天 OSS 备份日报（成功/跳过/失败；失败带具体原因）
//   3) 顺便刷新 OSS 占用情况（对象数/备份份数/总大小/最新备份时间）
// 由 run-with-env.sh 加载 /etc/wms/env 后运行；不打印任何密钥。
// ============================================================
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { recordOssBackupEvent, refreshOssUsage, defaultStateDir } from '../server/oss-backup-status.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ANSI_RE = /\x1b\[[0-9;]*m/g
const stripAnsi = s => String(s || '').replace(ANSI_RE, '')

function tailText (text, max = 1200) {
  const lines = stripAnsi(text).split(/\r?\n/).map(x => x.trimEnd()).filter(Boolean)
  const picked = lines.slice(-8).join('\n')
  return (picked || '无输出').slice(-max)
}

function classifyStage (text) {
  if (/上传命令失败|UPLOAD_FAILED|上传钩子|oss-hook|ossutil|上传.*失败|AccessDenied|NoSuchBucket/i.test(text)) return 'upload'
  if (/backup-gate|FINGERPRINT|STATE_INVALID|NO_STATE|指纹|变更核对/.test(text)) return 'gate'
  if (/pg_dump|createBackup|备份未通过|全量校验|备份生成|\.dump|pg_restore/i.test(text)) return 'dump'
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
    const push = (chunk, isErr) => {
      const s = chunk.toString('utf8')
      if (isErr) { process.stderr.write(s); err = (err + s).slice(-200000) } else { process.stdout.write(s); out = (out + s).slice(-200000) }
    }
    child.stdout.on('data', d => push(d, false))
    child.stderr.on('data', d => push(d, true))
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code: code == null ? 1 : code, signal: signal || null, out: stripAnsi(out), err: stripAnsi(err) }))
  })
}

function summarize (out, err, stateDir) {
  const all = out + '\n' + err
  const skipLine = /\[backup-gate\]\s*跳过：([^\n]*)/.exec(out)
  const committed = /\[backup-gate\]\s*已记录成功备份与指纹/.test(out)
  if (skipLine) return { action: 'skipped', message: skipLine[1].trim() }
  if (committed) {
    const off = readLastOffsite(stateDir)
    let name = off && off.ok ? off.backupName : null
    if (!name) {
      const m = /备份完成\s+(\S+)/.exec(out)
      name = m ? m[1] : null
    }
    return { action: 'backup', backupName: name, uploadedAt: off && off.ok ? off.time : null, message: '备份完成并已确认异地副本' }
  }
  // 失败：给出具体原因（优先选择带错误关键字的行，否则取末尾若干行）
  const lines = all.split(/\r?\n/).map(x => x.trim()).filter(Boolean)
  const key = lines.filter(l => /失败|错误|异常|ERROR|Error|EACCES|ENOSPC|AccessDenied|UPLOAD_FAILED|未通过|not found|No such/i.test(l))
  const msg = (key.slice(-6).join('\n') || lines.slice(-8).join('\n') || '无输出').slice(-1200)
  return { action: 'error', stage: classifyStage(all), message: msg }
}

async function main () {
  const stateDir = defaultStateDir(process.env)
  const t0 = Date.now()
  const r = await runChild('/bin/bash', [path.join(ROOT, 'deploy', 'backup.sh')], { env: process.env, cwd: ROOT })
  const all = r.out + '\n' + r.err
  const summary = summarize(r.out, r.err, stateDir)
  let action = summary.action
  let message = summary.message || ''
  let stage = summary.stage || ''
  let code = r.code
  if (action === 'error' && !message) message = tailText(all)
  // 有 gate 跳过/commit 记录时，即使子进程退出码非 0（例如健康检查警告）也按实际结果记录；
  // 真正的备份/上传失败则没有这些标记，走 error 分支。
  try {
    recordOssBackupEvent({
      source: 'daily', action, at: new Date(), backupName: summary.backupName || null,
      uploadedAt: summary.uploadedAt || null, message, error: action === 'error' ? message : null,
      stage, stateDir
    })
  } catch (e) {
    console.error(`[oss-daily-report] 写日报失败：${e?.message || e}`)
  }
  if (action === 'error' && code === 0) code = 1
  try {
    const u = await refreshOssUsage({ env: process.env, stateDir })
    if (!u.ok) console.error(`[oss-daily-report] 刷新 OSS 占用失败：${u.error}`)
  } catch (e) {
    console.error(`[oss-daily-report] 刷新 OSS 占用异常：${e?.message || e}`)
  }
  console.log(`[oss-daily-report] source=daily action=${action} code=${code} elapsedMs=${Date.now() - t0}`)
  return code
}

main().then(code => { process.exitCode = code }).catch(e => {
  console.error(`[oss-daily-report] 执行失败：${e?.message || e}`)
  process.exitCode = 1
})
