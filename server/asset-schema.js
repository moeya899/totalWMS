// ============================================================
// 资产性能四维（P1-05）的幂等 schema 收口与历史数据只读复核。
//
// 背景：
//   · schema.postgres.sql 是新建库的唯一 DDL 真相，已把 assets 的默认值改成
//     inspection='unchecked' / func_state='unknown'，并写入具名的枚举 CHECK 与
//     “unchecked/unable ⇒ func_state='unknown'”组合 CHECK。
//   · 已有库执行 CREATE TABLE IF NOT EXISTS 不会改默认值、也不会补约束；
//     db.js 的 reconcileSchemaColumns 只补缺列。因此已有库（以及从旧备份恢复后的库）
//     需要在 migrateCompat() 里调用 ensureAssetPerfSchema(pool) 做幂等收口。
//
// 本模块不 import db.js / pg（避免与 db.js 循环依赖），由调用方传入
// pg.Pool 或事务 client（只要是带 .query(text, params) 的对象即可）。
//
// 设计要点：
//   1. 只 SET DEFAULT 与 ADD CONSTRAINT，不 UPDATE / DELETE 任何资产数据；
//      历史 ok/runnable 与历史不一致组合原样保留，交业务人工复核（见文件末尾报告）。
//   2. 新增约束统一用 NOT VALID：不扫描、不阻断旧数据迁移，但对之后所有
//      INSERT / UPDATE 立即生效（PG 文档语义），从而兜住直接写库的非法枚举与矛盾组合。
//      人工复核完历史数据后可另行 ALTER TABLE assets VALIDATE CONSTRAINT ... 升级为已验证。
//   3. 约束名固定常量、加约束前查 pg_constraint，允许在每次启动/恢复后重复调用。
// ============================================================

// 与 schema.postgres.sql 中 assets 表的具名约束一一对应（名称是迁移契约，不要改名）。
export const ASSET_PERF_COLUMN_DEFAULTS = Object.freeze({
  inspection: 'unchecked',
  func_state: 'unknown'
})

export const ASSET_PERF_CHECKS = Object.freeze([
  {
    name: 'assets_appearance_check',
    sql: "CHECK (appearance IN ('intact','minor','damaged','severe'))"
  },
  {
    name: 'assets_func_state_check',
    sql: "CHECK (func_state IN ('runnable','partial','down','unknown'))"
  },
  {
    name: 'assets_inspection_check',
    sql: "CHECK (inspection IN ('power','ok','unchecked','unable'))"
  },
  {
    name: 'assets_accessories_check',
    sql: "CHECK (accessories IN ('complete','missing'))"
  },
  {
    name: 'assets_func_unknown_when_uninspected_check',
    sql: "CHECK (inspection NOT IN ('unchecked','unable') OR func_state = 'unknown')"
  }
])

function assertQueryable (queryable) {
  if (!queryable || typeof queryable.query !== 'function') {
    throw new TypeError('ensureAssetPerfSchema/reportAssetPerfLegacy 需要传入带 query(text, params) 的 pg.Pool 或 client')
  }
}

/**
 * 幂等收口 assets 表的性能四维 schema（供 db.js 的 migrateCompat / 恢复后调用）。
 *   await ensureAssetPerfSchema(pool)
 * 返回本次执行摘要：{ defaults, added, existing }，不返回任何资产行数据。
 */
export async function ensureAssetPerfSchema (queryable) {
  assertQueryable(queryable)
  const reg = await queryable.query("SELECT to_regclass('public.assets') AS oid")
  if (!reg?.rows?.[0]?.oid) throw new Error('assets 表不存在：无法收口资产性能四维约束，请先确认库结构完整')

  // 1) 默认值幂等改写：旧库原来默认 ok/runnable，直接写库（省略这两列）也会生成无依据结论。
  for (const [column, value] of Object.entries(ASSET_PERF_COLUMN_DEFAULTS)) {
    await queryable.query(`ALTER TABLE assets ALTER COLUMN ${column} SET DEFAULT '${value}'`)
  }

  // 2) 具名 CHECK：存在则跳过；不存在则以 NOT VALID 添加（只约束后续写入，历史数据不动）。
  const added = []
  const existing = []
  for (const check of ASSET_PERF_CHECKS) {
    const found = await queryable.query(
      "SELECT 1 FROM pg_constraint WHERE conrelid = 'public.assets'::regclass AND conname = $1",
      [check.name]
    )
    if (found?.rows?.length) { existing.push(check.name); continue }
    try {
      await queryable.query(`ALTER TABLE assets ADD CONSTRAINT "${check.name}" ${check.sql} NOT VALID`)
      added.push(check.name)
    } catch (e) {
      // 两个实例同时启动时可能并发补同一条约束：已存在即视为成功，其余错误必须抛出。
      if (e?.code === '42710' || /already exists/i.test(String(e?.message || ''))) { existing.push(check.name); continue }
      throw new Error(`资产性能约束 ${check.name} 补建失败：${e?.message || e}`)
    }
  }
  return {
    defaults: Object.entries(ASSET_PERF_COLUMN_DEFAULTS).map(([column, value]) => `assets.${column}=${value}`),
    added,
    existing
  }
}

// ============================================================
// 历史数据只读复核清单（绝不 UPDATE / DELETE）
// 目标：历史 inspection='ok' 或 func_state='runnable'（可能是旧默认值/旧界面自动生成，
// 也可能确有依据），以及旧库可能残留的结构不一致组合，逐件列给业务人工确认。
// 旧默认值 ok/runnable 与新约束并不冲突（新约束只限制 unchecked/unable），因此
// 迁移不会、也不应该替业务批量改成另一种结论。
// 用法：node deploy/report-asset-perf.mjs [--json]（需设置 DATABASE_URL，只执行 SELECT）
// ============================================================
export const ASSET_PERF_LEGACY_REVIEW_SQL = `
SELECT a.id, a.asset_no, a.name, a.custodian, a.inspection, a.func_state,
       a.appearance, a.accessories, a.remark, a.created_by,
       to_char(a.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') AS created_at_text,
       to_char(a.updated_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') AS updated_at_text,
       (a.inspection = 'ok') AS inspection_ok,
       (a.func_state = 'runnable') AS func_runnable,
       (a.inspection IN ('unchecked','unable') AND a.func_state <> 'unknown') AS structurally_inconsistent,
       CASE
         WHEN a.inspection IN ('unchecked','unable') AND a.func_state <> 'unknown'
           THEN '结构不一致：未质检/无法质检却登记了非未知功能状态，请按实际检查记录人工更正'
         WHEN a.inspection = 'ok' AND a.func_state = 'runnable'
           THEN '历史“性能合格 + 可运行”：请业务逐件核对实际质检依据，有依据的保留并补留依据，无依据的人工改为未质检/未知'
         WHEN a.inspection = 'ok'
           THEN '历史“性能合格”：请业务逐件核对实际质检依据，有依据的保留并补留依据，无依据的人工改为未质检/未知'
         ELSE '历史功能状态“可运行”：请业务逐件核对实际质检依据；未质检/无法质检的应人工改为未知'
       END AS review_hint
  FROM assets a
 WHERE a.inspection = 'ok'
    OR a.func_state = 'runnable'
    OR (a.inspection IN ('unchecked','unable') AND a.func_state <> 'unknown')
 ORDER BY a.asset_no, a.id
`

/** 只读查询：返回需要人工复核的历史资产列表（不修改任何数据）。 */
export async function reportAssetPerfLegacy (queryable) {
  assertQueryable(queryable)
  const res = await queryable.query(ASSET_PERF_LEGACY_REVIEW_SQL)
  return res?.rows || []
}

// ============================================================
// 历史质检结论复核队列（v2 产品化）
// 只写独立的复核队列表与迁移标记，不改 assets 的 inspection/func_state 等历史值。
// 第一次升级时把现存命中项标 pending；之后新入库的资产没有队列表记录，按正常绿色展示。
// 恢复备份后若旧备份没有该表，REBUILDABLE_TABLES 会先补建空表，再在这里重新生成待复核项。
// ============================================================
export async function ensureAssetReviewQueue (queryable) {
  assertQueryable(queryable)
  const done = await queryable.query("SELECT 1 FROM meta WHERE key = 'asset_perf_review_v1' LIMIT 1")
  if (done?.rows?.length) return { seeded: false, pending: 0 }
  const inserted = await queryable.query(`
    INSERT INTO asset_inspection_reviews (asset_id, status, review_note)
    SELECT a.id, 'pending', '历史“性能合格/可运行”或结构不一致结论，升级时进入待复核'
      FROM assets a
     WHERE a.inspection = 'ok'
        OR a.func_state = 'runnable'
        OR (a.inspection IN ('unchecked','unable') AND a.func_state <> 'unknown')
       ON CONFLICT (asset_id) DO NOTHING
  `)
  await queryable.query("INSERT INTO meta (key, value) VALUES ('asset_perf_review_v1', 'done') ON CONFLICT (key) DO NOTHING")
  return { seeded: true, pending: inserted?.rowCount || 0 }
}

/** 把只读报告格式化为终端可读文本。 */
export function formatAssetPerfLegacyReport (rows) {
  const list = Array.isArray(rows) ? rows : []
  if (!list.length) return '未发现 inspection=ok / func_state=runnable / 结构不一致的历史资产，无需人工复核。'
  const lines = [`历史资产性能结论人工复核清单（只读）：共 ${list.length} 件`]
  for (const r of list) {
    lines.push(`- ${r.asset_no || r.id} ${r.name || ''}｜质检=${r.inspection}｜功能=${r.func_state}｜保管人=${r.custodian || ''}｜建档人=${r.created_by || ''}｜备注=${r.remark || '（空）'}`)
    if (r.review_hint) lines.push(`  建议：${r.review_hint}`)
  }
  lines.push('本报告只读，不执行任何 UPDATE/DELETE；请由业务按实际质检记录逐件人工复核，不要无依据批量改结论。')
  return lines.join('\n')
}

// ============================================================
// 资产模块 v2（2026-12-28）结构/数据迁移：把旧版「状态机」库幂等升级到「保管人 + 数量 + 四维」模型。
// 由 db.js migrateCompat 在 reconcileSchemaColumns / ensureAssetPerfSchema 之后调用；
// 新列（qty/custodian、asset_docs 的 out_reason/recipient/model_version、lines/ledger 新列）
// 由标准 DDL 对账自动补齐；这里负责：旧数据回填保管人、删除旧状态列与 SN 唯一索引、补 qty CHECK。
// 可重复执行：全新库或已迁移库都会安全跳过。
// ============================================================
export async function ensureAssetV2Schema (queryable) {
  assertQueryable(queryable)
  const col = async name => {
    const r = await queryable.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='assets' AND column_name=$1`, [name])
    return r.rows.length > 0
  }
  const hasStatus = await col('status')
  if (hasStatus) {
    // 旧版出库资产：把原持有人/部门或客户名回填为保管人；在库三态一律归「仓库」。
    await queryable.query(`UPDATE assets SET custodian = COALESCE(
        NULLIF(BTRIM(holder), ''),
        (SELECT p.name FROM partners p WHERE p.id = assets.partner_id),
        NULLIF(BTRIM(dept), ''),
        '已出库')
      WHERE status = 'out' AND (custodian IS NULL OR BTRIM(custodian) = '' OR custodian = '仓库')`)
    await queryable.query(`UPDATE assets SET custodian = '仓库' WHERE status IN ('in_stock','damaged','repair') AND (custodian IS NULL OR BTRIM(custodian) = '')`)
    await queryable.query('UPDATE assets SET qty = 1 WHERE qty IS NULL')
    await queryable.query('DROP INDEX IF EXISTS assets_sn_uniq')
    // 旧状态列（以及旧的持有人/部门/客户列）不再使用；快照仍保留在 asset_doc_lines 中。
    await queryable.query('ALTER TABLE assets DROP COLUMN IF EXISTS status')
    await queryable.query('ALTER TABLE assets DROP COLUMN IF EXISTS holder')
    await queryable.query('ALTER TABLE assets DROP COLUMN IF EXISTS dept')
    await queryable.query('ALTER TABLE assets DROP COLUMN IF EXISTS partner_id')
  }
  // 已存在的旧索引若还引用旧列会随列删除一起消失；按新列补建。
  await queryable.query('CREATE INDEX IF NOT EXISTS idx_assets_cat ON assets (category_id, custodian)')
  // qty CHECK 幂等补建（旧库 ALTER ADD COLUMN 不带 CHECK）。
  const chk = await queryable.query("SELECT 1 FROM pg_constraint WHERE conrelid='public.assets'::regclass AND conname='assets_qty_check'")
  if (!chk.rows.length) {
    await queryable.query('ALTER TABLE assets ADD CONSTRAINT assets_qty_check CHECK (qty >= 0) NOT VALID')
  }
  return { migratedFromLegacy: hasStatus }
}

// ============================================================
// 资产模块清理（2026-12-29）：不再保留「旧版记录」与「作废冲回」。
// 幂等删除：旧版（model_version<>2）或被作废的资产单据、对应明细，以及它们的流水；
// 同时清掉无法归属新业务的旧动作流水（transfer/in/void_reverse、无数量变化的旧 create）。
// 保留已迁移的资产卡片（部分老卡可能因此没有流水，但卡片资料仍在）。
// ============================================================
export async function cleanupRemovedAssetRecords (queryable) {
  assertQueryable(queryable)
  const ledger = await queryable.query(`
    DELETE FROM asset_ledger
     WHERE action NOT IN ('create','out','out_split','return','stocktake_gain','stocktake_loss')
        OR (action = 'create' AND COALESCE(qty_delta, 0) <= 0)
        OR document_id IN (SELECT id FROM asset_docs WHERE model_version <> 2 OR status = 'voided')
  `)
  const lines = await queryable.query(`
    DELETE FROM asset_doc_lines
     WHERE document_id IN (SELECT id FROM asset_docs WHERE model_version <> 2 OR status = 'voided')
  `)
  const docs = await queryable.query(`
    DELETE FROM asset_docs WHERE model_version <> 2 OR status = 'voided'
  `)
  // 资产没有库位概念：清掉旧卡上的库位引用，所在地只看保管人。
  // 旧版无法质检/未质检的卡可能残留非 unknown 的功能状态；先按 v2 不变量归一，避免 UPDATE 触发约束失败。
  await queryable.query(`UPDATE assets SET func_state = 'unknown', loc_id = NULL
    WHERE loc_id IS NOT NULL AND inspection IN ('unchecked','unable') AND func_state <> 'unknown'`)
  await queryable.query('UPDATE assets SET loc_id = NULL WHERE loc_id IS NOT NULL')
  return { ledger: ledger.rowCount || 0, lines: lines.rowCount || 0, docs: docs.rowCount || 0 }
}
