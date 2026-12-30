<script setup>
import { reactive, ref, computed, watch, onActivated } from 'vue'
import ComboSelect from '../components/ComboSelect.vue'
import ComboManager from '../components/ComboManager.vue'
import DocNoLink from '../components/DocNoLink.vue'
import { state, actions } from '../stores/useApp.js'
import { qtyClass, localInputToIso, dualQtyText, fmtNum } from '../core/format.js'
import { keyLedgerRows } from '../core/ledger.js'
import { downloadBytes, downloadBlob } from '../api/index.js'
import { businessDateKey, businessDateTime, businessNowIso } from '../core/time.js'
import { workbookToBytes, buildTableWorkbook, appendNoteSheet } from '../core/excel.js'
import InfoTip from '../components/InfoTip.vue'
import { renderStockBalanceImagePages } from '../core/stockBalanceImage.js'
import { ensureExportFonts } from '../core/exportTheme.js'
import StockCheckExportModal from '../components/StockCheckExportModal.vue'

const tab = ref('balance')
const checkOpen = ref(false)
const balanceData = ref(null)
const ledgerData = ref(null)
const ledgerSummary = ref(null)
const filters = reactive({
  // 商品输入框的原始值：点选某个商品时是 sku id，直接打字时是关键字文本（allowFree 模式两者共用一个值）
  sku_input: '',
  loc_id: '', visibility: 'nonzero',
  at: '', from: '', to: '', pool: '', doc_type: '', reason: '', ledgerView: 'key',
  // 净额口径（默认开）：作废单据整单不计；同一商品/库位/池只留最后一次实质性动作。
  // 关掉即回到「机械流水」，每一笔冲回/重施都单列。
  excludeNoise: true,
  period: 'range', periodFrom: '', periodTo: ''
})
// 商品输入框两种用法：点选候选项 = 精确查一个商品；直接打字 = 模糊查（名称 / 规格 / 编码 命中即可）。
// ComboSelect 的 allowFree 会把「点选的 option.value」和「输入的文本」写进同一个 v-model，
// 所以额外用 skuPickedId 记「这一次是点选」，避免把纯数字关键字（如编码 12）误当成商品 id。
const skuPickedId = ref('')
function onSkuInput (v) {
  filters.sku_input = v ?? ''
  skuPickedId.value = ''
}
function onSkuPick (o) {
  filters.sku_input = o?.value ?? ''
  skuPickedId.value = o && o.value !== '' && o.value != null ? Number(o.value) : ''
}
const skuPickId = computed(() => (skuPickedId.value === '' ? '' : Number(skuPickedId.value)))
const skuKeyword = computed(() => (skuPickId.value === '' ? String(filters.sku_input ?? '').trim() : ''))
// 模糊匹配口径：名称 / 规格 / 编码 任一命中即可；多个词用空格分隔时要求全部命中（与下拉联想一致）。
function skuMatches (r) {
  const kw = skuKeyword.value
  if (!kw) return true
  const hay = `${r.sku_name ?? ''} ${r.spec ?? ''} ${r.sku_code ?? ''}`.toLowerCase()
  return kw.toLowerCase().split(/\s+/).filter(Boolean).every(t => hay.includes(t))
}
// 余额视图的数据可见性：三选一，默认「只看非零」避免一次渲染成百上千个零库存笛卡尔行；全量仍可显式查看。
const visibilityOptions = [
  { value: 'all', label: '全部数据' },
  { value: 'nonzero', label: '只看非零' },
  { value: 'negative', label: '只看负数' }
]
const visibilityLabel = computed(() => visibilityOptions.find(o => o.value === filters.visibility)?.label || '全部数据')
const comboId = ref('')
const querying = ref(false) // 查询进行中：按钮显示「查询中…」，旧结果变淡
const REASON_LABEL = {
  doc_create: '录入', doc_confirm: '确认', suspend_reverse: '悬置冲回', transfer_reapply: '转期重施',
  void_reverse: '作废冲回', draft_edit_reverse: '编辑冲回', draft_edit_apply: '编辑重施'
}
// 注意：这里的 key 是后端 stock_ledger.pool 的真实取值（'PO'/'OH'/'SO'），不能改；
// 只翻译显示名（v1.0.31 口径）。数据库字段名保持不变是有意为之，见 format.js 的说明。
const POOL_LABEL = { PO: '待入库数量', OH: '可用库存', SO: '已分配数量' }
// 流水行只带单号 / document_id；备注按 ID 回查当前单据，不存流水快照
const docNoteOf = r => state.documents.find(d => Number(d.id) === Number(r.document_id))?.note || '—'
const ledgerViewOptions = [
  { value: 'key', label: '只看关键变动' },
  { value: 'all', label: '查看全部流水' }
]
// 期间口径：期初/期末都靠 periodBounds 的 at 边界，跟流水的 from/to 完全同一把尺子。
// 任意连续期间：起始/结束两个下拉各选一期，起止相同=单期，跨多期=合并；边界一律取所选期。
const PERIOD_OPTIONS = [
  { value: 'range', label: '连续期间' },
  { value: 'all', label: '全部期间' },
  { value: 'custom', label: '自定义时间' }
]
const periodOptions = computed(() => PERIOD_OPTIONS)
// 下拉选项按 seq 正序：P1→P3 即查三期合并。显示起止日期，当前期标「至今」。
const periodPickOptions = computed(() => (state.periods || []).map(p => ({
  value: p.id,
  label: `第 ${p.seq} 期`,
  sub: `${businessDateKey(p.start_at ?? '') || '—'} ~ ${p.end_at ? (businessDateKey(p.end_at ?? '') || '—') : '至今'}`,
  tag: p.status === 'active' ? '当前' : ''
})))
// 起始晚于结束：拒绝查询并红字提示，不静默交换（避免查到与选择不符的数据）。
const periodInvalid = computed(() => {
  if (filters.period !== 'range' || !filters.periodFrom || !filters.periodTo) return false
  const list = state.periods || []
  const i = list.findIndex(p => Number(p.id) === Number(filters.periodFrom))
  const j = list.findIndex(p => Number(p.id) === Number(filters.periodTo))
  return i >= 0 && j >= 0 && i > j
})
function periodBounds () {
  if (filters.period === 'custom') {
    return {
      from: filters.from ? localInputToIso(filters.from) : '',
      to: filters.to ? localInputToIso(filters.to) : ''
    }
  }
  if (filters.period === 'all') return { from: '', to: '' }
  const list = state.periods || []
  const fromP = list.find(p => Number(p.id) === Number(filters.periodFrom))
  const toP = list.find(p => Number(p.id) === Number(filters.periodTo))
  // 当前期 end_at 为 null → to 留空，后端取当前余额；已关期用其 end_at 精确回放。
  return { from: fromP?.start_at || '', to: toP?.end_at || '' }
}
const periodScopeLabel = computed(() => {
  if (filters.period === 'all') return '全部期间'
  if (filters.period === 'custom') return '自定义时间'
  const list = state.periods || []
  const fromP = list.find(p => Number(p.id) === Number(filters.periodFrom))
  const toP = list.find(p => Number(p.id) === Number(filters.periodTo))
  if (!fromP || !toP) return '连续期间'
  return Number(fromP.id) === Number(toP.id) ? `第 ${fromP.seq} 期` : `第 ${fromP.seq} ~ ${toP.seq} 期`
})
function onPeriodChange () { if (tab.value === 'ledger') runLedger() }
const LEDGER_PAGE_SIZE = 30
const ledgerPage = ref(1)
const BALANCE_PAGE_SIZE = 30
const balancePage = ref(1)
const chosenCombo = computed(() => state.combos.find(c => Number(c.id) === Number(comboId.value)) || null)
const comboSkus = computed(() => chosenCombo.value ? new Set(chosenCombo.value.sku_ids.map(Number)) : null)
const inCombo = r => !comboSkus.value || comboSkus.value.has(Number(r.sku_id))

// 查询页仍能看到停用项（停用只影响新建单据下拉框）；已删除商品不再出现在筛选框
const skuOptions = computed(() => [
  { value: '', label: '全部商品' },
  ...state.skus.filter(s => !s.deleted_at).map(s => ({ value: s.id, label: `${s.name} ${s.spec}`, sub: s.code, keywords: `${s.code} ${s.name} ${s.spec}` }))
])
const locOptions = computed(() => [
  { value: '', label: '全部库位' },
  ...state.locations.map(l => ({ value: l.id, label: l.name, sub: l.code, keywords: `${l.code} ${l.name}` }))
])
const poolOptions = [
  { value: '', label: '全部' }, { value: 'PO', label: '待入库数量' },
  { value: 'OH', label: '可用库存' }, { value: 'SO', label: '已分配数量' }
]

// ---- 显示元素：库存余额表头可自由勾选 --------------------------------
// 表格显示、Excel 导出、图片导出共用同一份选择，所见即所得。
const BALANCE_ELEMENTS = [
  { key: 'sku_code', label: '商品编码', width: 16 },
  { key: 'sku_name', label: '商品名称', width: 18 },
  { key: 'spec', label: '规格', width: 18 },
  { key: 'unit', label: '单位', width: 10 },
  { key: 'loc_code', label: '库位编码', width: 14 },
  { key: 'loc_name', label: '库位名称', width: 16 },
  // v1.0.31 口径：待入库数量 / 可用库存 / 已分配数量 / 总库存。
  // delta 仍指向旧字段名（po_i / oh_i / so_i / physical_i），因为后端返回结构没改。
  { key: 'po', label: '待入库数量', width: 18, num: true, delta: 'po_i' },
  { key: 'oh', label: '可用库存', width: 18, num: true, delta: 'oh_i' },
  { key: 'so', label: '已分配数量', width: 18, num: true, delta: 'so_i' },
  { key: 'physical', label: '总库存', width: 22, num: true, delta: 'physical_i' }
]
// 默认只显示最常用的 6 项；商品编码 / 单位 / 库位编码 / 待入库数量 / 作业单元按需勾选
const DEFAULT_ELEMENT_KEYS = ['sku_name', 'spec', 'loc_name', 'oh', 'so', 'physical']
const selectedElementKeys = ref([...DEFAULT_ELEMENT_KEYS])
const activeElements = computed(() => BALANCE_ELEMENTS.filter(e => selectedElementKeys.value.includes(e.key)))
const skuById = computed(() => new Map(state.skus.map(s => [Number(s.id), s])))

// 数量列统一走 core 纯函数：最小销售单元数 + 单位（作业单元换算）。所有列（待入库/可用/已分配/总库存）同口径。
function elementValue (e, r) {
  return e.num ? dualQtyText(r[e.key], r[e.delta], skuById.value.get(Number(r.sku_id))) : (r[e.key] ?? '')
}
function toggleElement (key) {
  const set = new Set(selectedElementKeys.value)
  if (set.has(key)) {
    if (set.size === 1) return actions.notify('error', '至少要保留一个显示元素')
    set.delete(key)
  } else set.add(key)
  // 按 BALANCE_ELEMENTS 顺序落库，勾选顺序不影响列顺序
  selectedElementKeys.value = BALANCE_ELEMENTS.filter(e => set.has(e.key)).map(e => e.key)
}
function selectAllElements () { selectedElementKeys.value = BALANCE_ELEMENTS.map(e => e.key) }
function resetElements () { selectedElementKeys.value = [...DEFAULT_ELEMENT_KEYS] }
const docTypeOptions = computed(() => [
  { value: '', label: '全部' },
  ...Object.entries(state.doc_types).map(([k, t]) => ({ value: k, label: t.label }))
])

// 查询序号：只有最新一次请求能写结果、清 loading，避免写后自动重查与切期间/库存池时旧响应覆盖新结果。
// 声明必须早于下面的 immediate watch：挂载时若已登录，watch 会同步触发 load()。
let querySeq = 0
watch(() => state.user?.username, u => { if (u) load() }, { immediate: true })
watch(() => tab.value, () => load())
// 写操作（录入 / 确认 / 编辑 / 作废等）完成后 store 会 refresh 并递增 dataVersion：
// 正停留在本页时自动重查当前页签，避免筛选只过滤旧快照、把旧库存当成最新数据。
watch(() => state.dataVersion, () => {
  if (state.user && state.route === 'query') load()
})
// KeepAlive 切回本页时补查一次；首次挂载由上面的 user watch 负责，不重复发请求。
let activatedOnce = false
onActivated(() => {
  if (!activatedOnce) { activatedOnce = true; return }
  if (state.user) load()
})
// bootstrap 拿到期间后，默认起止都落在当前期（单期）。用户改过就不再覆盖。
watch(() => state.periods?.length, () => {
  if (!filters.periodFrom && state.period?.id) filters.periodFrom = state.period.id
  if (!filters.periodTo && state.period?.id) filters.periodTo = state.period.id
}, { immediate: true })

function load () {
  if (!state.user) return
  if (tab.value === 'ledger') runLedger()
  else runBalance()
}
async function runBalance () {
  const seq = ++querySeq
  querying.value = true
  let err = null
  try {
    const params = {}
    if (filters.visibility !== 'all') params.nonzero = 1
    if (tab.value === 'history' && filters.at) params.at = localInputToIso(filters.at)
    const r = await actions.queryBalance(params, { onError: e => { err = e } })
    if (seq !== querySeq) return
    balanceData.value = r
    if (r == null) actions.notify('error', err?.message || '余额查询失败')
  } finally {
    if (seq === querySeq) querying.value = false
  }
}
async function runLedger () {
  if (periodInvalid.value) {
    querySeq++
    querying.value = false
    ledgerData.value = null
    ledgerSummary.value = null
    return
  }
  const seq = ++querySeq
  querying.value = true
  ledgerPage.value = 1
  const b = periodBounds()
  // 请求上下文快照：明细与恒等式汇总必须基于同一次筛选，不能 await 后再读可能已变的响应式条件。
  const ctx = {
    b,
    // 只有「点选的精确商品」才作为 sku_id 传给后端；关键字筛选在已取回的流水上做。
    sku_id: skuPickId.value,
    loc_id: filters.loc_id,
    pool: filters.pool,
    doc_type: filters.doc_type,
    reason: filters.reason,
    excludeNoise: filters.excludeNoise,
    scopeLabel: periodScopeLabel.value
  }
  let err = null
  try {
    const r = await actions.queryLedger({
      from: b.from, to: b.to,
      sku_id: ctx.sku_id, loc_id: ctx.loc_id,
      pool: ctx.pool, doc_type: ctx.doc_type, reason: ctx.reason,
      exclude_noise: ctx.excludeNoise ? 1 : 0
    }, { onError: e => { err = e } })
    if (seq !== querySeq) return
    ledgerData.value = r
    if (r == null) {
      ledgerSummary.value = null
      actions.notify('error', err?.message || '流水查询失败')
      return
    }
    await loadLedgerSummary(ctx, seq)
  } finally {
    if (seq === querySeq) querying.value = false
  }
}
// 四段余额走后端 SQL 聚合，不受 queryLedger 的 5000 条上限影响。
// 期初 = at < from；期末 = at <= to（未给 to 则取当前余额）；增减 = [from,to] 内的正/负流水。
async function loadLedgerSummary (ctx, seq) {
  ledgerSummary.value = null
  if (!ctx.sku_id || !ctx.loc_id || !ctx.pool) return
  let err = null
  const r = await actions.queryLedgerSummary({
    ...ctx.b, sku_id: ctx.sku_id, loc_id: ctx.loc_id, pool: ctx.pool,
    doc_type: ctx.doc_type, reason: ctx.reason,
    exclude_noise: ctx.excludeNoise ? 1 : 0
  }, { onError: e => { err = e } })
  if (seq !== querySeq) return
  if (r == null) {
    actions.notify('error', '恒等式计算失败：' + (err?.message || '后端未返回聚合结果'))
    return
  }
  const sku = state.skus.find(s => Number(s.id) === Number(ctx.sku_id))
  const q = i => dualQtyText(fmtNum(i / 10000), i, sku)
  const oi = Number(r.opening_i || 0), pi = Number(r.plus_i || 0)
  const mi = Number(r.minus_i || 0), ci = Number(r.closing_i || 0)
  const diff = ci - (oi + pi - mi)
  ledgerSummary.value = {
    skuName: sku?.name || `#${ctx.sku_id}`,
    locName: state.locations.find(l => Number(l.id) === Number(ctx.loc_id))?.name || '',
    poolLabel: POOL_LABEL[ctx.pool] || ctx.pool,
    scopeLabel: ctx.scopeLabel,
    opening: q(oi), plus: q(pi), minus: q(mi), closing: q(ci),
    balanced: r.balanced === true && diff === 0,
    diffText: q(Math.abs(diff))
  }
}
const balanceRows = computed(() => (balanceData.value?.rows || []).filter(r => {
  if (skuPickId.value !== '' && Number(r.sku_id) !== Number(skuPickId.value)) return false
  if (!skuMatches(r)) return false
  if (filters.loc_id && Number(r.loc_id) !== Number(filters.loc_id)) return false
  if (!inCombo(r)) return false
  // 池不再单独筛选：非零 / 负数按三池任一命中判断，与显示元素一致。
  if (filters.visibility === 'nonzero' && !(r.po_i || r.oh_i || r.so_i)) return false
  if (filters.visibility === 'negative' && !(r.po_i < 0 || r.oh_i < 0 || r.so_i < 0)) return false
  return true
}))
const balancePageCount = computed(() => Math.max(1, Math.ceil(balanceRows.value.length / BALANCE_PAGE_SIZE)))
const pagedBalanceRows = computed(() =>
  balanceRows.value.slice((balancePage.value - 1) * BALANCE_PAGE_SIZE, balancePage.value * BALANCE_PAGE_SIZE))
watch(() => [filters.sku_input, filters.loc_id, filters.visibility, comboId.value, filters.at], () => { balancePage.value = 1 })
watch(balancePageCount, n => { if (balancePage.value > n) balancePage.value = n })
const ledgerAllRows = computed(() => ledgerData.value?.rows || [])
// 关键行只算一次并缓存：切换视图不再重复跑配对算法。
const keyRows = computed(() => keyLedgerRows(ledgerAllRows.value))
const ledgerRows = computed(() => {
  // 净额口径下后端已经归并过，前端不能再套 keyLedgerRows：
  // 入库单同一张单有「待入库数量」和「可用库存」两行（库里 pool 值仍是 PO / OH），
  // 二次折叠会把其中一行丢掉。
  const rows = filters.excludeNoise
    ? ledgerAllRows.value
    : (filters.ledgerView === 'key' ? keyRows.value : ledgerAllRows.value)
  // 商品组合是余额/历史时点页的可见筛选，只在 balanceRows 上生效；流水列表、汇总、导出共用服务端筛选，
  // 不再把余额页残留的 comboId 当作流水的隐藏条件。
  // 关键字模糊筛选在这里补上：后端只按精确 sku_id / 库位 / 池取数，关键字在结果上过滤。
  return skuKeyword.value ? rows.filter(skuMatches) : rows
})
// 只渲染当前页，避免一次塞进几千行 DOM（这才是切换时卡顿的真正原因）。
const ledgerPageCount = computed(() => Math.max(1, Math.ceil(ledgerRows.value.length / LEDGER_PAGE_SIZE)))
const pagedLedgerRows = computed(() =>
  ledgerRows.value.slice((ledgerPage.value - 1) * LEDGER_PAGE_SIZE, ledgerPage.value * LEDGER_PAGE_SIZE))
watch(() => [filters.ledgerView, filters.sku_input, filters.loc_id,
  filters.from, filters.to, filters.pool, filters.doc_type, filters.reason,
  filters.period, filters.periodFrom, filters.periodTo], () => { ledgerPage.value = 1 })
// 流水页：精确商品（点选）变了必须重新向后端取数，否则会拿旧 sku_id 的流水去套新条件；
// 关键字只在前端过滤，不需要重新请求。
watch(skuPickId, () => { if (tab.value === 'ledger' && state.user) runLedger() })
watch(ledgerPageCount, n => { if (ledgerPage.value > n) ledgerPage.value = n })

async function onLedgerViewChange (o) {
  const next = o?.value
  if (!next || next === filters.ledgerView) return
  const yes = await actions.confirmDialog({
    title: next === 'key' ? '切换到「只看关键变动」？' : '切换到「查看全部流水」？',
    message: next === 'key'
      ? '将隐藏每张单据中间编辑产生的冲回/重施，只保留最后一次生效的录入与确认。底层流水一条都不会删除，随时可以切回。'
      : '将显示所有录入、编辑冲回/重施、确认、悬置、转期与作废记录，行数会明显变多。底层数据没有变化，只是显示得更细。',
    detail: [
      `当前 ${ledgerRows.value.length} 条 → 切换后 ${next === 'key' ? keyRows.value.length : ledgerAllRows.value.length} 条（表格每页只渲染 100 条）`,
      '切换只改变显示方式，不会重新查询数据库；导出始终包含当前筛选条件下的全部行。'
    ],
    confirmText: '切换视图', cancelText: '保持当前'
  })
  if (!yes) return
  filters.ledgerView = next
  ledgerPage.value = 1
}
// 汇总（v1.0.31 口径）：total = 可用 + 已分配，不含待入库。
const sums = computed(() => balanceRows.value.reduce((a, r) => ({
  po: a.po + r.po_i, oh: a.oh + r.oh_i, so: a.so + r.so_i,
  total: a.total + Number(r.oh_i || 0) + Number(r.so_i || 0)
}), { po: 0, oh: 0, so: 0, total: 0 }))
const fmt = i => (i / 10000).toFixed(4).replace(/\.?0+$/, '') || '0'

function filterNote () {
  const bits = [`视图：${{ balance: '当前余额', history: '历史时点余额', ledger: '变动流水' }[tab.value]}`]
  if (skuPickId.value !== '') bits.push(`商品 ${state.skus.find(s => Number(s.id) === Number(skuPickId.value))?.name || skuPickId.value}`)
  else if (skuKeyword.value) bits.push(`商品关键字「${skuKeyword.value}」（名称 / 规格 / 编码 模糊匹配）`)
  if (filters.loc_id) bits.push(`库位 ${state.locations.find(l => l.id === Number(filters.loc_id))?.name || filters.loc_id}`)
  if (tab.value !== 'ledger' && chosenCombo.value) bits.push(`商品组合模式「${chosenCombo.value.name}」`)
  if (tab.value !== 'ledger') {
    if (filters.visibility !== 'all') bits.push(`数据可见性 ${visibilityLabel.value}`)
    if (tab.value === 'history') bits.push(`截止 ${filters.at || '未指定（等同当前）'}`)
  } else {
    bits.push(`期间 ${periodScopeLabel.value}`)
    if (filters.period === 'custom' && filters.from) bits.push(`起 ${filters.from}`)
    if (filters.period === 'custom' && filters.to) bits.push(`止 ${filters.to}`)
    if (filters.pool) bits.push(`池 ${POOL_LABEL[filters.pool]}`)
    if (filters.doc_type) bits.push(`类型 ${state.doc_types?.[filters.doc_type]?.label || filters.doc_type}`)
    if (filters.reason) bits.push(`动作 ${REASON_LABEL[filters.reason] || filters.reason}`)
    bits.push(filters.excludeNoise
      ? '口径 净额（已剔除作废单据与编辑冲回）'
      : `流水视图 ${filters.ledgerView === 'key' ? '只看关键变动（底层流水未改动）' : '全部流水'}`)
  }
  return bits
}
async function exportResult () {
  const exportedAt = businessNowIso()
  const exportedTime = businessDateTime(exportedAt)
  const stamp = businessDateKey(exportedAt)
  const wb = tab.value === 'ledger'
    ? buildTableWorkbook([{
      name: '变动流水',
      headers: ['时刻(上海)', '单号', '单据类型', '供应商/客户', '商品编码', '商品名称', '库位编码', '库位名称', '池', '动作', '变动数量', '操作人'],
      rows: ledgerRows.value.map(r => [r.at_text, r.doc_no, r.doc_type,
        r.partner_name ? `${r.partner_name}（${r.partner_kind === 'supplier' ? '供应商' : '客户'}）` : '',
        r.sku_code, r.sku_name, r.loc_code, r.loc_name,
        POOL_LABEL[r.pool] || r.pool, REASON_LABEL[r.reason] || r.reason, r.delta, r.actor]),
      widths: [21, 22, 12, 18, 14, 16, 14, 16, 14, 14, 12, 12]
    }], { generatedAt: exportedAt })
    : buildTableWorkbook([{
      name: '库存余额',
      headers: activeElements.value.map(e => e.label), // 跟随「显示元素」勾选
      rows: balanceRows.value.map(r => activeElements.value.map(e => elementValue(e, r))),
      widths: activeElements.value.map(e => e.width)
    }], { generatedAt: exportedAt })
  const basisNote = filters.excludeNoise
    ? '净额口径（已勾选「不考虑作废和编辑产生的流水」）：作废 / 悬置单据整单不计；同一单据在同一「商品 × 库位 × 池」上只保留最后一次实质性动作（录入 / 编辑后重施 / 转期重施），数量取净额，被覆盖的旧录入与所有冲回流水不单列。期末 = 期初 + 增 − 减。'
    : '机械流水口径：包含全部录入、编辑冲回/重施、确认、悬置、转期与作废记录，可逐笔追溯系统动作。'
  const viewNote = filters.excludeNoise
    ? '净额口径下列表已折叠，视图切换不生效。'
    : (filters.ledgerView === 'key'
      ? '关键视图：每张单据只保留最后一次生效的录入 + 确认（悬置/作废则保留撤销流水），中间编辑的冲回/重施已隐藏；底层流水完整保留，切到「查看全部流水」可逐笔追溯。'
      : '全部流水：包含每张单据的全部录入、编辑冲回/重施、确认、悬置、转期与作废记录。')

  appendNoteSheet(wb, [
    ['查询条件'], ...filterNote().map(x => [x]), [],
    ['导出行数'], [tab.value === 'ledger' ? ledgerRows.value.length : balanceRows.value.length], [],
    ...(tab.value !== 'ledger' ? [['显示元素'], [activeElements.value.map(e => e.label).join(' / ')]] : []),
    ['导出时刻'], [exportedTime], [],
    ['口径说明'], ['数量格显示「最小销售单元数+单位（作业单元换算）」：整除如 1000支（100提），不能整除如 121盒（10箱+1盒），负数如 -121盒（-10箱-1盒）；未配作业单元的商品只显示「数+单位」。总库存 = 可用库存 + 已分配数量（不含待入库数量）。'],
    ...(tab.value === 'ledger' ? [['统计口径'], [basisNote], ['视图说明'], [viewNote]] : [])
  ])
  try {
    await downloadBytes(workbookToBytes(wb), `库存查询-${tab.value}-${stamp}.xlsx`)
    actions.notify('ok', `已导出 ${tab.value === 'ledger' ? ledgerRows.value.length : balanceRows.value.length} 行查询结果`)
  } catch (e) {
    actions.notify('error', `导出失败：${e?.message || '未知错误'}`)
  }
}

// 按当前勾选元素导出 PNG：与手机端共用 stockBalanceImage 统一主题，每 100 行一张。
async function exportImage () {
  if (tab.value === 'ledger') return actions.notify('error', '图片导出仅支持库存余额（含历史时点）')
  if (!balanceRows.value.length) return actions.notify('error', '当前没有可导出的库存记录')
  const exportedAt = businessNowIso()
  const exportedTime = businessDateTime(exportedAt)
  const stamp = businessDateKey(exportedAt)
  const els = activeElements.value
  const perImage = 100
  const total = balanceRows.value.length
  const chunks = Math.ceil(total / perImage)
  if (chunks > 1) {
    const yes = await actions.confirmDialog({
      title: '将下载 ' + chunks + ' 张图片',
      message: '每 ' + perImage + ' 行一张。浏览器可能逐张询问是否允许下载，建议允许本站的多次下载。',
      confirmText: '开始下载'
    })
    if (!yes) return
  }
  try {
    await ensureExportFonts(document.body.innerText)
    const res = renderStockBalanceImagePages({
      title: '库存余额', ghost: 'Stock Balance', kicker: 'INVENTORY BALANCE',
      metaParts: [...filterNote(), `导出 ${exportedTime}`, `共 ${total} 行`],
      columns: els.map(e => ({ label: e.label, num: !!e.num })),
      rows: balanceRows.value.map(r => els.map(e => ({
        text: elementValue(e, r),
        negative: !!(e.delta && r[e.delta] < 0)
      }))),
      footerLabel: '库存余额', wantScale: 2, maxScale: 4, targetBytes: 400 * 1024, perImage
    })
    for (let ci = 0; ci < res.pages.length; ci++) {
      try {
        await downloadBlob(new Blob([res.pages[ci].bytes], { type: 'image/png' }), `库存余额-${stamp}${chunks > 1 ? `-${ci + 1}` : ''}.png`)
      } catch (e) {
        throw new Error(`第 ${ci + 1} 张保存失败：${e?.message || '未知错误'}${ci ? `（前 ${ci} 张已保存）` : ''}`)
      }
    }
    actions.notify('ok', `已按当前显示元素导出 ${res.pages.length} 张图片（${res.scale}x 高清，首张约 ${Math.round(res.firstBytes.length / 1024)}KB），共 ${total} 行`)
  } catch (e) {
    actions.notify('error', e?.message || '图片导出失败')
  }
}
</script>

<template>
  <div class="stock-query-page">
    <div class="page-head">
      <div>
        <h2>库存查询 <InfoTip place="right" :width="440">按商品 / 库位查询库存，支持历史时点回放与变动流水追溯；显示元素可自由勾选，表格 / Excel / 图片导出所见即所得。导出包含当前筛选下的全部结果，不受分页影响。<br /><b>商品框可模糊查询</b>：直接输入关键字（如「奶」）即可查到牛奶 / 酸奶 / 纯牛奶等全部命中商品，名称、规格、编码任一命中即可，多个词用空格分隔时要求全部命中；点选下拉里的某个商品则是精确查询单个商品。</InfoTip></h2>
      </div>
      <div class="row">
        <details class="row-more header-more">
          <summary class="btn">导出 <span aria-hidden="true">▾</span></summary>
          <div class="row-menu export-menu-list">
            <button type="button" class="row-menu-item" @click="exportResult(); $event.currentTarget.closest('details').removeAttribute('open')">导出查询结果</button>
            <button v-if="tab !== 'ledger'" type="button" class="row-menu-item" @click="exportImage(); $event.currentTarget.closest('details').removeAttribute('open')">导出当前图片</button>
            <button type="button" class="row-menu-item" @click="checkOpen = true; $event.currentTarget.closest('details').removeAttribute('open')">导出盘点核对表</button>
          </div>
        </details>
      </div>
    </div>
    <StockCheckExportModal v-if="checkOpen" @close="checkOpen = false" />

    <div class="tabs">
      <button :class="{ active: tab === 'balance' }" @click="tab = 'balance'">当前余额</button>
      <button :class="{ active: tab === 'history' }" @click="tab = 'history'">历史时点余额</button>
      <button :class="{ active: tab === 'ledger' }" @click="tab = 'ledger'">变动流水</button>
    </div>

    <div class="card"><div class="card-body">
      <div class="filter-bar stock-query-filter" :class="{ 'is-ledger': tab === 'ledger' }">
        <div class="field"><label>商品</label><ComboSelect :model-value="filters.sku_input" :options="skuOptions" allow-free
          placeholder="全部商品 / 输入关键字模糊查" @update:model-value="onSkuInput" @change="onSkuPick" /></div>
        <div class="field"><label>库位</label><ComboSelect v-model="filters.loc_id" :options="locOptions" placeholder="全部库位" /></div>
        <div class="field" v-if="tab === 'balance'" style="min-width:230px"><label>商品组合模式</label><ComboManager v-model="comboId" compact /></div>

        <template v-if="tab !== 'ledger'">
          <div class="field"><label>数据可见性切换</label>
            <ComboSelect v-model="filters.visibility" :options="visibilityOptions" :searchable="false" />
          </div>
          <div class="field" v-if="tab === 'history'"><label>截止时刻（上海时间）</label><input type="datetime-local" v-model="filters.at" @change="runBalance" /></div>
        </template>
        <template v-else>
          <!-- 变动流水筛选顺序：商品 → 库位 → 库存池（第3位）→ 单据类型（第4位）→ 期间 → 起止期间 → 流水视图 → 查询 -->
          <div class="field"><label>库存池</label><ComboSelect v-model="filters.pool" :options="poolOptions" :searchable="false" /></div>
          <div class="field"><label>单据类型</label><ComboSelect v-model="filters.doc_type" :options="docTypeOptions" :searchable="false" /></div>
          <div class="field"><label>期间</label>
            <ComboSelect v-model="filters.period" :options="periodOptions" :searchable="false" @change="onPeriodChange" />
          </div>
          <template v-if="filters.period === 'range'">
            <div class="field"><label>起始期间</label>
              <ComboSelect v-model="filters.periodFrom" :options="periodPickOptions" :searchable="false" @change="onPeriodChange" />
            </div>
            <div class="field"><label>结束期间</label>
              <ComboSelect v-model="filters.periodTo" :options="periodPickOptions" :searchable="false" @change="onPeriodChange" />
            </div>
            <span v-if="periodInvalid" class="neg" style="align-self:center">起始期间不能晚于结束期间，请重新选择</span>
          </template>
          <template v-if="filters.period === 'custom'">
            <div class="field"><label>起始时刻</label><input type="datetime-local" v-model="filters.from" /></div>
            <div class="field"><label>截止时刻</label><input type="datetime-local" v-model="filters.to" /></div>
          </template>
          <div class="field ledger-view-field"><label>流水视图 <InfoTip place="up" :width="400">
            <b>净额口径（下方勾选「不考虑作废和编辑产生的流水」，默认勾选）</b>：作废 / 悬置的单据整单不计；同一单据在同一「商品 × 库位 × 池」上只保留<b>最后一次实质性动作</b>（录入、编辑后重施、转期重施），中间被覆盖的录入与所有冲回流水都不再单列。此时本下拉自动失效，后端已折叠完毕。<br />
            <b>取消勾选</b>：回到机械流水，每一笔冲回 / 重施都单列，可用本下拉切换「只看关键变动 / 查看全部流水」。<br />
            两种口径下 期末 = 期初 + 增 − 减 都成立，只是统计口径不同。
          </InfoTip></label>
            <ComboSelect :modelValue="filters.ledgerView" :options="ledgerViewOptions" :searchable="false"
              :disabled="filters.excludeNoise" @change="onLedgerViewChange" />
          </div>
        </template>
        <button class="btn primary" :disabled="querying" @click="tab === 'ledger' ? runLedger() : runBalance()">{{ querying ? '查询中…' : '查询' }}</button>
      </div>

      <div class="row" v-if="tab !== 'ledger'">
        <span class="tag tag-blue">{{ balanceRows.length }} 行结果</span>
        <span class="tag tag-gray" v-if="skuKeyword">商品关键字「{{ skuKeyword }}」</span>
        <span class="tag tag-gray">待入库数量合计 {{ fmt(sums.po) }}</span>
        <span class="tag tag-gray">可用库存合计 {{ fmt(sums.oh) }}</span>
        <span class="tag tag-gray">已分配数量合计 {{ fmt(sums.so) }}</span>
        <span class="tag tag-gray">总库存合计 {{ fmt(sums.total) }}</span>
      </div>
      <div class="row" v-else>
        <span class="tag tag-blue">{{ ledgerRows.length }} 条流水</span>
        <span class="tag tag-gray" v-if="skuKeyword">商品关键字「{{ skuKeyword }}」· 在已取回的流水上筛选</span>
        <span class="tag tag-gray" v-if="!filters.excludeNoise && filters.ledgerView === 'key'">从 {{ ledgerAllRows.length }} 条原始流水归并</span>
        <label class="noise-opt" title="勾选后：作废单据整单不计；同一商品在同一库位/池只显示最后一次实质性动作（说明见「流水视图」旁的 i）">
          <input type="checkbox" v-model="filters.excludeNoise" @change="runLedger" />
          不考虑作废和编辑产生的流水
        </label>
        <span class="muted" v-if="ledgerData?.note">{{ ledgerData.note }}</span>
      </div>

      <div v-if="tab !== 'ledger'" style="margin-top:14px;padding-top:14px;border-top:1px solid var(--line)">
        <div class="row" style="gap:6px;align-items:center;margin-bottom:10px">
          <strong style="font-size:13px;font-weight:600">显示元素</strong>
          <InfoTip place="right">勾选要显示 / 导出的列；数量列自动附作业单元换算。</InfoTip>
          <span class="muted" style="margin-left:auto">已选 {{ activeElements.length }} / {{ BALANCE_ELEMENTS.length }} 项</span>
        </div>
        <div class="row" style="flex-wrap:wrap;gap:10px 18px">
          <label v-for="e in BALANCE_ELEMENTS" :key="e.key" style="display:inline-flex;align-items:center;gap:6px;white-space:nowrap">
            <input type="checkbox" :checked="selectedElementKeys.includes(e.key)" @change="toggleElement(e.key)" />{{ e.label }}
          </label>
        </div>
        <div class="row" style="margin-top:10px;gap:8px;flex-wrap:wrap">
          <button class="btn" @click="selectAllElements">全选</button>
          <button class="btn" @click="resetElements">恢复默认</button>
        </div>
      </div>
    </div></div>

    <div class="card" v-if="tab !== 'ledger'" :class="{ stale: querying }">
      <div class="card-head"><h3>库存余额<InfoTip place="left">待入库数量 / 可用库存 / 已分配数量 / 总库存；负数标红。</InfoTip></h3></div>
      <div class="card-body tight stock-query-table-body">
        <table>
          <thead><tr><th v-for="e in activeElements" :key="e.key" :class="e.num ? 'num' : ''">{{ e.label }}</th></tr></thead>
          <tbody>
            <tr v-for="r in pagedBalanceRows" :key="`${r.sku_id}-${r.loc_id}`">
              <td v-for="e in activeElements" :key="e.key" :class="[e.num ? 'num' : '', e.delta && r[e.delta] < 0 ? 'neg' : '', e.num ? '' : 'muted']">
                <code v-if="e.key === 'sku_code'">{{ elementValue(e, r) }}</code>
                <strong v-else-if="e.key === 'sku_name'">{{ elementValue(e, r) }}</strong>
                <template v-else>{{ elementValue(e, r) }}</template>
              </td>
            </tr>
            <tr v-if="!balanceRows.length"><td :colspan="Math.max(1, activeElements.length)" class="empty">{{ skuKeyword ? `没有名称 / 规格 / 编码命中「${skuKeyword}」的库存记录` : '没有符合条件的库存记录（试试把「数据可见性切换」改为「全部数据」）' }}</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="row" v-if="tab !== 'ledger' && balanceRows.length" style="margin-top:10px">
      <button class="btn" :disabled="balancePage <= 1" @click="balancePage--">上一页</button>
      <span class="muted">第 {{ balancePage }} / {{ balancePageCount }} 页 · 本页 {{ pagedBalanceRows.length }} 条</span>
      <button class="btn" :disabled="balancePage >= balancePageCount" @click="balancePage++">下一页</button>
    </div>

    <div class="card" v-if="tab === 'ledger'" :class="{ stale: querying }">
      <div class="card-head" style="justify-content:flex-start;flex-wrap:wrap">
        <h3>变动流水</h3>
        <InfoTip place="right" :width="380">
          流水<b>列表</b>最多显示 5000 条（按时间倒序），超出时最早的看不到，可缩小期间或按商品 / 库位 / 池筛选。
          <br />旁边的<b>四段恒等式</b>由后端全量聚合计算，<b>不受 5000 条限制</b>，验算结果始终可信。
          <br />默认勾选「不考虑作废和编辑产生的流水」：作废单据整单不计，同一单据同一商品只留最后一次实质性动作；取消勾选可看到每一笔冲回 / 重施。
        </InfoTip>
        <span class="tag tag-green" v-if="filters.excludeNoise" title="作废/悬置整单不计；编辑只留最后一次实质性动作">净额口径</span>
        <div v-if="ledgerSummary" class="eq-wrap">
          <div class="eq-grid">
            <div class="eq-label">期初</div><div class="eq-op">+</div>
            <div class="eq-label">增加</div><div class="eq-op">−</div>
            <div class="eq-label">减少</div><div class="eq-op">=</div>
            <div class="eq-label">期末</div>
            <div class="eq-verdict" :class="ledgerSummary.balanced ? 'ok' : 'bad'">{{ ledgerSummary.balanced ? '等式成立' : '等式不成立（差 ' + ledgerSummary.diffText + '）' }}</div>
            <div :class="['eq-value', qtyClass(ledgerSummary.opening)]">{{ ledgerSummary.opening }}</div>
            <div :class="['eq-value', qtyClass(ledgerSummary.plus)]">{{ ledgerSummary.plus }}</div>
            <div :class="['eq-value', qtyClass(ledgerSummary.minus)]">{{ ledgerSummary.minus }}</div>
            <div :class="['eq-value', qtyClass(ledgerSummary.closing)]">{{ ledgerSummary.closing }}</div>
          </div>
        </div>
        <span class="sub" v-else style="min-width:0;text-align:left">期初 + 增加 − 减少 = 期末：选择商品 + 库位 + 库存池并查询后显示四段余额与验算</span>
      </div>
      <div class="card-body tight stock-query-table-body">
        <table class="sticky-table sticky-last">
          <thead><tr><th>时刻</th><th>单号</th><th>类型</th><th>供应商/客户</th><th>商品</th><th>库位</th><th>池</th><th>动作</th><th class="num">变动</th><th>操作人</th><th>备注</th></tr></thead>
          <tbody>
            <tr v-for="r in pagedLedgerRows" :key="r.id">
              <td class="muted">{{ r.at_text }}</td><td><DocNoLink :no="r.doc_no" /></td>
              <td class="muted">{{ state.doc_types[r.doc_type]?.label || r.doc_type }}</td>
              <td>{{ r.partner_name || '—' }}<span v-if="r.partner_name" class="muted"> · {{ r.partner_kind === 'supplier' ? '供应商' : '客户' }}</span></td>
              <td>{{ r.sku_name }} <span class="muted">{{ r.sku_code }}</span></td>
              <td>{{ r.loc_name }}</td>
              <td><span class="tag" :class="r.pool === 'OH' ? 'tag-blue' : 'tag-gray'">{{ POOL_LABEL[r.pool] }}</span></td>
              <td class="muted">{{ REASON_LABEL[r.reason] || r.reason }}</td>
              <td :class="['num', qtyClass(r.delta)]"><strong>{{ r.delta }}</strong></td>
              <td class="muted">{{ r.actor }}</td>
              <td class="muted" style="max-width:180px">{{ docNoteOf(r) }}</td>
            </tr>
            <tr v-if="!ledgerRows.length"><td colspan="11" class="empty">没有符合条件的流水</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="row" v-if="tab === 'ledger' && ledgerRows.length" style="margin-top:10px">
      <button class="btn" :disabled="ledgerPage <= 1" @click="ledgerPage--">上一页</button>
      <span class="muted">第 {{ ledgerPage }} / {{ ledgerPageCount }} 页 · 本页 {{ pagedLedgerRows.length }} 条</span>
      <button class="btn" :disabled="ledgerPage >= ledgerPageCount" @click="ledgerPage++">下一页</button>
    </div>

  </div>
</template>
