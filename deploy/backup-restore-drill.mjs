#!/usr/bin/env node
// ============================================================
// 异地加密备份的「解密 + 一次性 PostgreSQL 恢复演练」CLI（纯 Node + PG 客户端，无 npm 依赖）
//
// 用法：
//   node deploy/backup-restore-drill.mjs --latest
//   node deploy/backup-restore-drill.mjs WMS_OFFSITE_DIR/objects/<name>.offsite/payload.wmsenc
//   node deploy/backup-restore-drill.mjs --cipher <payload.wmsenc 或对象目录> [--json]
//   node deploy/backup-restore-drill.mjs --backup wms-...dump
//   node deploy/backup-restore-drill.mjs --latest --verify-only   # 不算完整恢复演练
//
// 环境变量：
//   WMS_OFFSITE_KEY_FILE       必填，异地加密密钥（32 字节 raw 或 hex/base64 文本）
//   WMS_OFFSITE_DIR            使用 --latest / --backup 时必填
//   WMS_DRILL_ADMIN_URL        完整演练必填，具备 CREATEDB 权限的管理连接；程序只从这里取连接，
//                              绝不读取/使用 DATABASE_URL 作为连接串，且若它指向 DATABASE_URL
//                              同一 host:port/database 会直接拒绝
//   BACKUP_DIR                 可选：尝试读取同名本地 .verify.json 做表数/总行数交叉核对
//   WMS_INSTANCE_STATE_DIR     状态目录（默认 BACKUP_DIR）；完整演练写 .last-restore-drill.json
//   WMS_PG_BIN                 PostgreSQL 客户端 bin 目录（含 pg_restore/psql）；不设则从 PATH 与常见安装目录探测
//   WMS_DRILL_TIMEOUT_MS       pg_restore/校验查询超时，默认 1800000（30 分钟）
//   WMS_DRILL_TOC_TIMEOUT_MS   pg_restore -l 超时，默认 120000
//
// 完整流程：选取密文 → 读取 manifest → 流式解密到 os.tmpdir 下 0700 私有随机目录
//   → 校验 GCM 标签/密文整文件 SHA/明文 SHA/大小 → pg_restore -l 解析 TOC
//   → 在 WMS_DRILL_ADMIN_URL 所连实例上 CREATE DATABASE "drill_<随机>" TEMPLATE template0
//   → pg_restore --no-owner --single-transaction --exit-on-error 导入 → 查询 public 基表数、
//      每表 count(*) 合计与逐表行数，并核对 TOC 期望表全部存在（本地 sidecar SHA 匹配时再做精确对账）
//   → finally: DROP DATABASE "drill_..." WITH (FORCE)，删除临时明文目录。
//
// --verify-only：只做解密+GCM+密文/明文 SHA+pg_restore -l TOC 结构验证，不连接任何数据库；
//   结果 fullRestore=false / mode=verify-only，且不写 .last-restore-drill.json，不能被健康检查当作完整演练。
//
// 退出码：0 成功；1 失败；2 参数错误。
// 限制：要求 PostgreSQL >= 13（DROP DATABASE ... WITH (FORCE)）；进程被强杀（SIGKILL/断电）时
//   finally 无法执行，os.tmpdir 私有目录与随机的 drill_* 库需人工清理；普通失败路径均自动清理。
// ============================================================
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BACKUP_DIR,
  OFFSITE_CIPHER_FILE,
  OFFSITE_MANIFEST_FILE,
  RESTORE_DRILL_STATE_FILE,
  OffsiteError,
  errorMessage,
  isSafeBackupName,
  readManifestFile,
  loadOffsiteKey,
  decryptArtifactToFile,
  findLatestOffsiteArtifact,
  objectDirForBackup,
  writeJsonAtomic
} from '../server/backup-offsite.js'

const execFileAsync = promisify(execFile)

const USAGE = `用法：node deploy/backup-restore-drill.mjs [--latest | --backup <name.dump> | --cipher <密文路径|对象目录> | <密文路径|对象目录>]
                                      [--verify-only] [--json]

--latest          选 WMS_OFFSITE_DIR/objects 下 encryptedAt 最新的一项
--verify-only     仅解密+GCM/SHA+pg_restore -l TOC 结构验证；不连库、不算完整恢复演练、不写演练状态
--json            输出完整 JSON 结果
完整演练需要 WMS_DRILL_ADMIN_URL（CREATEDB）与 WMS_OFFSITE_KEY_FILE；绝不使用 DATABASE_URL 连接。
退出码：0 成功；1 失败；2 参数错误。`

export function parseTocText (text) {
  const tables = new Set()
  const data = new Set()
  let entries = 0
  for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    entries++
    const m = /^\d+;\s+\d+\s+\d+\s+(TABLE DATA|TABLE)\s+(\S+)\s+(\S+)/.exec(line)
    if (!m) continue
    const key = `${m[2]}.${m[3]}`
    if (m[1] === 'TABLE') tables.add(key)
    else data.add(key)
  }
  return { tables, data, entries }
}

export function parseDrillArgs (argv) {
  const out = { help: false, verifyOnly: false, latest: false, backupName: '', cipher: '', json: false }
  let positional = ''
  let targetCount = 0
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    if (a === '--verify-only') { out.verifyOnly = true; continue }
    if (a === '--json') { out.json = true; continue }
    if (a === '--latest') { out.latest = true; targetCount++; continue }
    if (a === '--cipher' || a === '--backup') {
      const v = argv[++i]
      if (!v || v.startsWith('-')) throw new Error(`${a} 缺少参数`)
      if (a === '--cipher') { if (out.cipher) throw new Error('只能指定一个密文'); out.cipher = v } else { if (out.backupName) throw new Error('只能指定一个备份'); out.backupName = v }
      targetCount++
      continue
    }
    if (a.startsWith('-')) throw new Error(`未知参数：${a}`)
    if (positional) throw new Error('只能指定一个密文路径')
    positional = a
    targetCount++
  }
  if (!out.cipher && positional) out.cipher = positional
  if (targetCount > 1 || (out.latest && (out.backupName || out.cipher))) throw new Error('--latest、--backup、--cipher/位置路径只能三选一')
  return out
}

function isExecutableFile (p) {
  try {
    const st = fs.statSync(p)
    if (!st.isFile()) return false
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK)
    return true
  } catch { return false }
}

function versionScore (name) {
  const m = /(\d+)(?:\.(\d+))?/.exec(name)
  return m ? Number(m[1]) * 1000 + Number(m[2] || 0) : 0
}

/** 解析 pg_restore/psql 可执行文件：WMS_PG_BIN 优先，其次 PATH，再探测常见安装目录（取最高版本）。 */
export function resolvePgTool (name, env = process.env) {
  if (name !== 'pg_restore' && name !== 'psql') throw new Error('resolvePgTool 只支持 pg_restore/psql')
  const exe = process.platform === 'win32' ? `${name}.exe` : name
  const explicit = String(env.WMS_PG_BIN || '').trim().replace(/^"|"$/g, '')
  if (explicit) {
    const candidate = path.join(path.resolve(explicit), exe)
    if (isExecutableFile(candidate)) return candidate
    throw new OffsiteError(`WMS_PG_BIN=${explicit} 下找不到可执行的 ${exe}`, 'PG_TOOL_MISSING')
  }
  const pathVar = String(env.PATH || env.Path || '')
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir.replace(/^"|"$/g, ''), exe)
    if (isExecutableFile(candidate)) return candidate
  }
  const candidates = []
  if (process.platform === 'win32') {
    const bases = [...new Set([env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean))]
    for (const base of bases) {
      let entries = []
      try { entries = fs.readdirSync(base, { withFileTypes: true }) } catch { continue }
      const pgDirs = entries.filter(e => e.isDirectory() && /^PostgreSQL\b/i.test(e.name)).map(e => e.name).sort((a, b) => versionScore(b) - versionScore(a))
      for (const d of pgDirs) {
        const root = path.join(base, d)
        // EDB 安装布局：PostgreSQL\<version>\bin；也兼容直接 PostgreSQL\bin。
        candidates.push(path.join(root, 'bin', exe))
        let subs = []
        try { subs = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort((a, b) => versionScore(b) - versionScore(a)) } catch {}
        for (const sub of subs) candidates.push(path.join(root, sub, 'bin', exe))
      }
    }
  } else {
    for (const base of ['/usr/lib/postgresql', '/usr/pgsql', '/opt/homebrew/opt']) {
      let entries = []
      try { entries = fs.readdirSync(base, { withFileTypes: true }) } catch { continue }
      const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort((a, b) => versionScore(b) - versionScore(a))
      for (const d of dirs) {
        if (base === '/usr/lib/postgresql' || /^postgresql/i.test(d)) candidates.push(path.join(base, d, 'bin', exe))
      }
    }
    candidates.push('/usr/local/pgsql/bin/' + exe, '/usr/bin/' + exe, '/usr/local/bin/' + exe)
  }
  for (const c of candidates) if (isExecutableFile(c)) return c
  throw new OffsiteError(`找不到 ${exe}：请把 PostgreSQL 客户端 bin 加入 PATH，或设置 WMS_PG_BIN 指向同一版本的 bin 目录`, 'PG_TOOL_MISSING')
}

function decodeUrlPart (raw, label) {
  try { return decodeURIComponent(raw) } catch { throw new OffsiteError(`${label} 含非法的百分号编码`, 'PG_URL_INVALID') }
}

/** 解析 postgresql:// 连接串；口令等敏感信息只进 env，不进命令行参数/日志。 */
export function parsePgConnectionString (raw, label = '连接串') {
  const text = String(raw || '').trim()
  if (!text) throw new OffsiteError(`${label} 为空`, 'PG_URL_INVALID')
  if ((text.match(/@/g) || []).length > 1) throw new OffsiteError(`${label} 里有多个 @：口令中的 @ 必须写成 %40（其他保留字符同理）`, 'PG_URL_INVALID')
  let u
  try { u = new URL(text) } catch { throw new OffsiteError(`${label} 不是合法的 postgresql:// 连接串（口令保留字符请先百分号编码）`, 'PG_URL_INVALID') }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new OffsiteError(`${label} 协议必须是 postgresql://`, 'PG_URL_INVALID')
  let host = u.hostname
  if (!host) throw new OffsiteError(`${label} 缺少主机名`, 'PG_URL_INVALID')
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  const port = u.port ? Number(u.port) : 5432
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OffsiteError(`${label} 端口非法`, 'PG_URL_INVALID')
  const user = decodeUrlPart(u.username, `${label} 用户名`)
  if (!user) throw new OffsiteError(`${label} 缺少用户名`, 'PG_URL_INVALID')
  const password = u.password ? decodeUrlPart(u.password, `${label} 口令`) : ''
  const database = decodeUrlPart(u.pathname.replace(/^\/+/, ''), `${label} 数据库名`)
  if (!database) throw new OffsiteError(`${label} 缺少数据库名（管理连接建议显式写维护库，如 /postgres）`, 'PG_URL_INVALID')
  const params = {}
  for (const [k, v] of u.searchParams) params[k.toLowerCase()] = v
  return { host, port, user, password, database, params }
}

function samePgTarget (a, b) {
  return a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && a.database === b.database
}

function buildPgEnv (conn, baseEnv, { database = conn.database } = {}) {
  const env = { ...baseEnv }
  // 清除从服务环境继承的 libpq 变量，避免 PGSERVICE/PGDATABASE 等把演练带偏。
  for (const k of Object.keys(env)) if (/^PG/i.test(k)) delete env[k]
  Object.assign(env, {
    PGHOST: conn.host,
    PGPORT: String(conn.port),
    PGUSER: conn.user,
    PGDATABASE: database,
    PGCONNECT_TIMEOUT: '15',
    PGAPPNAME: 'wms-restore-drill',
    PGCLIENTENCODING: 'UTF8'
  })
  if (conn.password) env.PGPASSWORD = conn.password
  const map = {
    sslmode: 'PGSSLMODE',
    sslrootcert: 'PGSSLROOTCERT',
    sslcert: 'PGSSLCERT',
    sslkey: 'PGSSLKEY',
    sslcrl: 'PGSSLCRL',
    connect_timeout: 'PGCONNECT_TIMEOUT',
    options: 'PGOPTIONS',
    application_name: 'PGAPPNAME',
    target_session_attrs: 'PGTARGETSESSIONATTRS',
    gssencmode: 'PGGSSENCMODE',
    channel_binding: 'PGCHANNELBINDING'
  }
  for (const [k, v] of Object.entries(conn.params)) if (map[k]) env[map[k]] = v
  return env
}

function pgConnArgs (conn, database) {
  return ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-d', database, '-w']
}

function pgToolError (e, prefix) {
  if (e instanceof OffsiteError) return e
  if (e && e.code === 'ENOENT') return new OffsiteError(`${prefix}失败：找不到可执行文件（请设置 WMS_PG_BIN 或 PATH）`, 'PG_TOOL_MISSING', { cause: e })
  if (e && (e.killed || e.signal)) return new OffsiteError(`${prefix}超时或被终止（signal=${e.signal || '无'}）`, 'PG_COMMAND_TIMEOUT', { cause: e })
  const stderr = String(e && e.stderr || '').trim()
  const tail = stderr.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(-6).join(' | ').slice(0, 700)
  return new OffsiteError(`${prefix}失败（退出码 ${e && e.code != null ? e.code : '未知'}）：${tail || errorMessage(e)}`, 'PG_COMMAND_FAILED', { cause: e })
}

async function runPg (executable, args, { env, timeoutMs, prefix, maxBuffer = 16 * 1024 * 1024 }) {
  try {
    return await execFileAsync(executable, args, { env, timeout: timeoutMs, maxBuffer, windowsHide: true, encoding: 'utf8' })
  } catch (e) { throw pgToolError(e, prefix) }
}

function positiveEnvNumber (env, name, def) {
  const raw = env[name]
  if (raw === undefined || raw === null || String(raw).trim() === '') return def
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) throw new OffsiteError(`环境变量 ${name} 必须为正数，当前为 ${JSON.stringify(String(raw))}`, 'CONFIG_INVALID')
  return n
}

async function queryRestoredStats (psql, admin, drillEnv, drillDb, timeoutMs) {
  const sql = [
    'WITH t AS (',
    "  SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
    '), c AS (',
    "  SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', 'public', table_name), false, true, '')))[1]::text::bigint AS n FROM t",
    ')',
    "SELECT (SELECT count(*) FROM t)::text || E'\\t' || COALESCE((SELECT sum(n) FROM c), 0)::text || E'\\t' || COALESCE((SELECT json_object_agg(table_name, n) FROM c), '{}'::json)::text;"
  ].join(' ')
  const r = await runPg(psql, ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', ...pgConnArgs(admin, drillDb), '-c', sql], { env: drillEnv, timeoutMs, prefix: '查询演练库恢复统计', maxBuffer: 32 * 1024 * 1024 })
  const lines = String(r.stdout || '').replace(/\r/g, '').split('\n').map(s => s.trim()).filter(Boolean)
  if (!lines.length) throw new OffsiteError('查询演练库恢复统计没有返回结果', 'RESTORE_VERIFY_FAILED')
  const parts = lines[lines.length - 1].split('\t')
  if (parts.length < 3) throw new OffsiteError(`无法解析演练库恢复统计输出：${lines[lines.length - 1].slice(0, 200)}`, 'RESTORE_VERIFY_FAILED')
  const tableCount = Number(parts[0])
  const totalRows = Number(parts[1])
  let rows
  try { rows = JSON.parse(parts.slice(2).join('\t')) } catch { throw new OffsiteError('无法解析演练库逐表行数 JSON', 'RESTORE_VERIFY_FAILED') }
  if (!Number.isSafeInteger(tableCount) || tableCount < 0 || !Number.isSafeInteger(totalRows) || totalRows < 0 || !rows || typeof rows !== 'object' || Array.isArray(rows)) {
    throw new OffsiteError('演练库恢复统计结果字段非法', 'RESTORE_VERIFY_FAILED')
  }
  const cleanRows = {}
  for (const [k, v] of Object.entries(rows)) {
    const n = Number(v)
    if (!Number.isSafeInteger(n) || n < 0) throw new OffsiteError(`演练库表 ${k} 行数非法：${String(v)}`, 'RESTORE_VERIFY_FAILED')
    cleanRows[k] = n
  }
  if (Object.keys(cleanRows).length !== tableCount) throw new OffsiteError(`演练库表数不一致：统计 ${tableCount} 表，逐表行数只有 ${Object.keys(cleanRows).length} 表`, 'RESTORE_VERIFY_FAILED')
  return { tableCount, totalRows, rows: cleanRows }
}

/**
 * 执行一次解密验证/恢复演练。完整模式无论成功失败都会写 .last-restore-drill.json；
 * --verify-only 永不写该状态文件（它不算完整恢复演练），也不会连接数据库。
 */
export async function runRestoreDrill (options = {}) {
  const env = options.env || process.env
  const verifyOnly = options.verifyOnly === true
  const nowFn = typeof options.now === 'function' ? options.now : () => (options.now !== undefined ? new Date(options.now) : new Date())
  const startedNs = process.hrtime.bigint()
  const elapsed = () => Math.round(Number(process.hrtime.bigint() - startedNs) / 1e6)
  const backupDir = path.resolve(options.backupDir || String(env.BACKUP_DIR || '').trim() || DEFAULT_BACKUP_DIR)
  const stateDir = path.resolve(options.stateDir || String(env.WMS_INSTANCE_STATE_DIR || '').trim() || backupDir)
  const offsiteRaw = String(options.offsiteDir !== undefined ? options.offsiteDir : (env.WMS_OFFSITE_DIR || '')).trim()
  const offsiteDir = offsiteRaw ? path.resolve(offsiteRaw) : ''
  const result = {
    time: null,
    ok: false,
    mode: verifyOnly ? 'verify-only' : 'full',
    fullRestore: false,
    cipher: '',
    backupName: null,
    cipherSha256: null,
    plaintextSha256: null,
    size: null,
    encryptedAt: null,
    durationMs: 0,
    tableCount: null,
    totalRows: null,
    tocEntries: null,
    expectedPublicTables: null,
    missingTables: [],
    extraTables: [],
    rows: null,
    database: null,
    createdDatabase: false,
    restored: false,
    dropped: null,
    plaintextRemoved: null,
    sidecarCompare: null,
    error: null
  }
  let workDir = ''
  let createdDb = ''
  let admin = null
  let adminEnv = null
  let psql = null
  let pgRestore = null
  try {
    // 1) 选取密文。
    let cipherPath
    if (options.latest) {
      if (!offsiteDir) throw new OffsiteError('--latest 需要 WMS_OFFSITE_DIR', 'OFFSITE_DIR_MISSING')
      const latest = await findLatestOffsiteArtifact(offsiteDir)
      cipherPath = latest.cipherPath
      result.backupName = latest.backupName
    } else if (options.backupName) {
      if (!offsiteDir) throw new OffsiteError('--backup 需要 WMS_OFFSITE_DIR', 'OFFSITE_DIR_MISSING')
      if (!isSafeBackupName(options.backupName)) throw new OffsiteError('--backup 只接受 *.dump 基名', 'BACKUP_NAME_INVALID')
      cipherPath = path.join(objectDirForBackup(offsiteDir, options.backupName), OFFSITE_CIPHER_FILE)
      result.backupName = options.backupName
    } else if (options.cipherPath) {
      let p = path.resolve(String(options.cipherPath))
      try {
        const st = await fsp.stat(p)
        if (st.isDirectory()) p = path.join(p, OFFSITE_CIPHER_FILE)
        else if (st.isFile() && path.basename(p) === OFFSITE_MANIFEST_FILE) p = path.join(path.dirname(p), OFFSITE_CIPHER_FILE)
      } catch { /* 交给后续读取报错 */ }
      cipherPath = p
    } else {
      throw new OffsiteError('必须指定密文路径、--latest 或 --backup', 'DRILL_USAGE')
    }
    result.cipher = cipherPath
    const manifestPath = path.join(path.dirname(cipherPath), OFFSITE_MANIFEST_FILE)
    const manifest = await readManifestFile(manifestPath)
    if (options.backupName && manifest.originalName !== options.backupName) throw new OffsiteError('manifest.originalName 与 --backup 指定的备份名不一致', 'MANIFEST_MISMATCH')
    if (!result.backupName) result.backupName = manifest.originalName
    const key = loadOffsiteKey(options.keyFile !== undefined ? options.keyFile : env.WMS_OFFSITE_KEY_FILE)

    // 2) 在 os.tmpdir 下建 0700 私有随机目录，流式解密到其中；任何失败由 decryptArtifactToFile 删除半成品。
    workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wms-restore-drill-'))
    if (process.platform !== 'win32') await fsp.chmod(workDir, 0o700)
    const plainPath = path.join(workDir, 'decrypted.dump')
    const dec = await decryptArtifactToFile({ cipherPath, manifest, key, outputPath: plainPath })
    result.cipherSha256 = dec.cipherSha256
    result.plaintextSha256 = dec.plaintextSha256
    result.size = dec.plaintextSize
    result.encryptedAt = manifest.encryptedAt

    // 3) 结构验证：pg_restore -l 读 TOC（不连库）。
    pgRestore = resolvePgTool('pg_restore', env)
    const tocTimeout = positiveEnvNumber(env, 'WMS_DRILL_TOC_TIMEOUT_MS', 120000)
    const listRes = await runPg(pgRestore, ['-l', plainPath], { env: { ...env }, timeoutMs: tocTimeout, prefix: 'pg_restore -l 读取 TOC' })
    const toc = parseTocText(listRes.stdout)
    const expectedPublic = new Set([...toc.tables].filter(k => k.startsWith('public.')).map(k => k.slice('public.'.length)))
    result.tocEntries = toc.entries
    result.expectedPublicTables = expectedPublic.size
    if (!toc.tables.size) throw new OffsiteError('归档 TOC 里没有任何 TABLE 条目（解密结果可能不是有效的 pg_dump custom 归档）', 'TOC_INVALID')

    if (verifyOnly) {
      result.ok = true
      result.fullRestore = false
      result.mode = 'verify-only'
      result.tableCount = toc.tables.size
      result.totalRows = null
      result.note = '仅 verify-only：已完成解密、GCM 标签、密文/明文 SHA-256 与 pg_restore -l TOC 结构验证；未连接 PostgreSQL、未恢复数据，不是完整恢复演练，不写 .last-restore-drill.json。'
      return result
    }

    // 4) 完整演练：只使用 WMS_DRILL_ADMIN_URL，绝不拿 DATABASE_URL 当连接。
    result.mode = 'full'
    result.fullRestore = true
    const adminRaw = String(options.adminUrl !== undefined ? options.adminUrl : (env.WMS_DRILL_ADMIN_URL || '')).trim()
    if (!adminRaw) throw new OffsiteError('未配置 WMS_DRILL_ADMIN_URL（需 CREATEDB 权限的管理连接），无法执行完整恢复演练；仅做解密与归档结构验证请加 --verify-only（不算完整恢复演练）', 'DRILL_ADMIN_MISSING')
    admin = parsePgConnectionString(adminRaw, 'WMS_DRILL_ADMIN_URL')
    const businessRaw = String(env.DATABASE_URL || '').trim()
    if (businessRaw) {
      let business = null
      try { business = parsePgConnectionString(businessRaw, 'DATABASE_URL') } catch { business = null }
      if (business && samePgTarget(admin, business)) {
        throw new OffsiteError('WMS_DRILL_ADMIN_URL 指向了业务库 DATABASE_URL 所在的同一 host:port/database，拒绝连接与操作；请把管理连接指向同一实例的维护库（如 /postgres）或独立演练实例', 'DRILL_ADMIN_IS_BUSINESS_DB')
      }
    }
    psql = resolvePgTool('psql', env)
    adminEnv = buildPgEnv(admin, env)
    const timeoutMs = positiveEnvNumber(env, 'WMS_DRILL_TIMEOUT_MS', 30 * 60 * 1000)
    const drillDb = `drill_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`
    if (!/^drill_[a-z0-9_]+$/.test(drillDb) || drillDb.length > 63) throw new OffsiteError('临时库名生成异常', 'DRILL_INTERNAL')
    result.database = drillDb
    await runPg(psql, [...pgConnArgs(admin, admin.database), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE "${drillDb}" TEMPLATE template0`], { env: adminEnv, timeoutMs: Math.min(timeoutMs, 120000), prefix: '创建一次性演练库' })
    createdDb = drillDb
    result.createdDatabase = true

    const drillEnv = buildPgEnv(admin, env, { database: drillDb })
    await runPg(pgRestore, ['--no-owner', '--single-transaction', '--exit-on-error', ...pgConnArgs(admin, drillDb), plainPath], { env: drillEnv, timeoutMs, prefix: 'pg_restore 恢复到演练库' })
    result.restored = true

    // 5) 查询恢复结果：public 基表数、每表 count(*) 与合计；逐表名与 TOC 对账。
    const stats = await queryRestoredStats(psql, admin, drillEnv, drillDb, timeoutMs)
    result.tableCount = stats.tableCount
    result.totalRows = stats.totalRows
    result.rows = stats.rows
    const restoredNames = new Set(Object.keys(stats.rows))
    result.missingTables = [...expectedPublic].filter(n => !restoredNames.has(n)).sort()
    result.extraTables = [...restoredNames].filter(n => !expectedPublic.has(n)).sort()
    if (stats.tableCount <= 0) throw new OffsiteError('演练库恢复后 public 基表数为 0，恢复结果不可信', 'RESTORE_VERIFY_FAILED')
    if (result.missingTables.length) throw new OffsiteError(`演练库缺少归档 TOC 中声明的 ${result.missingTables.length} 张表：${result.missingTables.slice(0, 8).join('、')}`, 'RESTORE_VERIFY_FAILED')

    // 6) 可选增强对账：本地同名 sidecar 仍存在且 sha256 锁定了这份 dump 时，比较表数与总行数。
    //    本地明文/sidecar 被删除时完全跳过，不影响上面的自包含校验。
    const sidecarPath = path.join(backupDir, manifest.originalName + '.verify.json')
    try {
      const side = JSON.parse(await fsp.readFile(sidecarPath, 'utf8'))
      if (side && side.ok === true && String(side.sha256 || '').toLowerCase() === manifest.sha256 && Number.isSafeInteger(side.tables) && Number.isSafeInteger(side.total_rows)) {
        const cmp = {
          checked: true,
          source: path.basename(sidecarPath),
          expectedTables: side.tables,
          expectedTotalRows: side.total_rows,
          actualTables: stats.tableCount,
          actualTotalRows: stats.totalRows,
          tablesMatch: stats.tableCount === side.tables,
          rowsMatch: stats.totalRows === side.total_rows
        }
        result.sidecarCompare = cmp
        if (!cmp.tablesMatch || !cmp.rowsMatch) {
          throw new OffsiteError(`恢复结果与本地旁挂校验统计不一致：期望 ${side.tables} 表/${side.total_rows} 行，实际 ${stats.tableCount} 表/${stats.totalRows} 行`, 'RESTORE_VERIFY_MISMATCH')
        }
      } else {
        result.sidecarCompare = { checked: false, reason: '本地 sidecar 的 sha256/统计与本次 manifest 不匹配，已跳过（不影响自包含校验）' }
      }
    } catch (e) {
      if (e instanceof OffsiteError) throw e
      result.sidecarCompare = { checked: false, reason: '本地 sidecar 不存在或不可解析，已跳过（不影响自包含校验）' }
    }
    result.ok = true
  } catch (e) {
    result.ok = false
    result.error = errorMessage(e)
  } finally {
    const cleanupErrors = []
    // 先清临时库（无论恢复/校验成功与否）；只删除本次 CREATE DATABASE 成功创建的随机库。
    if (createdDb) {
      try {
        await runPg(psql, [...pgConnArgs(admin, admin.database), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', `DROP DATABASE IF EXISTS "${createdDb}" WITH (FORCE)`], { env: adminEnv, timeoutMs: 60000, prefix: '清理一次性演练库' })
        result.dropped = true
      } catch (e) {
        result.dropped = false
        cleanupErrors.push(`临时演练库 ${createdDb} 清理失败（需人工 DROP）：${errorMessage(e)}`)
      }
    }
    // 再清临时明文目录（包含未通过认证的半成品/失败输出）。
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) } catch (e) { cleanupErrors.push(`临时明文目录清理失败：${errorMessage(e)}`) }
      const gone = !fs.existsSync(workDir)
      result.plaintextRemoved = gone
      if (!gone && !cleanupErrors.some(x => x.includes('临时明文目录'))) cleanupErrors.push(`临时明文目录仍存在，需人工删除：${workDir}`)
    } else if (verifyOnly) {
      result.plaintextRemoved = true
    }
    if (cleanupErrors.length) {
      result.ok = false
      result.error = [result.error, ...cleanupErrors].filter(Boolean).join('；')
    }
    result.durationMs = elapsed()
    try {
      const d = nowFn()
      result.time = (d instanceof Date ? d : new Date(d)).toISOString()
    } catch { result.time = new Date().toISOString() }
    if (!verifyOnly) {
      // 完整演练才写状态；verify-only 不写，避免被健康检查误当成真实恢复演练。
      const state = {
        time: result.time,
        ok: result.ok,
        mode: 'full',
        fullRestore: true,
        cipher: result.cipher || '',
        backupName: result.backupName || null,
        durationMs: result.durationMs,
        tableCount: result.tableCount,
        totalRows: result.totalRows,
        database: result.database || null,
        dropped: result.dropped === undefined ? null : result.dropped,
        plaintextRemoved: result.plaintextRemoved === undefined ? null : result.plaintextRemoved,
        error: result.error || null
      }
      try {
        await writeJsonAtomic(path.join(stateDir, RESTORE_DRILL_STATE_FILE), state)
      } catch (e) {
        result.ok = false
        result.error = [result.error, `写入 ${RESTORE_DRILL_STATE_FILE} 失败：${errorMessage(e)}`].filter(Boolean).join('；')
      }
    }
  }
  return result
}

function printHuman (r, verifyOnly) {
  if (r.ok && verifyOnly) {
    console.log('验证通过（仅 verify-only，不是完整恢复演练）：')
    console.log(`  密文：${r.cipher}`)
    console.log(`  原备份：${r.backupName}；GCM 标签、密文整文件 SHA-256、解密后明文 SHA-256 均已校验`)
    console.log(`  pg_restore -l TOC：${r.tableCount} 张表 / ${r.tocEntries} 条 TOC 条目；public 基表 ${r.expectedPublicTables} 张`)
    console.log('  未连接 PostgreSQL、未恢复任何数据、未写 .last-restore-drill.json；会话结束已删除临时明文。')
    return
  }
  if (r.ok) {
    console.log(`恢复演练通过：${r.backupName || '(未知备份)'}`)
    console.log(`  密文：${r.cipher}`)
    console.log(`  解密校验：GCM 标签 + 密文 SHA-256 + 明文 SHA-256 + 大小均通过（${r.size} 字节）`)
    console.log(`  真实恢复到一次性库：${r.database}；public 基表 ${r.tableCount} 张，逐表 count(*) 合计 ${r.totalRows} 行`)
    if (r.sidecarCompare && r.sidecarCompare.checked) console.log(`  本地 sidecar 对账：通过（期望 ${r.sidecarCompare.expectedTables} 表 / ${r.sidecarCompare.expectedTotalRows} 行）`)
    else console.log('  本地 sidecar 对账：未执行（本地明文/sidecar 不存在或已不匹配，按自包含方式校验）')
    console.log(`  清理：临时库已 DROP WITH (FORCE)：${r.dropped ? '是' : '否'}；临时明文已删除：${r.plaintextRemoved ? '是' : '否'}；耗时 ${r.durationMs} ms`)
    console.log('  完整演练结果已写入 .last-restore-drill.json。')
    return
  }
  console.error(`${verifyOnly ? '仅结构验证（verify-only）失败' : '恢复演练失败'}：${r.error || '未知错误'}`)
  if (!verifyOnly) {
    if (r.dropped === false) console.error(`  注意：临时演练库 ${r.database} 未能自动清理，请人工 DROP。`)
    console.error('  完整演练失败已写入 .last-restore-drill.json（ok=false）；临时明文/临时库已尽力清理。')
  }
}

async function main () {
  let args
  try { args = parseDrillArgs(process.argv.slice(2)) } catch (e) {
    console.error(`参数错误：${errorMessage(e)}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (args.help) { console.log(USAGE); return }
  if (!args.latest && !args.backupName && !args.cipher) {
    console.error(`必须指定密文路径、--latest 或 --backup。\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  const r = await runRestoreDrill({ latest: args.latest, backupName: args.backupName, cipherPath: args.cipher, verifyOnly: args.verifyOnly, env: process.env })
  if (args.json) console.log(JSON.stringify(r, null, 2))
  else printHuman(r, args.verifyOnly)
  process.exitCode = r.ok ? 0 : 1
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
if (isMain) await main()
