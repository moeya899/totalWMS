// 草稿改动对比（v1.0.16）：纯函数，不读 store、不碰 DOM，自检可直接 import。
//
// 口径：before = 进入编辑那一刻的快照（即「上一次保存后的版本」），
//       after  = 本次点保存时要提交的内容。
// 每次保存成功都会关闭抽屉，下次编辑必然重新取快照，所以天然是「此次 vs 上一次」，
// 不会把更早的改动累积显示出来。
//
// 明细行的数据库 id 在每次草稿编辑时都会变（DELETE + INSERT 重建），
// 所以配对键用「商品 + 借贷方向 + 行库位 + 同键序号」，绝不能用行 id。

import { qtyToI } from './negative.js'
import { fmtNum, dualQtyText } from './format.js'

const SCALE = 10000
const empty = v => v == null || v === '' || v === '—'
const text = v => empty(v) ? '—' : String(v)

const findById = (list, id) => (list || []).find(x => Number(x.id) === Number(id))
function skuOf (ctx, id) { return findById(ctx?.skus, id) }
function skuLabel (ctx, id) {
  const s = skuOf(ctx, id)
  return s ? `${s.name}${s.spec ? ' ' + s.spec : ''}` : `#${id}`
}
function locName (ctx, id) { return empty(id) ? '' : (findById(ctx?.locations, id)?.name || `#${id}`) }
function partnerName (ctx, id) { return empty(id) ? '' : (findById(ctx?.partners, id)?.name || `#${id}`) }
function docNo (ctx, id) { return empty(id) ? '' : (findById(ctx?.documents, id)?.doc_no || `#${id}`) }

// 账面数量统一成 ×10000 整数再比，避免 "100" / "100.0000" 这类字符串差异误报。
function lineText (qty, qtyI, sku) {
  const i = qtyI == null ? null : Number(qtyI)
  const base = text(qty)
  if (i == null) return base === '—' ? '未录' : base
  return dualQtyText(base === '—' ? fmtNum(i / SCALE) : base, i, sku)
}

function makeLine (skuId, qty, qtyI, side, lineLocId, ctx, keyPrefix = 'sku') {
  const rawKey = `${keyPrefix}:${skuId}|${side || ''}|${lineLocId || ''}`
  return {
    rawKey,
    key: rawKey, // index 序号在 keyLines 里补齐
    label: skuLabel(ctx, skuId),
    sku_id: empty(skuId) ? null : Number(skuId),
    sku_name: skuOf(ctx, skuId)?.name || '',
    qty_i: qtyI == null ? null : Number(qtyI),
    qty_text: lineText(qty, qtyI, skuOf(ctx, skuId))
  }
}

// 同一商品 / 同方向 / 同库位可以出现多行，按出现次序补序号；
// 否则删掉其中一行时会被误判成「整行数量变化」。
function keyLines (lines) {
  const seen = new Map()
  return new Map(lines.map(l => {
    const n = seen.get(l.rawKey) || 0
    seen.set(l.rawKey, n + 1)
    return [`${l.rawKey}#${n}`, { ...l, key: `${l.rawKey}#${n}` }]
  }))
}

/** 从后端 docView 造「上一次保存版本」快照视图。 */
export function snapshotView (doc, ctx) {
  return {
    doc_no: doc.doc_no,
    doc_type: doc.doc_type,
    partner: text(partnerName(ctx, doc.partner_id)),
    to_loc: text(locName(ctx, doc.to_loc_id)),
    link_doc: text(docNo(ctx, doc.link_doc_id)),
    note: text(doc.note),
    lines: (doc.lines || []).map(l => makeLine(
      l.sku_id, l.qty, l.qty_i, l.side, l.line_loc_id, ctx))
  }
}

/** 从正在编辑的 form 造「本次要保存」视图。空白占位行不计入。 */
export function formView (form, ctx, docNoText = '') {
  return {
    doc_no: text(docNoText),
    doc_type: form.doc_type,
    partner: text(partnerName(ctx, form.partner_id)),
    to_loc: text(locName(ctx, form.to_loc_id)),
    link_doc: text(docNo(ctx, form.link_doc_id)),
    note: text(form.note),
    lines: (form.lines || [])
      .filter(l => l.sku_id != null && l.sku_id !== '')
      .map(l => makeLine(
        l.sku_id, l.qty, qtyToI(l.qty), l.side,
        // 转换单界面字段叫 loc_id，提交时才映射成 line_loc_id
        l.line_loc_id != null ? l.line_loc_id : l.loc_id, ctx))
  }
}

/** 盘点单：快照里每行的实盘数。行 id 在 PDD 编辑里是稳定的，直接用它配对。 */
export function countedSnapshotView (doc, ctx) {
  return {
    doc_no: doc.doc_no,
    doc_type: 'PDD',
    fields: [],
    lines: (doc.lines || []).map(l => {
      // 打开未录实盘数的盘点单时，界面会把账面数预填进输入框。
      // 对比基准必须跟界面初始值一致，否则「打开 → 直接保存」会被误报成改动。
      const i = l.counted_qty_i == null ? l.book_qty_i : l.counted_qty_i
      const qty = l.counted_qty_i == null ? l.book_qty : l.counted_qty
      return {
        rawKey: `counted:${l.id}`,
        key: `counted:${l.id}`,
        label: skuLabel(ctx, l.sku_id),
        qty_i: i == null ? null : Number(i),
        qty_text: i == null ? '未录' : lineText(qty, i, skuOf(ctx, l.sku_id))
      }
    })
  }
}

/** 盘点单：界面 counted 输入框当前值。 */
export function countedFormView (doc, counted, ctx) {
  return {
    doc_no: doc.doc_no,
    doc_type: 'PDD',
    fields: [],
    lines: (doc.lines || []).map(l => {
      const v = counted?.[l.id]
      const i = empty(v) ? null : qtyToI(v)
      return {
        rawKey: `counted:${l.id}`,
        key: `counted:${l.id}`,
        label: skuLabel(ctx, l.sku_id),
        qty_i: i,
        qty_text: i == null ? '未录' : lineText(v, i, skuOf(ctx, l.sku_id))
      }
    })
  }
}

const HEAD_FIELDS = [
  ['partner', '往来单位'],
  ['to_loc', '目标库位'],
  ['link_doc', '链接单据'],
  ['note', '备注']
]

// 变动列：按「本次 - 上一次」的账面差显示。无记录按 0 计，所以新增全是 +、删除全是 -。
// qty_i 是 ×10000 整数，显示前要还原成用户熟悉的数量。
function deltaText (beforeI, afterI) {
  const a = afterI == null ? 0 : Number(afterI)
  const b = beforeI == null ? 0 : Number(beforeI)
  const d = a - b
  if (!d) return '—'
  return (d > 0 ? '+' : '') + fmtNum(d / SCALE)
}

/** 对比两个视图。返回 { fields, lines, changed }，字段值均为可直接渲染的中文文本。 */
export function diffDocument (before, after) {
  const fields = []
  for (const [key, label] of HEAD_FIELDS) {
    // 只有调货单才有目标库位；其它单据显示「— vs —」没有意义。
    if (key === 'to_loc' && before.doc_type !== 'DHD' && after.doc_type !== 'DHD') continue
    const a = text(before[key]), b = text(after[key])
    if (a !== b) fields.push({ key, label, before: a, after: b, delta: '' })
  }

  const beforeMap = keyLines(before.lines || [])
  const afterMap = keyLines(after.lines || [])
  const lines = []
  for (const [key, oldLine] of beforeMap) {
    const newLine = afterMap.get(key)
    if (!newLine) {
      lines.push({ type: 'removed', label: oldLine.label, sku_id: oldLine.sku_id, sku_name: oldLine.sku_name,
        before: oldLine.qty_text, after: '—', delta: deltaText(oldLine.qty_i, null) })
      continue
    }
    if (oldLine.qty_i !== newLine.qty_i) {
      lines.push({ type: 'changed', label: oldLine.label, sku_id: oldLine.sku_id, sku_name: oldLine.sku_name,
        before: oldLine.qty_text, after: newLine.qty_text, delta: deltaText(oldLine.qty_i, newLine.qty_i) })
    }
    afterMap.delete(key)
  }
  for (const newLine of afterMap.values()) {
    lines.push({ type: 'added', label: newLine.label, sku_id: newLine.sku_id, sku_name: newLine.sku_name,
      before: '—', after: newLine.qty_text, delta: deltaText(null, newLine.qty_i) })
  }
  return { fields, lines, changed: fields.length > 0 || lines.length > 0 }
}

/** 弹窗用的纯文本摘要，自检可直接断言内容。 */
export function diffSummary (result, docNoText) {
  if (!result.changed) return [`${docNoText || '这张单'}：什么也没改动`]
  const out = []
  for (const f of result.fields) out.push(`${f.label}：${f.before} → ${f.after}`)
  for (const l of result.lines) {
    const verb = l.type === 'added' ? '新增' : l.type === 'removed' ? '删除' : '修改'
    out.push(`${verb} ${l.label}：${l.before} → ${l.after}`)
  }
  return out
}
