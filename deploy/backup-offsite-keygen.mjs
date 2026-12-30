#!/usr/bin/env node
// ============================================================
// 异地加密密钥生成器（纯 Node，无 npm 依赖）
//
// 用法：
//   node deploy/backup-offsite-keygen.mjs <key-file>
//   node deploy/backup-offsite-keygen.mjs --out <key-file>
//   WMS_OFFSITE_KEY_FILE=/etc/wms/offsite.key node deploy/backup-offsite-keygen.mjs
//
// 生成内容：32 字节密码学随机 raw（不是 base64/hex 文本，没有换行）。
// 已存在同名文件时一律拒绝覆盖（open('wx') 原子裁决，不提供 --force）。
// POSIX 下文件权限强制 0600（open mode + fchmod）；Windows 无 POSIX mode 位，依赖父目录 NTFS ACL。
// 密钥不会打印到 stdout；请离线备份密钥文件，丢失后异地密文无法恢复。
// ============================================================
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateOffsiteKeyFile, errorMessage, OFFSITE_KEY_BYTES } from '../server/backup-offsite.js'

const USAGE = `用法：node deploy/backup-offsite-keygen.mjs <key-file> [--json]
      node deploy/backup-offsite-keygen.mjs --out <key-file> [--json]
未给路径时读取 WMS_OFFSITE_KEY_FILE。
生成 32 字节随机 raw 密钥（POSIX 权限 0600）；文件已存在则拒绝覆盖，不提供 --force。`

function parseArgs (argv, env) {
  const out = { keyFile: '', json: false, help: false }
  let positional = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    if (a === '--json') { out.json = true; continue }
    if (a === '--out' || a === '--key-file') {
      const v = argv[++i]
      if (!v || v.startsWith('-')) throw new Error(`${a} 缺少路径参数`)
      if (out.keyFile) throw new Error('只能指定一个密钥输出路径')
      out.keyFile = v
      continue
    }
    if (a.startsWith('-')) throw new Error(`未知参数：${a}`)
    if (positional !== null) throw new Error('只能指定一个密钥输出路径')
    positional = a
  }
  if (out.keyFile && positional !== null) throw new Error('位置参数与 --out 不能同时使用')
  if (!out.keyFile && positional !== null) out.keyFile = positional
  if (!out.keyFile) out.keyFile = String(env.WMS_OFFSITE_KEY_FILE || '').trim()
  return out
}

async function main () {
  const env = process.env
  let args
  try { args = parseArgs(process.argv.slice(2), env) } catch (e) {
    console.error(`参数错误：${errorMessage(e)}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (args.help) { console.log(USAGE); return }
  if (!args.keyFile) {
    console.error(`未指定密钥输出路径，且未设置 WMS_OFFSITE_KEY_FILE。\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  try {
    const r = await generateOffsiteKeyFile(args.keyFile)
    const result = {
      ok: true,
      keyFile: path.resolve(r.keyFile),
      bytes: OFFSITE_KEY_BYTES,
      format: 'raw',
      mode: process.platform === 'win32' ? null : '0' + r.mode.toString(8).padStart(3, '0'),
      note: '请离线妥善备份该密钥文件；丢失后异地密文无法解密。'
    }
    if (args.json) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      console.log(`已生成异地加密密钥：${result.keyFile}`)
      console.log('格式：32 字节随机 raw（非文本、无换行），读取时按恰好 32 字节 raw 解析')
      console.log(process.platform === 'win32'
        ? '权限：Windows 不适用 POSIX 0600；请用 NTFS ACL 限制仅备份服务账号可读'
        : `权限：${result.mode}（仅属主可读写）`)
      console.log('请离线妥善备份该密钥文件；丢失后异地密文无法解密。密钥内容不会显示在这里。')
    }
  } catch (e) {
    if (args.json) console.log(JSON.stringify({ ok: false, error: errorMessage(e) }, null, 2))
    else console.error(`生成密钥失败：${errorMessage(e)}`)
    process.exitCode = 1
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
if (isMain) await main()
