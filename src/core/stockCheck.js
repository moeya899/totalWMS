import { POOL_TERM, dualQtyText, fmtNum } from './format.js'

// 盘点核对表的四种列示口径：三个库存池 + 总库存（可用 + 已分配，不含待入库）。
export const CHECK_POOLS = [
  { key: 'po', label: POOL_TERM.pendingIn, textKey: 'po', iKey: 'po_i' },
  { key: 'oh', label: POOL_TERM.available, textKey: 'oh', iKey: 'oh_i' },
  { key: 'so', label: POOL_TERM.allocated, textKey: 'so', iKey: 'so_i' },
  { key: 'total', label: POOL_TERM.total, textKey: 'physical', iKey: 'physical_i' }
]

export const CHECK_QTY_MODES = [
  { value: 'min', label: '仅最小销售单元' },
  { value: 'both', label: '最小销售单元 + 作业单元' }
]

export function formatCheckQty (baseText, qtyI, sku, mode = 'min') {
  const base = String(baseText ?? '')
  if (mode === 'both') return dualQtyText(base, qtyI, sku)
  const unit = String(sku?.unit || '').trim()
  return unit ? `${base}${unit}` : base
}

/**
 * 把 /api/query/balance 的全量行（所有商品 × 所有库位 × 三池）整理成
 * 「商品 → 库位 → 库存池条目」的核对表模型。
 * options.locIds / options.poolKeys 省略时表示全部；nonzero 只保留非 0 条目，
 * 某个商品筛选后没有任何条目则整个商品不列示。
 */
export function buildStockCheckModel (rows, skus = [], options = {}) {
  const qtyMode = options.qtyMode || 'min'
  const nonzero = !!options.nonzero
  const locFilter = options.locIds == null ? null : new Set(options.locIds.map(Number))
  const poolFilter = options.poolKeys == null ? null : new Set(options.poolKeys)

  const skuMap = new Map()
  const skuOrder = new Map()
  skus.forEach((s, i) => {
    skuMap.set(Number(s.id), s)
    skuOrder.set(Number(s.id), i)
  })
  const locMap = new Map()
  const bySku = new Map()
  for (const r of rows || []) {
    const sid = Number(r.sku_id)
    const lid = Number(r.loc_id)
    if (!locMap.has(lid)) locMap.set(lid, { id: lid, code: r.loc_code || '', name: r.loc_name || `#${lid}` })
    if (!bySku.has(sid)) bySku.set(sid, { sid, row: r, locs: new Map() })
    bySku.get(sid).locs.set(lid, r)
  }

  const allLocations = [...locMap.values()]
  const locations = allLocations.filter(l => !locFilter || locFilter.has(l.id))
  const pools = CHECK_POOLS.filter(p => !poolFilter || poolFilter.has(p.key))
  const empty = {
    products: [], allLocations, locations, pools,
    allPoolKeys: CHECK_POOLS.map(p => p.key),
    totalSkus: bySku.size, entryCount: 0
  }
  if (!locations.length || !pools.length) return empty

  const ordered = [...bySku.values()].sort((a, b) => {
    const oa = skuOrder.has(a.sid) ? skuOrder.get(a.sid) : Number.MAX_SAFE_INTEGER
    const ob = skuOrder.has(b.sid) ? skuOrder.get(b.sid) : Number.MAX_SAFE_INTEGER
    return oa === ob ? a.sid - b.sid : oa - ob
  })

  const products = []
  let entryCount = 0
  for (const rec of ordered) {
    const row = rec.row
    const master = skuMap.get(rec.sid) || {}
    const sku = { ...master, unit: master.unit ?? row.unit ?? '' }
    const locGroups = []
    for (const loc of locations) {
      const lr = rec.locs.get(loc.id)
      if (!lr) continue
      const items = []
      for (const pool of pools) {
        const qtyI = Number(lr[pool.iKey] || 0)
        if (nonzero && qtyI === 0) continue
        const baseText = lr[pool.textKey] != null ? lr[pool.textKey] : fmtNum(qtyI / 10000)
        items.push({
          poolKey: pool.key,
          poolLabel: pool.label,
          qtyI,
          qtyText: formatCheckQty(baseText, qtyI, sku, qtyMode)
        })
      }
      if (items.length) locGroups.push({ locId: loc.id, locName: loc.name, items })
    }
    const count = locGroups.reduce((n, g) => n + g.items.length, 0)
    if (nonzero && count === 0) continue
    const code = row.sku_code || master.code || ''
    const name = row.sku_name || master.name || ''
    products.push({
      skuId: rec.sid, code, name,
      title: name.trim(),
      spec: row.spec ?? master.spec ?? '',
      unit: sku.unit || '',
      locGroups, entryCount: count
    })
    entryCount += count
  }

  return {
    products, allLocations, locations, pools,
    allPoolKeys: CHECK_POOLS.map(p => p.key),
    totalSkus: bySku.size, entryCount
  }
}
