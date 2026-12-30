// ============================================================
// 手机端拣货模式 · 纯领域逻辑（无 DOM / 无网络 / 无 Vue）
//   · 单据入口条件与确认弹窗分支
//   · 合并同客户未确认单据
//   · 「出货时拣」优先、其余按商品类别分组
//   · 最小销售单元 / 作业单元双口径展示
// ============================================================
import { fmtNum, hasWorkUnit, packRatio } from './format.js'

export const SHIP_PICK_COMBO_NAME = '出货时拣'
export const PICK_CONFIRMED_MESSAGE = '该单据已经确认，还重新拣货吗？'
export const PICK_MERGE_MESSAGE = '该客户还有其他的未确认单据，合并拣货吗？'

const toNumberId = value => {
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

const cleanText = value => String(value ?? '').trim()

/** 手机端可拣货的单据：仅出库单（CKD）的已确认 / 待确认状态；其余单型一律不进拣货模式。 */
export function canPickDocument (doc) {
  return !!doc && doc.doc_type === 'CKD' && (doc.status === 'draft' || doc.status === 'confirmed')
}

/**
 * 同客户（或同一往来单位）的其他未确认单据。
 * 只有出库草稿参与合并；other 侧也显式限 CKD，不能只依赖 partner_id 的空值巧合。
 */
export function findOtherUnconfirmedDocs (doc, documents = []) {
  if (!doc || doc.status !== 'draft' || doc.doc_type !== 'CKD' || doc.partner_id == null) return []
  const partnerId = toNumberId(doc.partner_id)
  if (partnerId == null) return []
  const isCustomer = doc.doc_type === 'CKD' || doc.partner_kind === 'customer'
  if (!isCustomer) return []
  return (documents || [])
    .filter(other => other &&
      Number(other.id) !== Number(doc.id) &&
      other.status === 'draft' &&
      other.doc_type === 'CKD' &&
      other.partner_id != null &&
      toNumberId(other.partner_id) === partnerId)
    .slice()
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || Number(a.id) - Number(b.id))
}

/** 点击「拣货」后应触发的提示分支。message 逐字对应需求。 */
export function pickPromptFor (doc, documents = []) {
  if (!canPickDocument(doc)) return null
  if (doc.status === 'confirmed') {
    return { kind: 'confirmed', merge: false, otherDocs: [], message: PICK_CONFIRMED_MESSAGE }
  }
  const others = findOtherUnconfirmedDocs(doc, documents)
  if (others.length) {
    return { kind: 'merge', merge: true, otherDocs: others, message: PICK_MERGE_MESSAGE }
  }
  return { kind: 'start', merge: false, otherDocs: [], message: '' }
}

/** 作业单元换算文案（不足 1 个作业单元时不强行展示括号）。 */
export function pickWorkText (qtyI, sku) {
  if (!hasWorkUnit(sku)) return ''
  const n = Number(qtyI) / 10000
  if (!Number.isFinite(n) || n === 0) return ''
  const ratio = packRatio(sku)
  const neg = n < 0
  const abs = Math.abs(n)
  const full = Math.floor((abs + 1e-9) / ratio)
  if (full < 1) return ''
  const rem = Math.round((abs - full * ratio) * 10000) / 10000
  const wu = cleanText(sku?.work_unit)
  const unit = cleanText(sku?.unit)
  if (rem > 0) return `${neg ? '-' : ''}${full}${wu}${neg ? '-' : '+'}${fmtNum(rem)}${unit}`
  return `${neg ? '-' : ''}${full}${wu}`
}

/**
 * 拣货数量展示：
 *   100 支 / 1 提 = 10 → { value:'100', base:'100支', work:'10提', text:'100支（10提）' }
 *   没有合法作业单元 → 只显示最小销售单元。
 */
export function pickQtyDisplay (qtyI, sku) {
  const value = fmtNum(Number(qtyI) / 10000)
  const unit = cleanText(sku?.unit)
  const base = `${value}${unit}`
  const work = pickWorkText(qtyI, sku)
  return {
    value,
    base,
    work,
    text: work ? `${base}（${work}）` : base,
    promptText: work ? `${base}（${work}）` : base
  }
}

export const COMPLETION_TITLE = '将以下商品完成拣货吗？'

/** 完成拣货对话框固定标题；具体商品与双单位数量由下方 2×3 / 2×2 表格承载。 */
export function completionPrompt () {
  return COMPLETION_TITLE
}

/**
 * 完成拣货确认表格（实际 2 行）：
 *   有作业单元 → 2×3：商品名称 / 最小销售单元 / 作业单元
 *   无作业单元 → 2×2：商品名称 / 最小销售单元
 * 数据行只放具体商品名与具体数量（如 238桑果汁 | 200支 | 5提）。
 */
export function completionTable (item) {
  const hasWork = !!cleanText(item?.workUnit)
  const headers = ['商品名称', '最小销售单元', ...(hasWork ? ['作业单元'] : [])]
  const baseQty = cleanText(item?.qtyBase) || cleanText(item?.qtyText)
  const workQty = hasWork ? (cleanText(item?.qtyWork) || '—') : ''
  const cells = [cleanText(item?.name), baseQty, ...(hasWork ? [workQty] : [])]
  return { headers, cells, rows: [headers, cells], hasWorkUnit: hasWork }
}

/**
 * 统计一组拣货项的项目数与数量（最小销售单元合计 + 折合作业单位合计）。
 * units 只有所有商品完全一致时才附单位，避免把「支 / 个 / 袋」混加后乱标单位。
 */
export function summarizePickQty (items = []) {
  const list = (items || []).filter(item => item && Number.isFinite(Number(item.qtyI)))
  let baseI = 0
  let workI = 0
  let hasWork = false
  const units = new Set()
  const workUnits = new Set()
  for (const item of list) {
    baseI += Number(item.qtyI)
    if (item.unit) units.add(item.unit)
    if (item.hasWorkUnit) {
      hasWork = true
      if (item.workUnit) workUnits.add(item.workUnit)
      workI += Number(item.qtyI) / Math.max(1, Number(item.packRatio) || 1)
    }
  }
  const unitText = units.size === 1 ? [...units][0] : ''
  const workUnitText = workUnits.size === 1 ? [...workUnits][0] : '作业单位'
  return {
    count: list.length,
    baseI,
    workI,
    primary: `${fmtNum(baseI / 10000)}${unitText}`,
    secondary: hasWork ? `折合 ${fmtNum(workI / 10000)}${workUnitText}` : '',
    mixedBaseUnits: units.size > 1
  }
}

function pickStatusText (status) {
  if (status === 'confirmed') return '已确认'
  if (status === 'draft') return '未确认'
  return status || '—'
}

function displayTime (doc) {
  const text = cleanText(doc?.created_at_text)
  if (text) return text
  const raw = cleanText(doc?.created_at)
  return raw ? raw.replace('T', ' ').slice(0, 19) : '—'
}

/**
 * 由当前单据 / 商品 / 类别 / 组合模式快照构造拣货会话。
 * docIds 必须全部仍可拣货（仅 CKD 的 draft / confirmed），否则返回 null；
 * 这样崩溃恢复时不会拿过期或被作废的单据继续拣货。
 */
export function buildPickSession ({
  docIds = [],
  targetId = null,
  documents = [],
  skus = [],
  locations = [],
  categories = [],
  combos = []
} = {}) {
  const ids = [...new Set((docIds || []).map(toNumberId).filter(id => id != null))].sort((a, b) => a - b)
  if (!ids.length) return null
  const docMap = new Map((documents || []).map(doc => [Number(doc.id), doc]))
  const docs = ids.map(id => docMap.get(id))
  if (docs.some(doc => !doc || !canPickDocument(doc))) return null

  const key = ids.join(',')
  const metaDocs = docs.slice().sort((a, b) =>
    String(a.created_at || '').localeCompare(String(b.created_at || '')) || Number(a.id) - Number(b.id))
  const primary = docs.find(doc => Number(doc.id) === Number(targetId)) || metaDocs[0]
  const merged = docs.length > 1

  const skuMap = new Map((skus || []).map((sku, index) => [Number(sku.id), { sku, index }]))
  const categoryMap = new Map((categories || []).map((cat, index) => [Number(cat.id), { cat, index }]))
  const locMap = new Map((locations || []).map(loc => [Number(loc.id), loc]))

  const shipCombo = (combos || []).find(combo => cleanText(combo?.name) === SHIP_PICK_COMBO_NAME) || null
  const shipOrder = new Map((shipCombo?.sku_ids || []).map((id, index) => [Number(id), index]))

  // 合并单据里的同一商品合并成一个拣货项，数量按账面最小销售单元相加。
  // v2 指纹同时保留每个参与单据的 id/version/库位/带符号数量：汇总净额相同但跨库分摊或版次变了，旧进度必须失效。
  const aggregated = new Map()
  for (const doc of metaDocs) {
    for (const line of doc.lines || []) {
      if (doc.doc_type === 'ZHD' && line.side === 'debit') continue
      const skuId = toNumberId(line.sku_id)
      if (skuId == null) continue
      const qtyI = Number(line.qty_i) || 0
      if (!aggregated.has(skuId)) aggregated.set(skuId, { qtyI: 0, parts: [] })
      const agg = aggregated.get(skuId)
      agg.qtyI += qtyI
      const locId = line.line_loc_id ?? line.loc_id ?? doc.loc_id ?? null
      agg.parts.push([
        Number(doc.id),
        Number(doc.version) || 0,
        locId == null ? null : Number(locId),
        String(doc.doc_type || ''),
        String(line.side || ''),
        qtyI
      ])
    }
  }

  const items = []
  for (const [skuId, agg] of aggregated) {
    const qtyI = agg.qtyI
    if (qtyI === 0) continue
    const found = skuMap.get(skuId)
    const rawSku = found?.sku || { id: skuId, name: `商品 ${skuId}`, spec: '', unit: '', category_id: null }
    const name = cleanText(rawSku.name) || `商品 ${skuId}`
    const spec = cleanText(rawSku.spec)
    const unit = cleanText(rawSku.unit)
    const workUnit = hasWorkUnit(rawSku) ? cleanText(rawSku.work_unit) : ''
    const ratio = packRatio(rawSku)
    const categoryId = toNumberId(rawSku.category_id)
    const categoryInfo = categoryId == null ? null : categoryMap.get(categoryId)
    const categoryName = categoryInfo?.cat?.name || '未分类'
    const categoryRank = categoryInfo ? categoryInfo.index : 99999
    const skuRank = found ? found.index : 99999
    const inShipPick = shipOrder.has(skuId)
    const display = pickQtyDisplay(qtyI, rawSku)
    items.push({
      key: String(skuId),
      skuId,
      name,
      spec,
      unit,
      workUnit,
      packRatio: ratio,
      hasWorkUnit: !!workUnit,
      categoryId,
      categoryName,
      categoryRank,
      skuRank,
      inShipPick,
      shipPickOrder: inShipPick ? shipOrder.get(skuId) : 99999,
      qtyI,
      qty: display.value,
      qtyBase: display.base,
      qtyWork: display.work,
      qtyText: display.text,
      // 规范 JSON 元组，不用未转义竖线拼接；包含全部参与单据的版本、库位与带符号分摊。
      sig: JSON.stringify([2, skuId, qtyI, unit, workUnit, ratio, agg.parts])
    })
  }

  items.sort((a, b) =>
    (Number(b.inShipPick) - Number(a.inShipPick)) ||
    (a.inShipPick && b.inShipPick ? a.shipPickOrder - b.shipPickOrder : 0) ||
    a.categoryRank - b.categoryRank ||
    a.skuRank - b.skuRank ||
    a.skuId - b.skuId)

  const sections = []
  const shipItems = items.filter(item => item.inShipPick)
  if (shipItems.length) {
    sections.push({ key: 'ship-pick', kind: 'ship', title: SHIP_PICK_COMBO_NAME, items: shipItems })
  }
  const categorySections = new Map()
  for (const item of items) {
    if (item.inShipPick) continue
    const catKey = item.categoryId == null ? 'none' : String(item.categoryId)
    if (!categorySections.has(catKey)) {
      const section = {
        key: `category:${catKey}`,
        kind: 'category',
        title: item.categoryName,
        items: []
      }
      categorySections.set(catKey, section)
      sections.push(section)
    }
    categorySections.get(catKey).items.push(item)
  }

  const locIds = []
  for (const doc of [primary, ...metaDocs.filter(doc => doc !== primary)]) {
    if (doc.loc_id != null) {
      locIds.push(Number(doc.loc_id))
    } else {
      for (const line of doc.lines || []) {
        const locId = line.line_loc_id ?? line.loc_id
        if (locId != null) locIds.push(Number(locId))
      }
    }
  }
  const locationsText = [...new Set(locIds)]
    .map(id => cleanText(locMap.get(id)?.name) || `库位 ${id}`)
    .join('、') || '—'

  const unique = list => [...new Set(list.filter(Boolean))]
  const docSummaries = metaDocs.map(doc => ({
    id: Number(doc.id),
    docNo: doc.doc_no || `单据 ${doc.id}`,
    typeLabel: doc.type_label || doc.doc_type || '单据',
    statusLabel: pickStatusText(doc.status),
    createdAtText: displayTime(doc)
  }))
  const typeLabel = unique(docs.map(doc => doc.type_label || doc.doc_type)).join(' / ') || '—'
  const statusLabel = unique(docs.map(doc => pickStatusText(doc.status))).join(' / ') || '—'
  const partnerName = cleanText(primary?.partner_name) ||
    cleanText(docs.find(doc => cleanText(doc.partner_name))?.partner_name) ||
    '未指定客户'

  return {
    key,
    docIds: ids,
    targetId: primary ? Number(primary.id) : null,
    docNo: primary?.doc_no || '',
    merged,
    mergedSuffix: merged ? `已合并${docs.length}张单` : '',
    customerName: partnerName,
    typeLabel,
    openedAtText: displayTime(primary),
    locationsText,
    statusLabel,
    docSummaries,
    items: items.slice(),
    sections,
    shipPickCount: shipItems.length
  }
}
