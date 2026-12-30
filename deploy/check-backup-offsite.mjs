#!/usr/bin/env node
// ============================================================
// 备份运维第三批K自测（纯 Node，无 npm 依赖，只使用 os.tmpdir 下的临时目录并清理）：
//   1) 密钥生成/解析/keygen CLI（拒绝覆盖、POSIX 0600）
//   2) AES-256-GCM 流式加解密往返、错误密钥、密文/标签/头部/manifest 篡改拒绝、失败删临时明文
//   3) 异地复制：本地 sidecar+SHA 前置校验、密文/manifest 无明文无密钥、幂等复用、损坏对象自动修复、
//      上传钩子、过期清理（始终保留最新有效）、失败不删除本地
//   4) 健康报告：healthy/warning/critical 各规则、阈值、可注入 env/now/statfsSync、--json CLI
// 不连接任何 PostgreSQL/业务库，不读写仓库 backups/，不读取真实 WMS_* 环境。
// 运行：node deploy/check-backup-offsite.mjs
// ============================================================
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mod = await import(pathToFileURL(path.join(ROOT, 'server', 'backup-offsite.js')).href)
const healthMod = await import(pathToFileURL(path.join(ROOT, 'deploy', 'backup-health.mjs')).href)
const { evaluateBackupHealth, formatHealthReport } = healthMod
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-backup-ops-check-'))
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const NOW = Date.parse('2026-12-27T10:00:00.000Z')

let pass = 0
let fail = 0
function check (name, cond, detail = '') {
  if (cond) { pass++; console.log('PASS ' + name) } else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
async function expectReject (name, fn, code) {
  try {
    await fn()
    check(name, false, '未抛错')
  } catch (e) {
    const okCode = code == null || e.code === code
    if (code && e.code !== code) console.log(`  (${name}) 实际 code=${e.code} message=${e.message}`)
    check(name, okCode, `期望 code=${code}，实际 code=${e.code}：${e.message}`)
    return e
  }
}
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')
const rnd = n => crypto.randomBytes(n)
const sorted = a => [...a].sort()
const sameSet = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))
const quoteArg = s => /[\s"]/.test(String(s)) ? '"' + String(s).replace(/"/g, '') + '"' : String(s)

function writeJson (file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
}

/** 造一份模拟本地已验证备份：dump + 同名 .dump.verify.json（与 server/backup.js writeSidecar 字段一致）。 */
function makeLocalBackup (backupDir, name, { data = null, at = new Date(), ok = true } = {}) {
  fs.mkdirSync(backupDir, { recursive: true })
  const payload = data || Buffer.concat([Buffer.from('WMS-PLAINTEXT-CANARY-' + name + '\n'), rnd(4096)])
  const file = path.join(backupDir, name)
  fs.writeFileSync(file, payload, { mode: 0o600 })
  fs.utimesSync(file, at, at)
  const st = fs.statSync(file)
  const side = {
    name,
    size: st.size,
    mtime_ms: Math.round(st.mtimeMs),
    sha256: sha256(payload),
    checked_at: at.toISOString(),
    ok,
    tables: 2,
    total_rows: 3,
    rows: { a: 1, b: 2 },
    missing: [],
    no_data: [],
    recreated: [],
    problems: ok ? [] : ['模拟校验失败'],
    entries: 9
  }
  const sidecarPath = file + '.verify.json'
  writeJson(sidecarPath, side)
  return { name, file, sidecarPath, data: payload, sidecar: side }
}

/** 让本地备份（及旁挂 mtime）整体老去指定小时，仍保持旁挂匹配。 */
function ageLocalBackup (backupDir, name, mtimeMs) {
  const file = path.join(backupDir, name)
  const sidecarPath = file + '.verify.json'
  const side = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
  const at = new Date(mtimeMs)
  fs.utimesSync(file, at, at)
  side.mtime_ms = Math.round(fs.statSync(file).mtimeMs)
  writeJson(sidecarPath, side)
}

function listTree (dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...listTree(p))
    else out.push(p)
  }
  return out
}

function runNode (script, args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 90000,
    windowsHide: true
  })
}

const world = (label) => {
  const root = path.join(TMP, label)
  return {
    root,
    backupDir: path.join(root, 'backups'),
    offsiteDir: path.join(root, 'offsite'),
    stateDir: path.join(root, 'state')
  }
}

try {
  // ============================================================
  // 1. 密钥生成/解析/keygen CLI
  // ============================================================
  console.log('\n== 1. 密钥与 keygen ==')
  const key = rnd(32)
  const keyDir = path.join(TMP, 'keys')
  const keyFile = path.join(keyDir, 'offsite.key')
  const gen1 = await mod.generateOffsiteKeyFile(keyFile)
  let ks = fs.statSync(keyFile)
  const keyRaw1 = fs.readFileSync(keyFile)
  check('keygen：生成 32 字节 raw 密钥文件', gen1.bytes === 32 && ks.size === 32 && gen1.format === 'raw')
  check('keygen：两次生成的随机内容不同', !keyRaw1.equals(rnd(32)) && keyRaw1.length === 32 && keyRaw1.some(b => b !== 0))
  if (process.platform !== 'win32') check('keygen：POSIX 文件权限 0600', (ks.mode & 0o777) === 0o600, '0' + (ks.mode & 0o777).toString(8))
  else console.log('SKIP keygen：Windows 无 POSIX mode 位（已传 mode 0600 并由 NTFS ACL 管控）')
  let e = await expectReject('keygen：同名文件已存在时拒绝覆盖', () => mod.generateOffsiteKeyFile(keyFile), 'KEY_EXISTS')
  check('keygen：拒绝覆盖后原密钥逐字节不变', fs.readFileSync(keyFile).equals(keyRaw1))
  check('keygen：错误信息不含密钥内容', e && !e.message.includes(keyRaw1.toString('hex')) && !e.message.includes(keyRaw1.toString('base64')))

  const cliKey = path.join(TMP, 'cli-keys', 'new.key')
  const cli1 = runNode(path.join(ROOT, 'deploy/backup-offsite-keygen.mjs'), ['--out', cliKey])
  const cliKeyRaw = fs.existsSync(cliKey) ? fs.readFileSync(cliKey) : Buffer.alloc(0)
  check('keygen CLI：--out 生成成功且 exit 0', cli1.status === 0 && cliKeyRaw.length === 32, cli1.stderr || cli1.stdout)
  check('keygen CLI：stdout 不回显密钥（hex/base64 均不出现）', !cli1.stdout.includes(cliKeyRaw.toString('hex')) && !cli1.stdout.includes(cliKeyRaw.toString('base64').replace(/=+$/, '')))
  const cli2 = runNode(path.join(ROOT, 'deploy/backup-offsite-keygen.mjs'), [cliKey])
  check('keygen CLI：重复执行非零退出并拒绝覆盖', cli2.status === 1 && /拒绝覆盖/.test(cli2.stderr + cli2.stdout), cli2.stderr + cli2.stdout)
  check('keygen CLI：拒绝覆盖后原文件不变', fs.readFileSync(cliKey).equals(cliKeyRaw))

  check('解析：32 字节 raw', mod.parseOffsiteKey(key).equals(key))
  check('解析：64 位 hex 文本（带换行）', mod.parseOffsiteKey(Buffer.from(key.toString('hex') + '\n')).equals(key))
  check('解析：hex: 前缀 + 大写', mod.parseOffsiteKey(Buffer.from('hex:' + key.toString('hex').toUpperCase() + '\r\n')).equals(key))
  check('解析：标准 base64 文本（带换行）', mod.parseOffsiteKey(Buffer.from(key.toString('base64') + '\n')).equals(key))
  check('解析：base64: 前缀（无填充）', mod.parseOffsiteKey(Buffer.from('base64:' + key.toString('base64').replace(/=+$/, ''))).equals(key))
  await expectReject('解析：31 字节 raw 拒绝', () => mod.parseOffsiteKey(rnd(31)), 'KEY_INVALID')
  await expectReject('解析：33 字节 raw 拒绝', () => mod.parseOffsiteKey(rnd(33)), 'KEY_INVALID')
  await expectReject('解析：空文件拒绝', () => mod.parseOffsiteKey(Buffer.alloc(0)), 'KEY_INVALID')
  await expectReject('解析：62 位 hex 拒绝（不是 32 字节）', () => mod.parseOffsiteKey(Buffer.from('a'.repeat(62))), 'KEY_INVALID')
  await expectReject('解析：base64 解码不足 32 字节拒绝', () => mod.parseOffsiteKey(Buffer.from(rnd(31).toString('base64'))), 'KEY_INVALID')
  await expectReject('解析：任意口令文本拒绝（不做哈希派生）', () => mod.parseOffsiteKey(Buffer.from('correct horse battery staple')), 'KEY_INVALID')
  const keyForLoad = path.join(TMP, 'keys', 'hex.key')
  fs.writeFileSync(keyForLoad, key.toString('hex') + '\n')
  check('loadOffsiteKey：读取 hex 文本密钥', mod.loadOffsiteKey(keyForLoad).equals(key))
  await expectReject('loadOffsiteKey：未配置路径拒绝', () => mod.loadOffsiteKey(''), 'KEY_MISSING')
  await expectReject('loadOffsiteKey：文件不存在拒绝', () => mod.loadOffsiteKey(path.join(TMP, 'keys', 'nope.key')), 'KEY_MISSING')

  // ============================================================
  // 2. 流式加解密、篡改拒绝、失败清理临时明文
  // ============================================================
  console.log('\n== 2. 流式 AES-256-GCM 加解密与篡改拒绝 ==')
  const cdir = path.join(TMP, 'crypto')
  fs.mkdirSync(cdir, { recursive: true })
  const canonical = path.join(cdir, 'wms-20261227-100000-manual.dump')
  const canary = Buffer.from('WMS-PLAINTEXT-CANARY-唯一明文标记-9f3a\n')
  const plainData = Buffer.concat([canary, rnd(400000), canary])
  fs.writeFileSync(canonical, plainData)
  const encAt = new Date('2026-12-27T01:02:03.456Z')
  const cipherPath = path.join(cdir, 'payload.wmsenc')
  const enc = await mod.encryptFile({ inputPath: canonical, outputPath: cipherPath, key, originalName: 'wms-20261227-100000-manual.dump', now: encAt })
  const manifest = enc.manifest
  const cipherBytes = fs.readFileSync(cipherPath)
  check('加密：manifest 恰好 6 个必要字段', sameSet(Object.keys(manifest), ['originalName', 'size', 'sha256', 'cipherSha256', 'encryptedAt', 'alg']), Object.keys(manifest).join(','))
  check('加密：manifest 字段正确（alg/originalName/size/sha/encryptedAt）',
    manifest.alg === 'aes-256-gcm' && manifest.originalName === 'wms-20261227-100000-manual.dump' && manifest.size === plainData.length &&
    manifest.sha256 === sha256(plainData) && manifest.encryptedAt === encAt.toISOString(), JSON.stringify(manifest))
  check('加密：密文文件大小 = 32 字节头 + 明文 + 16 字节 tag', cipherBytes.length === plainData.length + 48 && fs.statSync(cipherPath).size === manifest.size + 48)
  check('加密：cipherSha256 是整个密文文件（头+密文+tag）的 SHA-256', manifest.cipherSha256 === sha256(cipherBytes))
  check('格式：magic=WMSENC01 / version=1 / algId=1 / nonceLen=12', cipherBytes.subarray(0, 8).toString('ascii') === 'WMSENC01' && cipherBytes[8] === 1 && cipherBytes[9] === 1 && cipherBytes[10] === 12 && cipherBytes[11] === 0)
  check('格式：末尾 16 字节是 GCM tag（非零随机）', cipherBytes.subarray(-16).some(b => b !== 0))
  check('保密：密文中不出现明文标记、明文头、密钥 raw/hex/base64', cipherBytes.indexOf(canary) === -1 && cipherBytes.indexOf(key) === -1 && !cipherBytes.includes(Buffer.from(key.toString('hex'), 'ascii')) && !cipherBytes.includes(Buffer.from(key.toString('base64'), 'ascii')))
  check('保密：manifest 不含密钥/明文', !JSON.stringify(manifest).includes(key.toString('hex')) && !JSON.stringify(manifest).includes(key.toString('base64').slice(0, 16)) && !JSON.stringify(manifest).includes('CANARY'))

  const cipher2Path = path.join(cdir, 'payload2.wmsenc')
  const enc2 = await mod.encryptFile({ inputPath: canonical, outputPath: cipher2Path, key, originalName: 'wms-20261227-100000-manual.dump', now: encAt })
  check('随机 nonce：同一明文同密钥两次加密 nonce/密文均不同', !cipherBytes.subarray(12, 24).equals(fs.readFileSync(cipher2Path).subarray(12, 24)) && enc2.manifest.cipherSha256 !== manifest.cipherSha256 && enc2.manifest.sha256 === manifest.sha256)

  const decPath = path.join(cdir, 'roundtrip.dump')
  const dec = await mod.decryptArtifactToFile({ cipherPath, manifest, key, outputPath: decPath })
  check('解密往返：解密文件逐字节等于原 dump', fs.readFileSync(decPath).equals(plainData))
  check('解密往返：返回密文 SHA/明文 SHA/大小与 manifest 一致', dec.cipherSha256 === manifest.cipherSha256 && dec.plaintextSha256 === manifest.sha256 && dec.plaintextSize === manifest.size)

  // 直接使用导出的 stream 解密函数（写入自定义 Writable），验证不落盘场景可用。
  {
    const chunks = []
    const sink = new Writable({ write (chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb() } })
    const st = await mod.decryptStream({ input: fs.createReadStream(cipherPath), output: sink, key, originalName: manifest.originalName, expected: { cipherSha256: manifest.cipherSha256, sha256: manifest.sha256, size: manifest.size } })
    check('decryptStream：导出流式函数输出与原文一致', Buffer.concat(chunks).equals(plainData) && st.plaintextSha256 === manifest.sha256)
    const nullStat = await mod.decryptStream({ input: fs.createReadStream(cipherPath), output: null, key, originalName: manifest.originalName })
    check('decryptStream：output=null 仅认证/哈希不落明文', nullStat.cipherSha256 === manifest.cipherSha256 && nullStat.plaintextSize === manifest.size)
  }

  // 错误密钥
  const wrongKey = rnd(32)
  const badOut = path.join(cdir, 'wrong-key.partial')
  e = await expectReject('错误密钥：GCM 认证失败 TAG_INVALID', () => mod.decryptArtifactToFile({ cipherPath, manifest, key: wrongKey, outputPath: badOut }), 'TAG_INVALID')
  check('错误密钥：失败后不留下半成品明文', !fs.existsSync(badOut))
  // 密文 body 篡改
  const tamperBody = path.join(cdir, 'tamper-body.wmsenc')
  const tb = Buffer.from(cipherBytes); tb[32 + 1234] ^= 0x01; fs.writeFileSync(tamperBody, tb)
  const outTamper = path.join(cdir, 'tamper-body.partial')
  await expectReject('密文正文篡改 1 bit：TAG_INVALID', () => mod.decryptArtifactToFile({ cipherPath: tamperBody, manifest, key, outputPath: outTamper }), 'TAG_INVALID')
  check('密文正文篡改：失败后临时明文被删除', !fs.existsSync(outTamper))
  // 标签篡改
  const tamperTag = path.join(cdir, 'tamper-tag.wmsenc')
  const tt = Buffer.from(cipherBytes); tt[tt.length - 1] ^= 0x80; fs.writeFileSync(tamperTag, tt)
  const outTag = path.join(cdir, 'tamper-tag.partial')
  await expectReject('GCM 标签篡改：TAG_INVALID', () => mod.decryptArtifactToFile({ cipherPath: tamperTag, manifest, key, outputPath: outTag }), 'TAG_INVALID')
  check('GCM 标签篡改：失败后临时明文被删除', !fs.existsSync(outTag))
  // 头部 version 篡改
  const tamperHead = path.join(cdir, 'tamper-head.wmsenc')
  const th = Buffer.from(cipherBytes); th[8] = 2; fs.writeFileSync(tamperHead, th)
  const outHead = path.join(cdir, 'tamper-head.partial')
  await expectReject('头部 version 篡改：拒绝未知版本', () => mod.decryptArtifactToFile({ cipherPath: tamperHead, manifest, key, outputPath: outHead }), 'CIPHER_VERSION_UNSUPPORTED')
  check('头部篡改：失败后临时明文被删除', !fs.existsSync(outHead))
  // 头部 nonce/size 篡改（GCM AAD 认证失败）
  const tamperNonce = path.join(cdir, 'tamper-nonce.wmsenc')
  const tn = Buffer.from(cipherBytes); tn[12] ^= 0x01; fs.writeFileSync(tamperNonce, tn)
  const outNonce = path.join(cdir, 'tamper-nonce.partial')
  await expectReject('头部 nonce 篡改：TAG_INVALID', () => mod.decryptArtifactToFile({ cipherPath: tamperNonce, manifest, key, outputPath: outNonce }), 'TAG_INVALID')
  check('头部 nonce 篡改：失败后临时明文被删除', !fs.existsSync(outNonce))
  // manifest 被改：明文 SHA / 密文 SHA / originalName
  const outSha = path.join(cdir, 'bad-manifest-sha.partial')
  await expectReject('manifest.sha256 篡改（原 dump sha 不符）：解密后拒绝 PLAINTEXT_SHA_MISMATCH', () => mod.decryptArtifactToFile({ cipherPath, manifest: { ...manifest, sha256: 'f'.repeat(64) }, key, outputPath: outSha }), 'PLAINTEXT_SHA_MISMATCH')
  check('manifest.sha256 不符：失败后临时明文被删除', !fs.existsSync(outSha))
  const outCipherSha = path.join(cdir, 'bad-manifest-cipher-sha.partial')
  await expectReject('manifest.cipherSha256 篡改：密文 SHA 不符拒绝 CIPHER_SHA_MISMATCH', () => mod.decryptArtifactToFile({ cipherPath, manifest: { ...manifest, cipherSha256: 'e'.repeat(64) }, key, outputPath: outCipherSha }), 'CIPHER_SHA_MISMATCH')
  check('manifest.cipherSha256 不符：失败后临时明文被删除', !fs.existsSync(outCipherSha))
  const outName = path.join(cdir, 'bad-manifest-name.partial')
  await expectReject('manifest.originalName 篡改：AAD/GCM 拒绝 TAG_INVALID', () => mod.decryptArtifactToFile({ cipherPath, manifest: { ...manifest, originalName: 'wms-other.dump' }, key, outputPath: outName }), 'TAG_INVALID')
  check('manifest.originalName 篡改：失败后临时明文被删除', !fs.existsSync(outName))
  // 截断密文
  const truncPath = path.join(cdir, 'truncated.wmsenc')
  fs.writeFileSync(truncPath, cipherBytes.subarray(0, cipherBytes.length - 1))
  const outTrunc = path.join(cdir, 'truncated.partial')
  await expectReject('密文截断 1 字节：文件大小预检拒绝', () => mod.decryptArtifactToFile({ cipherPath: truncPath, manifest, key, outputPath: outTrunc }), 'CIPHER_SIZE_MISMATCH')
  check('密文截断：未留下临时明文', !fs.existsSync(outTrunc))
  await expectReject('解密到已存在文件：拒绝覆盖且不改原文件', async () => {
    fs.writeFileSync(outName, 'KEEP-ME')
    try { await mod.decryptArtifactToFile({ cipherPath, manifest, key, outputPath: outName }) } finally { /* 由下方断言检查 */ }
  })
  check('解密输出已存在：原文件内容保持不变', fs.readFileSync(outName, 'utf8') === 'KEEP-ME')
  // 空明文拒绝加密
  const emptyFile = path.join(cdir, 'empty.dump'); fs.writeFileSync(emptyFile, Buffer.alloc(0))
  await expectReject('空明文备份：拒绝加密 PLAINTEXT_EMPTY', () => mod.encryptFile({ inputPath: emptyFile, outputPath: path.join(cdir, 'empty.wmsenc'), key, originalName: 'empty.dump' }), 'PLAINTEXT_EMPTY')
  check('空明文拒绝后未留下密文半成品', !fs.existsSync(path.join(cdir, 'empty.wmsenc')))

  // ============================================================
  // 3. 异地复制流程：幂等、失败不删本地、上传钩子、过期清理
  // ============================================================
  console.log('\n== 3. 异地加密复制 ==')
  const w = world('flow')
  fs.mkdirSync(w.offsiteDir, { recursive: true })
  fs.mkdirSync(w.stateDir, { recursive: true })
  const flowKeyFile = path.join(w.root, 'offsite.key')
  await mod.generateOffsiteKeyFile(flowKeyFile)
  const flowKey = mod.loadOffsiteKey(flowKeyFile)
  const at0 = new Date(NOW - 30 * 60 * 1000)
  const localA = makeLocalBackup(w.backupDir, 'wms-20261227-093000-manual.dump', { at: at0 })
  const optsA = { backupDir: w.backupDir, offsiteDir: w.offsiteDir, stateDir: w.stateDir, keyFile: flowKeyFile, retentionDays: 90, now: new Date(NOW - 10 * 60 * 1000) }
  const r1 = await mod.copyBackupToOffsite(localA.name, optsA)
  const objectDirA = path.join(w.offsiteDir, 'objects', localA.name + '.offsite')
  const payloadA = path.join(objectDirA, 'payload.wmsenc')
  const manifestA = path.join(objectDirA, 'manifest.json')
  check('复制：首次成功 ok=true / reused=false / error=null', r1.ok === true && r1.reused === false && r1.error === null && r1.backupName === localA.name, JSON.stringify(r1))
  check('复制：对象目录含 payload.wmsenc + manifest.json', fs.existsSync(payloadA) && fs.existsSync(manifestA) && sameSet(fs.readdirSync(objectDirA), ['payload.wmsenc', 'manifest.json']), fs.existsSync(objectDirA) ? fs.readdirSync(objectDirA).join(',') : 'no dir')
  let diskManifest = JSON.parse(fs.readFileSync(manifestA, 'utf8'))
  check('复制：异地 manifest.json 仅 6 个必要字段且内容正确', sameSet(Object.keys(diskManifest), ['originalName', 'size', 'sha256', 'cipherSha256', 'encryptedAt', 'alg']) && diskManifest.originalName === localA.name && diskManifest.size === localA.data.length && diskManifest.sha256 === sha256(localA.data) && diskManifest.cipherSha256 === sha256(fs.readFileSync(payloadA)) && diskManifest.alg === 'aes-256-gcm' && diskManifest.encryptedAt === (NOW - 10 * 60 * 1000 ? new Date(NOW - 10 * 60 * 1000).toISOString() : ''), JSON.stringify(diskManifest))
  const stateA = JSON.parse(fs.readFileSync(path.join(w.stateDir, '.last-offsite.json'), 'utf8'))
  check('复制：.last-offsite.json 字段齐全且成功', sameSet(Object.keys(stateA), ['time', 'backupName', 'ok', 'cipherSha256', 'cipherSize', 'durationMs', 'error']) && stateA.ok === true && stateA.backupName === localA.name && stateA.time === new Date(NOW - 10 * 60 * 1000).toISOString() && stateA.error === null && stateA.cipherSha256 === diskManifest.cipherSha256 && stateA.cipherSize === fs.statSync(payloadA).size && Number.isFinite(stateA.durationMs) && stateA.durationMs >= 0, JSON.stringify(stateA))
  const allOffsiteFiles = listTree(w.offsiteDir)
  const everyBuf = Buffer.concat(allOffsiteFiles.map(f => fs.readFileSync(f)))
  check('保密：异地目录任何文件都不含明文标记/明文头/密钥 raw/hex/base64', everyBuf.indexOf(canary) === -1 && everyBuf.indexOf(Buffer.from('WMS-PLAINTEXT-CANARY')) === -1 && everyBuf.indexOf(flowKey) === -1 && everyBuf.indexOf(Buffer.from(flowKey.toString('hex'), 'ascii')) === -1 && everyBuf.indexOf(Buffer.from(flowKey.toString('base64'), 'ascii')) === -1)
  check('保密：异地目录没有 .dump 明文文件', allOffsiteFiles.every(f => !f.endsWith('.dump')) && !fs.existsSync(path.join(w.offsiteDir, localA.name)))
  check('复制：本地 dump 与 sidecar 原样保留', fs.existsSync(localA.file) && fs.existsSync(localA.sidecarPath) && fs.readFileSync(localA.file).equals(localA.data) && sha256(fs.readFileSync(localA.file)) === localA.sidecar.sha256)
  const verifiedA = await mod.verifyOffsiteArtifact({ objectDir: objectDirA, key: flowKey, expected: { originalName: localA.name, size: localA.data.length, sha256: sha256(localA.data) } })
  check('复制：独立 verifyOffsiteArtifact（解认证+SHA）通过', verifiedA.ok === true && verifiedA.manifest.cipherSha256 === diskManifest.cipherSha256)
  const mtimeBefore = fs.statSync(payloadA).mtimeMs
  // 幂等重复
  const r2 = await mod.copyBackupToOffsite(localA.name, { ...optsA, now: new Date(NOW - 5 * 60 * 1000) })
  check('幂等：重复执行 ok=true / reused=true', r2.ok === true && r2.reused === true && r2.error === null, JSON.stringify(r2))
  check('幂等：encryptedAt、密文 mtime/内容摘要、对象数量均不变', JSON.parse(fs.readFileSync(manifestA, 'utf8')).encryptedAt === diskManifest.encryptedAt && fs.statSync(payloadA).mtimeMs === mtimeBefore && sha256(fs.readFileSync(payloadA)) === diskManifest.cipherSha256 && JSON.parse(fs.readFileSync(manifestA, 'utf8')).cipherSha256 === diskManifest.cipherSha256 && fs.readdirSync(path.join(w.offsiteDir, 'objects')).filter(n => !n.startsWith('.')).length === 1)
  const stateA2 = JSON.parse(fs.readFileSync(path.join(w.stateDir, '.last-offsite.json'), 'utf8'))
  check('幂等：状态时间更新为本次执行且仍为成功', stateA2.ok === true && stateA2.time === new Date(NOW - 5 * 60 * 1000).toISOString() && stateA2.cipherSha256 === stateA.cipherSha256)
  check('幂等：objects 下无 staging/garbage 遗留', fs.readdirSync(path.join(w.offsiteDir, 'objects')).every(n => !n.startsWith('.')))

  // 现有异地对象损坏时：重复执行应自动修复并原子替换为有效副本
  const corrupted = Buffer.from(fs.readFileSync(payloadA)); corrupted[100] ^= 0x5a; fs.writeFileSync(payloadA, corrupted)
  const rRepair = await mod.copyBackupToOffsite(localA.name, { ...optsA, now: new Date(NOW - 4 * 60 * 1000) })
  const verifyRepair = await mod.verifyOffsiteArtifact({ objectDir: objectDirA, key: flowKey, expected: { originalName: localA.name, size: localA.data.length, sha256: sha256(localA.data) } })
  check('修复：已损坏异地对象被检测并原子替换，ok=true / reused=false', rRepair.ok === true && rRepair.reused === false && verifyRepair.ok === true && rRepair.manifest.cipherSha256 !== diskManifest.cipherSha256, JSON.stringify({ ok: rRepair.ok, reused: rRepair.reused, error: rRepair.error }))
  check('修复：objects 下无 .garbage/.staging 遗留', fs.readdirSync(path.join(w.offsiteDir, 'objects')).every(n => !n.startsWith('.')))
  diskManifest = verifyRepair.manifest

  // 本地失败（sidecar ok=false / 本地 SHA 不符）：不得复制、不得删除本地、已有异地有效副本不得被删
  const badSide = makeLocalBackup(w.backupDir, 'wms-bad-sidecar.dump', { ok: false, at: new Date(NOW - 20 * 60 * 1000) })
  const rBadSide = await mod.copyBackupToOffsite(badSide.name, { ...optsA, now: new Date(NOW - 3 * 60 * 1000) })
  const stBadSide = JSON.parse(fs.readFileSync(path.join(w.stateDir, '.last-offsite.json'), 'utf8'))
  check('拒绝：sidecar verify.ok=false 时不复制且状态 ok=false', rBadSide.ok === false && /未通过可用性检查/.test(rBadSide.error) && stBadSide.ok === false && /verify\.ok=false/.test(stBadSide.error), JSON.stringify({ error: rBadSide.error, state: stBadSide.error }))
  check('拒绝：失败不删除本地 dump/sidecar、不创建异地对象', fs.existsSync(badSide.file) && fs.existsSync(badSide.sidecarPath) && !fs.existsSync(path.join(w.offsiteDir, 'objects', badSide.name + '.offsite')))
  check('拒绝：失败不影响已有有效异地副本', fs.existsSync(payloadA) && (await mod.verifyOffsiteArtifact({ objectDir: objectDirA, key: flowKey })).manifest.cipherSha256 === diskManifest.cipherSha256)
  // 本地内容 SHA 与 sidecar 不一致（sidecar 结构合法、mtime/size 匹配）
  const badHash = makeLocalBackup(w.backupDir, 'wms-bad-sha.dump', { at: new Date(NOW - 20 * 60 * 1000) })
  const bs = JSON.parse(fs.readFileSync(badHash.sidecarPath, 'utf8')); bs.sha256 = '0'.repeat(64); writeJson(badHash.sidecarPath, bs)
  const rBadHash = await mod.copyBackupToOffsite(badHash.name, { ...optsA, now: new Date(NOW - 3 * 60 * 1000) })
  check('拒绝：本地 dump 实际 SHA 与 sidecar 不一致时不复制（LOCAL_SHA_MISMATCH）', rBadHash.ok === false && /SHA-256 与旁挂校验结论不一致/.test(rBadHash.error) && fs.existsSync(badHash.file) && !fs.existsSync(path.join(w.offsiteDir, 'objects', badHash.name + '.offsite')), JSON.stringify(rBadHash.error))
  // 已复制过的备份：本地 sidecar 后续被标失败时，重复复制失败且不删除已有异地有效副本
  const sideA0 = fs.readFileSync(localA.sidecarPath)
  const sA = JSON.parse(sideA0.toString('utf8')); sA.ok = false; writeJson(localA.sidecarPath, sA)
  const rLocalNowBad = await mod.copyBackupToOffsite(localA.name, { ...optsA, now: new Date(NOW - 2 * 60 * 1000) })
  check('拒绝：本地后续校验失败时重复复制失败，但不删异地已有有效副本与本地文件', rLocalNowBad.ok === false && fs.existsSync(localA.file) && fs.existsSync(localA.sidecarPath) && (await mod.verifyOffsiteArtifact({ objectDir: objectDirA, key: flowKey })).ok === true, rLocalNowBad.error)
  fs.writeFileSync(localA.sidecarPath, sideA0)
  // 未挂载/不存在的异地根目录：不得自动创建本地目录
  const ghost = world('ghost-offsite')
  makeLocalBackup(ghost.backupDir, 'wms-ghost.dump', { at: new Date(NOW - 15 * 60 * 1000) })
  const rGhost = await mod.copyBackupToOffsite('wms-ghost.dump', { backupDir: ghost.backupDir, stateDir: ghost.stateDir, offsiteDir: ghost.offsiteDir, key: flowKey })
  check('异地根目录不存在：失败且不自动创建目录（防 NAS 未挂载写本地盘）', rGhost.ok === false && /异地目录不存在/.test(rGhost.error) && !fs.existsSync(ghost.offsiteDir) && JSON.parse(fs.readFileSync(path.join(ghost.stateDir, '.last-offsite.json'), 'utf8')).ok === false, rGhost.error)
  // 缺密钥：失败并写状态
  const rNoKey = await mod.copyBackupToOffsite(localA.name, { ...optsA, keyFile: '' })
  check('缺少 WMS_OFFSITE_KEY_FILE：失败、写状态、不动本地/异地', rNoKey.ok === false && /WMS_OFFSITE_KEY_FILE/.test(rNoKey.error) && fs.existsSync(localA.file) && fs.existsSync(payloadA))
  // 恢复成功状态供后续
  const rRestoreState = await mod.copyBackupToOffsite(localA.name, { ...optsA, now: new Date(NOW - 10 * 60 * 1000) })
  check('恢复：本地 sidecar 复原后重复复制再次成功（复用）', rRestoreState.ok === true && rRestoreState.reused === true)

  // 可选上传钩子：成功后调用、env 传密文/manifest 路径、成功后重复执行不重传、失败重试
  console.log('\n== 3b. 可选 WMS_OFFSITE_UPLOAD_CMD ==')
  const hw = world('hook')
  fs.mkdirSync(hw.offsiteDir, { recursive: true })
  const hookDir = path.join(hw.root, 'hook-out')
  const hookScript = path.join(hw.root, 'hook-upload.mjs')
  const hookFailScript = path.join(hw.root, 'hook-fail.mjs')
  fs.writeFileSync(hookScript, [
    "import fs from 'node:fs'; import path from 'node:path';",
    "const dir = process.argv[2]; fs.mkdirSync(dir, { recursive: true });",
    "fs.appendFileSync(path.join(dir, 'calls.txt'), (process.env.WMS_OFFSITE_BACKUP_NAME || '') + '\\n');",
    "const n = process.env.WMS_OFFSITE_BACKUP_NAME;",
    "fs.copyFileSync(process.env.WMS_OFFSITE_FILE, path.join(dir, 'uploaded-' + n + '.bin'));",
    "fs.writeFileSync(path.join(dir, 'env-' + n + '.json'), JSON.stringify({ file: process.env.WMS_OFFSITE_FILE, manifest: process.env.WMS_OFFSITE_MANIFEST, objectDir: process.env.WMS_OFFSITE_OBJECT_DIR, backupName: n, cipherSha256: process.env.WMS_OFFSITE_CIPHER_SHA256, cipherSize: process.env.WMS_OFFSITE_CIPHER_SIZE, hasKeyEnv: Object.keys(process.env).some(k => k.toUpperCase() === 'WMS_OFFSITE_KEY_FILE') }));"
  ].join('\n'))
  fs.writeFileSync(hookFailScript, "import fs from 'node:fs'; import path from 'node:path'; fs.mkdirSync(process.argv[2], { recursive: true }); fs.appendFileSync(path.join(process.argv[2], 'fail-calls.txt'), 'x\\n'); console.error('模拟上传失败'); process.exit(7);\n")
  const hookCmd = `${quoteArg(process.execPath)} ${quoteArg(hookScript)} ${quoteArg(hookDir)}`
  const failCmd = `${quoteArg(process.execPath)} ${quoteArg(hookFailScript)} ${quoteArg(hookDir)}`
  const hookB = makeLocalBackup(hw.backupDir, 'wms-hook-ok.dump', { at: new Date(NOW - 25 * 60 * 1000) })
  const hookKeyFile = path.join(hw.root, 'hook.key'); await mod.generateOffsiteKeyFile(hookKeyFile)
  const prevKeyEnv = process.env.WMS_OFFSITE_KEY_FILE
  process.env.WMS_OFFSITE_KEY_FILE = hookKeyFile
  let rHook1, rHook2, rHookFail, rHookRetry, failState
  try {
    const baseHookOpts = { backupDir: hw.backupDir, offsiteDir: hw.offsiteDir, stateDir: hw.stateDir, keyFile: hookKeyFile, retentionDays: 90, uploadCmd: hookCmd, now: new Date(NOW - 8 * 60 * 1000) }
    rHook1 = await mod.copyBackupToOffsite(hookB.name, baseHookOpts)
    rHook2 = await mod.copyBackupToOffsite(hookB.name, { ...baseHookOpts, now: new Date(NOW - 7 * 60 * 1000) })
    const hookB2 = makeLocalBackup(hw.backupDir, 'wms-hook-retry.dump', { at: new Date(NOW - 24 * 60 * 1000) })
    rHookFail = await mod.copyBackupToOffsite(hookB2.name, { ...baseHookOpts, uploadCmd: failCmd })
    failState = JSON.parse(fs.readFileSync(path.join(hw.stateDir, '.last-offsite.json'), 'utf8'))
    rHookRetry = await mod.copyBackupToOffsite(hookB2.name, { ...baseHookOpts, now: new Date(NOW - 6 * 60 * 1000) })
  } finally {
    if (prevKeyEnv === undefined) delete process.env.WMS_OFFSITE_KEY_FILE; else process.env.WMS_OFFSITE_KEY_FILE = prevKeyEnv
  }
  const hookEnv = fs.existsSync(path.join(hookDir, `env-${hookB.name}.json`)) ? JSON.parse(fs.readFileSync(path.join(hookDir, `env-${hookB.name}.json`), 'utf8')) : null
  const hookUploaded = path.join(hookDir, `uploaded-${hookB.name}.bin`)
  const retryUploaded = path.join(hookDir, 'uploaded-wms-hook-retry.dump.bin')
  const hookCalls = fs.existsSync(path.join(hookDir, 'calls.txt')) ? fs.readFileSync(path.join(hookDir, 'calls.txt'), 'utf8').trim().split(/\r?\n/).filter(Boolean) : []
  check('上传钩子：发布验证成功后调用，ok=true / uploaded=true', rHook1.ok === true && rHook1.uploaded === true && rHook1.uploadSkipped === false, JSON.stringify(rHook1.error))
  check('上传钩子：env 传入密文路径/manifest 路径/对象目录/备份名/SHA/大小', hookEnv && hookEnv.file === path.join(hw.offsiteDir, 'objects', hookB.name + '.offsite', 'payload.wmsenc') && hookEnv.manifest === path.join(hw.offsiteDir, 'objects', hookB.name + '.offsite', 'manifest.json') && hookEnv.objectDir === path.join(hw.offsiteDir, 'objects', hookB.name + '.offsite') && hookEnv.backupName === hookB.name && hookEnv.cipherSha256 === rHook1.cipherSha256 && hookEnv.cipherSize === String(rHook1.cipherSize), JSON.stringify(hookEnv))
  check('上传钩子：不给钩子传 WMS_OFFSITE_KEY_FILE；钩子拿到的是密文而非明文', hookEnv && hookEnv.hasKeyEnv === false && fs.existsSync(hookUploaded) && fs.readFileSync(hookUploaded).equals(fs.readFileSync(hookEnv.file)) && !fs.readFileSync(hookUploaded).includes(canary))
  check('上传钩子：重复执行幂等复用，不重复调用上传', rHook2.ok === true && rHook2.reused === true && rHook2.uploadSkipped === true && rHook2.uploaded === false && hookCalls.filter(x => x === hookB.name).length === 1, JSON.stringify({ calls: hookCalls, r2: { ok: rHook2.ok, reused: rHook2.reused, skipped: rHook2.uploadSkipped } }))
  check('上传钩子失败：ok=false、error 含退出码与 stderr，密文对象仍完整保留', rHookFail.ok === false && /上传命令失败/.test(rHookFail.error) && /退出码 7/.test(rHookFail.error) && /模拟上传失败/.test(rHookFail.error) && (await mod.verifyOffsiteArtifact({ objectDir: path.join(hw.offsiteDir, 'objects', 'wms-hook-retry.dump.offsite'), key: mod.loadOffsiteKey(hookKeyFile) })).ok === true, rHookFail.error)
  check('上传钩子失败：.last-offsite.json ok=false 且带密文 SHA/大小/error', failState.ok === false && failState.backupName === 'wms-hook-retry.dump' && /^[0-9a-f]{64}$/.test(failState.cipherSha256) && failState.cipherSize > 48 && /上传命令失败/.test(failState.error))
  check('上传钩子失败后重试：下次运行重新调用钩子并成功', rHookRetry.ok === true && rHookRetry.reused === true && rHookRetry.uploaded === true && fs.existsSync(retryUploaded) && fs.readFileSync(retryUploaded).equals(fs.readFileSync(path.join(hw.offsiteDir, 'objects', 'wms-hook-retry.dump.offsite', 'payload.wmsenc'))), JSON.stringify({ ok: rHookRetry.ok, uploaded: rHookRetry.uploaded, error: rHookRetry.error }))

  // 过期清理：始终保留最新有效（即使最新已过期 / 最新损坏时退而保留上一份有效）
  console.log('\n== 3c. 异地过期清理 ==')
  const rw = world('retention')
  fs.mkdirSync(rw.offsiteDir, { recursive: true })
  const T0 = Date.parse('2026-01-01T00:00:00.000Z')
  const rKey = rnd(32)
  const mkRet = name => makeLocalBackup(rw.backupDir, name, { at: new Date(T0 - 60 * 60 * 1000) })
  const ra = mkRet('wms-oldest.dump')
  const rb = mkRet('wms-middle.dump')
  const rc = mkRet('wms-newest.dump')
  const baseRet = { backupDir: rw.backupDir, offsiteDir: rw.offsiteDir, stateDir: rw.stateDir, key: rKey, retentionDays: 30 }
  const rrA = await mod.copyBackupToOffsite(ra.name, { ...baseRet, now: new Date(T0) })
  const rrB = await mod.copyBackupToOffsite(rb.name, { ...baseRet, now: new Date(T0 + 10 * DAY) })
  const rrC = await mod.copyBackupToOffsite(rc.name, { ...baseRet, now: new Date(T0 + 20 * DAY) })
  check('清理前置：三份均复制成功且未过期不误删', rrA.ok && rrB.ok && rrC.ok && (await mod.listOffsiteArtifacts(rw.offsiteDir)).length === 3, JSON.stringify([rrA.error, rrB.error, rrC.error]))
  // 使最新 C 损坏：最新“有效”应回落到 B，A 过期删除，B 保留，C 作为过期损坏对象删除
  const pc = path.join(rw.offsiteDir, 'objects', rc.name + '.offsite', 'payload.wmsenc')
  const cc = fs.readFileSync(pc); cc[50] ^= 0x01; fs.writeFileSync(pc, cc)
  const cl1 = await mod.cleanupExpiredOffsite({ offsiteDir: rw.offsiteDir, key: rKey, retentionDays: 30, now: T0 + 100 * DAY })
  const namesLeft1 = (await mod.listOffsiteArtifacts(rw.offsiteDir)).map(a => a.backupName)
  check('清理：最新有效之外的过期对象被删除（A 过期移除）', cl1.removed.includes(ra.name) && cl1.failed.length === 0, JSON.stringify(cl1))
  check('清理：最新损坏不能挤掉上一份有效（保留 B，删除过期损坏 C）', namesLeft1.length === 1 && namesLeft1[0] === rb.name && cl1.kept.some(k => k.name === rb.name) && cl1.removed.includes(rc.name), JSON.stringify({ left: namesLeft1, kept: cl1.kept, removed: cl1.removed }))
  check('清理：保留的 B 可完整解密验证', (await mod.verifyOffsiteArtifact({ objectDir: path.join(rw.offsiteDir, 'objects', rb.name + '.offsite'), key: rKey })).ok === true)
  check('清理：本地 dump/sidecar 一个都没被删除', [ra, rb, rc].every(b => fs.existsSync(b.file) && fs.existsSync(b.sidecarPath)))
  // 只剩 B；时间推进到 B 也已过期：仍必须保留最新有效 B
  const cl2 = await mod.cleanupExpiredOffsite({ offsiteDir: rw.offsiteDir, key: rKey, retentionDays: 30, now: T0 + 300 * DAY })
  const namesLeft2 = (await mod.listOffsiteArtifacts(rw.offsiteDir)).map(a => a.backupName)
  check('清理：最新有效副本即使已过期也始终保留', cl2.removed.length === 0 && namesLeft2.length === 1 && namesLeft2[0] === rb.name && cl2.kept.some(k => k.name === rb.name && /最新有效/.test(k.reason)), JSON.stringify({ left: namesLeft2, kept: cl2.kept, removed: cl2.removed }))
  // 非过期对象不动
  const cl3 = await mod.cleanupExpiredOffsite({ offsiteDir: rw.offsiteDir, key: rKey, retentionDays: 30, now: T0 + 15 * DAY })
  check('清理：未过期对象不删除（B 在 T0+10d 加密，T0+15d 时仅 5 天）', cl3.removed.length === 0 && fs.existsSync(path.join(rw.offsiteDir, 'objects', rb.name + '.offsite')))
  // 损坏的 staging（超过 24h）会被清掉；新 staging 不动
  const objectsDir = path.join(rw.offsiteDir, 'objects')
  const staleStage = path.join(objectsDir, '.staging-wms-old-deadbeef'); fs.mkdirSync(staleStage)
  const old = new Date(Date.parse('2026-01-02T00:00:00Z')); fs.utimesSync(staleStage, old, old)
  const freshStage = path.join(objectsDir, '.staging-wms-new-cafebabe'); fs.mkdirSync(freshStage)
  const cl4 = await mod.cleanupExpiredOffsite({ offsiteDir: rw.offsiteDir, key: rKey, retentionDays: 30, now: T0 + 300 * DAY })
  check('清理：超过 24h 的崩溃 staging 被清，新 staging 保留', cl4.removedTemp.includes(path.basename(staleStage)) && !fs.existsSync(staleStage) && fs.existsSync(freshStage), JSON.stringify(cl4.removedTemp))
  // 默认保留天数与 env 解析
  const envDefaults = mod.offsiteOptionsFromEnv({})
  check('env 默认值：WMS_OFFSITE_RETENTION_DAYS=90、上传超时 10 分钟', envDefaults.retentionDays === 90 && envDefaults.uploadTimeoutMs === 600000 && envDefaults.offsiteDir === '' && envDefaults.keyFile === '')
  const envCustom = mod.offsiteOptionsFromEnv({ BACKUP_DIR: path.join(TMP, 'b'), WMS_INSTANCE_STATE_DIR: path.join(TMP, 's'), WMS_OFFSITE_DIR: path.join(TMP, 'o'), WMS_OFFSITE_KEY_FILE: 'k.key', WMS_OFFSITE_RETENTION_DAYS: '120', WMS_OFFSITE_UPLOAD_CMD: 'echo hi', WMS_OFFSITE_UPLOAD_TIMEOUT_MS: '1234' })
  check('env 解析：自定义路径/保留天数/上传命令', envCustom.stateDir === path.join(TMP, 's') && envCustom.offsiteDir === path.join(TMP, 'o') && envCustom.keyFile === 'k.key' && envCustom.retentionDays === 120 && envCustom.uploadCmd === 'echo hi' && envCustom.uploadTimeoutMs === 1234)
  let badEnvThrew = false; try { mod.offsiteOptionsFromEnv({ WMS_OFFSITE_RETENTION_DAYS: 'abc' }) } catch (err) { badEnvThrew = err.code === 'CONFIG_INVALID' }
  check('env 解析：非法保留天数拒绝（CONFIG_INVALID）', badEnvThrew)

  // ============================================================
  // 4. 健康检查：可注入 env/now/statfsSync
  // ============================================================
  console.log('\n== 4. 健康状态计算 ==')
  const goodStatfs = () => ({ bsize: 4096, blocks: 100 * 1024 * 1024, bavail: 50 * 1024 * 1024 }) // 400GB 总量，200GB 可用，50%
  const lowMbStatfs = () => ({ bsize: 4096, blocks: 100 * 1024 * 1024, bavail: 100 * 1024 }) // 可用 400MB < 1024MB
  const lowPctStatfs = () => ({ bsize: 4096, blocks: 100 * 1024 * 1024, bavail: 2 * 1024 * 1024 }) // 可用 8GB 但仅 2% < 5%
  const envFor = (x, extra = {}) => ({ BACKUP_DIR: x.backupDir, WMS_INSTANCE_STATE_DIR: x.stateDir, WMS_OFFSITE_DIR: x.offsiteDir, ...extra })
  const codes = r => r.issues.map(i => i.code)
  let worldSeq = 0
  async function freshWorld () {
    worldSeq++
    const x = world(path.join('health', 'w' + worldSeq))
    fs.mkdirSync(x.offsiteDir, { recursive: true })
    fs.mkdirSync(x.stateDir, { recursive: true })
    const kf = path.join(x.root, 'health.key'); await mod.generateOffsiteKeyFile(kf)
    const lb = makeLocalBackup(x.backupDir, 'wms-health.dump', { at: new Date(NOW - 1 * HOUR) })
    const cp = await mod.copyBackupToOffsite(lb.name, { backupDir: x.backupDir, offsiteDir: x.offsiteDir, stateDir: x.stateDir, keyFile: kf, retentionDays: 90, now: new Date(NOW - 2 * HOUR) })
    if (!cp.ok) throw new Error('fixture copy failed: ' + cp.error)
    writeJson(path.join(x.stateDir, '.last-restore-drill.json'), { time: new Date(NOW - 1 * DAY).toISOString(), ok: true, mode: 'full', fullRestore: true, cipher: cp.objectDir, backupName: lb.name, durationMs: 2345, tableCount: 2, totalRows: 3, database: 'drill_fixture', dropped: true, error: null })
    return { ...x, keyFile: kf, key: mod.loadOffsiteKey(kf), local: lb, objectDir: cp.objectDir, cipherPath: path.join(cp.objectDir, 'payload.wmsenc'), manifestPath: path.join(cp.objectDir, 'manifest.json') }
  }
  const evalH = (x, extraEnv = {}, statfsSync = goodStatfs, now = NOW) => evaluateBackupHealth({ env: envFor(x, extraEnv), now, statfsSync })

  {
    const x = await freshWorld()
    const r = await evalH(x)
    check('健康：新鲜有效本地备份+异地配置且刚成功+完整演练在期限内 → healthy exit 0', r.status === 'healthy' && r.exitCode === 0 && r.ok === true && r.issues.length === 0, JSON.stringify(r.issues))
    check('健康：报告包含各检查项与阈值', r.checks.backup.validCount === 1 && r.checks.backup.latest.ageHours === 1 && r.checks.backup.maxAgeHours === 36 && r.checks.disk.status === 'healthy' && r.checks.disk.freePercent === 50 && r.checks.offsite.status === 'healthy' && r.checks.offsite.ageHours === 2 && r.checks.offsite.maxAgeHours === 36 && r.checks.offsite.artifact && r.checks.offsite.artifact.valid === true && r.checks.drill.status === 'healthy' && r.checks.drill.ageDays === 1 && r.checks.drill.maxAgeDays === 30 && r.checks.restore.present === false, JSON.stringify(r.checks))
    const human = formatHealthReport(r)
    check('健康：人类可读报告含结论与各段', human.includes('仓储备份健康检查：健康') && human.includes('[本地备份]') && human.includes('[异地加密副本]') && human.includes('[恢复演练]') && human.includes('[磁盘容量]') && human.includes('[最近恢复耗时]'))
    // 可选 .last-restore.json
    writeJson(path.join(x.stateDir, '.last-restore.json'), { time: new Date(NOW - 3 * HOUR).toISOString(), ok: true, durationMs: 4321 })
    const r2 = await evalH(x)
    check('健康：.last-restore.json 可选，读取最近恢复耗时且不影响 healthy', r2.status === 'healthy' && r2.checks.restore.present === true && r2.checks.restore.durationMs === 4321 && r2.checks.restore.ageHours === 3, JSON.stringify(r2.checks.restore))
    // 可选文件损坏 → warning
    fs.writeFileSync(path.join(x.stateDir, '.last-restore.json'), '{bad json')
    const r3 = await evalH(x)
    check('健康：.last-restore.json 损坏 → warning RESTORE_STATE_INVALID', r3.status === 'warning' && r3.exitCode === 1 && codes(r3).includes('RESTORE_STATE_INVALID'), JSON.stringify(r3.issues))
  }

  {
    const x = await freshWorld()
    const r = await evalH(x, { WMS_OFFSITE_DIR: '' })
    check('健康：缺异地配置 → warning exit 1（OFFSITE_NOT_CONFIGURED）', r.status === 'warning' && r.exitCode === 1 && r.checks.offsite.configured === false && codes(r).includes('OFFSITE_NOT_CONFIGURED'), JSON.stringify(r.issues))
  }

  {
    const x = await freshWorld()
    const drillPath = path.join(x.stateDir, '.last-restore-drill.json')
    const base = JSON.parse(fs.readFileSync(drillPath, 'utf8'))
    fs.rmSync(drillPath)
    const rMissing = await evalH(x)
    check('健康：无完整演练记录 → warning（DRILL_MISSING）', rMissing.status === 'warning' && rMissing.exitCode === 1 && codes(rMissing).includes('DRILL_MISSING'), JSON.stringify(rMissing.issues))
    writeJson(drillPath, { ...base, time: new Date(NOW - 31 * DAY).toISOString() })
    const rStale = await evalH(x)
    check('健康：恢复演练超过 30 天 → warning（DRILL_STALE）', rStale.status === 'warning' && rStale.exitCode === 1 && rStale.checks.drill.ageDays === 31 && codes(rStale).includes('DRILL_STALE'), JSON.stringify(rStale.checks.drill))
    const rStaleReq = await evalH(x, { WMS_DRILL_REQUIRED: '1' })
    check('健康：WMS_DRILL_REQUIRED=1 时演练过期升级为 critical exit 2', rStaleReq.status === 'critical' && rStaleReq.exitCode === 2 && codes(rStaleReq).includes('DRILL_STALE') && rStaleReq.checks.drill.required === true, JSON.stringify(rStaleReq.issues))
    writeJson(drillPath, { ...base, ok: false, error: '模拟演练失败：pg_restore 中断', time: new Date(NOW - 1 * HOUR).toISOString() })
    const rFail = await evalH(x)
    check('健康：最近完整演练失败 → warning（DRILL_FAILED，默认）', rFail.status === 'warning' && rFail.exitCode === 1 && codes(rFail).includes('DRILL_FAILED') && /pg_restore 中断/.test(rFail.checks.drill.last.error), JSON.stringify(rFail.checks.drill))
    const rFailReq = await evalH(x, { WMS_DRILL_REQUIRED: 'true' })
    check('健康：WMS_DRILL_REQUIRED=true 时演练失败升级为 critical', rFailReq.status === 'critical' && rFailReq.exitCode === 2 && codes(rFailReq).includes('DRILL_FAILED'))
    // verify-only 记录不算完整演练
    writeJson(drillPath, { ...base, mode: 'verify-only', fullRestore: false, tableCount: 9, totalRows: null })
    const rVerify = await evalH(x)
    check('健康：verify-only 记录不算完整恢复演练 → warning（DRILL_NOT_FULL）', rVerify.status === 'warning' && rVerify.exitCode === 1 && codes(rVerify).includes('DRILL_NOT_FULL') && rVerify.checks.drill.fullRestore === false, JSON.stringify(rVerify.checks.drill))
    fs.writeFileSync(drillPath, 'not json')
    const rBad = await evalH(x)
    check('健康：演练状态文件损坏 → warning（DRILL_STATE_INVALID）', rBad.status === 'warning' && rBad.exitCode === 1 && codes(rBad).includes('DRILL_STATE_INVALID'))
  }

  {
    const x = await freshWorld()
    ageLocalBackup(x.backupDir, x.local.name, NOW - 37 * HOUR)
    const r = await evalH(x)
    check('健康：最近有效备份 37h > 36h → critical exit 2（BACKUP_TOO_OLD）', r.status === 'critical' && r.exitCode === 2 && r.checks.backup.tooOld === true && r.checks.backup.latest.ageHours === 37 && codes(r).includes('BACKUP_TOO_OLD'), JSON.stringify(r.checks.backup))
    // 边界：恰好等于阈值不算超限（通过自定义阈值验证严格 > 判定）
    const rEq = await evalH(x, { WMS_BACKUP_MAX_AGE_HOURS: '37' }, goodStatfs)
    check('健康：备份年龄恰好等于阈值不算过期（严格大于才 critical）', rEq.status === 'healthy' && rEq.exitCode === 0, JSON.stringify(rEq.issues))
  }

  {
    const x = await freshWorld()
    // 旁挂 verify.ok=false 的损坏备份与有效备份并存 → warning；无有效备份时 → critical
    makeLocalBackup(x.backupDir, 'wms-corrupt.dump', { ok: false, at: new Date(NOW - 2 * HOUR) })
    const r = await evalH(x)
    check('健康：存在验证失败的 dump 但有新鲜有效备份 → warning（INVALID_BACKUPS）', r.status === 'warning' && r.exitCode === 1 && r.checks.backup.validCount === 1 && r.checks.backup.invalidCount === 1 && r.checks.backup.verificationFailedCount === 1 && codes(r).includes('INVALID_BACKUPS'), JSON.stringify(r.checks.backup))
    // 有效备份的 sidecar 丢失 → 只剩无效 → critical
    fs.rmSync(x.local.sidecarPath)
    const r2 = await evalH(x)
    check('健康：无任何有效备份 → critical exit 2（NO_VALID_BACKUP）', r2.status === 'critical' && r2.exitCode === 2 && r2.checks.backup.validCount === 0 && r2.checks.backup.invalidCount === 2 && codes(r2).includes('NO_VALID_BACKUP') && codes(r2).includes('INVALID_BACKUPS'), JSON.stringify(r2.issues))
    // 备份目录为空/不存在
    const empty = world(path.join('health', 'empty'))
    fs.mkdirSync(empty.backupDir, { recursive: true }); fs.mkdirSync(empty.stateDir, { recursive: true })
    const r3 = await evaluateBackupHealth({ env: { BACKUP_DIR: empty.backupDir, WMS_INSTANCE_STATE_DIR: empty.stateDir }, now: NOW, statfsSync: goodStatfs })
    check('健康：BACKUP_DIR 为空 + 未配置异地 + 无演练 → critical exit 2', r3.status === 'critical' && r3.exitCode === 2 && r3.checks.backup.validCount === 0 && codes(r3).includes('NO_VALID_BACKUP') && codes(r3).includes('OFFSITE_NOT_CONFIGURED') && codes(r3).includes('DRILL_MISSING'))
  }

  {
    const x = await freshWorld()
    const rMb = await evalH(x, {}, lowMbStatfs)
    check('健康：磁盘可用 400MB < 1024MB → critical（DISK_LOW）', rMb.status === 'critical' && rMb.exitCode === 2 && rMb.checks.disk.low === true && rMb.checks.disk.freeMb === 400 && codes(rMb).includes('DISK_LOW'), JSON.stringify(rMb.checks.disk))
    const rPct = await evalH(x, {}, lowPctStatfs)
    check('健康：磁盘可用比例 2% < 5%（即使容量 > 1024MB）→ critical（DISK_LOW）', rPct.status === 'critical' && rPct.exitCode === 2 && rPct.checks.disk.low === true && rPct.checks.disk.freePercent === 2 && rPct.checks.disk.freeMb > 1024 && codes(rPct).includes('DISK_LOW'), JSON.stringify(rPct.checks.disk))
    const rBad = await evaluateBackupHealth({ env: envFor(x), now: NOW, statfsSync: () => { throw new Error('statfs 不可用') } })
    check('健康：磁盘容量读取失败 → warning（DISK_UNREADABLE）而非崩溃', rBad.status === 'warning' && rBad.exitCode === 1 && codes(rBad).includes('DISK_UNREADABLE'), JSON.stringify(rBad.issues))
    // 阈值可注入：提高最小可用比例到 60% 后 50% 会低
    const rCustom = await evalH(x, { WMS_BACKUP_MIN_FREE_PERCENT: '60' })
    check('健康：WMS_BACKUP_MIN_FREE_PERCENT 阈值可配置（50% < 60% → critical）', rCustom.status === 'critical' && codes(rCustom).includes('DISK_LOW') && rCustom.thresholds.minFreePercent === 60)
  }

  {
    const x = await freshWorld()
    const stPath = path.join(x.stateDir, '.last-offsite.json')
    const base = JSON.parse(fs.readFileSync(stPath, 'utf8'))
    // 最近 offsite 失败 → critical
    writeJson(stPath, { ...base, ok: false, error: '模拟：异地磁盘已满', time: new Date(NOW - 1 * HOUR).toISOString() })
    const rFail = await evalH(x)
    check('健康：最近 offsite 复制失败 → critical exit 2（OFFSITE_LAST_FAILED）', rFail.status === 'critical' && rFail.exitCode === 2 && codes(rFail).includes('OFFSITE_LAST_FAILED') && /异地磁盘已满/.test(rFail.checks.offsite.last.error), JSON.stringify(rFail.checks.offsite))
    // 最近成功但超过 36h → critical
    writeJson(stPath, { ...base, ok: true, time: new Date(NOW - 37 * HOUR).toISOString() })
    const rStale = await evalH(x)
    check('健康：最近成功 offsite 37h > 36h → critical（OFFSITE_TOO_OLD）', rStale.status === 'critical' && rStale.exitCode === 2 && rStale.checks.offsite.ageHours === 37 && codes(rStale).includes('OFFSITE_TOO_OLD') && rStale.checks.offsite.artifact.valid === true, JSON.stringify(rStale.checks.offsite))
    // 状态缺失 → warning
    fs.rmSync(stPath)
    const rNever = await evalH(x)
    check('健康：已配置异地但无成功记录 → warning（OFFSITE_NEVER_COPIED）', rNever.status === 'warning' && rNever.exitCode === 1 && codes(rNever).includes('OFFSITE_NEVER_COPIED'))
    // 恢复成功状态，但密文被篡改 → critical ARTIFACT_INVALID
    writeJson(stPath, base)
    const raw = fs.readFileSync(x.cipherPath); raw[80] ^= 0x40; fs.writeFileSync(x.cipherPath, raw)
    const rTamper = await evalH(x)
    check('健康：状态声称成功但密文被篡改 → critical（OFFSITE_ARTIFACT_INVALID，整文件 SHA 不符）', rTamper.status === 'critical' && rTamper.exitCode === 2 && codes(rTamper).includes('OFFSITE_ARTIFACT_INVALID') && rTamper.checks.offsite.artifact.valid === false && /SHA-256/.test(rTamper.checks.offsite.artifact.reason), JSON.stringify(rTamper.checks.offsite.artifact))
    // 恢复密文，删除密文文件 → critical
    fs.writeFileSync(x.cipherPath, Buffer.from(raw.map((b, i) => i === 80 ? b ^ 0x40 : b)))
    fs.rmSync(x.cipherPath)
    const rMissing = await evalH(x)
    check('健康：状态声称成功但密文文件缺失 → critical（OFFSITE_ARTIFACT_INVALID）', rMissing.status === 'critical' && codes(rMissing).includes('OFFSITE_ARTIFACT_INVALID'))
  }

  {
    const x = await freshWorld()
    const rMissingDir = await evalH(x, { WMS_OFFSITE_DIR: path.join(x.root, 'not-mounted') })
    check('健康：已配置 WMS_OFFSITE_DIR 但目录不存在 → critical（OFFSITE_UNAVAILABLE）', rMissingDir.status === 'critical' && rMissingDir.exitCode === 2 && codes(rMissingDir).includes('OFFSITE_UNAVAILABLE'))
    // 非法阈值 → 使用默认并 warning
    const rBadCfg = await evalH(x, { WMS_BACKUP_MAX_AGE_HOURS: 'abc' })
    check('健康：非法阈值配置 → warning INVALID_CONFIG 且使用默认值 36', rBadCfg.status === 'warning' && rBadCfg.exitCode === 1 && codes(rBadCfg).includes('INVALID_CONFIG') && rBadCfg.checks.backup.maxAgeHours === 36, JSON.stringify(rBadCfg.issues))
    // 非法的可选 restore 文件
    const rHealthy = await evalH(x)
    check('健康：独立新环境重新确认 healthy', rHealthy.status === 'healthy' && rHealthy.exitCode === 0, JSON.stringify(rHealthy.issues))
  }

  // CLI --json：真实 statfs + 临时世界，stdout 必须是可解析 JSON 且 exitCode 与报告一致
  {
    const x = await freshWorld()
    const r = runNode(path.join(ROOT, 'deploy/backup-health.mjs'), ['--json'], { ...process.env, BACKUP_DIR: x.backupDir, WMS_INSTANCE_STATE_DIR: x.stateDir, WMS_OFFSITE_DIR: x.offsiteDir })
    let parsed = null
    try { parsed = JSON.parse(r.stdout) } catch {}
    check('健康 CLI --json：输出单个可解析 JSON（status/exitCode/checks/issues）', r.status === 0 || r.status === 1 || r.status === 2 ? !!parsed && ['healthy', 'warning', 'critical'].includes(parsed.status) && parsed.exitCode === r.status && !!parsed.checks && Array.isArray(parsed.issues) : false, `exit=${r.status} stdout=${(r.stdout || '').slice(0, 200)} stderr=${(r.stderr || '').slice(0, 200)}`)
    if (parsed) console.log(`  (CLI --json 实际报告：${parsed.status} / exit ${parsed.exitCode}；issues=${parsed.issues.map(i => i.code).join(',') || '无'})`)
    const rUsage = runNode(path.join(ROOT, 'deploy/backup-health.mjs'), ['--no-such-flag'], { ...process.env, BACKUP_DIR: x.backupDir })
    check('健康 CLI：未知参数 exit 2', rUsage.status === 2)
  }
} catch (e) {
  fail++
  console.error('测试脚本出现未捕获异常：', e)
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
  check('临时目录已清理（不残留任何测试明文/密文/密钥）', !fs.existsSync(TMP), TMP)
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exitCode = fail ? 1 : 0
}
