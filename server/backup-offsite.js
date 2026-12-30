// ============================================================
// 备份异地加密副本：纯 Node（无 npm 依赖）的 AES-256-GCM 流式加解密、
// manifest/状态读写、幂等复制与过期清理。
//
// 本模块只处理 BACKUP_DIR 下已经通过全量校验的 pg_dump custom 归档（*.dump），
// 不导入 db.js，不读取 DATABASE_URL，也绝不删除本地备份。
//
// ── 密文格式 v1（payload.wmsenc）────────────────────────────
//   偏移   长度   内容
//   0      8      magic：ASCII "WMSENC01"
//   8      1      version = 1
//   9      1      algorithm id = 1（AES-256-GCM）
//   10     1      nonce 长度 = 12
//   11     1      reserved = 0
//   12     12     随机 nonce（每次加密独立生成，绝不复用）
//   24     8      明文长度 size（uint64 大端；也是 GCM 明文分片长度）
//   32     N      AES-256-GCM 密文（N = size，与明文等长）
//   32+N   16     GCM 认证标签（文件最后 16 字节，不含在密文流内）
//
//   AAD = 上述 32 字节头部 || UTF-8(originalName)
//   manifest.cipherSha256 = 整个 payload.wmsenc（头部 + 密文 + 标签）的 SHA-256
//   manifest.sha256       = 解密后明文的 SHA-256（即原 dump 的 SHA-256）
//
// ── 密钥（WMS_OFFSITE_KEY_FILE）──────────────────────────────
//   keygen 写出的是 32 字节随机 raw（不是文本、没有换行/前缀），POSIX 权限 0600。
//   读取时也兼容文本形式，避免 KMS/手工导入场景卡死：
//     · 文件恰好 32 字节          → 当作 raw 密钥（优先，永远按 raw 解释）
//     · 去除首尾空白/UTF-8 BOM 后：
//         - 64 位 hex（可写 hex: 前缀）→ 32 字节
//         - 标准 base64（可写 base64: 前缀；解码必须恰好 32 字节且编码规范）
//   其他长度或格式一律拒绝，绝不把口令/任意字符串哈希后当密钥。
//
// ── 异地目录布局（WMS_OFFSITE_DIR）───────────────────────────
//   <offsite>/objects/<backupName>.offsite/payload.wmsenc  密文
//   <offsite>/objects/<backupName>.offsite/manifest.json   仅 6 个必要字段
//   <offsite>/objects/<backupName>.offsite/.upload.json    可选：上传钩子成功标记
//   <offsite>/objects/.staging-*、.garbage-*               临时/待清理（隐藏，不参与保留）
//
//   发布前先在 objects 下的隐藏 staging 目录写完密文+manifest，fsync 文件/目录，
//   独立解密校验通过后整目录 rename 原子发布。异地目录根必须由运维事先挂载好，
//   本模块不会自动创建 WMS_OFFSITE_DIR 根，避免 NAS 未挂载时静默写到本地盘。
// ============================================================
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_BACKUP_DIR = path.resolve(MODULE_DIR, '..', 'backups')

export const OFFSITE_ALG = 'aes-256-gcm'
export const OFFSITE_MAGIC = Buffer.from('WMSENC01', 'ascii')
export const OFFSITE_VERSION = 1
export const OFFSITE_ALG_ID = 1
export const OFFSITE_KEY_BYTES = 32
export const OFFSITE_NONCE_LEN = 12
export const OFFSITE_TAG_LEN = 16
export const OFFSITE_HEADER_LEN = 32
export const OFFSITE_CIPHER_FILE = 'payload.wmsenc'
export const OFFSITE_MANIFEST_FILE = 'manifest.json'
export const OFFSITE_UPLOAD_MARKER_FILE = '.upload.json'
export const OFFSITE_OBJECT_SUFFIX = '.offsite'
export const OFFSITE_STATE_FILE = '.last-offsite.json'
export const RESTORE_DRILL_STATE_FILE = '.last-restore-drill.json'
export const DEFAULT_OFFSITE_RETENTION_DAYS = 90
export const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000
// 崩溃遗留的隐藏 staging/garbage 目录超过这个时间才清理，给正在写的新件留足时间。
export const DEFAULT_STALE_TEMP_MS = 24 * 60 * 60 * 1000

export class OffsiteError extends Error {
  constructor (message, code = 'OFFSITE_ERROR', options = undefined) {
    super(message, options)
    this.name = 'OffsiteError'
    this.code = code
  }
}

export function errorMessage (e) {
  if (e == null) return '未知错误'
  return String(e.message || e)
}

function fail (message, code = 'OFFSITE_ERROR', cause = undefined) {
  throw new OffsiteError(message, code, cause ? { cause } : undefined)
}

function wrapError (e, prefix, code) {
  if (e instanceof OffsiteError) return e
  return new OffsiteError(`${prefix}：${errorMessage(e)}`, code, { cause: e })
}

const isHex64 = s => typeof s === 'string' && /^[0-9a-fA-F]{64}$/.test(s)
const sha256Hex = s => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex')

// ============================================================
// 密钥读取 / 生成
// ============================================================

function decodeBase64Key (text) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) fail('密钥 base64 文本包含非法字符', 'KEY_INVALID')
  const buf = Buffer.from(text, 'base64')
  if (buf.length !== OFFSITE_KEY_BYTES) {
    fail(`密钥 base64 解码后为 ${buf.length} 字节，需要 ${OFFSITE_KEY_BYTES} 字节`, 'KEY_INVALID')
  }
  // Buffer.from 会忽略非规范填充/尾部比特，重新编码比对，避免错一位仍“解析成功”。
  const normalize = s => s.replace(/=+$/, '')
  if (normalize(text) !== normalize(buf.toString('base64'))) fail('密钥 base64 编码不规范', 'KEY_INVALID')
  return buf
}

/** 解析密钥材料：恰好 32 字节按 raw；否则按 hex/base64 文本（规则见文件头注释）。 */
export function parseOffsiteKey (input) {
  let raw
  if (Buffer.isBuffer(input)) raw = input
  else if (input instanceof Uint8Array) raw = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  else if (typeof input === 'string') raw = Buffer.from(input, 'utf8')
  else fail('密钥必须是 Buffer 或文本', 'KEY_INVALID')
  if (raw.length === OFFSITE_KEY_BYTES) return Buffer.from(raw)
  if (raw.length === 0 || raw.length > 4096) fail('密钥文件为空或过大（只接受 32 字节 raw、64 位 hex 或 32 字节 base64）', 'KEY_INVALID')
  let text = raw.toString('utf8').replace(/^\uFEFF/, '').trim()
  if (!text) fail('密钥文件为空', 'KEY_INVALID')
  let m = /^hex:([\s\S]*)$/i.exec(text)
  if (m) {
    const hex = m[1].trim()
    if (!isHex64(hex)) fail('hex 密钥必须恰好 64 个十六进制字符（32 字节）', 'KEY_INVALID')
    return Buffer.from(hex, 'hex')
  }
  m = /^base64:([\s\S]*)$/i.exec(text)
  if (m) return decodeBase64Key(m[1].trim())
  if (isHex64(text)) return Buffer.from(text, 'hex')
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return decodeBase64Key(text)
  fail('密钥格式无效：需要 32 字节 raw、64 位 hex 或 32 字节 base64（可加 hex:/base64: 前缀）', 'KEY_INVALID')
}

function assertKey (key) {
  if (!Buffer.isBuffer(key) || key.length !== OFFSITE_KEY_BYTES) {
    fail(`AES-256 密钥必须是 ${OFFSITE_KEY_BYTES} 字节 Buffer`, 'KEY_INVALID')
  }
  return key
}

/** 从 WMS_OFFSITE_KEY_FILE 读取并解析 32 字节密钥；错误信息绝不包含密钥内容。 */
export function loadOffsiteKey (keyFile) {
  const p = String(keyFile || '').trim()
  if (!p) fail('未配置 WMS_OFFSITE_KEY_FILE（异地加密密钥文件路径）', 'KEY_MISSING')
  const abs = path.resolve(p)
  let st
  try { st = fs.statSync(abs) } catch (e) { fail(`无法读取密钥文件：${abs}（${e.code || errorMessage(e)}）`, 'KEY_MISSING', e) }
  if (!st.isFile()) fail(`密钥路径不是普通文件：${abs}`, 'KEY_INVALID')
  if (st.size === 0 || st.size > 4096) fail(`密钥文件大小异常（${st.size} 字节）：只接受 32 字节 raw、64 位 hex 或 32 字节 base64`, 'KEY_INVALID')
  let raw
  try { raw = fs.readFileSync(abs) } catch (e) { fail(`读取密钥文件失败：${abs}（${e.code || errorMessage(e)}）`, 'KEY_MISSING', e) }
  return parseOffsiteKey(raw)
}

/**
 * 生成 32 字节随机 raw 密钥文件。使用 open('wx', 0600) 原子拒绝覆盖；
 * POSIX 上再 fchmod(0600)；Windows 无 POSIX mode 位，依赖父目录 NTFS ACL。
 */
export async function generateOffsiteKeyFile (keyFile) {
  const rawPath = String(keyFile || '').trim()
  if (!rawPath) fail('缺少密钥输出路径', 'KEYGEN_FAILED')
  const abs = path.resolve(rawPath)
  fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 })
  let fh
  try {
    fh = await fsp.open(abs, 'wx', 0o600)
  } catch (e) {
    if (e && e.code === 'EEXIST') fail(`密钥文件已存在，拒绝覆盖：${abs}`, 'KEY_EXISTS', e)
    fail(`无法创建密钥文件：${abs}（${e.code || errorMessage(e)}）`, 'KEYGEN_FAILED', e)
  }
  let ok = false
  try {
    await fh.writeFile(crypto.randomBytes(OFFSITE_KEY_BYTES))
    await fh.sync()
    if (process.platform !== 'win32') await fh.chmod(0o600)
    ok = true
    return { keyFile: abs, bytes: OFFSITE_KEY_BYTES, format: 'raw', mode: (await fh.stat()).mode & 0o777 }
  } finally {
    await fh.close().catch(() => {})
    if (!ok) await fsp.unlink(abs).catch(() => {})
  }
}

// ============================================================
// 密文头部 / AAD / manifest
// ============================================================

/** 原文件名（basename）白名单：ASCII、无路径分隔符/控制字符，避免日志注入与 AAD 歧义。 */
export function assertOffsiteName (name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(name)) {
    fail('originalName 必须是不含路径分隔符/控制字符的 ASCII 文件名（1–200 字符）', 'NAME_INVALID')
  }
  return name
}

export function isSafeBackupName (name) {
  return typeof name === 'string' && name.length <= 160 && /^[A-Za-z0-9][A-Za-z0-9_.-]*\.dump$/.test(name)
}

/** 构造 32 字节固定头部。size 必须为正的安全整数。 */
export function buildCipherHeader (size, nonce) {
  if (!Number.isSafeInteger(size) || size <= 0) fail(`明文大小必须是正整数：${size}`, 'CIPHER_INVALID')
  if (!Buffer.isBuffer(nonce) || nonce.length !== OFFSITE_NONCE_LEN) fail(`nonce 必须是 ${OFFSITE_NONCE_LEN} 字节`, 'CIPHER_INVALID')
  const header = Buffer.alloc(OFFSITE_HEADER_LEN)
  OFFSITE_MAGIC.copy(header, 0)
  header[8] = OFFSITE_VERSION
  header[9] = OFFSITE_ALG_ID
  header[10] = OFFSITE_NONCE_LEN
  header[11] = 0
  nonce.copy(header, 12)
  header.writeBigUInt64BE(BigInt(size), 24)
  return header
}

/** 解析并严格校验 32 字节头部（magic/version/alg/nonceLen/reserved/大小）。 */
export function parseCipherHeader (buf) {
  if (!Buffer.isBuffer(buf) || buf.length < OFFSITE_HEADER_LEN) fail('密文头部被截断（不足 32 字节）', 'CIPHER_TRUNCATED')
  const header = Buffer.from(buf.subarray(0, OFFSITE_HEADER_LEN))
  if (!header.subarray(0, 8).equals(OFFSITE_MAGIC)) fail('不是 WMS 异地加密密文：magic 不匹配', 'CIPHER_MAGIC_INVALID')
  if (header[8] !== OFFSITE_VERSION) fail(`不支持的密文版本：${header[8]}（本程序支持 v${OFFSITE_VERSION}）`, 'CIPHER_VERSION_UNSUPPORTED')
  if (header[9] !== OFFSITE_ALG_ID) fail(`不支持的加密算法编号：${header[9]}`, 'CIPHER_ALG_UNSUPPORTED')
  if (header[10] !== OFFSITE_NONCE_LEN) fail(`nonce 长度异常：${header[10]}`, 'CIPHER_HEADER_INVALID')
  if (header[11] !== 0) fail('密文头部保留字段非零', 'CIPHER_HEADER_INVALID')
  const big = header.readBigUInt64BE(24)
  if (big > BigInt(Number.MAX_SAFE_INTEGER) || big <= 0n) fail('密文头部的明文长度非法', 'CIPHER_HEADER_INVALID')
  return {
    header,
    version: OFFSITE_VERSION,
    algId: OFFSITE_ALG_ID,
    alg: OFFSITE_ALG,
    nonce: Buffer.from(header.subarray(12, 24)),
    size: Number(big)
  }
}

/** AAD = 32 字节头部 || UTF-8(originalName)。原文件名被 GCM 认证绑定，不能改。 */
export function cipherAad (header, originalName) {
  assertOffsiteName(originalName)
  if (!Buffer.isBuffer(header) || header.length !== OFFSITE_HEADER_LEN) fail('AAD 头部长度必须为 32 字节', 'CIPHER_INVALID')
  return Buffer.concat([header, Buffer.from(originalName, 'utf8')])
}

/** 校验并规范化 manifest；写盘只写 6 个必要字段，读取时忽略未知扩展字段。 */
export function normalizeManifest (obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('manifest 必须是 JSON 对象', 'MANIFEST_INVALID')
  const { originalName, size, sha256, cipherSha256, encryptedAt, alg } = obj
  try { assertOffsiteName(originalName) } catch (e) { fail(`manifest.originalName 非法：${errorMessage(e)}`, 'MANIFEST_INVALID', e) }
  if (!Number.isSafeInteger(size) || size <= 0) fail('manifest.size 必须是正整数', 'MANIFEST_INVALID')
  if (!isHex64(sha256)) fail('manifest.sha256 必须是 64 位十六进制 SHA-256', 'MANIFEST_INVALID')
  if (!isHex64(cipherSha256)) fail('manifest.cipherSha256 必须是 64 位十六进制 SHA-256', 'MANIFEST_INVALID')
  if (typeof encryptedAt !== 'string') fail('manifest.encryptedAt 必须是 ISO 时间字符串', 'MANIFEST_INVALID')
  const ms = Date.parse(encryptedAt)
  if (!Number.isFinite(ms)) fail('manifest.encryptedAt 不是合法时间', 'MANIFEST_INVALID')
  if (alg !== OFFSITE_ALG) fail(`不支持的 manifest.alg：${String(alg)}（需要 ${OFFSITE_ALG}）`, 'MANIFEST_INVALID')
  return {
    originalName,
    size,
    sha256: sha256.toLowerCase(),
    cipherSha256: cipherSha256.toLowerCase(),
    encryptedAt: new Date(ms).toISOString(),
    alg: OFFSITE_ALG
  }
}

export function serializeManifest (manifest) {
  return JSON.stringify(normalizeManifest(manifest), null, 2) + '\n'
}

export async function readManifestFile (manifestPath) {
  let text
  try { text = await fsp.readFile(manifestPath, 'utf8') } catch (e) { fail(`读取 manifest 失败：${manifestPath}（${e.code || errorMessage(e)}）`, 'MANIFEST_MISSING', e) }
  let obj
  try { obj = JSON.parse(text) } catch (e) { fail(`manifest 不是合法 JSON：${manifestPath}`, 'MANIFEST_INVALID', e) }
  return normalizeManifest(obj)
}

// ============================================================
// 流式加解密
// ============================================================

class EncryptTransform extends Transform {
  constructor ({ key, originalName, size, nonce }) {
    super()
    this.key = key
    this.originalName = originalName
    this.size = size
    this.nonce = nonce
    this.header = buildCipherHeader(size, nonce)
    this.cipher = crypto.createCipheriv(OFFSITE_ALG, key, nonce, { authTagLength: OFFSITE_TAG_LEN })
    this.cipher.setAAD(cipherAad(this.header, originalName), { plaintextLength: size })
    this.plainHash = crypto.createHash('sha256')
    this.cipherHash = crypto.createHash('sha256')
    this.cipherHash.update(this.header)
    this.plainBytes = 0
    this.cipherBytes = 0
    this.headerPushed = false
    this.finalized = false
  }

  _pushHeader () {
    if (this.headerPushed) return
    this.headerPushed = true
    this.push(this.header)
  }

  _transform (chunk, _enc, cb) {
    try {
      this._pushHeader()
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      this.plainBytes += buf.length
      if (this.plainBytes > this.size) fail(`输入明文超过声明大小 ${this.size} 字节`, 'PLAINTEXT_SIZE_MISMATCH')
      this.plainHash.update(buf)
      const out = this.cipher.update(buf)
      if (out.length) {
        this.cipherHash.update(out)
        this.cipherBytes += out.length
        this.push(out)
      }
      cb()
    } catch (e) { cb(wrapError(e, '加密失败', 'ENCRYPT_FAILED')) }
  }

  _flush (cb) {
    try {
      this._pushHeader()
      if (this.plainBytes !== this.size) fail(`输入明文实际 ${this.plainBytes} 字节，与声明大小 ${this.size} 不一致`, 'PLAINTEXT_SIZE_MISMATCH')
      const tail = this.cipher.final()
      if (tail.length) {
        this.cipherHash.update(tail)
        this.cipherBytes += tail.length
        this.push(tail)
      }
      const tag = this.cipher.getAuthTag()
      if (tag.length !== OFFSITE_TAG_LEN) fail('GCM 认证标签长度异常', 'ENCRYPT_FAILED')
      this.cipherHash.update(tag)
      this.push(tag)
      this.finalized = true
      cb()
    } catch (e) { cb(wrapError(e, '加密收尾失败', 'ENCRYPT_FAILED')) }
  }

  result () {
    if (!this.finalized) fail('加密流未正常完成', 'ENCRYPT_FAILED')
    return {
      alg: OFFSITE_ALG,
      version: OFFSITE_VERSION,
      nonce: Buffer.from(this.nonce),
      header: Buffer.from(this.header),
      size: this.size,
      plaintextSize: this.plainBytes,
      ciphertextBytes: this.cipherBytes + OFFSITE_TAG_LEN,
      ciphertextSize: OFFSITE_HEADER_LEN + this.cipherBytes + OFFSITE_TAG_LEN,
      plaintextSha256: this.plainHash.digest('hex'),
      cipherSha256: this.cipherHash.digest('hex'),
      tagLength: OFFSITE_TAG_LEN
    }
  }
}

class DecryptTransform extends Transform {
  constructor ({ key, originalName }) {
    super()
    this.key = key
    this.originalName = originalName
    this.headBuf = Buffer.alloc(0)
    this.tail = Buffer.alloc(0)
    this.decipher = null
    this.info = null
    this.rawBodyBytes = 0
    this.plainBytes = 0
    this.cipherHash = crypto.createHash('sha256')
    this.plainHash = crypto.createHash('sha256')
    this.finalized = false
  }

  _feed (data) {
    if (!data.length) return
    this.rawBodyBytes += data.length
    this.cipherHash.update(data)
    const combined = this.tail.length ? Buffer.concat([this.tail, data]) : data
    if (combined.length <= OFFSITE_TAG_LEN) {
      this.tail = Buffer.from(combined)
      return
    }
    const feedBuf = combined.subarray(0, combined.length - OFFSITE_TAG_LEN)
    this.tail = Buffer.from(combined.subarray(combined.length - OFFSITE_TAG_LEN))
    const out = this.decipher.update(feedBuf)
    if (out.length) {
      this.plainBytes += out.length
      this.plainHash.update(out)
      this.push(out)
    }
  }

  _transform (chunk, _enc, cb) {
    try {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (!this.decipher) {
        this.headBuf = this.headBuf.length ? Buffer.concat([this.headBuf, buf]) : buf
        if (this.headBuf.length < OFFSITE_HEADER_LEN) return cb()
        this.info = parseCipherHeader(this.headBuf.subarray(0, OFFSITE_HEADER_LEN))
        this.cipherHash.update(this.info.header)
        try {
          this.decipher = crypto.createDecipheriv(OFFSITE_ALG, this.key, this.info.nonce, { authTagLength: OFFSITE_TAG_LEN })
          this.decipher.setAAD(cipherAad(this.info.header, this.originalName), { plaintextLength: this.info.size })
        } catch (e) { return cb(new OffsiteError(`初始化解密器失败：${errorMessage(e)}`, 'DECRYPT_INIT_FAILED', { cause: e })) }
        const rest = this.headBuf.length > OFFSITE_HEADER_LEN ? this.headBuf.subarray(OFFSITE_HEADER_LEN) : null
        this.headBuf = Buffer.alloc(0)
        if (rest && rest.length) this._feed(rest)
        return cb()
      }
      this._feed(buf)
      cb()
    } catch (e) { cb(wrapError(e, '解密失败', 'DECRYPT_FAILED')) }
  }

  _flush (cb) {
    try {
      if (!this.info || !this.decipher) fail('密文被截断：不足一个完整头部', 'CIPHER_TRUNCATED')
      if (this.rawBodyBytes < OFFSITE_TAG_LEN) fail('密文被截断：缺少 16 字节 GCM 认证标签', 'CIPHER_TRUNCATED')
      if (this.rawBodyBytes !== this.info.size + OFFSITE_TAG_LEN) {
        fail(`密文长度异常：头部声明明文 ${this.info.size} 字节，实际密文体 ${this.rawBodyBytes - OFFSITE_TAG_LEN} 字节`, 'CIPHER_SIZE_MISMATCH')
      }
      this.decipher.setAuthTag(this.tail)
      let last
      try {
        last = this.decipher.final()
      } catch (e) {
        fail('GCM 认证失败：密钥错误，或密文/认证标签/头部/原文件名被篡改', 'TAG_INVALID', e)
      }
      if (last && last.length) {
        this.plainBytes += last.length
        this.plainHash.update(last)
        this.push(last)
      }
      if (this.plainBytes !== this.info.size) {
        fail(`解密后明文长度 ${this.plainBytes} 与头部声明 ${this.info.size} 不一致`, 'PLAINTEXT_SIZE_MISMATCH')
      }
      this.finalized = true
      cb()
    } catch (e) { cb(wrapError(e, '解密认证失败', 'DECRYPT_FAILED')) }
  }
}

function normalizeExpected (expected) {
  const exp = expected || {}
  const out = {}
  if (exp.size != null) {
    if (!Number.isSafeInteger(exp.size) || exp.size <= 0) fail('expected.size 非法', 'EXPECTED_INVALID')
    out.size = exp.size
  }
  if (exp.sha256 != null) {
    if (!isHex64(exp.sha256)) fail('expected.sha256 非法', 'EXPECTED_INVALID')
    out.sha256 = exp.sha256.toLowerCase()
  }
  if (exp.cipherSha256 != null) {
    if (!isHex64(exp.cipherSha256)) fail('expected.cipherSha256 非法', 'EXPECTED_INVALID')
    out.cipherSha256 = exp.cipherSha256.toLowerCase()
  }
  return out
}

/**
 * 流式加密：input 读明文，output 写「头部+密文+标签」。
 * 调用方提供明文大小（文件场景来自 stat），流中实际字节数不一致立即失败。
 * 返回统计信息（含 manifest 所需的明文/整文件 SHA-256）。
 */
export async function encryptStream ({ input, output, key, originalName, size, nonce = crypto.randomBytes(OFFSITE_NONCE_LEN) }) {
  assertKey(key)
  assertOffsiteName(originalName)
  if (!Number.isSafeInteger(size) || size <= 0) fail('明文大小必须是正整数', 'CIPHER_INVALID')
  if (!Buffer.isBuffer(nonce) || nonce.length !== OFFSITE_NONCE_LEN) fail('nonce 必须是 12 字节 Buffer', 'CIPHER_INVALID')
  const enc = new EncryptTransform({ key, originalName, size, nonce })
  await pipeline(input, enc, output)
  return enc.result()
}

/**
 * 流式解密（导出给恢复演练/自检使用）：input 读密文文件，output 写明文；
 * output 传 null 时仅认证+计算哈希，不落任何明文。
 * 依次校验：头部/magic/version → GCM 标签（认证头部+originalName）→ 密文整文件 SHA-256
 * → 明文长度/SHA-256。任何不匹配都抛错；若传入 output 流，调用方负责失败时删除已写明文。
 */
export async function decryptStream ({ input, output, key, originalName, expected = {} }) {
  assertKey(key)
  assertOffsiteName(originalName)
  const exp = normalizeExpected(expected)
  const dec = new DecryptTransform({ key, originalName })
  const sink = output == null
    ? new Writable({ write (_chunk, _enc, cb) { cb() } })
    : output
  await pipeline(input, dec, sink)
  if (!dec.finalized) fail('解密流未正常完成', 'DECRYPT_FAILED')
  const stats = {
    alg: OFFSITE_ALG,
    version: dec.info.version,
    nonce: Buffer.from(dec.info.nonce),
    headerSize: dec.info.size,
    ciphertextBytes: dec.rawBodyBytes,
    ciphertextSize: OFFSITE_HEADER_LEN + dec.rawBodyBytes,
    plaintextSize: dec.plainBytes,
    plaintextSha256: dec.plainHash.digest('hex'),
    cipherSha256: dec.cipherHash.digest('hex')
  }
  if (exp.cipherSha256 != null && stats.cipherSha256 !== exp.cipherSha256) {
    fail(`密文整文件 SHA-256 与 manifest 不一致（期望 ${exp.cipherSha256}，实际 ${stats.cipherSha256}）`, 'CIPHER_SHA_MISMATCH')
  }
  if (exp.size != null && stats.plaintextSize !== exp.size) {
    fail(`解密后明文大小 ${stats.plaintextSize} 与期望 ${exp.size} 不一致`, 'PLAINTEXT_SIZE_MISMATCH')
  }
  if (exp.sha256 != null && stats.plaintextSha256 !== exp.sha256) {
    fail(`解密后明文 SHA-256 与原备份不一致（期望 ${exp.sha256}，实际 ${stats.plaintextSha256}）`, 'PLAINTEXT_SHA_MISMATCH')
  }
  return stats
}

/**
 * 文件级流式加密：outputPath 以 wx/0600 新建，写完后 fsync。
 * 任何失败都会删除本次新建的半成品（不会删除已有文件）。
 */
export async function encryptFile ({ inputPath, outputPath, key, originalName = path.basename(inputPath), now = new Date() }) {
  assertKey(key)
  assertOffsiteName(originalName)
  let st
  try { st = await fsp.stat(inputPath) } catch (e) { fail(`读取明文备份失败：${inputPath}（${e.code || errorMessage(e)}）`, 'PLAINTEXT_MISSING', e) }
  if (!st.isFile()) fail(`待加密备份不是普通文件：${inputPath}`, 'PLAINTEXT_MISSING')
  if (!Number.isSafeInteger(st.size) || st.size <= 0) fail('待加密备份为空或大小非法，拒绝加密', 'PLAINTEXT_EMPTY')
  const encryptedAt = new Date(now)
  if (!Number.isFinite(encryptedAt.getTime())) fail('加密时间无效', 'CONFIG')
  let fh = null
  let created = false
  let failure = null
  let stats
  try {
    // 先用 wx 原子占位（created 之后才允许失败清理删除），保留该句柄用于 fsync；
    // 写流用独立 r+ 句柄（autoClose:true，pipeline 才能在写完/出错时正常收敛）。
    fh = await fsp.open(outputPath, 'wx', 0o600)
    created = true
    const ws = fs.createWriteStream(outputPath, { flags: 'r+', mode: 0o600 })
    stats = await encryptStream({ input: fs.createReadStream(inputPath), output: ws, key, originalName, size: st.size })
    await fh.sync()
  } catch (e) { failure = e } finally { if (fh) await fh.close().catch(() => {}) }
  if (failure) {
    if (created) await fsp.unlink(outputPath).catch(() => {})
    throw wrapError(failure, '加密文件失败', 'ENCRYPT_FAILED')
  }
  const manifest = normalizeManifest({
    originalName,
    size: st.size,
    sha256: stats.plaintextSha256,
    cipherSha256: stats.cipherSha256,
    encryptedAt: encryptedAt.toISOString(),
    alg: OFFSITE_ALG
  })
  return { manifest, stats }
}

/**
 * 把密文本文件流式解密到 outputPath（wx/0600），并校验 GCM 标签、密文整文件 SHA、
 * 解密后大小/SHA 与 manifest 一致。失败时关闭句柄并删除本次新建的临时明文文件。
 */
export async function decryptArtifactToFile ({ cipherPath, manifest: manifestInput, key, outputPath, expectedOriginalName = null }) {
  assertKey(key)
  const manifest = normalizeManifest(manifestInput)
  if (expectedOriginalName != null && manifest.originalName !== expectedOriginalName) {
    fail(`manifest.originalName=${manifest.originalName} 与期望的 ${expectedOriginalName} 不一致`, 'MANIFEST_MISMATCH')
  }
  let cs
  try { cs = await fsp.lstat(cipherPath) } catch (e) { fail(`读取密文失败：${cipherPath}（${e.code || errorMessage(e)}）`, 'CIPHER_MISSING', e) }
  if (cs.isSymbolicLink() || !cs.isFile()) fail(`密文不是普通文件：${cipherPath}`, 'CIPHER_INVALID')
  const expectedCipherSize = manifest.size + OFFSITE_HEADER_LEN + OFFSITE_TAG_LEN
  if (cs.size !== expectedCipherSize) {
    fail(`密文文件大小 ${cs.size} 与 manifest 不一致（按 manifest.size 应为 ${expectedCipherSize}）`, 'CIPHER_SIZE_MISMATCH')
  }
  let fh = null
  let created = false
  let failure = null
  let stats
  try {
    fh = await fsp.open(outputPath, 'wx', 0o600)
    created = true
    const ws = fs.createWriteStream(outputPath, { flags: 'r+', mode: 0o600 })
    stats = await decryptStream({
      input: fs.createReadStream(cipherPath),
      output: ws,
      key,
      originalName: manifest.originalName,
      expected: { cipherSha256: manifest.cipherSha256, sha256: manifest.sha256, size: manifest.size }
    })
    await fh.sync()
  } catch (e) { failure = e } finally { if (fh) await fh.close().catch(() => {}) }
  if (failure) {
    if (created) await fsp.unlink(outputPath).catch(() => {})
    throw wrapError(failure, '解密备份失败', 'DECRYPT_FAILED')
  }
  return { ...stats, manifest, cipherPath, outputPath }
}

// ============================================================
// 文件/对象检查辅助
// ============================================================

export async function sha256File (file) {
  const h = crypto.createHash('sha256')
  try {
    for await (const chunk of fs.createReadStream(file)) h.update(chunk)
  } catch (e) { fail(`计算 SHA-256 失败：${file}（${e.code || errorMessage(e)}）`, 'HASH_FAILED', e) }
  return h.digest('hex')
}

export function readCipherHeaderFile (cipherPath) {
  let fd
  try {
    fd = fs.openSync(cipherPath, 'r')
    const buf = Buffer.alloc(OFFSITE_HEADER_LEN)
    const n = fs.readSync(fd, buf, 0, OFFSITE_HEADER_LEN, 0)
    if (n < OFFSITE_HEADER_LEN) fail('密文头部被截断（不足 32 字节）', 'CIPHER_TRUNCATED')
    return parseCipherHeader(buf)
  } catch (e) {
    if (e instanceof OffsiteError) throw e
    fail(`读取密文头部失败：${cipherPath}（${e.code || errorMessage(e)}）`, 'CIPHER_INVALID', e)
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
  }
}

export function artifactPathsForDir (objectDir) {
  const dir = path.resolve(objectDir)
  return {
    objectDir: dir,
    cipherPath: path.join(dir, OFFSITE_CIPHER_FILE),
    manifestPath: path.join(dir, OFFSITE_MANIFEST_FILE)
  }
}

export function objectDirForBackup (offsiteDir, backupName) {
  if (!isSafeBackupName(backupName)) fail('备份文件名不合法', 'BACKUP_NAME_INVALID')
  const objectsDir = path.join(path.resolve(offsiteDir), 'objects')
  const dir = path.join(objectsDir, backupName + OFFSITE_OBJECT_SUFFIX)
  if (path.dirname(dir) !== objectsDir) fail('备份对象路径越界', 'BACKUP_NAME_INVALID')
  return dir
}

/** 轻量结构检查（不读全文件、不验 GCM）：manifest、payload 大小与头部一致。 */
export async function inspectOffsiteArtifactFiles (objectDir) {
  const paths = artifactPathsForDir(objectDir)
  const manifest = await readManifestFile(paths.manifestPath)
  let st
  try { st = await fsp.lstat(paths.cipherPath) } catch (e) { fail(`密文文件缺失：${paths.cipherPath}`, 'CIPHER_MISSING', e) }
  if (st.isSymbolicLink() || !st.isFile()) fail('密文不是普通文件', 'CIPHER_INVALID')
  const expectedSize = manifest.size + OFFSITE_HEADER_LEN + OFFSITE_TAG_LEN
  if (st.size !== expectedSize) fail(`密文大小 ${st.size} 与 manifest 不一致（期望 ${expectedSize}）`, 'CIPHER_SIZE_MISMATCH')
  const header = readCipherHeaderFile(paths.cipherPath)
  if (header.size !== manifest.size) fail('密文头部声明的明文大小与 manifest.size 不一致', 'CIPHER_HEADER_MISMATCH')
  return { ...paths, manifest, cipherSize: st.size, header }
}

/**
 * 完整验证一个异地对象：manifest + 整文件密文 SHA + GCM 标签（AAD 绑定原文件名）
 * + 解密后明文 SHA/大小。output 丢弃，不落明文。
 */
export async function verifyOffsiteArtifact ({ objectDir, key, expected = {} }) {
  assertKey(key)
  const info = await inspectOffsiteArtifactFiles(objectDir)
  const { manifest } = info
  if (expected.originalName != null && manifest.originalName !== expected.originalName) fail('manifest.originalName 与本地备份名不一致', 'MANIFEST_MISMATCH')
  if (expected.size != null && manifest.size !== expected.size) fail('manifest.size 与本地备份大小不一致', 'MANIFEST_MISMATCH')
  if (expected.sha256 != null && manifest.sha256 !== String(expected.sha256).toLowerCase()) fail('manifest.sha256 与本地备份 SHA-256 不一致', 'MANIFEST_MISMATCH')
  if (expected.cipherSha256 != null && manifest.cipherSha256 !== String(expected.cipherSha256).toLowerCase()) fail('manifest.cipherSha256 与期望不一致', 'MANIFEST_MISMATCH')
  const stats = await decryptStream({
    input: fs.createReadStream(info.cipherPath),
    output: null,
    key,
    originalName: manifest.originalName,
    expected: { cipherSha256: manifest.cipherSha256, sha256: manifest.sha256, size: manifest.size }
  })
  return { ok: true, objectDir: info.objectDir, manifest, ciphertextSize: info.cipherSize, ciphertextSha256: stats.cipherSha256, plaintextSha256: stats.plaintextSha256, plaintextSize: stats.plaintextSize }
}

/** 列出异地 objects 下的托管对象（忽略隐藏 staging/garbage 与非 .offsite 项），按加密时间倒序。 */
export async function listOffsiteArtifacts (offsiteDir) {
  const objectsDir = path.join(path.resolve(offsiteDir), 'objects')
  let entries
  try { entries = await fsp.readdir(objectsDir, { withFileTypes: true }) } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return []
    fail(`读取异地目录失败：${objectsDir}（${e.code || errorMessage(e)}）`, 'OFFSITE_DIR_UNAVAILABLE', e)
  }
  const out = []
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || !ent.name.endsWith(OFFSITE_OBJECT_SUFFIX)) continue
    const objectDir = path.join(objectsDir, ent.name)
    if (path.dirname(objectDir) !== objectsDir) continue
    const backupName = ent.name.slice(0, -OFFSITE_OBJECT_SUFFIX.length)
    const paths = artifactPathsForDir(objectDir)
    let manifest = null
    let manifestError = null
    let mtimeMs = 0
    try {
      mtimeMs = (await fsp.lstat(objectDir)).mtimeMs
      manifest = await readManifestFile(paths.manifestPath)
    } catch (e) { manifestError = errorMessage(e) }
    out.push({
      ...paths,
      backupName,
      manifest,
      manifestError,
      mtimeMs,
      sortMs: manifest ? Date.parse(manifest.encryptedAt) : mtimeMs
    })
  }
  out.sort((a, b) => (b.sortMs - a.sortMs) || b.backupName.localeCompare(a.backupName))
  return out
}

/** --latest：取 objects 下按 encryptedAt 最新的一项（即使它损坏也会被选中，由后续校验报错）。 */
export async function findLatestOffsiteArtifact (offsiteDir) {
  if (!offsiteDir) fail('未配置 WMS_OFFSITE_DIR（异地存储目录）', 'OFFSITE_DIR_MISSING')
  const list = await listOffsiteArtifacts(offsiteDir)
  if (!list.length) fail(`异地目录里没有任何加密副本：${path.join(path.resolve(offsiteDir), 'objects')}`, 'NO_OFFSITE_ARTIFACT')
  return list[0]
}

// ============================================================
// 本地备份旁挂校验读取
// ============================================================

/**
 * 判断本地 .dump 是否“已校验且旁挂匹配”（与 server/backup.js 的 readSidecar 同口径）。
 * 只看元数据与旁挂；content SHA 由复制流程另行流式计算比对。
 */
export function inspectLocalBackup (backupDir, backupName) {
  const base = path.resolve(backupDir)
  const out = { valid: false, reason: '', verificationFailed: false, file: null, sidecarPath: null, sidecar: null, stat: null, sha256: null }
  if (!isSafeBackupName(backupName)) { out.reason = '备份文件名不合法（只接受 BACKUP_DIR 下的 *.dump 基名）'; return out }
  const file = path.join(base, backupName)
  if (path.dirname(file) !== base) { out.reason = '备份路径越界'; return out }
  out.file = file
  out.sidecarPath = `${file}.verify.json`
  let st
  try { st = fs.lstatSync(file) } catch (e) {
    out.reason = `备份文件不存在或不可访问（${e.code || errorMessage(e)}）`
    return out
  }
  if (st.isSymbolicLink() || !st.isFile()) { out.reason = '备份不是普通文件'; return out }
  out.stat = st
  if (st.size <= 0) { out.reason = '备份文件为空'; return out }
  let side
  try { side = JSON.parse(fs.readFileSync(out.sidecarPath, 'utf8')) } catch (e) {
    out.reason = e && e.code === 'ENOENT' ? '缺少 .verify.json 旁挂校验结论' : '旁挂校验结论 .verify.json 无法解析'
    return out
  }
  if (!side || typeof side !== 'object' || Array.isArray(side)) { out.reason = '旁挂校验结论不是 JSON 对象'; return out }
  out.sidecar = side
  if (side.ok === false) { out.verificationFailed = true; out.reason = '旁挂校验结论为验证失败（verify.ok=false）'; return out }
  if (side.ok !== true) { out.reason = '旁挂校验结论 verify.ok 不为 true'; return out }
  if (side.name !== backupName) { out.reason = '旁挂校验结论的 name 与备份文件名不一致'; return out }
  if (side.size !== st.size) { out.reason = '备份文件大小与旁挂校验结论不一致（文件可能已变化）'; return out }
  if (side.mtime_ms !== Math.round(st.mtimeMs)) { out.reason = '备份文件 mtime 与旁挂校验结论不一致（文件可能已变化）'; return out }
  if (!isHex64(side.sha256)) { out.reason = '旁挂校验结论缺少合法 sha256'; return out }
  out.sha256 = side.sha256.toLowerCase()
  out.valid = true
  return out
}

/** 取最新一份“旁挂已校验且匹配”的本地 .dump（按文件 mtime，其次文件名倒序）。 */
export function findLatestVerifiedLocalBackup (backupDir) {
  const base = path.resolve(backupDir)
  let names
  try { names = fs.readdirSync(base) } catch { return null }
  const valid = []
  for (const name of names) {
    if (!isSafeBackupName(name)) continue
    const info = inspectLocalBackup(base, name)
    if (info.valid) valid.push({ name, mtimeMs: info.stat.mtimeMs })
  }
  valid.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name))
  return valid.length ? valid[0].name : null
}

// ============================================================
// 小工具：fsync、原子写 JSON、环境变量解析
// ============================================================

async function fsyncDirBestEffort (dir) {
  let fh
  try { fh = await fsp.open(dir, 'r'); await fh.sync() } catch { /* Windows/部分网络盘不支持目录 fsync */ } finally { if (fh) await fh.close().catch(() => {}) }
}

async function writeTextDurable (filePath, text) {
  const fh = await fsp.open(filePath, 'wx', 0o600)
  try {
    await fh.writeFile(text, 'utf8')
    await fh.sync()
  } finally { await fh.close().catch(() => {}) }
}

/** 原子写 JSON 状态文件（同目录临时文件 + fsync + rename），权限 0600。 */
export async function writeJsonAtomic (filePath, value) {
  const dir = path.dirname(filePath)
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  try {
    await writeTextDurable(tmp, JSON.stringify(value, null, 2) + '\n')
    try {
      await fsp.rename(tmp, filePath)
    } catch (e) {
      // Windows 某些场景 rename 不能覆盖已有文件；仅对本地状态文件做一次 unlink 后重试。
      try { await fsp.unlink(filePath) } catch {}
      await fsp.rename(tmp, filePath)
    }
    await fsyncDirBestEffort(dir)
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {})
    throw wrapError(e, `写入状态文件失败：${filePath}`, 'STATE_WRITE_FAILED')
  }
}

export function offsiteStatePath (stateDir) {
  return path.join(path.resolve(stateDir), OFFSITE_STATE_FILE)
}

export async function writeOffsiteState (stateDir, state) {
  await writeJsonAtomic(offsiteStatePath(stateDir), state)
}

export function parseNonNegativeNumber (value, name, def, { allowZero = true } = {}) {
  if (value === undefined || value === null || String(value).trim() === '') return def
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) {
    fail(`环境变量 ${name} 必须为${allowZero ? '非负' : '正'}数值，当前为 ${JSON.stringify(String(value))}`, 'CONFIG_INVALID')
  }
  return n
}

/** 从 env 解析异地复制配置；不做任何磁盘写入。 */
export function offsiteOptionsFromEnv (env = process.env) {
  const backupDir = path.resolve(String(env.BACKUP_DIR || '').trim() || DEFAULT_BACKUP_DIR)
  const stateDir = path.resolve(String(env.WMS_INSTANCE_STATE_DIR || '').trim() || backupDir)
  const offsiteRaw = String(env.WMS_OFFSITE_DIR || '').trim()
  let uploadArgv = []
  const argvRaw = String(env.WMS_OFFSITE_UPLOAD_ARGV_JSON || '').trim()
  if (argvRaw) {
    try { uploadArgv = JSON.parse(argvRaw) } catch { fail('WMS_OFFSITE_UPLOAD_ARGV_JSON 必须是 JSON 字符串数组', 'CONFIG_INVALID') }
    if (!Array.isArray(uploadArgv) || !uploadArgv.length || uploadArgv.some(x => typeof x !== 'string' || !x.length)) {
      fail('WMS_OFFSITE_UPLOAD_ARGV_JSON 必须是非空字符串数组（第1项为可执行文件，其后为参数）', 'CONFIG_INVALID')
    }
  }
  return {
    backupDir,
    stateDir,
    offsiteDir: offsiteRaw ? path.resolve(offsiteRaw) : '',
    keyFile: String(env.WMS_OFFSITE_KEY_FILE || '').trim(),
    retentionDays: parseNonNegativeNumber(env.WMS_OFFSITE_RETENTION_DAYS, 'WMS_OFFSITE_RETENTION_DAYS', DEFAULT_OFFSITE_RETENTION_DAYS),
    uploadCmd: String(env.WMS_OFFSITE_UPLOAD_CMD || ''),
    uploadArgv,
    uploadTimeoutMs: parseNonNegativeNumber(env.WMS_OFFSITE_UPLOAD_TIMEOUT_MS, 'WMS_OFFSITE_UPLOAD_TIMEOUT_MS', DEFAULT_UPLOAD_TIMEOUT_MS, { allowZero: false })
  }
}

// ============================================================
// 可选上传钩子：优先 WMS_OFFSITE_UPLOAD_ARGV_JSON（直接 spawn、不经过 shell）；
// 兼容历史 WMS_OFFSITE_UPLOAD_CMD，但会明确标为 legacy shell 模式。
// ============================================================

function killUploadTree (child) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
    } catch { try { child.kill() } catch {} }
    return
  }
  try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
  const force = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 1500)
  force.unref?.()
}

function runUploadProcess ({ argv = [], cmd = '' }, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child
    try {
      const direct = Array.isArray(argv) && argv.length > 0
      child = direct
        ? spawn(argv[0], argv.slice(1), { shell: false, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' })
        : spawn(cmd, { shell: true, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' })
    } catch (e) {
      return reject(new OffsiteError(`无法启动上传命令：${errorMessage(e)}`, 'UPLOAD_FAILED', { cause: e }))
    }
    let out = ''
    let err = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      killUploadTree(child)
      reject(new OffsiteError(`上传命令超时（${Math.round(timeoutMs / 1000)} 秒）`, 'UPLOAD_FAILED'))
    }, timeoutMs)
    child.stdout.on('data', d => { out = (out + d.toString()).slice(-4000) })
    child.stderr.on('data', d => { err = (err + d.toString()).slice(-4000) })
    child.on('error', e => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new OffsiteError(`无法启动上传命令：${errorMessage(e)}`, 'UPLOAD_FAILED', { cause: e }))
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code: code == null ? -1 : code, signal: signal || null, stdoutTail: out.trim(), stderrTail: err.trim() })
    })
  })
}

async function runUploadHookIfNeeded ({ objectDir, backupName, manifest, uploadCmd, uploadArgv, timeoutMs, now }) {
  const markerPath = path.join(objectDir, OFFSITE_UPLOAD_MARKER_FILE)
  const direct = Array.isArray(uploadArgv) && uploadArgv.length > 0
  const hookId = direct ? JSON.stringify(uploadArgv) : uploadCmd
  const cmdHash = sha256Hex(hookId)
  try {
    const old = JSON.parse(await fsp.readFile(markerPath, 'utf8'))
    if (old && old.cipherSha256 === manifest.cipherSha256 && old.cmdHash === cmdHash) {
      return { skipped: true, uploaded: false, markerPath, at: old.uploadedAt || null }
    }
  } catch {}
  const { cipherPath, manifestPath } = artifactPathsForDir(objectDir)
  const env = { ...process.env }
  // 密钥路径不传给上传命令；钩子只需要拿到密文与 manifest。
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'WMS_OFFSITE_KEY_FILE') delete env[k]
  Object.assign(env, {
    WMS_OFFSITE_FILE: cipherPath,
    WMS_OFFSITE_MANIFEST: manifestPath,
    WMS_OFFSITE_OBJECT_DIR: path.resolve(objectDir),
    WMS_OFFSITE_BACKUP_NAME: backupName,
    WMS_OFFSITE_CIPHER_SHA256: manifest.cipherSha256,
    WMS_OFFSITE_CIPHER_SIZE: String(manifest.size + OFFSITE_HEADER_LEN + OFFSITE_TAG_LEN)
  })
  const r = await runUploadProcess(direct ? { argv: uploadArgv } : { cmd: uploadCmd }, env, timeoutMs)
  if (r.code !== 0) {
    const tail = (r.stderrTail || r.stdoutTail || '无输出').split(/\r?\n/).filter(Boolean).slice(-4).join(' | ').slice(0, 500)
    fail(`上传命令失败（退出码 ${r.code}${r.signal ? `，信号 ${r.signal}` : ''}）：${tail}`, 'UPLOAD_FAILED')
  }
  const marker = { uploadedAt: new Date(now).toISOString(), cipherSha256: manifest.cipherSha256, cmdHash }
  await writeJsonAtomic(markerPath, marker)
  return { skipped: false, uploaded: true, markerPath, at: marker.uploadedAt }
}

// ============================================================
// 异地过期清理
// ============================================================

/**
 * 清理异地目录里超过 retentionDays 的托管对象：只动 objects/*.offsite。
 * 硬规则：始终保留“最新有效”的一份（完整解验证），即使它已过期；也保留本次刚复制的对象。
 * 本地 BACKUP_DIR 永远不在此函数触碰范围内。
 */
export async function cleanupExpiredOffsite ({
  offsiteDir,
  key,
  retentionDays = DEFAULT_OFFSITE_RETENTION_DAYS,
  now = Date.now(),
  keepBackupName = null,
  trusted = null,
  staleTempMs = DEFAULT_STALE_TEMP_MS
}) {
  assertKey(key)
  if (!offsiteDir) fail('未配置 WMS_OFFSITE_DIR', 'OFFSITE_DIR_MISSING')
  if (!Number.isFinite(retentionDays) || retentionDays < 0) fail('retentionDays 必须为非负数值', 'CONFIG_INVALID')
  const nowMs = typeof now === 'function' ? now().getTime() : (now instanceof Date ? now.getTime() : Number(now))
  if (!Number.isFinite(nowMs)) fail('now 时间无效', 'CONFIG_INVALID')
  const offsiteAbs = path.resolve(offsiteDir)
  const objectsDir = path.join(offsiteAbs, 'objects')
  const out = { retentionDays, removed: [], kept: [], invalid: [], failed: [], removedTemp: [], failedTemp: [] }
  let entries
  try { entries = await fsp.readdir(objectsDir, { withFileTypes: true }) } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return out
    fail(`清理时读取异地 objects 目录失败：${objectsDir}（${e.code || errorMessage(e)}）`, 'OFFSITE_DIR_UNAVAILABLE', e)
  }
  // 崩溃遗留的隐藏临时目录：超过 staleTempMs 才删，避免误伤并发中的新件。
  for (const ent of entries) {
    if (!ent.name.startsWith('.staging-') && !ent.name.startsWith('.garbage-')) continue
    const p = path.join(objectsDir, ent.name)
    if (path.dirname(p) !== objectsDir) continue
    try {
      const st = await fsp.lstat(p)
      if (nowMs - st.mtimeMs > staleTempMs) {
        await fsp.rm(p, { recursive: true, force: true })
        out.removedTemp.push(ent.name)
      }
    } catch (e) { out.failedTemp.push({ name: ent.name, error: errorMessage(e) }) }
  }
  const artifacts = await listOffsiteArtifacts(offsiteAbs)
  for (const a of artifacts) if (!a.manifest) out.invalid.push({ name: a.backupName, error: a.manifestError || 'manifest 无法解析' })
  const sorted = artifacts.filter(a => a.manifest).sort((a, b) => (Date.parse(b.manifest.encryptedAt) - Date.parse(a.manifest.encryptedAt)) || b.backupName.localeCompare(a.backupName))
  let latestValid = null
  for (const a of sorted) {
    const dirName = path.basename(a.objectDir)
    if (trusted && trusted[dirName] && trusted[dirName].cipherSha256 === a.manifest.cipherSha256) {
      latestValid = a
      break
    }
    try {
      await verifyOffsiteArtifact({ objectDir: a.objectDir, key })
      latestValid = a
      break
    } catch { /* 不是有效副本，不能作为保留基线 */ }
  }
  const markKept = (name, reason) => {
    if (!out.kept.some(k => k.name === name)) out.kept.push({ name, reason })
  }
  const cutoff = nowMs - retentionDays * 24 * 60 * 60 * 1000
  if (latestValid) markKept(latestValid.backupName, '最新有效副本，始终保留')
  for (const a of sorted) {
    const dirName = path.basename(a.objectDir)
    if (keepBackupName && a.backupName === keepBackupName) { markKept(a.backupName, '本次复制的备份，始终保留'); continue }
    if (latestValid && dirName === path.basename(latestValid.objectDir)) { markKept(a.backupName, '最新有效副本，始终保留'); continue }
    const encMs = Date.parse(a.manifest.encryptedAt)
    if (!(encMs < cutoff)) { markKept(a.backupName, '未过期'); continue }
    try {
      await fsp.rm(a.objectDir, { recursive: true, force: true })
      out.removed.push(a.backupName)
    } catch (e) { out.failed.push({ name: a.backupName, error: errorMessage(e) }) }
  }
  return out
}

// ============================================================
// 原子发布
// ============================================================

async function publishStagedObject ({ stageDir, finalDir, objectsDir, backupName, key, expected }) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fsp.rename(stageDir, finalDir)
      await fsyncDirBestEffort(objectsDir)
      return { reused: false }
    } catch (e) {
      if (!e || !['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(e.code)) {
        throw new OffsiteError(`发布异地密文失败：${errorMessage(e)}`, 'OFFSITE_PUBLISH_FAILED', { cause: e })
      }
      // 目标已存在：若它是同一备份的有效副本（并发写入/上次已发布），直接复用。
      let existing = null
      try { existing = (await verifyOffsiteArtifact({ objectDir: finalDir, key, expected })).manifest } catch {}
      if (existing) return { reused: true, manifest: existing }
      // 目标是损坏/不匹配的旧对象：先把它移开，再把已验证的 staging rename 到位。
      const garbage = path.join(objectsDir, `.garbage-${backupName}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`)
      let moved = false
      try {
        await fsp.rename(finalDir, garbage)
        moved = true
      } catch (e2) {
        if (!e2 || e2.code !== 'ENOENT') await new Promise(resolve => setTimeout(resolve, 40))
      }
      if (moved) await fsp.rm(garbage, { recursive: true, force: true }).catch(() => {})
    }
  }
  throw new OffsiteError('发布异地密文失败：目标对象目录被并发占用或不可写', 'OFFSITE_PUBLISH_FAILED')
}

// ============================================================
// 复制入口：校验本地 → 幂等复用或流式加密 → fsync → 解验证 → 原子发布 →
// 可选上传钩子 → 清理异地过期对象 → 写 .last-offsite.json
// ============================================================

/**
 * 把一个本地已验证备份加密复制到 WMS_OFFSITE_DIR。
 * options: { backupDir, stateDir, offsiteDir, keyFile | key, retentionDays, uploadCmd, uploadArgv,
 *            uploadTimeoutMs, now?: Date|()=>Date, log?:fn }
 * 永远不删除/修改本地 .dump 与 .verify.json。成功/失败都写 .last-offsite.json 并返回结果（不抛业务错误）。
 */
export async function copyBackupToOffsite (backupName, options = {}) {
  const startedNs = process.hrtime.bigint()
  const elapsed = () => Math.round(Number(process.hrtime.bigint() - startedNs) / 1e6)
  const nowFn = typeof options.now === 'function' ? options.now : () => (options.now !== undefined ? new Date(options.now) : new Date())
  const clock = () => {
    const d = nowFn()
    const date = d instanceof Date ? d : new Date(d)
    if (!Number.isFinite(date.getTime())) throw new OffsiteError('当前时间无效', 'CONFIG_INVALID')
    return date
  }
  const backupDir = path.resolve(options.backupDir || DEFAULT_BACKUP_DIR)
  const stateDir = path.resolve(options.stateDir || backupDir)
  const state = {
    time: null,
    backupName: backupName == null ? '' : String(backupName),
    ok: false,
    cipherSha256: null,
    cipherSize: null,
    durationMs: 0,
    error: null
  }
  let manifest = null
  let reused = false
  let upload = null
  let cleanup = null
  let offsiteAbs = null
  let finalDir = null
  try {
    if (typeof backupName !== 'string' || !isSafeBackupName(backupName)) fail('备份文件名不合法：只接受 BACKUP_DIR 下的 *.dump 基名', 'BACKUP_NAME_INVALID')
    const key = options.key ? assertKey(options.key) : loadOffsiteKey(options.keyFile)
    if (!options.offsiteDir || !String(options.offsiteDir).trim()) fail('未配置 WMS_OFFSITE_DIR（异地存储目录）', 'OFFSITE_DIR_MISSING')
    offsiteAbs = path.resolve(String(options.offsiteDir))
    let rootStat
    try { rootStat = await fsp.stat(offsiteAbs) } catch (e) { fail(`异地目录不存在或不可访问：${offsiteAbs}（请确认真实挂载的异地盘/NAS 已就绪）`, 'OFFSITE_DIR_UNAVAILABLE', e) }
    if (!rootStat.isDirectory()) fail(`WMS_OFFSITE_DIR 不是目录：${offsiteAbs}`, 'OFFSITE_DIR_UNAVAILABLE')
    const retentionDays = options.retentionDays === undefined
      ? DEFAULT_OFFSITE_RETENTION_DAYS
      : options.retentionDays
    if (!Number.isFinite(retentionDays) || retentionDays < 0) fail('retentionDays 必须为非负数值', 'CONFIG_INVALID')
    const uploadTimeoutMs = options.uploadTimeoutMs === undefined ? DEFAULT_UPLOAD_TIMEOUT_MS : Number(options.uploadTimeoutMs)
    if (!Number.isFinite(uploadTimeoutMs) || uploadTimeoutMs <= 0) fail('uploadTimeoutMs 必须为正数', 'CONFIG_INVALID')

    // 1) 本地 sidecar 必须 verify.ok 且与文件 size/mtime 匹配；随后流式比对内容 SHA。
    const local = inspectLocalBackup(backupDir, backupName)
    if (!local.valid) fail(`本地备份未通过可用性检查，拒绝复制：${local.reason}`, 'LOCAL_UNVERIFIED')
    const localSha = await sha256File(local.file)
    if (localSha !== local.sha256) {
      fail(`本地备份文件 SHA-256 与旁挂校验结论不一致（文件可能已损坏/被替换），拒绝复制：${backupName}`, 'LOCAL_SHA_MISMATCH')
    }
    const expected = { originalName: backupName, size: local.stat.size, sha256: localSha }

    // 2) objects 目录（不创建异地根目录本身）。
    const objectsDir = path.join(offsiteAbs, 'objects')
    await fsp.mkdir(objectsDir, { recursive: true, mode: 0o700 })
    const objStat = await fsp.lstat(objectsDir)
    if (objStat.isSymbolicLink() || !objStat.isDirectory()) fail(`异地 objects 路径不是普通目录：${objectsDir}`, 'OFFSITE_DIR_UNAVAILABLE')
    finalDir = objectDirForBackup(offsiteAbs, backupName)

    // 3) 幂等：同备份已有“有效且内容一致”的异地对象则复用，不重新加密、不改变 encryptedAt。
    if (fs.existsSync(finalDir)) {
      try {
        manifest = (await verifyOffsiteArtifact({ objectDir: finalDir, key, expected })).manifest
        reused = true
      } catch (e) {
        manifest = null
        options.log?.(`[backup-offsite] 现有异地对象无效，将用本地已验证备份原子替换：${errorMessage(e)}`)
      }
    }

    // 4) 新建：写隐藏 staging → fsync → 独立解验证 → 整目录 rename 原子发布。
    if (!manifest) {
      const stageDir = path.join(objectsDir, `.staging-${backupName}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`)
      await fsp.mkdir(stageDir, { mode: 0o700 })
      let stageAlive = true
      try {
        const enc = await encryptFile({ inputPath: local.file, outputPath: path.join(stageDir, OFFSITE_CIPHER_FILE), key, originalName: backupName, now: clock() })
        await writeTextDurable(path.join(stageDir, OFFSITE_MANIFEST_FILE), serializeManifest(enc.manifest))
        await fsyncDirBestEffort(stageDir)
        // 发布前独立读回解密验证（GCM+SHA），并强制 manifest 与本地源一致。
        const verified = await verifyOffsiteArtifact({ objectDir: stageDir, key, expected: { ...expected, cipherSha256: enc.manifest.cipherSha256 } })
        if (verified.manifest.cipherSha256 !== enc.manifest.cipherSha256 || verified.plaintextSha256 !== localSha) {
          fail('加密后回读验证结果与本地备份不一致', 'OFFSITE_VERIFY_FAILED')
        }
        const pub = await publishStagedObject({ stageDir, finalDir, objectsDir, backupName, key, expected })
        if (pub.reused) {
          manifest = pub.manifest
          reused = true
        } else {
          manifest = enc.manifest
          reused = false
          stageAlive = false
          await fsyncDirBestEffort(objectsDir)
        }
      } finally {
        if (stageAlive) await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {})
      }
    }

    // 5) 可选上传钩子：在对象已验证并原子发布之后才调用；成功后写 .upload.json，重复执行不再重传。
    const uploadCmd = options.uploadCmd == null ? '' : String(options.uploadCmd)
    const uploadArgv = Array.isArray(options.uploadArgv) ? options.uploadArgv : []
    if (uploadArgv.length || uploadCmd.trim()) {
      upload = await runUploadHookIfNeeded({ objectDir: finalDir, backupName, manifest, uploadCmd, uploadArgv, timeoutMs: uploadTimeoutMs, now: clock() })
    }

    // 6) 清理异地过期对象；失败只记录，绝不删除本地备份。
    cleanup = await cleanupExpiredOffsite({
      offsiteDir: offsiteAbs,
      key,
      retentionDays,
      now: clock().getTime(),
      keepBackupName: backupName,
      trusted: { [path.basename(finalDir)]: manifest }
    })
    if (cleanup.failed.length) {
      fail(`异地过期密文清理失败（${cleanup.failed.length} 项）：${cleanup.failed[0].name}：${cleanup.failed[0].error}`, 'OFFSITE_CLEANUP_FAILED')
    }
    state.ok = true
    state.cipherSha256 = manifest.cipherSha256
    state.cipherSize = manifest.size + OFFSITE_HEADER_LEN + OFFSITE_TAG_LEN
  } catch (e) {
    state.ok = false
    state.error = errorMessage(e)
    if (manifest) {
      state.cipherSha256 = manifest.cipherSha256
      state.cipherSize = manifest.size + OFFSITE_HEADER_LEN + OFFSITE_TAG_LEN
    }
  }
  state.durationMs = elapsed()
  try { state.time = clock().toISOString() } catch { state.time = new Date().toISOString() }
  await writeOffsiteState(stateDir, state)
  return {
    ...state,
    objectDir: finalDir,
    manifest,
    reused,
    uploaded: upload ? upload.uploaded === true : false,
    uploadSkipped: upload ? upload.skipped === true : false,
    cleanup
  }
}

/** 供测试/CLI 使用：临时根目录只落在 os.tmpdir。 */
export function makeTempDir (prefix = 'wms-offsite-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}
