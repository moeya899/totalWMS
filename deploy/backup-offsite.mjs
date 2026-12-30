#!/usr/bin/env node
// ============================================================
// 异地加密复制 CLI（纯 Node，无 npm 依赖）
//
// 用法：
//   node deploy/backup-offsite.mjs --latest
//   node deploy/backup-offsite.mjs wms-20261227-030000-cron.dump
//   node deploy/backup-offsite.mjs --backup wms-...dump --json
//
// 环境变量：
//   BACKUP_DIR                    本地备份目录（默认 <仓库>/backups）
//   WMS_INSTANCE_STATE_DIR        状态目录（默认 BACKUP_DIR）；写 .last-offsite.json
//   WMS_OFFSITE_DIR               必填。已挂载的异地盘/NAS 目录；本程序不会自动创建该根目录
//   WMS_OFFSITE_KEY_FILE          必填。32 字节 raw（或 hex/base64 文本，见 server/backup-offsite.js）
//   WMS_OFFSITE_RETENTION_DAYS    异地密文保留天数，默认 90；始终保留最新有效副本
//   WMS_OFFSITE_UPLOAD_ARGV_JSON  推荐。JSON 字符串数组，直接 spawn 不经 shell；env 传入
//                                 WMS_OFFSITE_FILE / WMS_OFFSITE_MANIFEST / WMS_OFFSITE_OBJECT_DIR /
//                                 WMS_OFFSITE_BACKUP_NAME / WMS_OFFSITE_CIPHER_SHA256 / WMS_OFFSITE_CIPHER_SIZE
//   WMS_OFFSITE_UPLOAD_CMD        兼容旧版 shell 命令串；未配置 ARGV_JSON 时生效
//   WMS_OFFSITE_UPLOAD_TIMEOUT_MS 上传钩子超时，默认 600000（10 分钟）
//
// --latest 选“最新一份旁挂 verify.ok 且 size/mtime 匹配的本地 .dump”，随后仍会流式重算 SHA；
// 绝不使用未校验、校验失败或损坏的备份做异地副本，也绝不删除/修改本地备份。
// 退出码：0 成功；1 复制/校验/上传/清理失败；2 参数错误。
// ============================================================
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  copyBackupToOffsite,
  findLatestVerifiedLocalBackup,
  offsiteOptionsFromEnv,
  writeOffsiteState,
  errorMessage,
  OffsiteError,
  DEFAULT_BACKUP_DIR
} from '../server/backup-offsite.js'

const USAGE = `用法：node deploy/backup-offsite.mjs [--latest | --backup <name.dump> | <name.dump>] [--json]

不带目标时等同 --latest：选择最新一份旁挂校验通过的本地备份。
环境变量：BACKUP_DIR、WMS_INSTANCE_STATE_DIR、WMS_OFFSITE_DIR、WMS_OFFSITE_KEY_FILE、
          WMS_OFFSITE_RETENTION_DAYS（默认 90）、WMS_OFFSITE_UPLOAD_ARGV_JSON（推荐）、WMS_OFFSITE_UPLOAD_CMD、WMS_OFFSITE_UPLOAD_TIMEOUT_MS。
结果：<WMS_INSTANCE_STATE_DIR||BACKUP_DIR>/.last-offsite.json
退出码：0 成功；1 失败；2 参数错误。`

function parseArgs (argv) {
  const out = { latest: false, backup: '', json: false, help: false }
  let positional = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    if (a === '--json') { out.json = true; continue }
    if (a === '--latest') { out.latest = true; continue }
    if (a === '--backup') {
      const v = argv[++i]
      if (!v || v.startsWith('-')) throw new Error('--backup 缺少备份文件名')
      if (out.backup) throw new Error('只能指定一个备份')
      out.backup = v
      continue
    }
    if (a.startsWith('-')) throw new Error(`未知参数：${a}`)
    if (positional) throw new Error('只能指定一个备份')
    positional = a
  }
  if (out.backup && positional) throw new Error('--backup 与位置参数不能同时使用')
  if (!out.backup && positional) out.backup = positional
  if ((out.latest && out.backup) || out.latest === false && !out.backup && !out.help) out.latest = true
  if (out.latest && out.backup) throw new Error('--latest 与具体备份名不能同时使用')
  return out
}

function printHuman (r) {
  if (r.ok) {
    console.log(`异地加密副本完成：${r.backupName}`)
    console.log(`  对象目录：${r.objectDir}`)
    console.log(`  密文：${r.manifest.alg}，${r.cipherSize} 字节，SHA-256 ${r.cipherSha256}`)
    console.log(`  耗时：${r.durationMs} ms；复用已有有效密文：${r.reused ? '是' : '否'}${r.uploaded ? '；上传钩子：已执行' : (r.uploadSkipped ? '；上传钩子：此前已成功，跳过' : '')}`)
    const c = r.cleanup
    console.log(`  异地过期清理：移除 ${c ? c.removed.length : 0} 个，保留 ${c ? c.kept.length : 0} 个${c && c.removed.length ? `（移除：${c.removed.join('、')}）` : ''}`)
    console.log(`  结果已写入：.last-offsite.json`)
  } else {
    console.error(`异地加密副本失败：${r.error}`)
    console.error('  本地备份未被删除或修改；结果已写入 .last-offsite.json（ok=false）。')
  }
}

async function main () {
  const env = process.env
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) {
    console.error(`参数错误：${errorMessage(e)}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (args.help) { console.log(USAGE); return }
  const backupDirHint = path.resolve(String(env.BACKUP_DIR || '').trim() || DEFAULT_BACKUP_DIR)
  const stateDirHint = path.resolve(String(env.WMS_INSTANCE_STATE_DIR || '').trim() || backupDirHint)
  let backupName = args.backup || ''
  try {
    const opts = offsiteOptionsFromEnv(env)
    if (args.latest) {
      backupName = findLatestVerifiedLocalBackup(opts.backupDir) || ''
      if (!backupName) throw new OffsiteError('BACKUP_DIR 里没有“旁挂校验结论 ok 且 size/mtime 匹配”的本地备份可复制', 'NO_VERIFIED_BACKUP')
    }
    const r = await copyBackupToOffsite(backupName, opts)
    if (args.json) console.log(JSON.stringify(r, null, 2))
    else printHuman(r)
    process.exitCode = r.ok ? 0 : 1
  } catch (e) {
    const msg = errorMessage(e)
    // 配置类错误在进入 copyBackupToOffsite 之前抛出：仍尽量落一份失败状态，便于健康检查发现。
    if (backupName) {
      try {
        await writeOffsiteState(stateDirHint, { time: new Date().toISOString(), backupName, ok: false, cipherSha256: null, cipherSize: null, durationMs: 0, error: msg })
      } catch {}
    }
    if (args.json) console.log(JSON.stringify({ ok: false, backupName: backupName || null, error: msg }, null, 2))
    else console.error(`异地加密副本失败：${msg}`)
    process.exitCode = 1
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
if (isMain) await main()
