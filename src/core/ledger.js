// ============================================================
// 库存流水的「关键变动」视图：纯前端过滤，不改底层流水。
// 底层 stock_ledger 仍然只 INSERT：草稿编辑的冲回/重施、悬置冲回、
// 转期重施、作废冲回全部原样保留。这里只决定「查的时候显示哪些」。
//
// 口径（需求方 2026-11-21 拍板）：一张单据只保留最后一次生效的录入 +
// 确认那一步；被后续编辑覆盖的录入/冲回/重施全部隐藏；如果该单最终
// 悬置或作废，则它最后的撤销流水是「决定性操作」，保留它作为终态。
//
// 配对依据（流水表里没有 reverse_of / group_id 字段）：
//   document_id 分组 → reason 分类 → 同一操作的批次（同 reason + 同 at）
// 注意草稿编辑的 reverse 与 apply 共用同一个 at，所以必须用 reason 区分。
// ============================================================

const ENTRY_REASONS = new Set(['doc_create', 'draft_edit_apply', 'transfer_reapply'])
const REVERSE_REASONS = new Set(['draft_edit_reverse', 'suspend_reverse', 'void_reverse'])

/**
 * 从流水行里筛出关键变动行。
 * @param {Array} rows queryLedger 返回的行（需含 id / document_id / reason / at）
 * @returns {Array} 原顺序的关键行（接口本身按 id DESC 返回）
 */
export function keyLedgerRows (rows) {
  const byDoc = new Map()
  for (const r of rows || []) {
    const k = r.document_id
    if (!byDoc.has(k)) byDoc.set(k, [])
    byDoc.get(k).push(r)
  }
  const keep = new Set()

  for (const list of byDoc.values()) {
    list.sort((a, b) => Number(a.id) - Number(b.id))

    // 一次操作会写多行（每个商品 × 库位 × 池一行），同一批次共享 reason + at。
    const batches = []
    for (const r of list) {
      const last = batches[batches.length - 1]
      if (last && last.reason === r.reason && last.at === r.at) last.rows.push(r)
      else batches.push({ reason: r.reason, at: r.at, rows: [r] })
    }

    let finalEntry = null   // 当前仍生效的那批录入流水
    let lastReverse = null  // 最近一批冲回：若之后没有新录入，就是终态
    const confirmRows = []

    for (const b of batches) {
      if (ENTRY_REASONS.has(b.reason)) {
        finalEntry = b
        lastReverse = null  // 冲回被后续重施配对 → 中间过程全部隐藏
      } else if (REVERSE_REASONS.has(b.reason)) {
        finalEntry = null   // 当前生效的录入被撤销
        lastReverse = b
      } else if (b.reason === 'doc_confirm') {
        confirmRows.push(...b.rows)  // 确认是独立的关键步骤，始终保留
      }
    }

    for (const b of [finalEntry, lastReverse].filter(Boolean)) {
      for (const r of b.rows) keep.add(r.id)
    }
    for (const r of confirmRows) keep.add(r.id)
  }

  return (rows || []).filter(r => keep.has(r.id))
}
