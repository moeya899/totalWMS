// 资产流水（asset_ledger）展示口径：前端各端共用纯函数。
// 对外展示数量一律不带正负号——业务类型已经写明是入库、出库、盘盈还是盘亏。
// 资产没有库位概念，流水不展示库位；资产名称与资产编号分列展示。
export const LEDGER_CATEGORY_OPTIONS = Object.freeze([
  { value: 'inbound', label: '入库' },
  { value: 'outbound', label: '出库' },
  { value: 'return', label: '收回' },
  { value: 'gain', label: '盘盈' },
  { value: 'loss', label: '盘亏' }
])

export function ledgerCategory (l) {
  switch (l?.action) {
    case 'create': return 'inbound'
    case 'out':
    case 'out_split': return 'outbound'
    case 'return': return 'return'
    case 'stocktake_gain': return 'gain'
    case 'stocktake_loss': return 'loss'
    default: return ''
  }
}

export function ledgerActionLabel (l) {
  const d = Number(l?.qty_delta || 0)
  switch (l?.action) {
    case 'create': return '入库建卡'
    case 'out': return d < 0 ? '部分出库' : '整卡出库'
    case 'out_split': return '出库拆出'
    case 'return': return '收回'
    case 'stocktake_gain': return '盘盈'
    case 'stocktake_loss': return '盘亏'
    default: return ''
  }
}

export function ledgerTone (l) {
  switch (ledgerCategory(l)) {
    case 'inbound': return 'tag-blue'
    case 'outbound': return 'tag-amber'
    case 'return': return 'tag-green'
    case 'gain': return 'tag-blue'
    case 'loss': return 'tag-red'
    default: return 'tag-gray'
  }
}

// 无符号数量文案：与业务类型标签配合阅读（例如「部分出库 | 2 件」）。
export function ledgerQtyText (l, line, asset) {
  const d = Number(l?.qty_delta || 0)
  switch (l?.action) {
    case 'create': return `${d} 件`
    case 'out': {
      if (d < 0) return `${-d} 件`
      // 整卡转出：qty_delta=0，数量沿用出库单明细快照的 before_qty / after_qty
      const q = line && line.before_qty != null ? Number(line.before_qty) : (asset ? Number(asset.qty) : null)
      return q != null && Number.isFinite(q) ? `${q} 件（整卡）` : '数量不变'
    }
    case 'out_split': return `${d} 件`
    case 'return': return '数量不变'
    case 'stocktake_gain': return `${d} 件`
    case 'stocktake_loss': return `${-d} 件`
    default: return '—'
  }
}

export function ledgerCustodianFlow (l) {
  const from = String(l?.from_custodian || '').trim()
  const to = String(l?.to_custodian || '').trim()
  if (!from && !to) return '—'
  if (from && to && from !== to) return `${from} → ${to}`
  return to || from
}

export function ledgerDocNo (l, docs, stocktakes) {
  if (l?.document_id != null) {
    const d = (docs || []).find(x => Number(x.id) === Number(l.document_id))
    if (d) return d.doc_no
  }
  if (l?.stocktake_id != null) {
    const s = (stocktakes || []).find(x => Number(x.id) === Number(l.stocktake_id))
    if (s) return s.doc_no
  }
  return ''
}
