#!/usr/bin/env node
// ============================================================
// 异地密文 → 明文 .dump（仅供灾难恢复/人工取回；正常备份链路不会调用它）。
// 输入必须是加密异地对象目录：<dir>/payload.wmsenc + <dir>/manifest.json（与 WMS_OFFSITE_DIR/objects/<name>.offsite 结构一致）。
// 解密会校验 GCM 标签、密文 SHA-256、明文大小与 SHA-256；任何不一致都会删除半成品并失败。
// 产物含全部业务数据：权限 0600、建议放在 0700 临时目录，恢复完成后立即删除。
//
// 用法：
//   node deploy/backup-offsite-decrypt.mjs --object-dir <目录> --key-file <密钥文件> --out <输出.dump> [--json]
//   （--object-dir 也可用 --cipher 指向 payload.wmsenc 或其所在目录）
// 退出码：0 成功；1 解密/校验失败；2 参数错误。
// ============================================================
import fs from 'node:fs'
import path from 'node:path'
import {
  decryptArtifactToFile,
  loadOffsiteKey,
  readManifestFile,
  OFFSITE_CIPHER_FILE,
  OFFSITE_MANIFEST_FILE,
  errorMessage
} from '../server/backup-offsite.js'

const USAGE = `用法：node deploy/backup-offsite-decrypt.mjs --object-dir <dir> --key-file <keyfile> --out <output.dump> [--json]
  --object-dir <dir>   异地对象目录（内含 ${OFFSITE_CIPHER_FILE} 与 ${OFFSITE_MANIFEST_FILE}）；也可传 --cipher <payload.wmsenc|对象目录>
  --key-file <file>    32 字节离线密钥（如 /etc/wms/offsite.key）
  --out <file>         输出的明文 .dump 路径（必须不存在；会以 0600 新建）
  --json               输出 JSON 结果
退出码：0 成功；1 失败；2 参数错误。`

function parseArgs (argv) {
  const out = { objectDir: '', keyFile: '', out: '', json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    if (a === '--json') { out.json = true; continue }
    if (a === '--object-dir' || a === '--cipher' || a === '--key-file' || a === '--out') {
      const v = argv[++i]
      if (!v || v.startsWith('-')) throw new Error(`${a} 缺少参数值`)
      if (a === '--object-dir' || a === '--cipher') {
        if (out.objectDir) throw new Error('--object-dir / --cipher 只能指定一次')
        out.objectDir = v
      } else if (a === '--key-file') {
        if (out.keyFile) throw new Error('--key-file 只能指定一次')
        out.keyFile = v
      } else {
        if (out.out) throw new Error('--out 只能指定一次')
        out.out = v
      }
      continue
    }
    throw new Error(`未知参数：${a}`)
  }
  return out
}

/** --cipher 允许直接给 payload.wmsenc 或它所在的对象目录。 */
function resolveObjectDir (input) {
  const p = path.resolve(String(input || ''))
  let st
  try { st = fs.statSync(p) } catch { throw new Error(`路径不存在：${p}`) }
  if (st.isDirectory()) return p
  if (st.isFile() && path.basename(p) === OFFSITE_CIPHER_FILE) return path.dirname(p)
  throw new Error(`--object-dir/--cipher 必须指向异地对象目录或 ${OFFSITE_CIPHER_FILE}`)
}

async function main () {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) {
    console.error(`参数错误：${e.message}\n\n${USAGE}`)
    return 2
  }
  if (args.help) { console.log(USAGE); return 0 }
  if (!args.objectDir || !args.keyFile || !args.out) {
    console.error(`缺少必填参数。\n\n${USAGE}`)
    return 2
  }

  const objectDir = resolveObjectDir(args.objectDir)
  const cipherPath = path.join(objectDir, OFFSITE_CIPHER_FILE)
  const manifestPath = path.join(objectDir, OFFSITE_MANIFEST_FILE)
  const outPath = path.resolve(args.out)
  if (fs.existsSync(outPath)) throw new Error(`输出文件已存在，拒绝覆盖：${outPath}`)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })

  const key = loadOffsiteKey(args.keyFile)
  const manifest = await readManifestFile(manifestPath)
  const r = await decryptArtifactToFile({
    cipherPath,
    manifest,
    key,
    outputPath: outPath,
    expectedOriginalName: manifest.originalName
  })
  if (!args.json) {
    console.log(`已解密：${outPath}`)
    console.log(`明文大小：${r.plaintextSize} 字节；SHA-256：${r.plaintextSha256}`)
    console.log('注意：该文件包含全部业务数据，权限 0600；恢复完成后请立即删除，不要上传到网盘/聊天工具或提交 Git。')
  } else {
    console.log(JSON.stringify({
      ok: true,
      objectDir,
      cipherPath,
      manifestPath,
      outputPath: outPath,
      originalName: manifest.originalName,
      size: r.plaintextSize,
      sha256: r.plaintextSha256,
      cipherSha256: manifest.cipherSha256,
      encryptedAt: manifest.encryptedAt
    }, null, 2))
  }
  return 0
}

main().then(code => { process.exitCode = code }).catch(e => {
  console.error(`解密失败：${errorMessage(e)}`)
  process.exitCode = 1
})
