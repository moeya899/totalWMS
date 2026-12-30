// ============================================================
// 云端备份模块：pg_dump / pg_restore 逻辑备份。
//
// 三种正式备份类型（kind），全部落在服务器 BACKUP_DIR：
//   first-login  登录自动备份   每个自然日至多一份，跨设备共享认领
//   manual       用户手动备份   界面「备份到服务器」/「备份到本地后同步」
//   pre-restore  恢复前留底备份 每次 restore 前自动生成
// 旧版本遗留的 cron / export 文件仍能被识别并显示，但不再产生新的。
//
// 留存策略：服务器上所有 .dump 一律保留 45 天，到期由 cleanupExpiredBackups() 删除。
//
// 全量保证（v1.1.0）：
//   所有备份都用 `pg_dump -Fc <整库>`，不带 -s（只结构）、不带 -n/-t（限表）、
//   不带 --exclude-table-data，因此天然是全库全表全数据。
//   但"命令看起来是全量"不等于"落盘的文件是全量"——盘满、pg_dump 中途被杀、
//   极端情况下归档截断，都会留下一个能通过 `pg_restore -l` 的残缺文件。
//   所以每次生成后立刻做一次**全量校验**：解析归档 TOC + 数据段，逐表核对
//   "库里有的表，归档里必须有，且必须带数据段"，并把结论写成同名 .verify.json。
//   校验不通过的文件直接删除，绝不留在列表里等着被点"恢复"。
// ============================================================
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import readline from 'node:readline'
import path from 'node:path'
import crypto from 'node:crypto'
import { ROOT, all, schemaTableNames, REBUILDABLE_TABLES } from './db.js'
export { REBUILDABLE_TABLES }
import { businessFileStamp, businessDateTime } from '../src/core/time.js'
import { beginRestore, clearRestoreMarker, restoreInProgress, rotateDataEpoch } from './instance-state.js'

const execFileAsync = promisify(execFile)

// 目录口径统一走 ROOT（= 项目根），不再用 process.cwd()：
// 曾出现 cwd 与 ROOT 不一致时「界面显示的目录」与「实际落盘目录」分叉。
export const BACKUP_DIR = process.env.BACKUP_DIR || path.join(ROOT, 'backups')

// 服务器端备份保留天数（可用环境变量覆盖，便于演练时临时拉长）
export const RETENTION_DAYS = Math.max(1, Number(process.env.BACKUP_RETENTION_DAYS) || 45)
// 外部 pg_dump/pg_restore 的独立长时策略；与交互 API 的 SQL/锁超时分开，不共用短时限。
export const BACKUP_DUMP_TIMEOUT_MS = Math.max(30000, Number(process.env.WMS_BACKUP_TIMEOUT_MS || 15 * 60 * 1000))
export const RESTORE_TIMEOUT_MS = Math.max(60000, Number(process.env.WMS_RESTORE_TIMEOUT_MS || 30 * 60 * 1000))
// 正在恢复的目标与留底不能被任何清理删掉；跨进程由 BACKUP_DIR 的恢复 marker 阻止清理。
const PINNED_BACKUPS = new Map()
function pinBackup (name) { PINNED_BACKUPS.set(name, (PINNED_BACKUPS.get(name) || 0) + 1) }
function unpinBackup (name) { const n = (PINNED_BACKUPS.get(name) || 0) - 1; if (n > 0) PINNED_BACKUPS.set(name, n); else PINNED_BACKUPS.delete(name) }
export function pinnedBackupNames () { return [...PINNED_BACKUPS.keys()] }
export function pinBackupForTransfer (name) {
  pinBackup(name)
  let done = false
  return () => { if (!done) { done = true; unpinBackup(name) } }
}

// 备份类型 → 中文标签。前端表格直接渲染 kind_label，不再自己拼字符串。
export const KIND_LABEL = {
  'first-login': '登录自动备份',
  manual: '用户手动备份',
  'pre-restore': '恢复前留底备份',
  // 以下仅用于识别历史文件，不再产生新的
  cron: '定时任务备份（旧脚本）',
  export: '双格式导出（旧版）'
}
const FILE_KINDS = ['first-login', 'manual', 'pre-restore', 'cron', 'export']

const safeName = name => /^[A-Za-z0-9_\-.]+$/.test(String(name || ''))

/** 从文件名反解备份类型：wms-<时间戳>-<kind>[-序号].dump */
export function kindOfName (name) {
  const base = String(name || '').replace(/\.dump$/, '').replace(/^wms-/, '').replace(/-\d+$/, '')
  for (const k of FILE_KINDS) if (base.endsWith('-' + k)) return k
  return 'unknown'
}
export const kindLabel = kind => KIND_LABEL[kind] || '未知类型'

/**
 * 从 DATABASE_URL 拆出 pg_dump / pg_restore 需要的连接参数。
 *
 * 必须用 new URL() 解析，不能用正则硬拆：旧正则要求 user:pass@host:port/db 六段齐全，
 * 密码含 @、含未编码的 / 或 : 、或者省略端口（postgresql://wms:pass@127.0.0.1/wms）
 * 时都会静默不匹配 —— 密码于是原样留在命令行参数里，ps 一眼可见，
 * 与"密码走 PGPASSWORD 环境变量（不进命令行）"的承诺正好相反。
 * 现在：解析失败直接抛错（宁可备份失败，不可密码外泄），成功则密码只进 env，
 * 连接信息以 -h/-p/-U/-d 显式参数传给子进程，不再拼接 URL 文本。
 */
function dumpEnv () {
  const raw = String(process.env.DATABASE_URL || '')
  const env = { ...process.env }
  let connArgs = []
  if (raw) {
    // 多个 @ 几乎一定是口令里的 @ 没编码（postgresql://wms:p@a/ss@host/db）。
    // new URL() 对这种输入不会报错，而是"成功地"解析成错的用户名/主机
    //（上例会解析成 密码 p@a、主机 ss），最后以"连不上库"的形式失败，极难排查。
    // 这里提前拦下，给出能照做的提示。
    if ((raw.match(/@/g) || []).length > 1) {
      throw new Error('DATABASE_URL 里有多个 @：口令中的 @ 必须写成 %40（其它保留字符 : / ? # 同理需百分号编码）')
    }
    let u
    try { u = new URL(raw) } catch {
      throw new Error('DATABASE_URL 不是合法的连接串：若口令含 @ : / ? # 等字符，请先做百分号编码（如 @ → %40）再写入')
    }
    if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
      throw new Error(`DATABASE_URL 协议必须是 postgresql://，当前为 ${u.protocol}//`)
    }
    const username = decodeURIComponent(u.username)
    const dbName = decodeURIComponent(u.pathname.replace(/^\//, ''))
    if (!dbName) throw new Error('DATABASE_URL 缺少数据库名')
    if (u.password) env.PGPASSWORD = decodeURIComponent(u.password)
    connArgs = ['-h', u.hostname || '127.0.0.1', '-p', u.port || '5432', '-U', username, '-d', dbName]
  }
  return { env, connArgs }
}

// 用户可见的备份文件名一律使用上海时间：YYYYMMDD-HHmmss-SSS（无 UTC 的 T/Z）。
const stampNow = () => businessFileStamp(new Date(), { milliseconds: true })

/** 生成服务器端备份文件名（不含目录）：wms-<上海时间戳>-<kind>.dump */
export function backupFileName (kind = 'manual') {
  return `wms-${stampNow()}-${kind}.dump`
}

/** 流式计算 sha256：不再把整个 dump 读进内存（库变大后 readFileSync 会把 2G 机器打爆） */
function hashFile (file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file)
      .on('data', c => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject)
  })
}

/**
 * 生成一份逻辑备份（custom 格式，可用 pg_restore 恢复）。
 * 返回 { name, kind, kind_label, sha256, size, mtime }。
 *
 * skipCleanup 仅供恢复流程使用：恢复前先生成 pre-restore 留底时，必须暂时跳过留存清理，
 * 否则新留底成为「最新一份」后，正在恢复的那份过期旧备份会被当成非最新文件删掉。
 * 调用方应等 pg_restore 成功结束后再执行 cleanupExpiredBackups()。
 */
export async function createBackup (kind = 'manual', { skipCleanup = false } = {}) {
  if (restoreInProgress()) throw new Error('系统正在恢复备份，禁止同时生成新备份或清理文件')
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') { try { fs.chmodSync(BACKUP_DIR, 0o700) } catch {} }
  const base = `wms-${stampNow()}-${kind}`
  // 生成期间只写同目录隐藏 .part；校验通过后通过硬链接原子发布到正式 .dump 名。
  // 进程中途崩溃/磁盘满/超时只会留下 .part（启动清理），列表/下载永远看不到半成品。
  const tmp = path.join(BACKUP_DIR, `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.part`)
  const fd = fs.openSync(tmp, 'wx', 0o600)
  fs.closeSync(fd)
  let publishedName = ''
  let dest = ''
  const { env, connArgs } = dumpEnv()
  try {
    try {
      await execFileAsync('pg_dump', ['-Fc', '-f', tmp, ...connArgs], { env, timeout: BACKUP_DUMP_TIMEOUT_MS })
    } catch (e) {
      try { fs.unlinkSync(tmp) } catch {}
      throw e
    }
    const st = fs.statSync(tmp)
    if (!st.size) throw new Error('pg_dump 生成的文件为空，备份失败')
    const sha256 = await hashFile(tmp)
    // 校验临时件：全量不过直接删除，不发布为可恢复备份。
    const verify = await verifyFullBackup(tmp, { strict: true })
    if (!verify.ok) throw new Error(`备份未通过全量校验，已删除：${verifySummary(verify)}`)
    // 同毫秒并发：用 link(2) 的 EEXIST 原子裁决最终名，绝不覆盖已有正式文件。
    for (let i = 1; i <= 100; i++) {
      const name = i === 1 ? `${base}.dump` : `${base}-${i}.dump`
      const candidate = path.join(BACKUP_DIR, name)
      try {
        fs.linkSync(tmp, candidate)
        publishedName = name
        dest = candidate
        break
      } catch (e) {
        if (e?.code !== 'EEXIST') throw e
      }
    }
    if (!publishedName) throw new Error('同名备份过多，请稍后重试')
    // 正式名已有完整 inode；旁挂最后写，作为“已完成校验”的标志。
    try {
      await writeSidecar(dest, verify, sha256)
    } catch (e) {
      try { fs.unlinkSync(dest) } catch {}
      try { fs.unlinkSync(sidecarPathOf(dest)) } catch {}
      throw e
    }
    try { fs.unlinkSync(tmp) } catch {}
    if (!skipCleanup) cleanupExpiredBackups()
    const finalStat = fs.statSync(dest)
    return {
      name: publishedName,
      kind,
      kind_label: kindLabel(kind),
      sha256,
      size: finalStat.size,
      mtime: finalStat.mtime.toISOString(),
      mtime_text: businessDateTime(finalStat.mtime),
      verify
    }
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    try { fs.unlinkSync(sidecarPathOf(tmp)) } catch {}
    if (publishedName && dest) {
      try { if (!fs.existsSync(sidecarPathOf(dest))) fs.unlinkSync(dest) } catch {}
    }
    throw e
  }
}

/**
 * 「备份到本地」：pg_dump stdout 直接流到系统临时文件（不进 Node 堆、不占备份留存目录）。
 * 校验通过后把临时文件交给 HTTP 层流式发送；调用方负责在响应结束/中断时调用 cleanup()。
 */
export async function dumpToTempFile () {
  const tmp = path.join(os.tmpdir(), `wms-local-${process.pid}-${crypto.randomBytes(8).toString('hex')}.dump`)
  const cleanup = () => {
    try { fs.rmSync(tmp, { force: true, maxRetries: 3, retryDelay: 50 }) } catch {}
  }
  try {
    const { env, connArgs } = dumpEnv()
    await new Promise((resolve, reject) => {
      const child = spawn('pg_dump', ['-Fc', ...connArgs], { env, windowsHide: true })
      const out = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 })
      let stderr = '', childClosed = false, writerFinished = false, failed = false
      const timer = setTimeout(() => fail(new Error(`备份到本地超时（${Math.round(BACKUP_DUMP_TIMEOUT_MS / 1000)} 秒）`)), BACKUP_DUMP_TIMEOUT_MS)
      const fail = e => {
        if (failed) return
        failed = true
        clearTimeout(timer)
        try { child.kill() } catch {}
        try { out.destroy() } catch {}
        reject(e)
      }
      child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-2000) })
      child.on('error', fail)
      out.on('error', fail)
      child.stdout.pipe(out)
      child.on('close', code => {
        if (code !== 0) return fail(new Error(`pg_dump 退出码 ${code}：${stderr.trim().slice(0, 300) || '无输出'}`))
        childClosed = true
        if (writerFinished) { clearTimeout(timer); resolve() }
      })
      out.on('finish', () => {
        writerFinished = true
        if (childClosed) { clearTimeout(timer); resolve() }
      })
    })
    const st = fs.statSync(tmp)
    if (!st.size) throw new Error('pg_dump 输出为空，备份失败')
    const sha256 = await hashFile(tmp)
    const verify = await verifyFullBackup(tmp, { strict: true })
    if (!verify.ok) throw new Error(`「备份到本地」未通过全量校验，已中止：${verifySummary(verify)}`)
    return { path: tmp, size: st.size, sha256, verify, cleanup }
  } catch (e) {
    cleanup()
    throw e
  }
}

/**
 * 列出合法备份文件。字段与前端契约保持一致：
 *   name / kind / kind_label / mtime / size / valid / schema_version / error / sha256
 * 校验用 pg_restore -l 读 TOC（不连库、不改文件）。
 * 单文件结果按 (name,size,mtime) 缓存：45 天留存下文件量有界，但页面每刷新一次
 * 就重开 N 个 pg_restore 子进程仍是浪费——未变化的文件不再重新校验。
 */
const INSPECT_CACHE = new Map()
const INSPECT_CONCURRENCY = 4

export async function listBackups () {
  if (!fs.existsSync(BACKUP_DIR)) return []
  const files = fs.readdirSync(BACKUP_DIR)
    .filter(f => safeName(f) && f.endsWith('.dump'))
  // 顺手丢掉已删除文件留下的陈旧缓存，避免长跑进程里 Map 只增不减
  const alive = new Set(files)
  for (const k of INSPECT_CACHE.keys()) {
    if (!alive.has(k.split('|')[0])) INSPECT_CACHE.delete(k)
  }
  const rows = []
  for (let i = 0; i < files.length; i += INSPECT_CONCURRENCY) {
    const chunk = files.slice(i, i + INSPECT_CONCURRENCY)
    rows.push(...await Promise.all(chunk.map(async f => {
      const p = path.join(BACKUP_DIR, f)
      const kind = kindOfName(f)
      let st
      try {
        st = fs.statSync(p)
      } catch (e) {
        return { name: f, kind, kind_label: kindLabel(kind), mtime: null, size: 0,
          valid: false, schema_version: null, error: e?.message || String(e), sha256: null, verify: null }
      }
      // 全量校验结论（旁挂文件回读）；历史备份没有旁挂文件时为 null，前端显示「未校验」
      const verify = readSidecar(p)
      const key = `${f}|${st.size}|${st.mtimeMs}`
      const hit = INSPECT_CACHE.get(key)
      if (hit) {
        return { name: f, kind, kind_label: kindLabel(kind), mtime: st.mtime.toISOString(),
          size: st.size, valid: true, schema_version: `PG·${hit.entries}`, error: null, sha256: verify?.sha256 || '', verify }
      }
      try {
        const info = await inspectBackup(p)
        INSPECT_CACHE.set(key, info)
        return { name: f, kind, kind_label: kindLabel(kind), mtime: st.mtime.toISOString(),
          size: st.size, valid: true, schema_version: `PG·${info.entries}`, error: null, sha256: verify?.sha256 || '', verify }
      } catch (e) {
        return { name: f, kind, kind_label: kindLabel(kind), mtime: st.mtime.toISOString(),
          size: st.size, valid: false, schema_version: null, error: e?.message || String(e), sha256: null, verify }
      }
    })))
  }
  // 新的在前；同一时刻再按文件名倒序，保证顺序稳定
  return rows
    .map(r => ({ ...r, mtime_text: r.mtime ? businessDateTime(r.mtime) : '—' }))
    .sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)) || b.name.localeCompare(a.name))
}

export function safeBackupPath (name) {
  const base = String(name || '')
  // 只认 .dump：旧版只校验字符白名单，restore 可以指向目录里任何文件（zip/.db），
  // 然后死在 inspectBackup 里报「备份文件内容异常」，排查时全是误导。
  if (!safeName(base) || !base.endsWith('.dump')) return null
  const p = path.join(BACKUP_DIR, base)
  return path.dirname(p) === BACKUP_DIR && fs.existsSync(p) ? p : null
}

/** 深校验：用 pg_restore -l 读目录，能列出内容即视为有效 */
export async function inspectBackup (file) {
  const { env } = dumpEnv()
  const r = await execFileAsync('pg_restore', ['-l', file], { env, maxBuffer: 20 * 1024 * 1024 })
  if (!r.stdout || r.stdout.length < 50) throw new Error('备份文件内容异常')
  return { ok: true, entries: r.stdout.split('\n').length }
}

// ============================================================
// 全量校验
// ============================================================
// 「全量」的可验证定义（三条同时成立才算通过）：
//   1. 归档里存在库里 public 下的每一张基表
//   2. 每张表都有一个 TABLE DATA 段（不是 -s 只结构、也没被 --exclude-table-data 排除）
//   3. TOC 可解析、数据段可解析，没有截断
// 行数只做记录不做判定——dump 与 count(*) 之间必然有并发写入的时间差，
// 而且草稿单被删会让 dump 行数大于当前行数，这都是正常的，不能当失败。

/** 逐行读子进程 stdout：比一次攒 256MB 字符串省内存，也避免 maxBuffer 上限 */
function spawnLines (cmd, args, env, onLine) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, windowsHide: true })
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    let err = ''
    rl.on('line', onLine)
    child.stderr.on('data', d => { err += d.toString() })
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve()
      else reject(new Error(`${cmd} 退出码 ${code}：${err.trim().slice(0, 300) || '无输出'}`))
    })
  })
}

/**
 * 解析 pg_restore -l 的 TOC 文本 → { tables:Set, data:Set, entries:number }
 * 行格式：`dumpId; catalogOid objectOid (TABLE|TABLE DATA) schema table owner`
 * 只取 schema.table 两段，末尾 owner 忽略（它可能是任意标识符，也可能带引号）。
 */
export function parseTocText (text) {
  const tables = new Set()
  const data = new Set()
  let entries = 0
  for (const line of String(text || '').split('\n')) {
    entries++
    const m = /^\d+;\s+\d+\s+\d+\s+(TABLE DATA|TABLE)\s+(\S+)\s+(\S+)/.exec(line)
    if (!m) continue
    const key = `${m[2]}.${m[3]}`
    if (m[1] === 'TABLE') tables.add(key)
    else data.add(key)
  }
  return { tables, data, entries }
}

/** 流式统计 `pg_restore -a -f -` 输出里每个 COPY 段的行数 */
export function createCopyCounter () {
  const rows = new Map()
  let cur = null
  return {
    rows,
    push (line) {
      if (cur) {
        if (line === '\\.') cur = null
        else rows.set(cur, (rows.get(cur) || 0) + 1)
        return
      }
      const m = /^COPY\s+(\S+)\s*\(/.exec(line)
      if (m && !rows.has(m[1])) rows.set(m[1], 0)
      if (m) cur = m[1]
    }
  }
}

async function readToc (file, env) {
  const out = []
  await spawnLines('pg_restore', ['-l', file], env, l => out.push(l))
  const toc = parseTocText(out.join('\n'))
  if (!toc.tables.size) throw new Error('归档里没有解析到任何表（文件可能被截断）')
  return toc
}

async function readDataRows (file, env) {
  // 增量元数据计数：COPY 数据行不建字符串、不拼接临时行缓冲，只跨越 chunk 记录当前行的首字节/长度/末字节。
  // 照片 BYTEA 在 COPY 文本里是近200KB超长单行，旧 readline/逐行 concat 都会放大 V8 保留堆；这里仅保留 COPY 之外的短 SQL 行。
  return await new Promise((resolve, reject) => {
    const child = spawn('pg_restore', ['-a', '-f', '-', file], { env, windowsHide: true })
    const rows = new Map()
    let cur = null
    let outside = Buffer.alloc(0)
    let carryLen = 0
    let carryLast = -1
    let carry0 = -1
    let carry1 = -1
    let stderr = ''
    let settled = false
    const resetCarry = () => { carryLen = 0; carryLast = -1; carry0 = -1; carry1 = -1 }
    const handleOutsideLine = line => {
      if (line.length < 6) return
      const head = line.subarray(0, Math.min(line.length, 256)).toString('ascii')
      if (!head.startsWith('COPY ')) return
      const m = /^COPY\s+(\S+)\s+\(/.exec(head)
      if (!m) return
      cur = m[1]
      if (!rows.has(cur)) rows.set(cur, 0)
      resetCarry()
    }
    const finishDataLine = (buf, start, end) => {
      // end 指向换行符 LF。把 carry + 本段合并为当前物理行的长度/首两字节；尾部 CR 归入换行，不算数据。
      const segLen = end - start
      const totalRaw = carryLen + segLen
      const last = segLen > 0 ? buf[end - 1] : carryLast
      const total = totalRaw - (last === 0x0d ? 1 : 0)
      let b0 = carry0
      let b1 = carry1
      if (carryLen === 0 && segLen > 0) b0 = buf[start]
      if (carryLen < 2) {
        if (carryLen === 0) { if (segLen >= 2) b1 = buf[start + 1] }
        else if (carryLen === 1 && segLen >= 1) b1 = buf[start]
      }
      if (total === 2 && b0 === 0x5c && b1 === 0x2e) { cur = null; outside = Buffer.alloc(0) }
      else rows.set(cur, (rows.get(cur) || 0) + 1)
      resetCarry()
    }
    child.stdout.on('data', chunk => {
      const data = outside.length ? Buffer.concat([outside, chunk]) : chunk
      outside = Buffer.alloc(0)
      let start = 0
      let nl
      while ((nl = data.indexOf(0x0a, start)) !== -1) {
        if (cur !== null) {
          finishDataLine(data, start, nl)
        } else {
          let end = nl
          if (end > start && data[end - 1] === 0x0d) end--
          handleOutsideLine(data.subarray(start, end))
        }
        start = nl + 1
      }
      if (start < data.length) {
        const restLen = data.length - start
        if (cur !== null) {
          // 仅累计当前数据行的元数据；不复制正文，等下一个 chunk 的换行完成本行。
          if (carryLen === 0) { carry0 = data[start]; carry1 = restLen >= 2 ? data[start + 1] : -1 }
          else if (carryLen === 1) carry1 = data[start]
          carryLen += restLen
          carryLast = data[data.length - 1]
        } else {
          outside = Buffer.from(data.subarray(start))
        }
      }
    })
    child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-2000) })
    child.on('error', e => { if (!settled) { settled = true; reject(e) } })
    child.on('close', code => {
      if (settled) return
      settled = true
      if (code !== 0) return reject(new Error(`pg_restore 退出码 ${code}：${stderr.trim().slice(0, 300) || '无输出'}`))
      resolve(rows)
    })
  })
}

/** 库里 public 下的基表 + 逐表行数（全量校验的比对基准） */
async function liveTables () {
  const list = await all(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`
  )
  const out = []
  for (const r of list) {
    const t = String(r.table_name)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) continue
    const c = await all(`SELECT count(*)::int AS n FROM "${t}"`)
    out.push({ name: t, rows: Number(c[0]?.n || 0) })
  }
  return out
}

/**
 * 历史备份允许缺少「恢复后由 migrateCompat() 补建」的表：这些表是后续版本才加入的，
 * 升级前生成的 dump 里本来就没有它们，不代表归档残缺。新增此类表时要同步登记；
 * 新建备份走 strict 模式，仍要求归档包含当前库的全部表。
 */

/**
 * 对一份 .dump 做全量校验。不修改文件。
 * @returns {{ok:boolean, tables:number, total_rows:number, rows:object,
 *            missing:string[], no_data:string[], recreated:string[], problems:string[], error?:string}}
 */
/**
 * 判定逻辑（纯函数，便于离线测试）：live 表清单 vs 归档 TOC vs 数据段行数。
 * 只判「结构性全量」，行数仅记录——dump 与 count(*) 之间必然有时间差。
 * @param declared schema.postgres.sql 声明的表（可选）。库里缺一张 DDL 表时，
 *                 基准本身就不完整，这份 dump 不能算全量——必须判失败。
 * @param options.strict 为 true 时不允许缺任何表（新建备份）；默认允许历史备份缺 REBUILDABLE_TABLES。
 */
export function judgeFullness (live, toc, rows, declared = null, options = {}) {
  const result = { ok: false, tables: 0, total_rows: 0, rows: {}, missing: [], no_data: [], recreated: [], problems: [] }
  if (!live.length) {
    // 基准为空（库被恢复坏/连错库）时，"每张表都在归档里"会平凡成立，必须拒绝
    result.problems.push('当前库没有任何基表，无法作为全量校验基准')
    return result
  }
  const liveNames = new Set(live.map(t => String(t.name)))
  const declaredSet = new Set(declared && declared.size ? [...declared].map(t => String(t).toLowerCase()) : [])
  // DDL 声明了但库里没有：说明库没建全（迁移漏跑/建表回滚），
  // 此时"归档里全都有"只是假象——基准本身缺了一块。
  if (declaredSet.size) {
    const absent = [...declaredSet].filter(t => !liveNames.has(t))
    if (absent.length) {
      result.problems.push(`schema 声明了 ${absent.length} 张表但库里没有：${absent.slice(0, 5).join('、')}`)
    }
  }
  const allowMissing = options.strict ? new Set() : (options.allowMissing || REBUILDABLE_TABLES)
  const expected = new Set([...declaredSet, ...liveNames])
  for (const name of [...expected].sort()) {
    const key = `public.${name}`
    if (!toc.tables.has(key)) {
      if (allowMissing.has(name)) result.recreated.push(name)
      else result.missing.push(name)
    } else if (!toc.data.has(key)) {
      result.no_data.push(name)
    }
  }
  // 归档里多出来的表（非预期表）也必须有数据段，避免 --exclude-table-data 之类漏导
  for (const key of toc.tables) {
    const m = /^([^.]+)\.(.+)$/.exec(key)
    const schema = m ? m[1] : ''
    const name = m ? m[2] : key
    if (schema === 'public' && !expected.has(name) && !toc.data.has(key)) result.no_data.push(name)
  }
  if (result.missing.length) {
    result.problems.push(`归档缺少 ${result.missing.length} 张表：${result.missing.slice(0, 5).join('、')}`)
  }
  if (result.no_data.length) {
    result.problems.push(`这 ${result.no_data.length} 张表没有数据段（只导了结构）：${result.no_data.slice(0, 5).join('、')}`)
  }
  let total = 0
  for (const key of toc.tables) {
    const name = key.replace(/^public\./, '')
    const n = rows.get(key) || 0
    result.rows[name] = n
    total += n
  }
  result.total_rows = total
  // 库里明明有数据，归档却一行都没解析出来：要么数据段被截断，要么解析口径和
  // pg_restore 输出不一致。两种情况下"全量"都无法被证明，必须判失败而不是放过。
  const liveTotal = live.reduce((s, t) => s + t.rows, 0)
  if (total === 0 && liveTotal > 0) {
    result.problems.push(`归档里没有解析到任何数据行，但库里共 ${liveTotal} 行：数据段不完整`)
  }
  result.tables = toc.tables.size
  result.ok = result.problems.length === 0
  return result
}

export async function verifyFullBackup (file, options = {}) {
  const { env } = dumpEnv()
  const live = await liveTables()
  // 声明表清单来自 schema.postgres.sql（不是硬编码常量）：加表只改 SQL，校验自动跟上
  const declared = schemaTableNames()
  if (!live.length) return { ...judgeFullness(live, { tables: new Set(), data: new Set() }, new Map(), declared, options), entries: 0 }
  let toc
  let rows
  try {
    toc = await readToc(file, env)
    rows = await readDataRows(file, env)
  } catch (e) {
    const result = judgeFullness(live, { tables: new Set(), data: new Set() }, new Map(), declared, options)
    result.missing = live.map(t => t.name)
    result.recreated = []
    result.problems = [`归档解析失败：${String(e.message || e)}`]
    result.tables = 0
    result.error = String(e.message || e)
    result.entries = 0
    return result
  }
  return { ...judgeFullness(live, toc, rows, declared, options), entries: Number(toc.entries || 0) }
}

// 校验结论落地：pg_dump 的 -Fc 是二进制容器（TOC + 数据块 + 尾部索引），
// 往文件尾部追加任何东西都会让 pg_restore 报 unexpected EOF，
// 所以结论写在同名旁挂文件 <name>.dump.verify.json，由 listBackups 回读。

export const sidecarPathOf = file => `${file}.verify.json`

export function readSidecar (file) {
  try {
    const p = sidecarPathOf(file)
    if (!fs.existsSync(p)) return null
    const s = JSON.parse(fs.readFileSync(p, 'utf8'))
    const st = fs.statSync(file)
    // 文件被换过（大小/时间对不上）则这份结论作废
    if (s.size !== st.size || s.mtime_ms !== Math.round(st.mtimeMs)) return null
    return s
  } catch {
    return null
  }
}

async function writeSidecar (file, verify, sha256) {
  const st = fs.statSync(file)
  const payload = {
    name: path.basename(file),
    size: st.size,
    mtime_ms: Math.round(st.mtimeMs),
    sha256: sha256 || await hashFile(file),
    checked_at: new Date().toISOString(),
    ...verify
  }
  fs.writeFileSync(sidecarPathOf(file), JSON.stringify(payload, null, 2), { mode: 0o600 })
  return payload
}

/** 生成备份后立刻校验并写结论；校验失败视为本次备份失败。
 *  也可对已有备份补做校验（界面「校验」按钮、恢复前强制校验）。
 */
export async function verifyAndStamp (file, sha256 = null, options = {}) {
  const prev = readSidecar(file)
  let verify
  try {
    verify = await verifyFullBackup(file, options)
  } catch (e) {
    // 校验工具本身挂了（缺 pg_restore 等）：文件仍在，但必须标红，不能装作通过
    verify = { ok: false, tables: 0, total_rows: 0, rows: {}, missing: [], no_data: [], recreated: [], problems: [`校验执行失败：${e.message}`], error: String(e.message) }
  }
  // 文件本身没动（readSidecar 已核对 size/mtime）且此前校验通过：临时性的校验工具失败
  // 不覆盖原有通过结论；本次 verify 仍返回给调用方，由调用方决定是否拒绝恢复。
  if (prev?.ok && !verify.ok) return verify
  await writeSidecar(file, verify, sha256)
  return verify
}

/** 校验结论给前端/日志用的一句话 */
export function verifySummary (v) {
  if (!v) return '未校验'
  if (v.ok) {
    const extra = v.recreated?.length
      ? `（${v.recreated.length} 张后加表将在恢复后自动补建：${v.recreated.slice(0, 5).join('、')}）`
      : ''
    return `全量通过 ${v.tables} 表 / ${v.total_rows} 行${extra}`
  }
  return `全量失败：${(v.problems || []).slice(0, 2).join('；') || '未知原因'}`
}


/**
 * 恢复：用 pg_restore 覆盖当前库。
 * 高风险操作，调用方（api.js）已有管理员门禁；这里再做一次自备份留底。
 */
export async function restoreDatabase (file, { preverified = false, entries = null, verify: preverifiedVerify = null } = {}) {
  // api.js 传的可能是绝对路径，统一取 basename 再走路径校验
  const name = path.basename(String(file || ''))
  const safe = safeBackupPath(name)
  if (!safe) throw new Error('备份文件不存在或路径非法')
  let entryCount = entries
  let verified = preverifiedVerify
  if (!preverified) {
    const info = await inspectBackup(safe)
    entryCount = info.entries
    // 恢复前强制全量校验：挡住"把一份只有结构没有数据的残缺 dump 覆盖生产"这类事故
    const verify = await verifyAndStamp(safe)
    if (!verify.ok) throw new Error(`备份未通过全量校验，拒绝恢复：${verifySummary(verify)}`)
    verified = verify
  }
  // 目标从生成 safety 前就 pin 住；新留底也 pin，且跨进程 marker 让 cleanup 整轮跳过。
  pinBackup(name)
  let safety = null
  try {
    // 留底期间不能清理过期备份；同时标记“恢复中”，让 cron/其它 worker 的 create/cleanup 拒绝。
    safety = await createBackup('pre-restore', { skipCleanup: true })
    pinBackup(safety.name)
    beginRestore({ phase: 'pg_restore', target: name, safety: safety.name })
    const { env, connArgs } = dumpEnv()
    try {
      // --single-transaction：整个恢复包在一个事务里完成，中途任一步失败则全回滚。
      // 不加的话 --clean 逐表 DROP 后失败会把库留在「一半表没了」的状态。
      await execFileAsync('pg_restore', ['--clean', '--if-exists', '--no-owner', '--single-transaction', ...connArgs, safe],
        { env, timeout: RESTORE_TIMEOUT_MS })
    } catch (e) {
      // pg_restore 事务失败即回滚；marker 在本次进程可恢复时清掉，进程崩溃则留给启动恢复收尾。
      clearRestoreMarker()
      const detail = String(e?.stderr || e?.message || e).trim()
      throw new Error(`恢复失败：${detail.split('\n').filter(Boolean).slice(-6).join(' | ').slice(0, 500)}`)
    }
    // pg_restore 已提交：数据库回到备份时点，但本机/客户端旧进度不能继续算数。立即轮换恢复代际。
    // marker 暂不删除，由 api.js 在清会话+结构迁移完成后统一 finally 清理；中途崩溃由启动收尾。
    rotateDataEpoch(`pg_restore:${name}`)
  } finally {
    unpinBackup(name)
    if (safety) unpinBackup(safety.name)
  }
  // api.js 按契约读 r.info.schema_version 与 r.safety.name，两个都必须给。
  // schema_version 用真实 TOC 条目数，不再是硬编码的 'PG'（那个值没有信息量）。
  return {
    ok: true,
    safety,
    safety_backup: safety.name,
    info: { schema_version: `PG·${entryCount == null ? (await inspectBackup(safe)).entries : entryCount}` },
    verify: { ok: verified.ok, tables: verified.tables, total_rows: verified.total_rows },
    verify_summary: verifySummary(verified)
  }
}

/**
 * 回滚到恢复前自动另存的 safety 备份（不再生成新的 safety，避免递归）。
 * 只在恢复后的迁移失败时由 api.js 调用；失败信息里带上手工回滚文件名。
 */
export async function rollbackToSafety (file) {
  const name = path.basename(String(file || ''))
  const safe = safeBackupPath(name)
  if (!safe) throw new Error('回滚备份文件不存在或路径非法')
  const { env, connArgs } = dumpEnv()
  pinBackup(name)
  try {
    await execFileAsync('pg_restore', ['--clean', '--if-exists', '--no-owner', '--single-transaction', ...connArgs, safe],
      { env, timeout: RESTORE_TIMEOUT_MS })
  } catch (e) {
    const detail = String(e?.stderr || e?.message || e).trim()
    throw new Error(`回滚失败：${detail.split('\n').filter(Boolean).slice(-6).join(' | ').slice(0, 500)}`)
  } finally {
    unpinBackup(name)
  }
  rotateDataEpoch(`rollback:${name}`)
  return { ok: true, name: path.basename(safe) }
}

/**
 * 服务器端备份留存：所有 .dump 超过 RETENTION_DAYS 天一律删除。
 * 硬规则：**永远保留最新的一份**，哪怕它已经过期——清理策略不该把 backups/ 清空。
 * 另：双格式导出的 zip 中转包功能已下线，页面再也看不到它，一并清掉。
 */
export function cleanupExpiredBackups ({ now = Date.now(), retentionDays = RETENTION_DAYS } = {}) {
  const out = { removed: [], failed: [], retentionDays, skipped: '' }
  if (restoreInProgress()) { out.skipped = '恢复进行中/上次恢复待收尾，清理暂停'; return out }
  if (!fs.existsSync(BACKUP_DIR)) return out
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000
  // 注意：变量名不能叫 all，会把 db.js 导入的 all() 遮住（全量校验在用）
  const entries = fs.readdirSync(BACKUP_DIR).filter(safeName)

  const dumps = []
  for (const f of entries) {
    if (!f.endsWith('.dump')) continue
    const p = path.join(BACKUP_DIR, f)
    if (path.dirname(p) !== BACKUP_DIR) continue
    try {
      const side = readSidecar(p)
      dumps.push({ f, p, mtimeMs: fs.statSync(p).mtimeMs, verified: !!side?.ok })
    } catch {}
  }
  // 只把“已完成且校验通过”的最新一份作为保留基线；半成品/损坏档不能挤掉唯一好备份。
  const newestVerified = dumps.filter(d => d.verified).reduce((a, b) => (!a || b.mtimeMs > a.mtimeMs ? b : a), null)
  for (const d of dumps) {
    if (d.mtimeMs >= cutoff) continue
    if (PINNED_BACKUPS.has(d.f)) continue
    if (newestVerified && d.f === newestVerified.f) continue
    try {
      fs.unlinkSync(d.p)
      // 旁挂的全量校验结论跟着走，否则 backups/ 里会积一堆孤儿 .verify.json
      try { fs.unlinkSync(sidecarPathOf(d.p)) } catch {}
      out.removed.push(d.f)
    } catch { out.failed.push(d.f) }
  }

  // 崩溃遗留的隐藏 .part 临时件：同样只清过期项（给正在写的新件留时间）。
  for (const f of fs.readdirSync(BACKUP_DIR)) {
    if (!f.startsWith('.') || !f.endsWith('.part')) continue
    const p = path.join(BACKUP_DIR, f)
    if (path.dirname(p) !== BACKUP_DIR) continue
    try {
      if (fs.statSync(p).mtimeMs < cutoff) { fs.unlinkSync(p); out.removed.push(f) }
    } catch {}
  }

  for (const f of entries) {
    if (!/^wms-backup-.+\.zip$/.test(f)) continue
    const p = path.join(BACKUP_DIR, f)
    if (path.dirname(p) !== BACKUP_DIR) continue
    try { fs.unlinkSync(p); out.removed.push(f) } catch { out.failed.push(f) }
  }

  // 孤儿结论（对应 dump 已不在）也清掉
  for (const f of entries) {
    if (!f.endsWith('.dump.verify.json')) continue
    const p = path.join(BACKUP_DIR, f)
    if (!fs.existsSync(p.replace(/\.verify\.json$/, ''))) {
      try { fs.unlinkSync(p) } catch {}
    }
  }

  if (out.removed.length) console.log(`[backup] 已清理 ${out.removed.length} 个过期文件：${out.removed.slice(0, 5).join(', ')}`)
  return out
}

/** 启动时调用：建目录 + 立刻执行一次留存清理（避免长期不登录就永不清理） */
export function initBackup () {
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') { try { fs.chmodSync(BACKUP_DIR, 0o700) } catch {} }
  return cleanupExpiredBackups()
}

/** 云端不做「清库重置」；保留同名函数并明确拒绝，避免误触。 */
export async function resetDatabase () {
  throw new Error('云端版本不支持重置数据库，请联系管理员通过 pg_restore 恢复')
}
