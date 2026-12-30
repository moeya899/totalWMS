<script setup>
import { reactive, ref, computed, onMounted, onUnmounted, onActivated, nextTick, watch } from 'vue'
import ComboSelect from '../components/ComboSelect.vue'
import DocNoLink from '../components/DocNoLink.vue'
import QuickPickPanel from '../components/QuickPickPanel.vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import { qtyClass, STATUS_CLASS, hasWorkUnit, toBaseQty, toWorkQty, fmtNum, dualQtyText } from '../core/format.js'
import { businessDateKey } from '../core/time.js'
import { previewNegativeOH, previewConfirmNegativeOH, negativeTable } from '../core/negative.js'
import { snapshotView, formView, diffDocument } from '../core/diff.js'
import NavIcon from '../components/NavIcon.vue'
import SummaryTip from '../components/SummaryTip.vue'
import InfoTip from '../components/InfoTip.vue'
import DocDetailHead from '../components/DocDetailHead.vue'
import DocDetailLines from '../components/DocDetailLines.vue'

const mode = ref('list')
const current = ref(null)
// 打开编辑时捕获的版本：整个编辑期间都发这个值，不能随后台刷新偷偷换成最新值。
const editVersion = ref(null)
// 时间筛选：一个时间类型（创建/确认）+ 起止日期；只填起始日期即按当天精确匹配
const EMPTY_FILTERS = { type: 'ALL', status: 'ALL', partner: '', sku: '', note: '', docNo: '', timeField: 'created', timeFrom: '', timeTo: '' }
const filters = reactive({ ...EMPTY_FILTERS })
const form = reactive({
  doc_type: '', loc_id: null, to_loc_id: '', partner_id: '',
  link_doc_id: '', stocktake_id: '', note: '', lines: []
})

// v1.0.16：进入编辑时固化「上一次保存后的版本」快照。
// 保存成功会关闭抽屉，下次编辑必然重新取快照，所以对比天然是「此次 vs 上一次」，
// 不会把更早的改动累积进来。Promise 式弹窗，确认才继续保存。
const editSnapshot = ref(null)
const diffDialog = ref(null)
let diffResolve = null
const viewCtx = () => ({ skus: state.skus, partners: state.partners, locations: state.locations, documents: state.documents })
function askDiff (result, docNo) {
  return new Promise(resolve => {
    if (diffResolve) diffResolve(false)
    diffResolve = resolve
    diffDialog.value = { result, docNo }
  })
}
function resolveDiff (ok) {
  diffDialog.value = null
  const r = diffResolve
  diffResolve = null
  if (r) r(!!ok)
}

const skuName = id => state.skus.find(s => Number(s.id) === Number(id))?.name || `#${id}`
const skuSpec = id => state.skus.find(s => Number(s.id) === Number(id))?.spec || ''
const skuCode = id => state.skus.find(s => Number(s.id) === Number(id))?.code || ''
const partnerCodeOf = id => state.partners.find(p => Number(p.id) === Number(id))?.code || ''
const contains = (text, kw) => String(text ?? '').toLowerCase().includes(kw)
// 筛选框的联想候选：value 用名称，输入编码时也能联想出对应名称。
const filterPartnerOptions = computed(() => [
  { value: '', label: '全部供应商 / 客户' },
  ...state.partners.map(p => ({
    value: p.name, label: p.name, sub: p.code, keywords: `${p.code} ${p.name}`
  }))
])
const filterSkuOptions = computed(() => [
  { value: '', label: '全部商品' },
  ...state.skus.filter(s => !s.deleted_at).map(s => ({
    value: s.name, label: s.name, sub: s.code, keywords: `${s.code} ${s.name} ${s.spec}`
  }))
])
const DOC_PAGE_SIZES = [20, 50, 100]
const docPageSize = ref(50)
const docPage = ref(1)
const docPageCount = computed(() => Math.max(1, Math.ceil(docs.value.length / docPageSize.value)))
const pagedDocs = computed(() => docs.value.slice((docPage.value - 1) * docPageSize.value, docPage.value * docPageSize.value))
watch(() => [filters.type, filters.status, filters.partner, filters.sku, filters.note, filters.docNo, filters.timeField, filters.timeFrom, filters.timeTo], () => { docPage.value = 1 })
const locName = id => state.locations.find(l => Number(l.id) === Number(id))?.name || `#${id}`
const periodSeq = id => state.periods.find(p => p.id === id)?.seq || '—'
const catName = id => state.categories.find(c => Number(c.id) === Number(id))?.name || '未分类'
const isActive = x => x.active === undefined || x.active === true || Number(x.active) === 1

// ---- 双单位：两个数量框并排同时显示，任意一侧输入即刻换算另一侧 ----
// v0.29：调货单不再收「实收数量」——调入恒等于调出，账面不会凭空多出差额。
// l.qty 始终是账面基准（最小销售单元）；l.qty_work 是作业单元视角。
const skuOf = l => state.skus.find(s => Number(s.id) === Number(l?.sku_id))
function onBaseInput (l, e) {
  l.qty = e.target.value
  l.qty_work = toWorkQty(l.qty, 'base', skuOf(l))
}
function onWorkInput (l, e) {
  l.qty_work = e.target.value
  l.qty = toBaseQty(l.qty_work, 'work', skuOf(l))
}
function syncWork (l) {
  l.qty_work = toWorkQty(l.qty, 'base', skuOf(l))
}
// 作业单元列按需出现：整张单里只要有一行商品的作业单元可用就显示，否则保持 4 列
const anyWorkUnit = computed(() => form.lines.some(l => hasWorkUnit(skuOf(l))))

const docs = computed(() => {
  const pk = filters.partner.trim().toLowerCase()
  const sk = filters.sku.trim().toLowerCase()
  const nk = filters.note.trim().toLowerCase()
  const dk = filters.docNo.trim().toLowerCase()
  const timeHit = d => {
    if (!filters.timeFrom && !filters.timeTo) return true
    // 原始 *_at 是 UTC 绝对时刻；按 Asia/Shanghai 业务日匹配日期筛选。
    const v = businessDateKey((filters.timeField === 'confirmed' ? d.confirmed_at : d.created_at) ?? '')
    if (!v) return false
    const to = filters.timeTo || filters.timeFrom
    return (!filters.timeFrom || v >= filters.timeFrom) && v <= to
  }
  return state.documents.filter(d =>
    (filters.type === 'ALL' || d.doc_type === filters.type) &&
    (filters.status === 'ALL' || d.status === filters.status) &&
    (!dk || contains(d.doc_no, dk)) &&
    timeHit(d) &&
    (!pk || contains(d.partner_name, pk) || contains(partnerCodeOf(d.partner_id), pk)) &&
    (!sk || d.lines.some(l => contains(skuName(l.sku_id), sk) || contains(skuCode(l.sku_id), sk))) &&
    (!nk || contains(d.note, nk)))
})
// watch 会立即求值一次来源 getter；必须放在 docs 初始化之后，否则 docPageCount → docs 落入暂时性死区，
// 导致整个懒加载 Documents 组件 setup 抛 ReferenceError，表现为“单据录入”入口消失。
watch(docPageSize, () => { docPage.value = 1 })
watch(docPageCount, n => { if (docPage.value > n) docPage.value = n })
const confirmedTakes = computed(() => state.documents.filter(d => d.doc_type === 'PDD' && d.status === 'confirmed'))
// 与 DocDetailHead 同口径：通用链接与盘点调整单绑定（stocktake_id）都算反向关联。
const linkedToMe = computed(() => {
  if (!current.value) return []
  const id = Number(current.value.id)
  return state.documents.filter(d => Number(d.id) !== id && (
    (d.link_doc_id != null && Number(d.link_doc_id) === id) ||
    (d.doc_type === 'PDTZD' && d.stocktake_id != null && Number(d.stocktake_id) === id)
  ))
})
const involvedLocIds = computed(() => {
  const ids = [form.loc_id, form.doc_type === 'DHD' ? form.to_loc_id : null]
  if (isConvert.value) ids.push(...form.lines.map(l => l.loc_id))
  return [...new Set(ids.filter(Boolean).map(Number))]
})
// PDTZD 绑定本期间已确认盘点单且库位一致时，该盘点单正是本库位的冻结源，服务端会豁免冻结；
// 绑定上期盘点单或库位不一致时不豁免（本期该库位若已冻结仍须拒绝）。
const frozenCheckLocIds = computed(() => {
  if (form.doc_type === 'PDTZD') {
    const t = confirmedTakes.value.find(x => x.id === Number(form.stocktake_id))
    if (t && Number(t.period_id) === Number(state.period?.id) && Number(t.loc_id) === Number(form.loc_id)) {
      return involvedLocIds.value.filter(id => id !== Number(t.loc_id))
    }
  }
  return involvedLocIds.value
})
const isFrozen = computed(() => frozenCheckLocIds.value.some(id => state.frozen_loc_ids.includes(id)))
const frozenNames = computed(() => frozenCheckLocIds.value.filter(id => state.frozen_loc_ids.includes(id)).map(id => locName(id)))

// 主表往来单位：入库单只能选供应商，出库单只能选客户
const partnerKind = computed(() => form.doc_type === 'RKD' ? 'supplier' : (form.doc_type === 'CKD' ? 'customer' : null))
const partnerLabel = computed(() => partnerKind.value === 'supplier' ? '供应商' : '客户')
const needDocType = computed(() => !form.doc_type)
const needLoc = computed(() => !isConvert.value && !form.loc_id)
const needPartner = computed(() => ['RKD', 'CKD'].includes(form.doc_type) && !form.partner_id)
const needToLoc = computed(() => form.doc_type === 'DHD' && !form.to_loc_id)
// 提交后的字段错误标记；表单一有改动就清空，避免改好了还标着红
const errors = reactive({ type: false, loc: false, partner: false, toLoc: false, lines: [] })
watch(form, () => { errors.type = errors.loc = errors.partner = errors.toLoc = false; errors.lines = [] }, { deep: true })
function collectErrors () {
  errors.type = needDocType.value
  errors.loc = needLoc.value
  errors.partner = needPartner.value
  errors.toLoc = needToLoc.value
  errors.lines = []
  const list = []
  if (errors.type) list.push('未选择单据类型')
  if (errors.loc) list.push('未选择主库位')
  if (errors.partner) list.push('未选择' + partnerLabel.value)
  if (errors.toLoc) list.push('未选择目标库位')
  if (form.doc_type !== 'PDD') {
    errors.lines = form.lines.map((l, i) => (qtyToI(l.qty) === 0 ? i : -1)).filter(i => i >= 0)
    if (errors.lines.length) list.push('第 ' + errors.lines.map(i => i + 1).join('、') + ' 行数量未填或为 0')
  }
  if (isConvert.value) {
    const bad = form.lines.map((l, i) => (!l.sku_id || !l.loc_id ? i : -1)).filter(i => i >= 0)
    errors.lines = [...new Set([...errors.lines, ...bad])]
    if (bad.length) list.push('第 ' + bad.map(i => i + 1).join('、') + ' 行缺少商品或库位')
    if (!convertTotals.value.valid) list.push('转换单的借方与贷方都要有数量')
  }
  return list
}

// ---- 活跃标签：只过滤「新建单据下拉框」，不影响库存 / 盘点 / 查询 / 导入 ----
const activeCategories = computed(() => state.categories.filter(isActive))
const activeCatIds = computed(() => new Set(activeCategories.value.map(c => Number(c.id))))
// 类别停用后其下商品也不出现在下拉框（否则二级菜单会列出空类别）
const activeSkus = computed(() => state.skus.filter(s =>
  !s.deleted_at && isActive(s) && (s.category_id == null || activeCatIds.value.has(Number(s.category_id)))))
const activeLocs = computed(() => state.locations.filter(isActive))

// 编辑草稿时，原单据可能引用了现已停用的库位 / 类别 / 商品 / 往来单位：
// 把这些「当前值」以「停用」标记补回候选，保证草稿可原样保存。
function ensureCurrent (options, value, find, make) {
  if (value === '' || value == null) return options
  if (options.some(o => String(o.value) === String(value))) return options
  const row = find(value)
  return row ? [make(row), ...options] : options
}
const locOption = l => ({ value: l.id, label: l.name, sub: l.code, keywords: `${l.code} ${l.name}`, tag: isActive(l) ? '' : '停用' })
const partnerOption = p => ({ value: p.id, label: `${p.name}（${p.code}）`, keywords: `${p.code} ${p.name}`, tag: isActive(p) ? '' : '停用' })

const locOptions = computed(() => {
  const list = activeLocs.value.map(locOption)
  const find = id => state.locations.find(l => Number(l.id) === Number(id))
  return ensureCurrent(ensureCurrent(list, form.loc_id, find, locOption), form.to_loc_id, find, locOption)
})
const toLocOptions = computed(() => [
  { value: '', label: '— 请选择 —' },
  ...locOptions.value.map(o => ({ ...o, disabled: String(o.value) === String(form.loc_id) }))
])
const partnerOptions = computed(() => [
  { value: '', label: `— 请选择${partnerLabel.value} —` },
  ...ensureCurrent(
    state.partners.filter(p => p.kind === partnerKind.value && isActive(p)).map(partnerOption),
    form.partner_id, id => state.partners.find(p => Number(p.id) === Number(id)), partnerOption)
])

// 一级菜单：类别（按基础资料里设的 sort_order）；二级菜单：该类别下的商品（按建立先后）
const categoryOptions = computed(() => {
  const out = activeCategories.value.map(c => ({ value: c.id, label: c.name, sub: c.code, keywords: `${c.code} ${c.name}` }))
  const loose = activeSkus.value.filter(s => s.category_id == null).length
  if (loose) out.push({ value: '', label: '未分类', sub: `${loose} 个商品` })
  out.push({ value: 'ALL', label: '全部类别', sub: '跨类别浏览' })
  for (const l of form.lines) {
    const cid = l.category_id
    if (cid === 'ALL' || cid === '' || cid == null) continue
    if (out.some(o => String(o.value) === String(cid))) continue
    const c = state.categories.find(x => Number(x.id) === Number(cid))
    out.push({ value: cid, label: `${c?.name || '#' + cid}（停用）`, tag: '停用' })
  }
  return out
})
function skuOption (s, withGroup = false) {
  const c = state.categories.find(x => Number(x.id) === Number(s.category_id))
  return {
    value: s.id,
    // 规格单独成列，输入框里只留商品名，下拉面板仍用副行区分同名商品
    label: s.name,
    sub: [s.code, s.spec, s.unit].filter(Boolean).join(' · '),
    keywords: [s.code, s.name, s.spec, c?.name, c?.code].filter(Boolean).join(' '),
    group: withGroup ? (c?.name || '未分类') : '',
    category_id: s.category_id,
    tag: isActive(s) ? '' : '停用'
  }
}
// 输入编码 / 名称时，联想范围是「全部活跃商品」，可跨类别命中
const skuSearchOptions = computed(() => activeSkus.value.map(s => skuOption(s, true)))
function skuOptionsFor (l) {
  const cid = l.category_id
  let list
  if (cid === 'ALL') list = activeSkus.value
  else if (cid === '' || cid == null) list = activeSkus.value.filter(s => s.category_id == null)
  else list = activeSkus.value.filter(s => Number(s.category_id) === Number(cid))
  if (l.sku_id != null && l.sku_id !== '' && !list.some(s => Number(s.id) === Number(l.sku_id))) {
    const s = state.skus.find(x => Number(x.id) === Number(l.sku_id) && !x.deleted_at)
    if (s) list = [s, ...list]
  }
  return list.map(s => skuOption(s, cid === 'ALL'))
}
// 切换一级类别时，若已选商品不属于新类别就清空它。
// 不能靠 skuOptionsFor 的返回值判断：该函数为兼容草稿里的停用项，会把当前已选商品补回候选，
// 导致「永远是选中态」而清不掉，这正是切到常温奶后二级菜单仍出现挂面的原因。
function onCategoryChange (l) {
  if (l.sku_id == null || l.sku_id === '') return
  const s = state.skus.find(x => Number(x.id) === Number(l.sku_id))
  if (!s) { l.sku_id = null; return }
  const cid = l.category_id
  let belongs
  if (cid === 'ALL') belongs = true
  else if (cid === '' || cid == null) belongs = s.category_id == null
  else belongs = Number(s.category_id) === Number(cid)
  if (!belongs) l.sku_id = null
}
// 联想命中其它类别的商品时，把本行类别同步过去，保持两级菜单一致
function onSkuChange (l, opt) {
  if (!opt) return
  l.category_id = opt.category_id == null ? '' : Number(opt.category_id)
  // 换商品后按新商品的换算关系重算作业单元视角（无作业单元时自动清空）
  syncWork(l)
}

// 数量框按回车 = 加一行，并把焦点落到新行数量框，支持连续录入。
// 加行后滚到明细最底部：实际滚动的是居中弹窗的 .cd-body（明细表自身不设高度），
// 不滚的话新行落在视口外，用户会以为没加上。
const linesScroll = ref(null)
function addLine (focus = false) {
  form.lines.push(blankLine())
  nextTick(() => {
    const box = linesScroll.value
    const scroller = box?.closest('.cd-body')
    if (scroller) scroller.scrollTop = scroller.scrollHeight
    if (!focus || !box) return
    const inputs = box.querySelectorAll('.qty-input')
    inputs[inputs.length - 1]?.focus({ preventScroll: true })
  })
}

// ---- 快速选货：三栏点选批量灌入明细行（共用 QuickPickPanel）----
const quickPickOpen = ref(false)
// 转换单行结构不同（借贷+每行库位），不能用通用选货；其余类型新建与改草稿都可用
const canQuickPick = computed(() => (mode.value === 'create' || mode.value === 'edit') && !isConvert.value && isAdmin.value)
// 传给选货组件的类别带商品数（活跃过滤口径与下拉一致）
const quickCategories = computed(() => activeCategories.value.map(c => ({
  id: c.id, name: c.name, code: c.code,
  count: activeSkus.value.filter(s => Number(s.category_id) === Number(c.id)).length
})).filter(c => c.count > 0))
function openQuickPick () { if (canQuickPick.value) quickPickOpen.value = true }
function onQuickCommit (cart) {
  if (!canQuickPick.value || !cart.length) return
  // 若当前只有一行空白占位行，先移除它，避免留下空行
  const onlyBlank = form.lines.length === 1 && !form.lines[0].sku_id && !String(form.lines[0].qty || '').trim()
  if (onlyBlank) form.lines = []
  for (const r of cart) {
    const line = {
      category_id: r.sku.category_id == null ? '' : Number(r.sku.category_id),
      sku_id: Number(r.sku.id),
      qty: r.qty,
      qty_work: r.workQty || toWorkQty(r.qty, 'base', r.sku)
    }
    form.lines.push(line)
  }
  quickPickOpen.value = false
}

// 单据类型下拉只显示中文业务含义，英文代码不再出现在用户可见文案里
const docTypeOptions = [
  { value: 'RKD', label: '入库单 商品进货' }, { value: 'CKD', label: '出库单 商品出货' },
  { value: 'DHD', label: '调货单 库位转换' }, { value: 'ZHD', label: '转换单 商品转换' },
  { value: 'PDTZD', label: '盘点调整单 盘点调整' }
]
const isConvert = computed(() => form.doc_type === 'ZHD')
// 转换单借贷合计（账面整数 ×10000，按最小销售单元），用于实时平衡校验
function qtyToI (v) {
  const s = String(v ?? '').trim().replace(/^\+/, '')
  if (!/^-?\d+(\.\d{1,4})?$/.test(s)) return 0
  const neg = s.startsWith('-')
  const [i, f = ''] = (neg ? s.slice(1) : s).split('.')
  const n = Number(i) * 10000 + Number((f + '0000').slice(0, 4))
  return neg ? -n : n
}
const convertTotals = computed(() => {
  let debit = 0, credit = 0
  for (const l of form.lines) {
    const q = Math.abs(qtyToI(l.qty))
    if (l.side === 'debit') debit += q
    else if (l.side === 'credit') credit += q
  }
  // v0.25：废除「借贷必相等」。现实是 1A+1B→1C 礼盒、2A→1B 组合，差额即件数变化。
  // 只要求两侧各自 > 0；是否按比例由用户自己把握，系统按每行方向如实增减库存。
  return { debit, credit, valid: debit > 0 && credit > 0 }
})
const fq = i => {
  const n = BigInt(i), neg = n < 0n, a = neg ? -n : n
  const ip = a / 10000n, fp = (a % 10000n).toString().padStart(4, '0').replace(/0+$/, '')
  return (neg ? '-' : '') + ip.toString() + (fp ? '.' + fp : '')
}
const typeFilterOptions = computed(() => [
  { value: 'ALL', label: '全部类型' },
  ...Object.entries(state.doc_types).map(([k, t]) => ({ value: k, label: `${t.label}（${k}）` }))
])
const statusOptions = [
  { value: 'ALL', label: '全部状态' }, { value: 'draft', label: '待确认' },
  { value: 'confirmed', label: '已确认' }, { value: 'suspended', label: '已悬置' },
  { value: 'voided', label: '已作废' }
]
const timeFieldOptions = [
  { value: 'created', label: '创建时间' },
  { value: 'confirmed', label: '确认时间' }
]
const stocktakeOptions = computed(() => [
  { value: '', label: '— 请选择 —' },
  ...confirmedTakes.value.map(t => ({ value: t.id, label: `${t.doc_no}（${locName(t.loc_id)}）` }))
])
const linkOptions = computed(() => [
  { value: '', label: '无' },
  ...state.documents.map(d => ({ value: d.id, label: `${d.doc_no} · ${d.type_label}` }))
])

function newBlankLine (docType) {
  const cid = activeCategories.value[0]?.id ?? 'ALL'
  // 不再默认选中第一个商品：以前「新增商品默认就是 300桑果汁」+ 数量留空，
  // 空串被后端兜底成 0，就混进了一张 0 数量的入库明细。商品必须由用户明确选择。
  const line = { category_id: cid, sku_id: null, qty: '', qty_work: '' }
  if (docType === 'ZHD') {
    line.side = 'credit'
    line.loc_id = null   // 库位必须逐行手动选，不默认第一个
  }
  return line
}
function blankLine () {
  const line = newBlankLine(form.doc_type)
  if (isConvert.value) line.side = form.lines.filter(l => l.side === 'credit').length ? 'debit' : 'credit'
  return line
}
function blankFormState (docType = '') {
  const lines = docType === 'ZHD'
    ? [{ ...newBlankLine('ZHD'), side: 'credit', loc_id: null }, { ...newBlankLine('ZHD'), side: 'debit', loc_id: null }]
    : [newBlankLine(docType)]
  // 单据类型 / 主库位 / 往来单位一律留空，强制用户逐项手动选择，避免没看清就带着默认值建单。
  return {
    doc_type: docType, loc_id: null, to_loc_id: '', partner_id: '',
    link_doc_id: '', stocktake_id: '', note: '', lines
  }
}
function resetForm () {
  Object.assign(form, blankFormState(''))
}
function onTypeChange () {
  // 切换类型时清空往来单位：RKD 的供应商 / CKD 的客户都不能靠默认带上。
  form.partner_id = ''
  if (form.doc_type !== 'DHD') form.to_loc_id = ''
  // 切到/切离转换单时重建明细：转换单行需要 side + 行库位，其他单据用主库位
  if (isConvert.value) {
    form.lines = [{ ...blankLine(), side: 'credit', loc_id: null },
      { ...blankLine(), side: 'debit', loc_id: null }]
  } else {
    form.lines = form.lines.map(l => { const { side, loc_id, ...rest } = l; return rest })
  }
  // 新建时若只是切换了类型且表单仍是该类型的空白结构，同步基线避免「什么都没填」也判脏；
  // 用户已填过任何内容则保留旧基线，继续按真实改动提示放弃确认。
  if (mode.value === 'create' && JSON.stringify(form) === JSON.stringify(blankFormState(form.doc_type))) {
    formBaseline.value = JSON.stringify(form)
  }
}
function openCreate () {
  resetForm()
  formBaseline.value = JSON.stringify(form)
  mode.value = 'create'
}
function openDetail (d) {
  current.value = d
  editSnapshot.value = null
  mode.value = 'detail'
  if (state.docDetail !== d.doc_no) state.docDetail = d.doc_no
}
// 其他页面点单号 → 跳到单据页后自动展开对应详情；关闭浮层/路由切走时同步收口本地状态。
// 同时监听 route：Documents 被 KeepAlive 缓存时从别页切回「单据」也必须按当前 docDetail 展开。
watch(() => [state.docDetail, state.route], ([no, route]) => {
  if (route !== 'documents') {
    if (diffDialog.value) resolveDiff(false)
    return
  }
  if (!no) {
    if (mode.value === 'detail') { mode.value = 'list'; current.value = null }
    return
  }
  if (editingForm.value && formDirty.value) return
  const d = state.documents.find(x => x.doc_no === no)
  if (!d) return
  if (mode.value === 'detail' && current.value?.id === d.id) return
  openDetail(d)
})
function openEdit (d) {
  // 盘点单只读：实盘录入与修改统一在盘点工作台进行。
  if (!d || d.doc_type === 'PDD') return
  current.value = d
  editVersion.value = Number(d.version)
  // v1.0.16：快照必须在改 form 之前取——此刻 d 还是上一次保存的版本。
  editSnapshot.value = snapshotView(d, viewCtx())
  // v1.0.13：从详情抽屉点「编辑草稿」时 state.docDetail 还留着这张单号。
  // 保存后 closeDrawer 因 mode 已是 edit 不清它，导致再点同一单号时
  // openDocDetail 设的是同一个值、watch 不触发 → 点单号没反应。进编辑就先清掉。
  if (state.docDetail) actions.closeDocDetail()
  Object.assign(form, {
    doc_type: d.doc_type, loc_id: d.loc_id, to_loc_id: d.to_loc_id || '',
    partner_id: d.partner_id || '', link_doc_id: d.link_doc_id || '',
    stocktake_id: d.stocktake_id || '', note: d.note,
    lines: d.lines.map(l => {
      const s = state.skus.find(x => Number(x.id) === Number(l.sku_id))
      return {
        category_id: s?.category_id == null ? '' : Number(s.category_id), sku_id: l.sku_id,
        qty: l.qty, qty_work: toWorkQty(l.qty, 'base', s),
        ...(d.doc_type === 'ZHD' ? { side: l.side, loc_id: l.line_loc_id } : {})
      }
    })
  })
  formBaseline.value = JSON.stringify(form)
  mode.value = 'edit'
}
// 未保存保护：表单与「打开时的内容」不一致才算有改动
const formBaseline = ref('')
const editingForm = computed(() => mode.value === 'create' || mode.value === 'edit')
const formDirty = computed(() => editingForm.value && JSON.stringify(form) !== formBaseline.value)
async function closeDrawer () {
  if (diffDialog.value) resolveDiff(false)
  if (formDirty.value) {
    const yes = await actions.confirmDialog({
      title: '放弃未保存的修改？', danger: true,
      message: '这张单据还没有保存，关闭后已填写的内容会丢失。',
      confirmText: '放弃修改'
    })
    if (!yes) return
  }
  if (mode.value === 'detail' && state.docDetail) actions.closeDocDetail()
  mode.value = 'list'
  current.value = null
}

function buildPayload () {
  return {
    ...(mode.value === 'edit' ? { expected_version: editVersion.value } : {}),
    doc_type: form.doc_type,
    // 转换单据级库位无意义（库位都在每行 line_loc_id 上）。
    // 这里若写 Number(null)=0，后端会把它当有效库位写进 documents.loc_id，触发外键错。
    loc_id: form.doc_type === 'ZHD' || form.loc_id == null || form.loc_id === '' ? null : Number(form.loc_id),
    to_loc_id: form.doc_type === 'DHD' && form.to_loc_id ? Number(form.to_loc_id) : null,
    partner_id: form.partner_id ? Number(form.partner_id) : null,
    link_doc_id: form.link_doc_id ? Number(form.link_doc_id) : null,
    stocktake_id: form.stocktake_id ? Number(form.stocktake_id) : null,
    note: form.note,
    // l.qty 本身就是账面基准（最小销售单元），作业单元框只负责反向换算它
    lines: form.lines.map(l => ({
      sku_id: Number(l.sku_id), qty: l.qty,
      ...(isConvert.value ? { side: l.side, line_loc_id: Number(l.loc_id) } : {})
    }))
  }
}
// 「什么都没填」的明细行：没选商品、两个数量框都空。用户点了加一行又没录东西就保存时，
// 先问要不要删掉这些行，删完再走数量、负库存等后续校验。
const isBlankLine = l => !l.sku_id && !String(l.qty ?? '').trim() && !String(l.qty_work ?? '').trim()
async function submit () {
  const blanks = form.lines.filter(isBlankLine)
  if (blanks.length) {
    if (blanks.length === form.lines.length) {
      actions.notify('error', '明细行都是空的，请至少填写一行再保存')
      return
    }
    const yes = await actions.confirmDialog({
      title: `有 ${blanks.length} 行没有输入任何内容`,
      message: '是否删除这些未输入行后再保存？删除后系统会继续检查其他项目（例如负库存）。',
      confirmText: '删除后保存', cancelText: '我再看看'
    })
    if (!yes) return
    form.lines = form.lines.filter(l => !isBlankLine(l))
  }
  const problems = collectErrors()
  if (problems.length) {
    actions.notify('error', '还有 ' + problems.length + ' 处需要修改后才能保存', problems)
    await nextTick()
    const first = document.querySelector('.center-dialog .invalid')
    if (first) { first.scrollIntoView({ block: 'center', behavior: 'smooth' }); first.focus?.({ preventScroll: true }) }
    return
  }
  const payload = buildPayload()
  // v1.0.16：草稿编辑先确认「本次 vs 上一次」的改动。放在负库存提示之前——
  // 用户选「继续编辑」时不该再弹第二个框。新建单据不需要对比。
  if (mode.value === 'edit' && editSnapshot.value) {
    const result = diffDocument(editSnapshot.value, formView(form, viewCtx(), current.value.doc_no))
    const yes = await askDiff(result, current.value.doc_no)
    if (!yes) return
  }
  // 草稿编辑：先把原单的库存影响反向冲回，再预测新值，避免把"本来就负"误报成新产生的。
  const oldPayload = mode.value === 'edit' ? {
    doc_type: current.value.doc_type, loc_id: current.value.loc_id,
    to_loc_id: current.value.to_loc_id, lines: current.value.lines
  } : null
  const negatives = previewNegativeOH(payload, state.balance, oldPayload)
  if (negatives.length) {
    const yes = await actions.confirmDialog({
      title: `本次录入会产生 ${negatives.length} 条负库存`,
      message: '已放开「货未到先开单」：这些商品 × 库位的可用库存会变成负数。确认后仍会保存，工作台会持续提示，后续出库要留意可用库存。',
      table: negativeTable(negatives, { skus: state.skus, locations: state.locations }),
      confirmText: '仍然保存', cancelText: '返回修改', danger: true
    })
    if (!yes) return
  }
  const ok = mode.value === 'create'
    ? await actions.createDoc(payload)
    : await actions.updateDoc(current.value.id, payload)
  if (ok) {
    // 保存成功：以当前内容作为基线，关闭时不再提示未保存
    formBaseline.value = JSON.stringify(form)
    closeDrawer()
  }
}
function onDrawerKey (e) {
  // 确认框自己处理 Esc 时会阻止默认行为，这里不再重复响应；KeepAlive 非激活时不接管键盘
  if (e.key !== 'Escape' || e.defaultPrevented || state.dialog || state.route !== 'documents') return
  if (diffDialog.value) {
    e.preventDefault()
    e.stopPropagation()
    resolveDiff(false)
    return
  }
  if (!editingForm.value) return
  e.preventDefault()
  closeDrawer()
}
function clearFilters () {
  Object.assign(filters, EMPTY_FILTERS)
}
const hasFilter = computed(() => JSON.stringify(filters) !== JSON.stringify(EMPTY_FILTERS))
async function act (fn, closeAfter = false) {
  const id = current.value?.id
  const ok = await fn()
  if (ok) {
    if (closeAfter) return closeDrawer()
    current.value = state.documents.find(d => d.id === id) || null
  }
  return ok
}
// 快捷入口：?open=create 可直接展开新建单据（便于演示与自动化检查）
onMounted(() => {
  const wantCreate = typeof location !== 'undefined' && new URLSearchParams(location.search).get('open') === 'create' && isAdmin.value
  if (wantCreate) return openCreate()
  // 从其它页面点单号跳过来时，直接展开该单详情
  if (state.docDetail) {
    const d = state.documents.find(x => x.doc_no === state.docDetail)
    if (d) openDetail(d)
  }
  document.addEventListener('keydown', onDrawerKey)
})
onActivated(() => {
  if (state.route !== 'documents' || !state.docDetail) return
  if (editingForm.value && formDirty.value) return
  const d = state.documents.find(x => x.doc_no === state.docDetail)
  if (d && !(mode.value === 'detail' && current.value?.id === d.id)) openDetail(d)
})
onUnmounted(() => {
  document.removeEventListener('keydown', onDrawerKey)
  if (diffDialog.value) resolveDiff(false)
})

// ---- 破坏性操作一律走应用内确认弹窗，不用 window.confirm ----

// 「更多操作」下拉（v1.0.33）：把作废 / 悬置 / 编辑收进一个菜单。
// 只有非盘点草稿才允许在这里做这三件事；盘点单一律到盘点工作台处理。
const moreOpen = ref(false)
const moreMenuPos = ref({ left: 0, top: 0 })
const moreMenuStyle = computed(() => ({ left: moreMenuPos.value.left + 'px', top: moreMenuPos.value.top + 'px' }))
const canSuspend = computed(() => !!state.doc_types[current.value?.doc_type]?.suspendable)
const canEdit = computed(() => current.value?.doc_type !== 'PDD')

/** 菜单位置：按钮在底栏左下，菜单向上弹出（底栏贴着视口底部，向下会出屏）。 */
const MENU_W = 208
const MENU_H = 158   // 最多 3 条 ≈ 3×46 + 内边距
function toggleMore (e) {
  if (!current.value || current.value.doc_type === 'PDD') { moreOpen.value = false; return }
  if (moreOpen.value) { moreOpen.value = false; return }
  const r = e.currentTarget.getBoundingClientRect()
  // 水平：默认与按钮左缘对齐、向右展开；若右边缘会出屏，则改为贴住视口右侧 8px。
  // 只做「不越界」修正，不居中——下拉菜单与触发它的按钮左对齐是常规，居中会显得脱节。
  let left = r.left
  if (left + MENU_W > window.innerWidth - 8) left = window.innerWidth - MENU_W - 8
  if (left < 8) left = 8
  // 垂直：优先向上弹；若上方空间不足（窗口很矮），改为向下。
  let top = r.top - MENU_H - 8
  if (top < 8) top = r.bottom + 8
  moreMenuPos.value = { left: Math.round(left), top: Math.round(top) }
  moreOpen.value = true
}
function onMorePick (kind) {
  moreOpen.value = false
  // 等一帧再执行，让菜单先关掉，避免确认弹窗与菜单叠在一起闪一下
  nextTick(() => {
    if (!current.value) return
    if (kind === 'void') doVoid()
    else if (kind === 'suspend') doSuspend()
    else if (kind === 'edit') openEdit(current.value)
  })
}
// 抽屉关闭 / 切换单据时收起菜单，避免菜单挂在 body 上残留
watch([current, mode], () => { moreOpen.value = false })

async function doSuspend () {
  const d = current.value
  if (!d || d.doc_type === 'PDD') return
  const first = await actions.confirmDialog({
    step: '第 1 / 2 次确认', title: `悬置 ${d.doc_no}？`, danger: true,
    message: '悬置后不可取消，只能通过「转期」迁移到下一期间。该单会被系统视作不存在，直到管理员转期。',
    confirmText: '继续', cancelText: '放弃'
  })
  if (!first) return
  const second = await actions.confirmDialog({
    step: '第 2 / 2 次确认', title: '确认悬置（不可撤销）', danger: true,
    message: '该单已造成的库存影响会被自动反向冲回；实物仍在现场并计入盘点的可用库存。确认后状态变为「已悬置」，只能由管理员转期。',
    detail: [`单号 ${d.doc_no}`, `${d.type_label} · 第 ${periodSeq(d.period_id)} 期`, '系统会写一条反向流水，不删除原流水'],
    confirmText: '确认悬置', cancelText: '返回'
  })
  if (!second) return
  await act(() => actions.suspend(d.id))
}
async function doVoid () {
  const d = current.value
  if (!d || d.doc_type === 'PDD') return
  const yes = await actions.confirmDialog({
    title: '作废这张单据？', danger: true,
    message: '界面叫「删除」，库内实为作废留痕：反向流水冲回库存影响、单据标为已作废，不做物理删除。',
    confirmText: '确认', cancelText: '取消'
  })
  if (yes) await act(() => actions.removeDoc(d.id), true)
}
async function doConfirm () {
  const d = current.value
  // 盘点单在本页完全只读，确认一律到盘点工作台办理；这里只处理其它单据。
  if (!d || d.doc_type === 'PDD') return
  // 先把「确认后不可改删」讲清楚，用户点头了才继续往下判负库存。
  // 顺序很重要：若先弹负库存、再弹不可改删，用户会以为「仍然确认」已经过账了。
  const goOn = await actions.confirmDialog({
    title: `确认单据 ${d.doc_no}？`, danger: true,
    message: '已确认单据不可修改、不可删除。确认后将按单据内容过账，无法撤回。如需更正，只能另开一张单据并链接本单，用负数行冲销。',
    detail: [
      `${d.type_label}${d.partner_name ? ' · ' + d.partner_name : ''}`,
      '库存将立即按本单内容变动'
    ],
    confirmText: '确认单据', cancelText: '再检查一下'
  })
  if (!goOn) return
  // 确认时再提示一次负库存（v1.0.29 修）：口径改成「确认后 OH 仍为负」才提示。
  // 旧实现只看「这些商品当前 OH 是否为负」，于是入库单也被拦——可入库确认会 PO−q / OH+q，
  // 恰恰是把 −5 补成 +5 的那一步。需求方 2026-12-08：这种单不该提示。
  const negatives = previewConfirmNegativeOH(d, state.balance)
  if (negatives.length) {
    const isInbound = d.doc_type === 'RKD'
    const yes = await actions.confirmDialog({
      title: `确认后仍有 ${negatives.length} 条负库存`,
      message: isInbound
        ? '这张入库单确认后，这些商品 × 库位的可用库存仍是负数（入库数量不够补齐缺口）。确认仍会继续，工作台会持续提示。'
        : '这些商品 × 库位的可用库存已是负数（多为「货未到先开单」所致），本单确认不会改变它。确认仍会继续，工作台会持续提示，后续出库请留意可用库存。',
      table: negativeTable(negatives, { skus: state.skus, locations: state.locations }),
      confirmText: '仍然确认', cancelText: '返回检查', danger: true
    })
    if (!yes) return
  }
  await act(() => actions.confirm(d.id))
}
function onTakeChange () {
  const t = confirmedTakes.value.find(x => x.id === Number(form.stocktake_id))
  if (t) form.loc_id = t.loc_id
}
// 明细悬停详情：一行一个商品，名称 + 最小销售单元（含作业单元换算）。
function detailLines (d) {
  if (d.doc_type === 'PDD') {
    return d.lines.map(l => `${skuName(l.sku_id)} · 账面 ${l.book_qty || '0'} · 实盘 ${l.counted_qty ?? '—'}`)
  }
  return d.lines.map(l => {
    const sku = state.skus.find(x => Number(x.id) === Number(l.sku_id))
    return `${skuName(l.sku_id)}　${dualQtyText(l.qty, l.qty_i, sku)}`
  })
}

function goWorkspace () {
  const loc = current.value?.loc_id
  closeDrawer()
  actions.openStocktake(loc)
}
</script>

<template>
  <div class="documents-page">
    <div class="page-head">
      <div><h2>单据<InfoTip place="right" :width="320">库位生成盘点单后即冻结，暂停该库位的新录单；删除盘点草稿或开启下一期间后解冻。</InfoTip></h2></div>
      <div class="row">
        <button class="btn primary" :disabled="!isAdmin || !state.period" @click="openCreate">＋ 新建单据</button>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <span class="muted">已加载 {{ docs.length }} 张<template v-if="state.documents_truncated">（历史已分页，未加载完）</template></span>
        <button v-if="state.documents_truncated" class="btn" :disabled="state.documents_loading_more" @click="actions.loadOlderDocuments()">
          {{ state.documents_loading_more ? '加载中…' : '加载更早历史' }}
        </button>
      </div>
      <div class="card-body">
        <div class="filter-bar one-line">
          <div class="field"><label>单据类型</label>
            <ComboSelect v-model="filters.type" :options="typeFilterOptions" :searchable="false" placeholder="全部类型" />
          </div>
          <div class="field"><label>单据状态</label>
            <ComboSelect v-model="filters.status" :options="statusOptions" :searchable="false" placeholder="全部状态" />
          </div>
          <div class="field docno-field"><label>单据编号</label><input v-model="filters.docNo" placeholder="单号模糊匹配，例如 CK20261126" /></div>
          <div class="field"><label>供应商 / 客户（可联想）</label>
            <ComboSelect v-model="filters.partner" :options="filterPartnerOptions" allowFree placeholder="名称或编码，例如 示例客户 A / SUP01" />
          </div>
          <div class="field"><label>商品名称 / 编码（可联想）</label>
            <ComboSelect v-model="filters.sku" :options="filterSkuOptions" allowFree placeholder="例如 桑果汁 / SKU001" />
          </div>
          <div class="field"><label>备注</label><input v-model="filters.note" placeholder="例如 老板 / 公司（模糊匹配）" /></div>
          <div class="field time-field"><label>时间类型</label>
            <ComboSelect v-model="filters.timeField" :options="timeFieldOptions" :searchable="false" />
          </div>
          <div class="field date-field"><label>起始日期</label><input type="date" v-model="filters.timeFrom" :max="filters.timeTo || undefined" /></div>
          <div class="field date-field"><label>结束日期</label><input type="date" v-model="filters.timeTo" :min="filters.timeFrom || undefined" title="只选一天时可不填，默认与起始日期相同" /></div>
        </div>
      </div>
      <div v-if="docs.length" class="doc-list-toolbar">
        <label>每页
          <select v-model.number="docPageSize" aria-label="单据每页条数">
            <option v-for="n in DOC_PAGE_SIZES" :key="n" :value="n">{{ n }} 条</option>
          </select>
        </label>
        <span class="muted">第 {{ docPage }} / {{ docPageCount }} 页 · 本页 {{ pagedDocs.length }} 张 · 共 {{ docs.length }} 张</span>
        <div class="row">
          <button class="btn small" :disabled="docPage <= 1" @click="docPage--">上一页</button>
          <button class="btn small" :disabled="docPage >= docPageCount" @click="docPage++">下一页</button>
        </div>
      </div>
      <div class="card-body tight scroll">
        <table class="sticky-table sticky-last">
          <thead><tr><th>单号</th><th>类型</th><th>状态</th><th class="col-low">期间</th><th>往来单位</th><th class="col-low">备注</th><th>明细摘要</th><th>创建时刻</th><th></th></tr></thead>
          <tbody>
            <tr v-for="d in pagedDocs" :key="d.id">
              <td><DocNoLink :no="d.doc_no" /></td>
              <td>{{ d.type_label }} <span class="muted">{{ d.doc_type }}</span></td>
              <td><span :class="STATUS_CLASS[d.status]">{{ d.status_label }}</span> <span v-if="d.auto_generated" class="tag tag-blue">系统生成</span></td>
              <td class="muted col-low">第 {{ periodSeq(d.period_id) }} 期</td>
              <td>{{ d.partner_name || '—' }} <span v-if="d.partner_kind" class="muted">{{ d.partner_kind === 'supplier' ? '供应商' : '客户' }}</span></td>
              <td class="muted col-low" style="max-width:180px">{{ d.note || '—' }}</td>
              <td><SummaryTip :lines="detailLines(d)" /></td>
              <td class="muted">{{ d.created_at_text }}</td>
              <td><button class="btn-link" @click="openDetail(d)">查看 →</button></td>
            </tr>
            <tr v-if="!docs.length"><td colspan="9" class="empty">没有符合条件的单据<button v-if="hasFilter" class="btn small empty-action" @click="clearFilters">清除筛选</button></td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="row" v-if="docs.length" style="margin-top:10px">
      <button class="btn" :disabled="docPage <= 1" @click="docPage--">上一页</button>
      <span class="muted">第 {{ docPage }} / {{ docPageCount }} 页 · 本页 {{ pagedDocs.length }} 张，共 {{ docs.length }} 张</span>
      <button class="btn" :disabled="docPage >= docPageCount" @click="docPage++">下一页</button>
    </div>

    <!-- 新建 / 编辑居中弹窗 -->
    <template v-if="mode === 'create' || mode === 'edit'">
      <div class="mask" @click="closeDrawer"></div>
      <div class="center-dialog doc-editor-dialog" role="dialog" aria-modal="true" :aria-label="mode === 'create' ? '新建单据' : '修改草稿'">
        <div class="cd-head"><h3>{{ mode === 'create' ? '新建单据' : '修改草稿 ' + (current?.doc_no || '') }}</h3><button class="x" title="关闭" aria-label="关闭" @click="closeDrawer">×</button></div>
        <div class="cd-body">
          <div class="form-grid head-grid">
            <div class="field"><label>单据类型<span class="required">*</span></label>
              <ComboSelect v-model="form.doc_type" :class="{ invalid: errors.type }" :options="docTypeOptions" placeholder="选择单据类型" :searchable="false" :disabled="mode === 'edit'" @change="onTypeChange" />
              <p v-if="errors.type" class="field-error">请选择单据类型</p>
            </div>
            <div class="field" v-if="!isConvert"><label>主库位<span class="required">*</span><InfoTip place="right" :width="280">只可选活跃库位；没有时请先到「基础资料」启用。</InfoTip></label>
              <ComboSelect v-model="form.loc_id" :class="{ invalid: errors.loc }" :options="locOptions" placeholder="选择主库位" empty-text="暂无活跃库位" />
              <p v-if="errors.loc" class="field-error">请选择主库位</p>
            </div>
            <div class="field" v-if="form.doc_type === 'DHD'"><label>目标库位（调货至）</label>
              <ComboSelect v-model="form.to_loc_id" :class="{ invalid: errors.toLoc }" :options="toLocOptions" placeholder="选择目标库位" />
              <p v-if="errors.toLoc" class="field-error">请选择目标库位</p>
            </div>
            <div class="field" v-if="partnerKind"><label>{{ partnerLabel }}<span class="required">*</span></label>
              <ComboSelect v-model="form.partner_id" :class="{ invalid: errors.partner }" :options="partnerOptions" :placeholder="`选择${partnerLabel}`" empty-text="没有匹配的往来单位" />
              <p v-if="errors.partner" class="field-error">请选择{{ partnerLabel }}</p>
            </div>
          </div>

          <div class="form-grid tail-grid" style="margin-top:10px">
            <div class="field"><label>链接单据（可选）</label>
              <ComboSelect v-model="form.link_doc_id" :options="linkOptions" placeholder="无" />
            </div>
            <div class="field"><label>备注</label><input v-model="form.note" placeholder="选填" /></div>
          </div>

          <div v-if="form.doc_type === 'PDTZD'" class="field" style="margin-top:10px">
            <label>绑定盘点单<InfoTip place="right" :width="340">盘点调整单必须绑定一张已确认的盘点单（可绑定上期盘点单，用于前期差错更正）；它只影响本期间库存，不改写已冻结的期初。</InfoTip></label>
            <ComboSelect v-model="form.stocktake_id" :options="stocktakeOptions" @change="onTakeChange" placeholder="选择盘点单" />
          </div>

          <div v-if="isFrozen" class="notice error">库位「{{ frozenNames.join('、') }}」已生成盘点单并冻结，此单会被服务端拒绝。请换库位，或先删除该盘点单 / 开启下一期间。</div>

          <p v-if="!isConvert" class="field-inline-hint">选类别后，不输入只列该类别商品；直接输入编码或名称可跨类别查找。</p>
          <div class="card" style="margin-top:6px">
            <div class="card-head">
              <h3>明细行</h3>
              <div class="row" style="gap:8px">
                <button v-if="canQuickPick" class="btn small primary" @click="openQuickPick"><NavIcon inline name="bolt" /> 快速选货</button>
                <button class="btn small" :disabled="!isAdmin" @click="addLine()">＋ 增加一行</button>
              </div>
            </div>
            <div ref="linesScroll" class="card-body tight scroll">
              <table class="line-table">
                <thead><tr>
                  <th v-if="isConvert" style="min-width:80px">方向</th>
                  <th v-if="isConvert" style="min-width:110px">库位（每行）</th>
                  <th style="min-width:140px">商品类别</th>
                  <th style="min-width:200px">商品名称<InfoTip place="left" :width="280">不输入时只列所选类别的商品；直接输入编码 / 名称可跨类别联想。</InfoTip></th>
                  <th style="min-width:130px">商品规格</th>
                  <th style="min-width:140px">数量（最小销售单元）</th>
                  <th v-if="anyWorkUnit" style="min-width:140px">数量（作业单元）</th>
                  <th v-if="form.doc_type === 'DHD'" style="min-width:90px">调入数量</th><th class="line-ops"></th>
                </tr></thead>
                <tbody>
                  <tr v-for="(l, i) in form.lines" :key="i">
                    <td v-if="isConvert">
                      <ComboSelect v-model="l.side" :options="[{ value: 'credit', label: '贷 · 转出' }, { value: 'debit', label: '借 · 转入' }]" :searchable="false" />
                    </td>
                    <td v-if="isConvert"><ComboSelect v-model="l.loc_id" :options="locOptions" placeholder="选择库位" /></td>
                    <td><ComboSelect v-model="l.category_id" :options="categoryOptions" @change="onCategoryChange(l)" placeholder="选择类别" /></td>
                    <td><ComboSelect
                      v-model="l.sku_id" :options="skuOptionsFor(l)" :search-options="skuSearchOptions"
                      @change="onSkuChange(l, $event)" placeholder="输入商品编码或名称"
                      empty-text="没有匹配的商品" /></td>
                    <td class="sku-spec-cell">{{ skuOf(l)?.spec || '—' }}</td>
                    <td>
                      <div class="qty-input-wrap">
                        <input :value="l.qty" class="qty-input" :class="[qtyClass(l.qty), { invalid: errors.lines.includes(i) }]" placeholder="必填" @input="onBaseInput(l, $event)" @keydown.enter.prevent="addLine(true)" />
                        <span v-if="skuOf(l)?.unit" class="qty-unit">{{ skuOf(l).unit }}</span>
                      </div>
                    </td>
                    <td v-if="anyWorkUnit">
                      <div v-if="hasWorkUnit(skuOf(l))" class="qty-input-wrap">
                        <input :value="l.qty_work" class="qty-input" :class="qtyClass(l.qty_work)" placeholder="自动换算" @input="onWorkInput(l, $event)" @keydown.enter.prevent="addLine(true)" />
                        <span class="qty-unit">{{ skuOf(l).work_unit }}</span>
                      </div>
                    </td>
                    <td v-if="form.doc_type === 'DHD'" class="muted">={{ l.qty || '—' }} {{ skuOf(l)?.unit || '' }}</td>
                    <td class="line-ops"><button class="btn small danger" @click="form.lines.splice(i, 1)" :disabled="form.lines.length === 1">×</button></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div v-if="isConvert" class="notice" :class="convertTotals.valid ? 'success' : 'error'">
            <b>转换比例：</b>借（转入）合计 <code>{{ fq(convertTotals.debit) }}</code> ｜
            贷（转出）合计 <code>{{ fq(convertTotals.credit) }}</code> ｜
            <span v-if="convertTotals.valid">✓ 借贷两侧都有数量，可以保存（按比例转换，不要求相等）</span>
            <span v-else>✗ 借贷两侧都须有数量且大于 0</span>
          </div>
        </div>
        <div class="cd-foot">
          <button class="btn" @click="closeDrawer">取消</button>
          <div class="spacer"></div>
          <button class="btn primary" :disabled="!isAdmin || state.busy" @click="submit">{{ state.busy ? '保存中…' : (mode === 'create' ? '保存单据' : '保存修改') }}</button>
        </div>
      </div>

      <!-- 快速选货面板：三栏点选后把明细灌入上面的 form.lines -->
      <QuickPickPanel v-if="quickPickOpen" embedded :categories="quickCategories" :skus="activeSkus"
                      commit-text="填入明细行" hint="提交后明细填入本单据，仍可继续调整后保存"
                      @close="quickPickOpen = false" @commit="onQuickCommit" />
    </template>

    <!-- 详情居中弹窗 -->
    <template v-if="mode === 'detail' && current">
      <div class="mask" @click="closeDrawer"></div>
      <div class="center-dialog doc-detail-dialog" role="dialog" aria-modal="true" aria-label="单据详情">
        <!-- 关闭按钮固定在弹窗右上角，不随内容滚动。
             v1.0.35：抬头整块搬进 .cd-body 内随之滚动，冻结的只有明细表表头
              （需求方 2026-12-09：以前冻住「单据信息」那一大块，滚动时占掉半屏，很怪）。
             所以 × 不能再挂在抬头的 actions 槽里，否则跟着滚走。 -->
        <button class="x dd-close-fixed" @click="closeDrawer" title="关闭">×</button>
        <div class="cd-body dd-body">
          <!-- 抬头整块由共享组件渲染：单号+复制、类型、往来单位、状态、元信息、备注。
               这里不再另起一条「单号 · 类型」的横幅，避免同一信息出现两次。 -->
          <DocDetailHead :doc="current" />
          <div v-if="current.doc_type === 'PDD'" class="dd-tip">
            <template v-if="current.status === 'draft'">
              本页仅只读查看，实盘录入、保存、确认盘点与删除草稿请到
              <button class="btn-link" @click="goWorkspace">盘点工作台 →</button>处理。
            </template>
            <template v-else>
              本页仅提供只读追溯；完整盘点明细与导出核对文件请到
              <button class="btn-link" @click="goWorkspace">盘点工作台 →</button>查看。
            </template>
          </div>

          <DocDetailLines :doc="current" />
        </div>
        <div class="cd-foot" v-if="isAdmin">
          <template v-if="current.status === 'draft' && current.doc_type !== 'PDD'">
            <!-- v1.0.33：破坏性/次要操作收进「更多操作」，主按钮只留确认。
                 已确认 / 已悬置 / 已作废 的单据没有可做的改动，整块不渲染。
                 下拉菜单按钮放在底栏最左（不靠墙，底栏自带 padding），
                 确认按钮仍在最右，形成「左次要 右主要」的常规布局。 -->
            <button class="btn more-btn" :class="{ open: moreOpen }" @click="toggleMore">更多操作<NavIcon class="caret" name="chevron-down" /></button>
            <div class="spacer"></div>
            <button class="btn primary" :disabled="state.busy" @click="doConfirm">确认单据</button>
          </template>
          <button class="btn primary" v-else-if="current.status === 'suspended' && current.doc_type !== 'PDD'" @click="act(() => actions.transfer(current.id))">转期到当前期间</button>
          <template v-else-if="current.doc_type === 'PDD' && current.status === 'draft'">
            <button class="btn" @click="closeDrawer">关闭</button>
            <button class="btn primary" @click="goWorkspace">到盘点工作台处理</button>
          </template>
          <button class="btn" v-else @click="closeDrawer">关闭</button>
        </div>
        <div class="cd-foot" v-else><button class="btn" @click="closeDrawer">关闭（观察者只读）</button></div>
      </div>

      <!-- 「更多操作」下拉：Teleport 到 body + position:fixed。
           弹窗是 position:fixed 的层叠上下文，菜单若留在弹窗内会被 .cd-body 的
           overflow 裁掉（和 InfoTip 同一个坑）。坐标在 toggleMore 里按按钮实测矩形算。 -->
      <Teleport to="body">
        <div v-if="moreOpen" class="more-mask" @click="moreOpen = false"></div>
        <div v-if="moreOpen" class="more-menu" :style="moreMenuStyle" role="menu">
          <!-- 这个菜单只服务非盘点草稿；盘点单的删除与其它操作都在盘点工作台。 -->
          <button class="more-item" role="menuitem" @click="onMorePick('void')">
            <span class="mi-label">作废</span>
            <span class="mi-hint">反向冲回库存影响，单据留痕</span>
          </button>
          <button v-if="canSuspend" class="more-item" role="menuitem" @click="onMorePick('suspend')">
            <span class="mi-label">悬置</span>
            <span class="mi-hint">视作不存在，需两次确认</span>
          </button>
          <button v-if="canEdit" class="more-item" role="menuitem" @click="onMorePick('edit')">
            <span class="mi-label">编辑</span>
            <span class="mi-hint">修改明细与抬头</span>
          </button>
        </div>
      </Teleport>
    </template>

    <!-- 草稿保存前的改动对比：Teleport 到 body，避免被弹窗的 overflow 裁掉 -->
    <Teleport to="body">
      <div v-if="diffDialog" class="diff-mask" @click.self="resolveDiff(false)">
        <div class="diff-box" role="dialog" aria-modal="true" tabindex="-1" @keydown.esc.stop.prevent="resolveDiff(false)">
          <div class="diff-head">
            <h3>{{ diffDialog.result.changed ? '本次改动确认' : '没有改动' }}</h3>
            <span class="muted">{{ diffDialog.docNo }}</span>
          </div>
          <div class="diff-body">
            <p class="diff-lead">{{ diffDialog.result.changed
              ? '以下是本次编辑相较于上一次保存的改动（不含更早的修改）：'
              : '什么也没改动。' }}</p>
            <template v-if="diffDialog.result.changed">
              <div v-if="diffDialog.result.fields.length" class="diff-section">
                <h4>单据信息</h4>
                <table class="diff-table">
                  <thead><tr><th>项目</th><th>上一次保存</th><th>本次保存</th><th>变动</th></tr></thead>
                  <tbody>
                    <tr v-for="f in diffDialog.result.fields" :key="f.key">
                      <td>{{ f.label }}</td><td class="diff-old">{{ f.before }}</td><td class="diff-new">{{ f.after }}</td><td class="diff-delta">{{ f.delta || '—' }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div v-if="diffDialog.result.lines.length" class="diff-section">
                <h4>明细行</h4>
                <table class="diff-table">
                  <thead><tr><th>变化</th><th>商品</th><th>上一次保存</th><th>本次保存</th><th>变动</th></tr></thead>
                  <tbody>
                    <tr v-for="(l, i) in diffDialog.result.lines" :key="i">
                      <td><span class="tag" :class="l.type === 'added' ? 'tag-green' : l.type === 'removed' ? 'tag-red' : 'tag-amber'">{{ l.type === 'added' ? '新增' : l.type === 'removed' ? '删除' : '修改' }}</span></td>
                      <!-- 新增行的「—」用红色单横线；其余旧值统一深灰，不再加删除线（否则和横线叠成双线） -->
                      <td>{{ l.label }}</td>
                      <td :class="l.type === 'added' ? 'diff-none' : 'diff-old'">{{ l.before }}</td>
                      <td :class="l.type === 'removed' ? 'diff-old' : 'diff-new'">{{ l.after }}</td>
                      <td class="diff-delta">{{ l.delta }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </template>
          </div>
          <div class="diff-foot">
            <button class="btn" @click="resolveDiff(false)">继续编辑</button>
            <button class="btn primary" @click="resolveDiff(true)">{{ diffDialog.result.changed ? '确认改动并保存' : '仍然保存' }}</button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.doc-list-toolbar { display:flex; align-items:center; flex-wrap:wrap; gap:8px 14px; padding:9px 16px; border-top:1px solid var(--wms-border-soft, var(--line)); border-bottom:1px solid var(--wms-border-soft, var(--line)); background:var(--wms-surface-2, transparent); font-size:12.5px; }
.doc-list-toolbar label { display:inline-flex; align-items:center; gap:6px; color:var(--wms-text-2, var(--muted)); white-space:nowrap; }
.doc-list-toolbar select { min-height:30px; padding:3px 24px 3px 8px; border:1px solid var(--wms-border, var(--line)); border-radius:5px; background:var(--wms-input-bg, var(--surface)); color:var(--wms-text, var(--text)); font-size:12.5px; }
.doc-list-toolbar > .row { margin-left:auto; gap:6px; }
/* 抬头一行三件：单据类型 / 主库位（或目标库位）/ 往来单位 */
.head-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
/* 链接单据与备注：备注更宽，链接单号短 */
.tail-grid { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); }

/* 改动对比弹窗：Teleport 到 body 且 fixed 定位；浅色底深色字，与工作区主题一致 */
.diff-mask { position: fixed; inset: 0; z-index: calc(var(--z-toast) + 6); background: var(--wms-mask, rgba(2, 7, 16, .72)); backdrop-filter: none; display: flex; align-items: center; justify-content: center; padding: 16px; }
.diff-box { width: min(820px, calc(100vw - 32px)); max-height: 88dvh; display: flex; flex-direction: column; background: var(--wms-surface, #111c30); border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 12px; box-shadow: var(--wms-shadow-overlay, 0 18px 50px -18px rgba(0, 0, 0, .72)); overflow: hidden; color: var(--wms-text, #edf3fc); }
.diff-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 18px; border-bottom: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.diff-head h3 { margin: 0; color: var(--wms-text, #edf3fc); font-size: 17px; font-weight: 600; line-height: 24px; }
.diff-head .muted { color: var(--wms-text-3, #8fa5c1); font-size: 12px; font-family: var(--mono, ui-monospace, Consolas, monospace); }
.diff-body { padding: 12px 18px 16px; overflow: auto; flex: 1; font-size: 13px; }
.diff-lead { margin: 0 0 12px; color: var(--wms-text-2, #b1c2d9); }
.diff-section { margin-bottom: 14px; }
.diff-section h4 { margin: 0 0 8px; color: var(--wms-text, #edf3fc); font-size: 13px; font-weight: 600; }
.diff-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.diff-table th { position: sticky; top: 0; background: var(--wms-surface-2, #16243a); color: var(--wms-text-2, #b1c2d9); text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--wms-border, #293f60); font-size: 12px; font-weight: 600; white-space: nowrap; }
.diff-table td { padding: 8px 10px; color: var(--wms-text, #edf3fc); border-bottom: 1px solid var(--wms-border-soft, #213451); }
.diff-table tr:last-child td { border-bottom: 0; }
.diff-old { color: var(--wms-text-3, #8fa5c1); }
.diff-none { color: var(--wms-danger, #ff8b98); }
.diff-new { color: var(--wms-success, #4ade80); font-weight: 500; }
.diff-delta { color: var(--wms-accent, #7ab8ff); font-weight: 600; }
.diff-foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 10px 18px 12px; border-top: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.diff-box .btn { display: inline-flex; align-items: center; justify-content: center; min-height: 36px; padding: 7px 14px; border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); font-family: var(--font-sans); font-size: 13px; font-weight: 500; line-height: 1.35; box-shadow: none; filter: none; cursor: pointer; }
.diff-box .btn:hover:not(:disabled) { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.diff-box .btn.primary { background: var(--wms-accent, #7ab8ff); border-color: var(--wms-accent, #7ab8ff); color: var(--wms-on-accent, #071426); font-weight: 600; }
.diff-box .btn.primary:hover:not(:disabled) { background: var(--wms-accent-strong, #a9d4ff); border-color: var(--wms-accent-strong, #a9d4ff); color: var(--wms-on-accent, #071426); }
@media (max-width: 760px) { .diff-mask { padding: 8px; } .diff-box { width: 100%; } }
</style>
