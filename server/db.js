// ============================================================
// 仓储管理系统 · PostgreSQL 数据库层（node-postgres）
//   - 数量以 ×10000 整数（BIGINT）记账，杜绝浮点误差
//   - 流水只 INSERT，余额同事务物化
//   - 默认允许 OH 负库存（meta.allow_negative_stock）
//   - 口令 PBKDF2 哈希，绝不存明文
// 全新库用 server/schema.postgres.sql 建表；启动/恢复只由 migrateCompat 幂等补齐结构。
// ============================================================
import pg from 'pg'
import crypto from 'node:crypto'
import { promisify } from 'node:util'
import fs from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { ApiError, nowIso, makeDocNo, fmtQty } from './domain.js'
import { getDataEpoch, recoverInterruptedRestore, clearRestoreMarker } from './instance-state.js'
import { ensureAssetPerfSchema, ensureAssetReviewQueue, ensureAssetV2Schema, cleanupRemovedAssetRecords } from './asset-schema.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(__dirname, '..')

const CONNECTION_STRING = process.env.DATABASE_URL || ''
if (!CONNECTION_STRING) {
  console.error('[db] 缺少 DATABASE_URL，例如：postgresql://wms:<密码>@127.0.0.1:5432/wms')
}
export const pool = new pg.Pool({
  connectionString: CONNECTION_STRING,
  max: Number(process.env.PG_POOL_MAX || 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  // 交互业务连接的三类硬时限：前端 30s abort 不会取消已到达 PostgreSQL 的查询，必须由服务端兜底。
  // 备份/恢复的外部 pg_dump、pg_restore 子进程不继承这些设置，使用独立长时策略。
  statement_timeout: Math.max(1000, Number(process.env.PG_STATEMENT_TIMEOUT_MS || 30000)),
  query_timeout: Math.max(1000, Number(process.env.PG_QUERY_TIMEOUT_MS || (Number(process.env.PG_STATEMENT_TIMEOUT_MS || 30000) + 5000))),
  lock_timeout: Math.max(1000, Number(process.env.PG_LOCK_TIMEOUT_MS || 5000)),
  idle_in_transaction_session_timeout: Math.max(5000, Number(process.env.PG_IDLE_TX_TIMEOUT_MS || 60000))
})
pool.on('error', e => console.error('[pg pool error]', e?.message || e))

// ============================================================
// 口令哈希（PBKDF2 + 随机盐）。
// 存储格式：pbkdf2$<iterations>$<saltHex>$<hashHex>
// ============================================================
const PIN_ITERATIONS = 210000
const PIN_KEYLEN = 32
const PIN_DIGEST = 'sha256'

// pbkdf2 必须走异步：210000 次迭代在 2核2G 机器上单次约 60–120ms，同步版本会阻塞
// 整个事件循环——开班时几个人同时登录，所有人的请求都排在这一核后面，集体卡顿。
// 异步版由 libuv 线程池执行，期间其它请求照常处理。
const pbkdf2 = promisify(crypto.pbkdf2)

export async function hashPin (pin) {
  const salt = crypto.randomBytes(16)
  const hash = await pbkdf2(String(pin), salt, PIN_ITERATIONS, PIN_KEYLEN, PIN_DIGEST)
  return `pbkdf2$${PIN_ITERATIONS}$${salt.toString('hex')}$${hash.toString('hex')}`
}

export async function verifyPin (pin, stored) {
  // v1.0.62：只接受 pbkdf2 哈希。旧明文行一律按失败处理，须由管理员重置口令；
  // 不再保留任何可绕过慢哈希的明文比较分支。
  if (!stored || !String(stored).startsWith('pbkdf2$')) return false
  const [, it, saltHex, hashHex] = String(stored).split('$')
  const iterations = Number(it)
  if (!iterations || !saltHex || !hashHex) return false
  const expected = Buffer.from(hashHex, 'hex')
  const actual = await pbkdf2(String(pin), Buffer.from(saltHex, 'hex'), iterations, expected.length, PIN_DIGEST)
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

// ============================================================
// 占位符转换：业务 SQL 书写 ?，执行前统一转 PostgreSQL 的 $1/$2…
// 用状态机跳过单引号字符串内的 ?，避免误替换（如 note LIKE '%?%'）。
// ============================================================
export function toPgPlaceholders (sqlInput, args = null) {
  const sql = String(sqlInput)
  let out = '', n = 0
  const native = new Set()
  const copyQuoted = (start, quote, backslash = false) => {
    let j = start + 1
    while (j < sql.length) {
      if (backslash && sql[j] === '\\') { j += 2; continue }
      if (sql[j] === quote) {
        if (sql[j + 1] === quote) { j += 2; continue }
        j++; break
      }
      j++
    }
    out += sql.slice(start, j)
    return j
  }
  for (let i = 0; i < sql.length;) {
    const ch = sql[i]
    if (ch === '-' && sql[i + 1] === '-') {
      let j = i + 2
      while (j < sql.length && sql[j] !== '\n' && sql[j] !== '\r') j++
      out += sql.slice(i, j); i = j; continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      let j = i + 2, depth = 1
      while (j < sql.length && depth) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2 }
        else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2 }
        else j++
      }
      out += sql.slice(i, j); i = j; continue
    }
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'") {
      out += ch; i = copyQuoted(i + 1, "'", true); continue
    }
    if (ch === "'") { i = copyQuoted(i, "'"); continue }
    if (ch === '"') { i = copyQuoted(i, '"'); continue }
    if (ch === '$') {
      const prev = i > 0 ? sql[i - 1] : ''
      const dm = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (dm && !/[A-Za-z0-9_$]/.test(prev)) {
        const end = sql.indexOf(dm[0], i + dm[0].length)
        const j = end < 0 ? sql.length : end + dm[0].length
        out += sql.slice(i, j); i = j; continue
      }
      const nm = /^\$(\d+)/.exec(sql.slice(i))
      if (nm) { native.add(Number(nm[1])); out += nm[0]; i += nm[0].length; continue }
    }
    if (ch === '?') { out += '$' + (++n); i++; continue }
    out += ch; i++
  }
  if (n > 0 && native.size > 0) throw new Error('SQL 不能混用 ? 与原生 $n 占位符')
  if (args) {
    const refs = n > 0 ? new Set(Array.from({ length: n }, (_, i) => i + 1)) : native
    const missing = []
    for (let i = 1; i <= args.length; i++) if (!refs.has(i)) missing.push(i)
    if (refs.size !== args.length || missing.length || [...refs].some(x => x < 1 || x > args.length)) {
      throw new Error(`SQL 占位符与参数数不符：占位符编号=[${[...refs].sort((a,b)=>a-b)}]，参数数=${args.length}`)
    }
  }
  return out
}

// 事务上下文：withTx 把当前事务的 client 注入这里，所有模块级 all/get/run 自动路由到它。
// 这样 api.js 里 16 处 withTx(async () => { ... }) 无需改回调签名（它们都不接收 tx 参数），
// 回调内用模块级函数发出的查询就自动落在该事务连接上，BEGIN/COMMIT/ROLLBACK 才真正生效。
// nextDocNo 走这里（事务级 advisory lock），锁随当前事务 COMMIT 自动释放；
// 早期用独立连接的会话级锁，会在 insert 前就解锁 —— 并发时撞单号，见 nextDocNo 注释。
const txCtx = new AsyncLocalStorage()

function execOnTxOrPool (sql, args) {
  const c = txCtx.getStore()
  return c ? c.query(sql, args) : pool.query(sql, args)
}

/** 返回行数组 */
export async function all (sql, ...args) {
  const r = await execOnTxOrPool(toPgPlaceholders(sql, args), args)
  return r.rows
}
/** 返回第一行或 undefined */
export async function get (sql, ...args) {
  const r = await execOnTxOrPool(toPgPlaceholders(sql, args), args)
  return r.rows[0]
}
/**
 * 执行写入，返回 { changes, rows, lastInsertRowid } 统一结果形状。
 * lastInsertRowid 来自 RETURNING id（调用方用它取新插入行 id）。
 * PG 需要 RETURNING id；这里对 INSERT 自动补上，使业务代码无需改动。
 */
// 无 id 列的表：INSERT 后不能补 RETURNING id，否则 PG 报 column "id" does not exist。
// 判定依据是 DDL 里有没有 id 列（复合主键或业务键），不是"这张表重不重要"。
// 曾漏掉 period_opening / period_anchors（复合主键），导致关期在建这两张表时 100% 报
// 42703 并整单回滚 —— 而关期是期末流程的最后一步，前面所有盘点都白做。
// 现在由 assertIdContract() 在启动时与真实表结构交叉校验，再也不会静默漏掉。
const TABLES_WITHOUT_ID = new Set([
  'meta',
  'sku_parents',
  'stock_balance',
  'stock_monitor',
  'period_opening',
  'period_anchors',
  'asset_seq'
])

function prepareExec (sql, args) {
  const converted = toPgPlaceholders(sql, args)
  const isInsert = /^\s*INSERT\b/i.test(sql)
  const hasReturning = /\bRETURNING\b/i.test(sql)
  const m = sql.match(/^\s*INSERT\s+INTO\s+([a-z_]+)/i)
  const noId = m && TABLES_WITHOUT_ID.has(m[1].toLowerCase())
  return isInsert && !hasReturning && !noId
    ? converted.replace(/;\s*$/, '') + ' RETURNING id'
    : converted
}
function packResult (r) {
  return { changes: r.rowCount, rows: r.rows, lastInsertRowid: r.rows?.[0]?.id ?? null }
}
export async function run (sql, ...args) {
  return packResult(await execOnTxOrPool(prepareExec(sql, args), args))
}

/**
 * 启动自检：TABLES_WITHOUT_ID 必须与真实表结构一致。
 *
 * prepareExec 会根据这个集合决定是否给 INSERT 追加 RETURNING id。集合漏一张表，
 * 后果不是"查询变慢"，而是那张表的写入全线 42703 —— 而且只有走到那条业务路径才爆，
 * 平时静默。与其等用户点到最后一步才 500，不如让进程起不来。
 *
 * 判据双向校验：有 id 列却写在"无 id"集合里，或没有 id 列却不在集合里，都算不一致。
 */
export async function assertIdContract () {
  const withIdRows = await all(`SELECT table_name FROM information_schema.columns
                                 WHERE table_schema = 'public' AND column_name = 'id'`)
  const withId = new Set(withIdRows.map(r => String(r.table_name)))
  const tableRows = await all(`SELECT table_name FROM information_schema.tables
                                WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)
  const bad = tableRows
    .map(r => String(r.table_name))
    .filter(t => !withId.has(t) !== TABLES_WITHOUT_ID.has(t)) // 异或：两边必须恰好一边为真
  if (bad.length) {
    throw new Error(
      `表 ${bad.join('、')} 的 id 列与 db.js 的 TABLES_WITHOUT_ID 白名单不一致。` +
      `继续运行会在写入时报 column "id" does not exist，请先修正白名单再启动。`
    )
  }
}

/**
 * schema.postgres.sql 里声明的表清单。
 *
 * 为什么不维护一份 EXPECTED_TABLES 常量：常量靠人抄，加表时漏抄 = 校验永远绿、
 * 实际少一张表。DDL 是加表时必然要改的地方，直接读它才是单一事实来源。
 * 反过来，DDL 里写了但库没建成（迁移漏跑、建表失败回滚）也会被这条比对抓出来。
 */
export function schemaTableNames () {
  let sql = ''
  try {
    // 与 db.js 同目录：不依赖 ROOT，自检脚本把 server/ 拷到临时目录也能读到同一份 DDL
    sql = fs.readFileSync(path.join(__dirname, 'schema.postgres.sql'), 'utf8')
  } catch {
    return new Set() // DDL 不在（裁剪过的部署包）：跳过这项比对，不影响其余校验
  }
  // 先去掉 -- 行注释，避免注释里的示例建表被当成真表
  const body = sql.replace(/--[^\n]*/g, '')
  const names = new Set()
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?["']?([A-Za-z_][A-Za-z0-9_]*)["']?/gi
  let m
  while ((m = re.exec(body))) names.add(m[1].toLowerCase())
  return names
}

/**
 * 异步事务：同一 client 上 BEGIN/COMMIT/ROLLBACK，成功后释放。
 * 关键：用 txCtx.run 把 client 注入 async 上下文，回调内的模块级 all/get/run
 * （含 applyLedger / reverseNetEntries / audit 间接调用）全部自动落到同一连接。
 * 传 tx 对象给回调仅为兼容显式用法；16 处调用点都不接收它，靠 ALS 生效。
 */
export async function withTx (fn) {
  const client = await pool.connect()
  let failure = null
  try {
    await client.query('BEGIN')
    const tx = {
      all: async (sql, ...args) => (await client.query(toPgPlaceholders(sql), args)).rows,
      get: async (sql, ...args) => (await client.query(toPgPlaceholders(sql), args)).rows[0],
      run: async (sql, ...args) => packResult(await client.query(prepareExec(sql), args)),
      client
    }
    const result = await txCtx.run(client, () => fn(tx))
    await client.query('COMMIT')
    return result
  } catch (e) {
    failure = e
    // ROLLBACK 自身也可能失败（连接已断 / 服务端终止事务）：绝不能让它覆盖原始错误，
    // 否则调用方拿到的是「ROLLBACK 失败」而不是真正的业务异常。
    try {
      await client.query('ROLLBACK')
    } catch (rbErr) {
      console.error('[withTx] ROLLBACK failed:', rbErr?.message || rbErr)
    }
    throw e
  } finally {
    // 把错误交给连接池：带错误的 release 会销毁连接（而不是还回池里给下一个请求继续用坏连接）
    client.release(failure || undefined)
  }
}

/**
 * 旧库兼容：给已存在的非首期补齐缺失的开期快照。
 *
 * 背景：早期版本只写了 periods（或老库升级时），没有留下
 * period_anchors / period_opening。当前 openNextPeriod 本身已正确写入这两张表；
 * 这里只修复「已经开出来、但快照为空」的历史期间，幂等，不触碰已有快照。
 *
 * 口径与 openNextPeriod 的期初冻结一致：
 *   · 锚点 = 上一期间全部已确认盘点单（每库位一张）；
 *   · 期初 = 上期各盘点单「实盘数」+ 上期人工盘点调整单差额（不含自动差额凭证，避免重复）；
 *   · 只落非零行，source_stocktake_id 指向该库位的期末盘点单。
 * 本期（开期之后）的调整不会写回已冻结的期初。
 */
export async function backfillLegacyPeriodSnapshots () {
  const pending = await all(`SELECT p.id, p.seq FROM periods p
    WHERE p.seq > 1 AND (
      NOT EXISTS (SELECT 1 FROM period_anchors a WHERE a.period_id = p.id)
      OR NOT EXISTS (SELECT 1 FROM period_opening o WHERE o.period_id = p.id)
    )
    ORDER BY p.seq`)
  if (!pending.length) return []
  return withTx(async () => {
    const healed = []
    for (const row of pending) {
      const periodId = Number(row.id)
      const seq = Number(row.seq)
      const prev = await get('SELECT id, seq FROM periods WHERE seq = ?', seq - 1)
      if (!prev) continue
      const prevId = Number(prev.id)
      const anchors = await all(`SELECT id, loc_id FROM documents
        WHERE doc_type = 'PDD' AND status = 'confirmed' AND period_id = ? ORDER BY loc_id, id`, prevId)
      if (!anchors.length) continue // 没有上期已确认盘点单可作依据时宁可保持空白，也不编造快照

      const anchorCount = Number((await get('SELECT COUNT(*) AS c FROM period_anchors WHERE period_id = ?', periodId))?.c || 0)
      const openingCount = Number((await get('SELECT COUNT(*) AS c FROM period_opening WHERE period_id = ?', periodId))?.c || 0)
      if (anchorCount && openingCount) continue

      const prevLines = await all(`SELECT dl.document_id, dl.loc_id, dl.sku_id, dl.counted_qty_i
        FROM doc_lines dl JOIN documents d ON d.id = dl.document_id
        WHERE d.doc_type = 'PDD' AND d.status = 'confirmed' AND d.period_id = ?`, prevId)
      const countedByDoc = new Map()
      const openingByKey = new Map()
      for (const l of prevLines) {
        const did = Number(l.document_id)
        if (l.counted_qty_i != null) countedByDoc.set(did, (countedByDoc.get(did) || 0) + 1)
        if (l.counted_qty_i == null) continue
        const key = `${Number(l.loc_id)}|${Number(l.sku_id)}`
        openingByKey.set(key, (openingByKey.get(key) || 0) + Number(l.counted_qty_i))
      }
      const manualRows = await all(`SELECT dl.loc_id, dl.sku_id, SUM(dl.qty_i) AS qty_i
        FROM doc_lines dl JOIN documents d ON d.id = dl.document_id
        WHERE d.doc_type = 'PDTZD' AND d.auto_generated = FALSE AND d.status = 'confirmed'
          AND d.period_id = ?
        GROUP BY dl.loc_id, dl.sku_id`, prevId)
      for (const r of manualRows) {
        const key = `${Number(r.loc_id)}|${Number(r.sku_id)}`
        openingByKey.set(key, (openingByKey.get(key) || 0) + Number(r.qty_i || 0))
      }

      let anchorsAdded = 0
      let openingAdded = 0
      if (!anchorCount) {
        for (const a of anchors) {
          await run(`INSERT INTO period_anchors (period_id, loc_id, stocktake_id, counted_lines)
            VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          periodId, Number(a.loc_id), Number(a.id), countedByDoc.get(Number(a.id)) || 0)
          anchorsAdded++
        }
      }
      if (!openingCount) {
        const anchorByLoc = new Map(anchors.map(a => [Number(a.loc_id), Number(a.id)]))
        for (const [key, qty] of openingByKey) {
          if (!qty) continue
          const [locId, skuId] = key.split('|').map(Number)
          await run(`INSERT INTO period_opening (period_id, sku_id, loc_id, qty_i, source_stocktake_id)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          periodId, skuId, locId, qty, anchorByLoc.get(locId) ?? null)
          openingAdded++
        }
      }
      if (anchorsAdded || openingAdded) healed.push({ period_id: periodId, seq, anchors_added: anchorsAdded, opening_added: openingAdded })
    }
    return healed
  })
}

/**
 * 池代号 → stock_balance 列名。
 * 【v1.0.31 需求方 2026-12-08】键是 database 里的真实取值（'PO'/'OH'/'SO'，历史流水也这么存），
 * 值也是真实的列名（po_i/oh_i/so_i）。**不要改成中文或新名字**——改了就要迁移生产库。
 * 界面上显示成「待入库数量 / 可用库存 / 已分配数量」，翻译在 src/core/format.js。
 */
const POOL_COL = { PO: 'po_i', OH: 'oh_i', SO: 'so_i' }

/**
 * 唯一允许改库存的入口：流水只 INSERT，余额同事务双写。
 * 默认允许 OH 转负；meta.allow_negative_stock='0' 恢复原子防负。
 * q 参数为 withTx 的 tx；缺省用全局池（调用方需自行包事务）。
 */
export async function applyLedger ({ documentId, lineId = null, deltas, reason, at, actor }, q = null) {
  const dbq = q || { all, get, run }
  const allowNegative = (await dbq.get("SELECT value FROM meta WHERE key = 'allow_negative_stock'"))?.value !== '0'
  for (const d of deltas) {
    if (!d.delta) continue
    if (!d.sku || !d.loc || !POOL_COL[d.pool]) throw new ApiError('流水参数不完整')
    await dbq.run(`INSERT INTO stock_balance (sku_id, loc_id, po_i, oh_i, so_i) VALUES ($1,$2,0,0,0)
                   ON CONFLICT (sku_id, loc_id) DO NOTHING`, d.sku, d.loc)
    if (d.pool === 'OH') {
      if (allowNegative) {
        await dbq.run('UPDATE stock_balance SET oh_i = oh_i + $1 WHERE sku_id = $2 AND loc_id = $3', d.delta, d.sku, d.loc)
      } else {
        // SQL 只有 $1/$2/$3 三个占位符（$1 重复使用），参数也必须正好三个。
        // 旧代码把 d.delta 传了两遍，PG 报 "bind message supplies 4 parameters, but prepared
        // statement requires 3"。默认 allow_negative_stock='1' 走不到这里，所以线上一直没发现 ——
        // 一旦切回 '0' 想恢复原子防负，所有 OH 操作会全线 500。
        const r = await dbq.run(
          'UPDATE stock_balance SET oh_i = oh_i + $1 WHERE sku_id = $2 AND loc_id = $3 AND oh_i + $1 >= 0',
          d.delta, d.sku, d.loc
        )
        if (r.changes === 0) {
          const s = await dbq.get('SELECT name FROM skus WHERE id = $1', d.sku)
          const l = await dbq.get('SELECT name FROM locations WHERE id = $1', d.loc)
          throw new ApiError(`「${s?.name ?? d.sku} @ ${l?.name ?? d.loc}」在手库存不足，已拒绝本次操作（变动 ${fmtQty(d.delta)}）`)
        }
      }
    } else {
      await dbq.run(`UPDATE stock_balance SET ${POOL_COL[d.pool]} = ${POOL_COL[d.pool]} + $1 WHERE sku_id = $2 AND loc_id = $3`,
        d.delta, d.sku, d.loc)
    }
    await dbq.run(`INSERT INTO stock_ledger (document_id, line_id, sku_id, loc_id, pool, delta_i, reason, at, actor)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      documentId, lineId, d.sku, d.loc, d.pool, d.delta, reason, at, actor)
  }
}

// 净额白名单：用于悬置/作废/草稿编辑回滚。必须包含所有反向流水。
// 与 api.js 的 SUBSTANTIVE_ACTION_REASONS 不同——那一个是挑代表行用的，不含反向。
const NET_ENTRY_REASONS = "'doc_create','transfer_reapply','draft_edit_apply','draft_edit_reverse','suspend_reverse','void_reverse'"

export async function netEntryDeltas (documentId) {
  return all(`SELECT sku_id AS sku, loc_id AS loc, pool, SUM(delta_i) AS delta
              FROM stock_ledger
              WHERE document_id = ? AND reason IN (${NET_ENTRY_REASONS})
              GROUP BY sku_id, loc_id, pool`, documentId)
}

export async function reverseNetEntries ({ documentId, reason, at, actor }, q = null) {
  const net = await netEntryDeltas(documentId)
  await applyLedger({
    documentId,
    deltas: net.map(r => ({ sku: r.sku, loc: r.loc, pool: r.pool, delta: -Number(r.delta) })),
    reason, at, actor
  }, q)
}

export async function audit (actor, action, entity, entityId, detail = {}) {
  await run('INSERT INTO audit_log (at, actor, action, entity, entity_id, detail) VALUES ($1,$2,$3,$4,$5,$6)',
    nowIso(), actor, action, entity, String(entityId ?? ''), JSON.stringify(detail))
}

/**
 * 生成不撞号的单号：同类型同秒从 001 递增。
 *
 * v1.0.10 修法（两个 bug 一起解）：
 * ① 旧实现用独立连接的**会话级** pg_advisory_lock，在 nextDocNo 返回时（finally）
 *    就解锁，而外层 withTx 还没 COMMIT。并发事务 B 拿锁后 SELECT 看不到 A 未提交
 *    的单号，算出同一个 seq → INSERT 撞 doc_no UNIQUE → 500。
 *    改用**事务级** pg_advisory_xact_lock：锁随 COMMIT/ROLLBACK 自动释放，
 *    B 会等 A 提交后才 SELECT，自然看到已占用的号。
 * ② 旧实现额外 pool.connect()，每个建单事务占 2 个连接；PG_POOL_MAX=10 时
 *    10 个并发建单就能把连接池自锁死。现在走模块级 run()/all()，
 *    靠 ALS 自动落到当前事务连接上，不再多占连接。
 *
 * 前提：所有调用点都在 withTx 内（api.js 建单与盘点调整单两处），已核实。
 */
export async function nextDocNo (docType, at = nowIso()) {
  const prefix = `${docType}${makeDocNo(docType, at, 0).slice(docType.length, docType.length + 14)}`
  // 两参数 advisory lock：(显式命名空间+单据类型, UTC 秒)。不再用32位哈希，类型间不会撞键；
  // 同类型同秒仍严格串行，不同类型或不同秒互不阻塞。
  const typeKey = { RKD: 1, CKD: 2, DHD: 3, ZHD: 4, PDD: 5, PDTZD: 6 }[docType]
  if (!typeKey) throw new Error(`未知单据类型，无法生成单号锁：${docType}`)
  const second = Math.floor(new Date(at).getTime() / 1000)
  if (!Number.isSafeInteger(second) || second < 0 || second > 2_147_483_647) throw new Error(`单据时间不合法，无法生成单号：${at}`)
  // run()/all() 经 ALS 落在当前事务连接；锁在 COMMIT 时才释放，覆盖到 INSERT 之后。
  await run('SELECT pg_advisory_xact_lock(?, ?)', 761_100 + typeKey, second)
  const rows = await all('SELECT doc_no FROM documents WHERE doc_no LIKE ?', prefix + '%')
  let seq = 1
  const used = new Set(rows.map(r => r.doc_no.slice(prefix.length)))
  while (used.has(String(seq).padStart(3, '0'))) seq++
  return makeDocNo(docType, at, seq)
}

// ============================================================
// 空库初始化：仅创建管理员/观察者与首个期间，不造演示数据。
// ============================================================
export async function ensureSeed () {
  // 判据必须是「库里有没有管理员」，不能是「有没有叫 admin 的账号」：
  // admin 被改名后（账号列表支持改自己的账号名），旧判据会在下次重启时
  // 又造出一个多余的管理员账号，留下弱口令后门。
  const admin = await get("SELECT id FROM users WHERE role = 'admin' LIMIT 1")
  if (admin) return

  // 空库首次启动的口令绝不写死：
  // 优先读 WMS_BOOTSTRAP_PIN（部署时可固定），否则生成随机初始口令，
  // 只在本次启动日志里打印一次。两个种子账号是系统引导账号（pin_is_default=FALSE），
  // 不进入首次登录强制改密；管理员登录后应自行修改口令。
  const bootstrapPin = String(process.env.WMS_BOOTSTRAP_PIN || '').trim()
  if (bootstrapPin && bootstrapPin.length < 8) {
    throw new Error('WMS_BOOTSTRAP_PIN 至少 8 位')
  }
  const initialPin = bootstrapPin || crypto.randomBytes(9).toString('base64url')
  const generatedPin = !bootstrapPin

  const at = nowIso()
  const shanghaiMidnight = new Date(Date.now() + 8 * 3600 * 1000)
  shanghaiMidnight.setUTCHours(0, 0, 0, 0)
  const startAt = new Date(shanghaiMidnight.getTime() - 8 * 3600 * 1000).toISOString()
  await withTx(async tx => {
    // pin_is_default 是 BOOLEAN NOT NULL：字面量 1/0 会被 PG 判为 integer 与 boolean 不匹配，
    // 这里必须用 FALSE 字面量。种子账号是引导账号，不设「待改密」。
    await tx.run('INSERT INTO users (username, display_name, role, pin, pin_is_default) VALUES ($1,$2,$3,$4,FALSE)',
      'admin', '管理员', 'admin', await hashPin(initialPin))
    await tx.run('INSERT INTO users (username, display_name, role, pin, pin_is_default) VALUES ($1,$2,$3,$4,FALSE)',
      'viewer', '观察员（只读）', 'viewer', await hashPin(initialPin))
    const p = await tx.run(
      `INSERT INTO periods (seq, start_at, end_at, opened_at, status, note)
       VALUES (1, $1, NULL, $2, 'active', '首个期间（云端空库初始化）')`, startAt, at)
    await tx.run("INSERT INTO meta (key, value) VALUES ('seeded', $1)", at)
    await tx.run("INSERT INTO meta (key, value) VALUES ('schema_version', '11')")
    await tx.run("INSERT INTO meta (key, value) VALUES ('allow_negative_stock', '1')")
    await audit('system', 'OPENING_IMPORT', 'period', 1, { mode: 'cloud-empty' })
  })
  if (generatedPin) {
    console.log('')
    console.log('  ⚠ 空库已初始化。下面是初始口令，只显示这一次，请妥善保存并在登录后自行修改：')
    console.log(`     管理员 admin  / ${initialPin}`)
    console.log(`     观察者 viewer / ${initialPin}`)
    console.log('     （如需固定口令，部署时设置环境变量 WMS_BOOTSTRAP_PIN，至少 8 位）')
    console.log('')
  }
}

function splitDdlTopLevel (body) {
  const parts = []
  let cur = '', depth = 0, quote = null
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (quote) {
      cur += ch
      if (ch === quote) {
        if (body[i + 1] === quote) { cur += body[++i] } else quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue }
    cur += ch
  }
  parts.push(cur)
  return parts
}

/**
 * 从 schema.postgres.sql 解析每张表的列定义（原始 DDL 片段）。
 * 仅解析顶层列定义，跳过表级 CONSTRAINT/PRIMARY KEY/UNIQUE/CHECK/FOREIGN KEY。
 */
export function schemaColumnSpecs () {
  let sql = ''
  try {
    sql = fs.readFileSync(path.join(__dirname, 'schema.postgres.sql'), 'utf8')
  } catch {
    return new Map()
  }
  const body = sql.replace(/--[^\n]*/g, '')
  const out = new Map()
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*\(([\s\S]*?)\)\s*;/gi
  let m
  while ((m = re.exec(body))) {
    const table = m[1].toLowerCase()
    const cols = new Map()
    for (const rawEntry of splitDdlTopLevel(m[2])) {
      const entry = rawEntry.trim()
      if (!entry) continue
      if (/^(?:CONSTRAINT|PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY|EXCLUDE)\b/i.test(entry)) continue
      const cm = entry.match(/^["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s+([\s\S]+)$/)
      if (!cm) continue
      cols.set(cm[1].toLowerCase(), cm[2].replace(/\s+/g, ' ').trim())
    }
    out.set(table, cols)
  }
  return out
}

/**
 * DDL 与真实库列级对账：缺表直接报错；缺列按 DDL 定义 ALTER TABLE ADD COLUMN；
 * 补列后仍缺列也直接报错，让上层事务/恢复流程感知失败（不做静默跳过）。
 */
async function reconcileSchemaColumns () {
  const specs = schemaColumnSpecs()
  if (!specs.size) return { added: [], tables: 0 }
  const tableRes = await pool.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)
  const liveTables = new Set((tableRes.rows || []).map(r => String(r.table_name)))
  const colRes = await pool.query(`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public'`)
  const liveCols = new Map()
  for (const r of (colRes.rows || [])) {
    const t = String(r.table_name)
    if (!liveCols.has(t)) liveCols.set(t, new Set())
    liveCols.get(t).add(String(r.column_name))
  }
  const added = []
  for (const [table, cols] of specs) {
    if (!liveTables.has(table)) {
      throw new Error(`数据库缺少表 ${table}，无法自动补建，请检查备份完整性或手工执行 schema.postgres.sql`)
    }
    const have = liveCols.get(table) || new Set()
    for (const [col, def] of cols) {
      if (have.has(col)) continue
      if (/\b(?:PRIMARY\s+KEY|GENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY)\b/i.test(def)) {
        throw new Error(`表 ${table} 缺少主键/标识列 ${col}，无法自动补列`)
      }
      try {
        await pool.query(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${col}" ${def}`)
      } catch (e) {
        throw new Error(`表 ${table} 补列 ${col} 失败：${e?.message || e}`)
      }
      have.add(col)
      added.push(`${table}.${col}`)
    }
    const finalRes = await pool.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`, [table])
    const finalCols = new Set((finalRes.rows || []).map(r => String(r.column_name)))
    const stillMissing = [...cols.keys()].filter(c => !finalCols.has(c))
    if (stillMissing.length) {
      throw new Error(`表 ${table} 补列后仍缺少：${stillMissing.join('、')}`)
    }
  }
  return { added, tables: specs.size }
}

/**
 * 兼容迁移：老库缺列时补齐，IF NOT EXISTS 可重复执行。
 * 启动时跑一次就够；但「从备份恢复」会把表结构换回备份时点，所以那边也要再调一次
 * （见 api.js 的 backupRestore），否则恢复旧备份后 users.banned 不存在，
 * 登录与账号列表会当场 42703，而界面提示的是「恢复成功」。
 */
export const REBUILDABLE_TABLES = new Set([
  // 只允许补建会话态、低风险配置和序号态。drivers、商品/资产照片、资产账等承载业务数据：
  // 旧归档缺这些表必须判定不完整并拒绝恢复，不能让当前库较新的表与旧核心表混成一个库。
  // sku_change_log 是纯追加的资料更改时间线；老库/老归档没有它时补建为空表即可，不影响任何业务数据。
  'sessions', 'portal_items', 'asset_seq', 'sku_change_log', 'asset_stocktakes', 'asset_stocktake_lines', 'asset_item_photos',
  'asset_inspection_reviews'
])
let canonicalDdlCache = null
function canonicalDdl () {
  if (canonicalDdlCache) return canonicalDdlCache
  const raw = fs.readFileSync(path.join(__dirname, 'schema.postgres.sql'), 'utf8')
  // schema 文件是唯一 DDL 真相：去掉行注释后按分号拆成独立语句（本文件无函数体/dollar quote DDL）。
  canonicalDdlCache = raw.replace(/--[^\n]*/g, '').split(';').map(x => x.trim()).filter(Boolean)
  return canonicalDdlCache
}

/**
 * v1.0.82：恢复「管理员发放的初始/重置密码首次登录强制修改」。
 * 历史账号在 v1.0.75 的迁移里被清掉了 pin_is_default，但口令仍是管理员发放的弱默认值（如 000000）；
 * 仅凭标记无法识别。升级后首次启动对所有未标记账号做一次弱默认值比对（PBKDF2 验证哈希），
 * 命中则补标 pin_is_default=TRUE 并作废其存量会话，确保这些账号下一次请求即退出、重新登录时进入强制改密。
 * 完成后在 meta 记标记，后续启动不再重复全表校验；恢复不含该标记的旧备份时会重新执行。
 */
const LEGACY_WEAK_INITIAL_PINS = ['000000']
async function flagLegacyWeakPins () {
  try {
    const marker = await get("SELECT value FROM meta WHERE key = 'legacy_weak_pin_flagged_v1'")
    if (marker) return { flagged: 0, skipped: true }
    const rows = await all('SELECT id, pin, pin_is_default FROM users')
    let flagged = 0
    for (const u of rows) {
      if (u.pin_is_default === true || Number(u.pin_is_default) === 1) continue
      let weak = false
      for (const candidate of LEGACY_WEAK_INITIAL_PINS) {
        if (await verifyPin(candidate, u.pin)) { weak = true; break }
      }
      if (!weak) continue
      await run('UPDATE users SET pin_is_default = TRUE WHERE id = ?', u.id)
      await run('DELETE FROM sessions WHERE user_id = ?', u.id)
      flagged++
    }
    await run(
      "INSERT INTO meta (key, value) VALUES ('legacy_weak_pin_flagged_v1', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      nowIso())
    if (flagged) console.log(`[db] 已将 ${flagged} 个仍使用弱初始密码的历史账号标记为首次登录强制改密，并作废其旧会话`)
    return { flagged, skipped: false }
  } catch (e) {
    console.error('[db] 历史弱初始密码标记失败（不阻断启动）：' + (e?.message || e))
    return { flagged: 0, skipped: false, error: String(e?.message || e) }
  }
}

export async function migrateCompat () {
  const stmts = canonicalDdl()
  const tables = new Map()
  for (const s of stmts) {
    const m = /^CREATE TABLE IF NOT EXISTS\s+([a-z_]+)/i.exec(s)
    if (m) tables.set(m[1].toLowerCase(), s)
  }
  // 只允许自动补建历史备份明确允许缺失的可重建表；核心表缺失必须报错，不能静默造空库。
  for (const name of REBUILDABLE_TABLES) {
    if (!tables.has(name)) throw new Error(`schema 缺少可重建表白名单中的 ${name}`)
    await pool.query(tables.get(name))
  }
  const live = new Set((await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")).rows.map(r => String(r.table_name)))
  const absent = [...tables.keys()].filter(n => !live.has(n))
  if (absent.length) throw new Error(`数据库缺少核心表，拒绝启动/恢复：${absent.join('、')}`)
  // v1.0.62：skus.deleted_at 死列清理。旧备份恢复可能带回该列；只有整列为空才允许删除，
  // 一旦存在非空旧软删除标记立即阻止启动/恢复，绝不静默复活已删除商品或丢数据。
  const legacyCol = await pool.query(`SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='skus' AND column_name='deleted_at'`)
  if (legacyCol.rows.length) {
    const bad = await pool.query('SELECT COUNT(*) AS n FROM skus WHERE deleted_at IS NOT NULL')
    if (Number(bad.rows[0]?.n || 0) > 0) throw new Error('skus.deleted_at 存在非空旧软删除数据，请先人工归档/清理后再升级')
    await pool.query('ALTER TABLE skus DROP COLUMN deleted_at')
  }
  await reconcileSchemaColumns()
  // P1-05：旧库/旧备份的 assets 默认值仍在旧版时，幂等改为未质检/未知并补 NOT VALID 约束（不改历史数据）。
  const assetSchema = await ensureAssetPerfSchema(pool)
  if (assetSchema.added.length) console.log('[db] 已补资产性能约束：' + assetSchema.added.join('、'))
  // 资产模块 v2：旧库从状态机模型迁移到「保管人 + 数量 + 四维」模型（幂等）。
  await ensureAssetV2Schema(pool)
  // 资产模块：不再保留旧版单据/流水与作废记录（幂等清理）。
  const assetCleaned = await cleanupRemovedAssetRecords(pool)
  if (assetCleaned.docs || assetCleaned.lines || assetCleaned.ledger) {
    console.log(`[db] 已清理旧版/已作废资产记录：单据 ${assetCleaned.docs}、明细 ${assetCleaned.lines}、流水 ${assetCleaned.ledger}`)
  }
  const reviewQueue = await ensureAssetReviewQueue(pool)
  if (reviewQueue.seeded) console.log(`[db] 历史资产质检复核队列已建立：待复核 ${reviewQueue.pending} 件`)
  // v1.0.82：恢复「初始/重置密码首次登录强制修改」。绝不能在这里清空 pin_is_default 或
  // sessions.must_change_pin（v1.0.75 曾这样做过，会把管理员刚设的初始口令强制改密状态整体抹掉）。
  await flagLegacyWeakPins()
  for (const stmt of stmts) {
    if (!/^CREATE (?:UNIQUE )?INDEX\b/i.test(stmt)) continue
    if (/one_active_stocktake_per_loc/i.test(stmt)) {
      // 老库如已有同期间同库位重复活动盘点单，这里会显式报错要求人工清理，不能静默丢业务数据。
    }
    await pool.query(stmt)
  }
  // 旧库可能带着「期间已开、期初快照表为空」的历史数据，启动/恢复后按现存凭证幂等补齐。
  // 补不齐（缺上期已确认盘点单）不阻断启动：期间概览仍会按上一期间已确认 PDD 做只读回退。
  try {
    const healed = await backfillLegacyPeriodSnapshots()
    if (healed.length) {
      console.log('[db] 已补齐历史期间开期快照：' + healed.map(h => `第${h.seq}期（锚点 ${h.anchors_added}、期初 ${h.opening_added} 行）`).join('；'))
    }
  } catch (e) {
    console.error('[db] 补齐历史期间开期快照失败（不阻断启动）：' + (e?.message || e))
  }
}
/** 启动时调用：验证连接与 schema 已就绪 */
export async function initDb () {
  await pool.query('SELECT 1')
  const t = (await pool.query("SELECT to_regclass('public.meta') AS t")).rows[0]?.t
  if (!t) throw new Error('数据库未初始化：请先执行 server/schema.postgres.sql（见 README.md）')
  // 上次进程若在 pg_restore 已提交、sessions 清理/迁移尚未完成时崩溃：
  // 先进恢复收尾：轮换 data_epoch、清掉备份里带回的旧会话，再跑结构迁移；全部成功才移除 marker。
  const interruptedRestore = recoverInterruptedRestore()
  if (interruptedRestore) {
    console.error('[db] 检测到上次恢复中断，清理旧会话并完成结构收尾')
    try { await pool.query('DELETE FROM sessions') } catch (e) { if (e?.code !== '42P01') throw e }
  }
  await migrateCompat()
  // 白名单与真实表结构交叉校验：不一致直接拒绝启动（见 assertIdContract 注释）
  await assertIdContract()
  // DDL 声明 vs 真实库：只告警不阻断。漏建一张表就拒绝启动的话，连排查界面都进不去，
  // 而真正硬性的判定放在备份全量校验里（那时才需要"这份 dump 能否代表完整 schema"）。
  try {
    const declared = schemaTableNames()
    if (declared.size) {
      const liveRows = await all(`SELECT table_name FROM information_schema.tables
                                    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)
      const live = new Set(liveRows.map(r => String(r.table_name)))
      const absent = [...declared].filter(t => !live.has(t))
      if (absent.length) {
        console.error(`[db] schema.postgres.sql 声明但库里缺表：${absent.join('、')} —— 请补建后重启，否则备份全量校验会失败`)
      }
    }
  } catch (e) {
    console.error('[db] 表清单比对跳过：' + (e?.message || e))
  }
  await ensureSeed()
  if (interruptedRestore) clearRestoreMarker()
  getDataEpoch()
  // 初始化只会在真正的空库里执行一次；账号被改名、降权或封禁后，重启不会重建或提权。
  // 管理员只来自数据库本身；空库初始化见 ensureSeed()。
}

export async function closeDb () {
  await Promise.allSettled([pool.end()])
}

// 兼容 api.js 的只读导出；当前唯一数据库是 PostgreSQL。
export const DB_PATH = process.env.DATABASE_URL || '(postgresql)'
export const BACKUP_DIR = process.env.BACKUP_DIR || path.join(ROOT, 'backups')
export const dbRecoveryNotice = null
export const db = pool
