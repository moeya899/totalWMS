import { fmtNum } from './format.js'

// 负库存预检（v0.18）：保存/确认前，按与后端 createDeltas 相同的口径预测
// 哪些「商品 × 库位」的可用库存会转为负数。只关心可用库存 ——
// 待入库数量 / 已分配数量 为负数属正常冲销，不重复报。
// 【字段名提示】本文件的 OH 指的是 stock_balance.oh_i（= 界面「可用库存」），
// PO 指 po_i（= 待入库数量），SO 指 so_i（= 已分配数量）。数据库字段名有意保留旧名，
// 完整对照表见 server/api.js 顶部。v1.0.31 需求方 2026-12-08。
// 这是纯函数：不读 store、不写数据，方便自检直接调用。

export function qtyToI (v) {
  const s = String(v ?? '').trim().replace(/^\+/, '')
  if (!/^-?\d+(\.\d{1,4})?$/.test(s)) return 0
  const neg = s.startsWith('-')
  const [i, f = ''] = (neg ? s.slice(1) : s).split('.')
  const n = Number(i) * 10000 + Number((f + '0000').slice(0, 4))
  return neg ? -n : n
}

// 一张单据对 OH 的影响。返回 [{ sku, loc, delta }]，单位是与 stock_balance.oh_i 一致的整数。
function ohDeltas (docType, lines, locId, toLocId) {
  const out = []
  for (const l of lines || []) {
    const sku = Number(l.sku_id)
    const q = qtyToI(l.qty)
    if (!sku || !q) continue
    switch (docType) {
      case 'RKD': break                                  // 只加 PO，确认时才 OH+q
      case 'CKD': out.push({ sku, loc: Number(locId), delta: -q }); break
      case 'DHD': {
        // v0.29：调入恒等于调出，预览与后端 createDeltas 同口径。
        out.push({ sku, loc: Number(locId), delta: -q })
        if (toLocId) out.push({ sku, loc: Number(toLocId), delta: q })
        break
      }
      case 'ZHD': {
        const loc = Number(l.line_loc_id || locId)
        if (l.side === 'credit') out.push({ sku, loc, delta: -Math.abs(q) })
        else if (l.side === 'debit') out.push({ sku, loc, delta: Math.abs(q) })
        break
      }
      case 'PDTZD': out.push({ sku, loc: Number(locId), delta: q }); break
      default: break                                      // PDD 不写库存流水
    }
  }
  return out
}

/**
 * 预测本次保存会不会把 OH 打成负数。
 * @param payload  { doc_type, loc_id, to_loc_id, lines } —— 就是提交给后端的那份
 * @param balance  state.balance（含 oh_i / sku_name / loc_name / unit）
 * @param oldPayload 草稿编辑时传原单据同结构，先反向冲回再施加新值；新建传 null
 * @returns [{ sku_id, loc_id, sku_name, loc_name, unit, before_i, after_i }]（按负值从小到大）
 */
/**
 * 确认时的 OH 预测（v1.0.29，需求方 2026-12-08 报的问题）。
 *
 * 为什么不能复用 previewNegativeOH：那个函数算的是「录入」这一步的影响，而这里是「确认」。
 * 两者的库存口径不同 —— 草稿录入时 RKD 只加 PO（OH 不动），确认那一刻才 PO−q / OH+q。
 * 所以旧代码在确认时只看「这些商品当前 OH 是否为负」，对入库单必然误报：
 * 一张能把 −5 补到 +5 的入库单，明明是在"救"负库存，却被当成"涉及负库存"拦一下。
 *
 * 正确判据（需求方原话）：只有确认后 OH 仍是负数才提示。
 *   · 入库 RKD：确认后 = 当前 OH + q；补平到 ≥0 一律不报。
 *   · 出库 CKD / 调货 DHD / 转换 ZHD：确认不动 OH（草稿时已落账），确认后 = 当前值，
 *     当前已经是负的才报 —— 与旧行为一致，不能因为修入库而把它们一起放过。
 *
 * @param {object} doc     { doc_type, loc_id, lines }，lines 用后端视图（含 qty_i）
 * @param {Array}  balance state.balance
 * @returns [{ sku_id, loc_id, sku_name, loc_name, unit, before_i, after_i }]
 */
export function previewConfirmNegativeOH (doc, balance) {
  const { doc_type: docType, loc_id: locId, lines } = doc || {}
  const base = balance || []
  const cur = new Map()
  for (const b of base) cur.set(`${Number(b.sku_id)}|${Number(b.loc_id)}`, Number(b.oh_i || 0))

  // 按「商品 × 库位」汇总本次确认对 OH 的净增量（同一商品拆多行时累加，不能每行各判一遍）
  const touched = new Map()
  for (const l of lines || []) {
    const sku = Number(l.sku_id)
    if (!sku) continue
    const loc = Number(l.loc_id || locId)
    if (!loc) continue
    // 后端视图给 qty_i（整数 ×10000）；前端表单给 qty（字符串），两种都认
    const q = l.qty_i != null ? Number(l.qty_i) : qtyToI(l.qty)
    if (!q) continue
    // 只有入库在确认时才把待入库数量转成可用库存；其余类型确认不动可用库存，增量为 0
    const add = docType === 'RKD' ? q : 0
    const k = `${sku}|${loc}`
    const hit = touched.get(k)
    if (hit) hit.add += add
    else touched.set(k, { sku, loc, add })
  }

  const out = []
  for (const { sku, loc, add } of touched.values()) {
    const before = cur.get(`${sku}|${loc}`) ?? 0
    const after = before + add
    // 确认后不为负 → 不提示。入库把负数补成正数就走这条路，不再误报
    if (after >= 0) continue
    const b = base.find(x => Number(x.sku_id) === sku && Number(x.loc_id) === loc)
    out.push({
      sku_id: sku, loc_id: loc,
      sku_name: b?.sku_name || `#${sku}`,
      loc_name: b?.loc_name || `#${loc}`,
      unit: b?.unit || '',
      before_i: before,
      after_i: after
    })
  }
  return out.sort((a, b) => a.after_i - b.after_i)
}

export function previewNegativeOH (payload, balance, oldPayload = null) {
  const cur = new Map()
  const touched = new Set()
  const base = balance || []
  for (const b of base) cur.set(`${b.sku_id}|${b.loc_id}`, Number(b.oh_i || 0))
  const apply = (d, sign) => {
    if (!d.loc) return
    const k = `${d.sku}|${d.loc}`
    touched.add(k)
    cur.set(k, (cur.get(k) || 0) + sign * d.delta)
  }
  if (oldPayload) {
    for (const d of ohDeltas(oldPayload.doc_type, oldPayload.lines, oldPayload.loc_id, oldPayload.to_loc_id)) apply(d, -1)
  }
  for (const d of ohDeltas(payload.doc_type, payload.lines, payload.loc_id, payload.to_loc_id)) apply(d, +1)

  const out = []
  for (const k of touched) {
    const after = cur.get(k)
    if (after >= 0) continue
    const [sku_id, loc_id] = k.split('|').map(Number)
    const b = base.find(x => Number(x.sku_id) === sku_id && Number(x.loc_id) === loc_id)
    out.push({
      sku_id, loc_id,
      sku_name: b?.sku_name || `#${sku_id}`,
      loc_name: b?.loc_name || `#${loc_id}`,
      unit: b?.unit || '',
      before_i: Number(b?.oh_i || 0),
      after_i: after
    })
  }
  return out.sort((a, b) => a.after_i - b.after_i)
}

/**
 * 负库存提示表格（确认框用）：商品名称 / 库位 / 库存池 / 开单前数量 / 开单后数量，负数标红。
 * 库位单列 —— 负库存是「商品 × 库位」的，同名商品在不同库位要分得清。
 * 预检结果里的名称来自余额表：商品在该库位还没有余额时会是「#ID」，所以回查资料。
 * @param {Array} rows  previewNegativeOH / previewConfirmNegativeOH 的返回值
 * @param {object} ctx  { skus, locations }（state.skus / state.locations）
 */
export const NEG_TABLE_MAX = 30
export function negativeTable (rows, { skus = [], locations = [] } = {}) {
  const list = rows.slice(0, NEG_TABLE_MAX)
  const skuOf = id => skus.find(x => Number(x.id) === Number(id))
  const locOf = id => locations.find(x => Number(x.id) === Number(id))
  return {
    headers: ['商品名称', '库位', '库存池', '开单前数量', '开单后数量'],
    numFrom: 3,
    rows: list.map(r => {
      const sku = skuOf(r.sku_id)
      const unit = r.unit || sku?.unit || ''
      const fmt = i => fmtNum(i / 10000) + (unit ? ' ' + unit : '')
      return [
        { text: sku?.name || r.sku_name },
        { text: locOf(r.loc_id)?.name || r.loc_name },
        { text: '可用库存' },
        { text: fmt(r.before_i), neg: r.before_i < 0 },
        { text: fmt(r.after_i), neg: r.after_i < 0 }
      ]
    }),
    more: rows.length - list.length
  }
}
