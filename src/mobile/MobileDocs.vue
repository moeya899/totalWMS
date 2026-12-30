<script setup>
import { ref, computed, watch, inject, onMounted, onUnmounted } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp'
import { previewConfirmNegativeOH, negativeTable } from '../core/negative.js'
import { docTypeClass, hasWorkUnit, packRatio, fmtNum } from '../core/format.js'
import { businessDateKey, businessDayRange, currentBusinessDateKey } from '../core/time.js'
import { buildPickSession, canPickDocument, findOtherUnconfirmedDocs, pickPromptFor } from '../core/mobilePicking.js'
import { MOBILE_DOC_PICK_OPTIONS, MOBILE_DOC_TYPE_OPTIONS, filterMobileDocs, clearedDocFilter, pendingOutboundFilter } from '../core/mobileDocumentFilters.js'
import MobileDocCreate from './MobileDocCreate.vue'
import MobilePickMode from './MobilePickMode.vue'
import { useMobilePicking } from './useMobilePicking.js'

const { focus } = inject('mobileNav', { focus: ref(null) })
// 三个独立维度：单据状态（初始待确认）、本机拣货进度（已拣货/未拣货开关）、单据类型。
// 首屏不再提供“全部”按钮；点击“清除”三维度与关键字全部为空，列表即显示全部单据。
const filter = ref('draft')
const pickFilter = ref(null)
const typeFilter = ref(null)
const keyword = ref('')
// 单据详情改为居中/底部浮层卡片；列表本身不再内联展开。
const detailId = ref(null)
const detailDoc = computed(() => state.documents?.find(d => Number(d.id) === Number(detailId.value)) || null)
const detailOpen = computed(() => !!detailDoc.value)
const picking = useMobilePicking()
// undefined = 表单关闭；null = 新建；对象 = 编辑该草稿（仅入库 / 出库）
const formDoc = ref(undefined)
const formOpen = computed(() => formDoc.value !== undefined)
const canEdit = d => !!d && d.status === 'draft' && (d.doc_type === 'RKD' || d.doc_type === 'CKD')
const isPdd = d => d?.doc_type === 'PDD'
// 盘点单只能在电脑端「盘点工作台」操作，手机单据页只保留只读查看。
const canManageDraft = d => !!d && d.status === 'draft' && !isPdd(d)

function openCreate () { formDoc.value = null }
function openEdit (d) { closeMore(); formDoc.value = d }
function closeForm () { formDoc.value = undefined }

// 保存成功：mutate 已刷新单据列表，回到待确认并打开这张单的详情弹卡，给用户一个落点。
function onCreated (out) {
  formDoc.value = undefined
  filter.value = 'draft'
  pickFilter.value = null
  typeFilter.value = null
  keyword.value = ''
  detailId.value = out?.id ?? null
  if (out?.id != null) bringDocIntoView(out.id)
}

// 「清除」：不选择任何筛选项，也不保留搜索词/详情弹卡；无筛选即列全部单据。
function clearFilters () {
  const cleared = clearedDocFilter()
  filter.value = cleared.status
  pickFilter.value = cleared.pick
  typeFilter.value = cleared.type
  keyword.value = cleared.keyword
  detailId.value = null
}

function togglePickFilter (key) { pickFilter.value = pickFilter.value === key ? null : key }
function toggleTypeFilter (key) { typeFilter.value = typeFilter.value === key ? null : key }
function closeDetail () { detailId.value = null }
function openDetail (d) { detailId.value = d?.id ?? null }

const skuMap = computed(() => new Map((state.skus || []).map(s => [s.id, s])))
const locMap = computed(() => new Map((state.locations || []).map(l => [l.id, l])))
// 本机已有拣货进度的单据 Map<docId,{done,total,allDone}>；供列表标识与「已拣货」组合筛选共用。
const pickedInfoByDoc = computed(() => picking.pickedDocs({
  documents: state.documents || [],
  skus: state.skus || [],
  locations: state.locations || [],
  categories: state.categories || [],
  combos: state.combos || []
}))
const pickedInfo = d => pickedInfoByDoc.value.get(Number(d?.id)) || null
const docs = computed(() => filterMobileDocs(state.documents || [], {
  status: filter.value, pick: pickFilter.value, type: typeFilter.value, keyword: keyword.value, pickedInfo: pickedInfoByDoc.value
}))
// 长列表分页：只渲染前 N 条，筛选/展开状态保留，点「加载更多」追加。
const DOC_BATCH = 50
const docLimit = ref(DOC_BATCH)
const shownDocs = computed(() => docs.value.slice(0, docLimit.value))
const hasMoreDocs = computed(() => docs.value.length > docLimit.value)
watch([filter, pickFilter, typeFilter, keyword], () => { docLimit.value = DOC_BATCH }, { flush: 'sync' })
function bringDocIntoView (id) {
  const idx = docs.value.findIndex(d => d.id === id)
  if (idx >= 0 && idx + 1 > docLimit.value) docLimit.value = idx + 1
}

const skuName = id => skuMap.value.get(id)?.name || `商品 ${id}`
const skuSpec = id => skuMap.value.get(id)?.spec || ''
const skuUnit = id => skuMap.value.get(id)?.unit || ''
const catNameOf = id => state.categories?.find(c => Number(c.id) === Number(id))?.name || ''
const skuCat = id => catNameOf(skuMap.value.get(id)?.category_id)
const locName = id => (id ? locMap.value.get(id)?.name || `库位 ${id}` : '—')
const totalQty = d => (d.lines || []).reduce((s, l) => s + Math.abs(l.qty_i || 0), 0) / 10000

// v1.0.33：类别排序权重取 state.categories 数组下标（后端按 sort_order, id 下发）。
// 与桌面 DocDetailLines 同口径——绝不按 category.id 排，那等于按创建先后排。
const catRank = computed(() => {
  const m = new Map()
  ;(state.categories || []).forEach((c, i) => m.set(Number(c.id), i))
  return m
})
/** 明细按类别分组，类内保持原始顺序（用原下标做次级键，稳定）。 */
function sortedLines (d) {
  const lines = d.lines || []
  const rank = catRank.value
  return lines
    .map((l, i) => ({ l, i }))
    .sort((a, b) => {
      const ra = rank.get(Number(skuMap.value.get(a.l.sku_id)?.category_id)) ?? 99999
      const rb = rank.get(Number(skuMap.value.get(b.l.sku_id)?.category_id)) ?? 99999
      return (ra - rb) || (a.i - b.i)
    })
    .map(x => x.l)
}

// v1.0.32：手机端详情与桌面共用同一口术语与换算。
// 作业单元只在「整数倍且至少 1 个作业单元」时显示，避免出现 «≈0.0833箱» 这种噪音。
function workText (qtyI, sku) {
  if (!hasWorkUnit(sku)) return ''
  const n = Number(qtyI) / 10000
  if (!Number.isInteger(n)) return ''
  const r = packRatio(sku)
  const abs = Math.abs(n)
  if (abs < r || abs % r !== 0) return ''
  return `${n < 0 ? '-' : ''}${abs / r}${sku.work_unit}`
}
const workOf = l => workText(l.qty_i, skuMap.value.get(l.sku_id))
// 差异（盘点单）：未录实盘数不等于盘平，显式显示「—」；已录才按整数差格式化。
const diffOf = l => l.counted_qty_i == null ? '—' : fmtNum((l.counted_qty_i - l.book_qty_i) / 10000)
// 展开卡片的库位：转换单没有整单库位（每行各自指定），不能显示 «库位 null»
const locText = d => {
  if (d.doc_type === 'ZHD') return '按行指定'
  return locName(d.loc_id) + (d.to_loc_id ? ' → ' + locName(d.to_loc_id) : '')
}
// 与桌面 DocDetailHead 同口径：只有入库/出库必须有往来单位，其余类型没有也不显示占位
const PARTNER_REQUIRED = new Set(['RKD', 'CKD'])
const cardTitle = d => d.partner_name || (PARTNER_REQUIRED.has(d.doc_type) ? '未填往来单位' : d.type_label + '明细')

// 创建距今的自然日差：只比较上海业务日，统一走共享 time 工具。
// 「今天」取 ServerClock（store refresh 已同步），每次判定都按推进后的业务日计算。
function dayDiff (d) {
  // created_at 是绝对时刻；兼容仅带上海展示文本 created_at_text 的旧数据。
  const createdKey = businessDateKey(d.created_at)
  const textKey = String(d.created_at_text || '').slice(0, 10)
  const dayKey = createdKey || (businessDayRange(textKey) ? textKey : '')
  const todayKey = currentBusinessDateKey(state.server_time || undefined)
  if (!dayKey || !todayKey) return null
  const createdRange = businessDayRange(dayKey)
  const todayRange = businessDayRange(todayKey)
  if (!createdRange || !todayRange) return null
  return Math.round((Date.parse(todayRange.from) - Date.parse(createdRange.from)) / 86400000)
}
function ageLabel (d) {
  const n = dayDiff(d)
  if (n == null || n < 0) return ''
  if (n === 0) return '今天'
  if (n === 1) return '昨天'
  if (n === 2) return '前天'
  return `${n}天前`
}
// 跨页跳转：
// 1) 总览“还有未拣货完成的出库单” → 不输单号、不锁定一张，只选 待确认 + 未拣货 + 出库单，列全部匹配项。
// 2) 其他页面点具体单号 → 清空状态/拣货/类型筛选，用单号搜索并打开该单详情弹卡。
watch(focus, f => {
  if (!f) return
  if (f.pendingOutbound) {
    const next = pendingOutboundFilter()
    filter.value = next.status
    pickFilter.value = next.pick
    typeFilter.value = next.type
    keyword.value = next.keyword
    detailId.value = null
    return
  }
  if (!f.docNo) return
  filter.value = null
  pickFilter.value = null
  typeFilter.value = null
  keyword.value = f.docNo
  const found = state.documents.find(d => d.doc_no === f.docNo)
  if (found) { detailId.value = found.id; bringDocIntoView(found.id) }
}, { immediate: true })

// 详情弹卡里点「关联单据」的单号：切换弹卡内容到那张单，并回到列表全部范围。
function focusDoc (no) {
  filter.value = null
  pickFilter.value = null
  typeFilter.value = null
  keyword.value = ''
  const found = state.documents.find(d => d.doc_no === no)
  if (found) { detailId.value = found.id; bringDocIntoView(found.id) }
}

// 手机端与桌面 DocDetailHead 同口径：通用链接 + 盘点调整单的 stocktake_id 绑定都展示为关联。
function boundStocktakeNo (d) {
  if (!d?.stocktake_id) return ''
  return state.documents.find(x => Number(x.id) === Number(d.stocktake_id))?.doc_no || ''
}
function linkedToMeDocs (d) {
  const id = Number(d?.id)
  if (!id) return []
  return state.documents.filter(x => Number(x.id) !== id && (
    (x.link_doc_id != null && Number(x.link_doc_id) === id) ||
    (x.doc_type === 'PDTZD' && x.stocktake_id != null && Number(x.stocktake_id) === id)
  ))
}

// ---- 手机端拣货模式（仅手机端有；网页端不引入本组件） ----
const pickingFlowBusy = ref(false)
const pickOpen = ref(false)
const pickSession = ref(null)

function buildSessionFor (docIds, targetId) {
  return buildPickSession({
    docIds,
    targetId,
    documents: state.documents || [],
    skus: state.skus || [],
    locations: state.locations || [],
    categories: state.categories || [],
    combos: state.combos || []
  })
}

function sessionFromSavedActive () {
  const meta = picking.activeSessionMeta()
  if (!meta) return null
  const key = meta.docIds.join(',')
  const session = buildSessionFor(meta.docIds, meta.targetId)
  return session && session.key === key ? session : null
}

const activeSavedSession = computed(() => sessionFromSavedActive())
const activeSavedProgress = computed(() => activeSavedSession.value
  ? picking.progressOf(activeSavedSession.value)
  : null)

function pushPickHistory (key) {
  try {
    const prev = (history.state && typeof history.state === 'object') ? history.state : {}
    history.pushState({ ...prev, mTab: 'docs', mPick: key }, '')
  } catch {}
}
function showPickOverlay (session) {
  pickSession.value = session
  pickOpen.value = true
  pushPickHistory(session.key)
}
function closePick () {
  if (!pickOpen.value) return
  if (history.state && history.state.mPick) {
    history.back()
  } else {
    pickOpen.value = false
    pickSession.value = null
  }
}
function onPickPopState () {
  if (!pickOpen.value) return
  pickOpen.value = false
  pickSession.value = null
}
function resumeActivePick () {
  const session = sessionFromSavedActive()
  if (!session) return
  showPickOverlay(session)
}

async function beginPick (d) {
  if (pickingFlowBusy.value || !canPickDocument(d)) return
  pickingFlowBusy.value = true
  try {
    const prompt = pickPromptFor(d, state.documents || [])
    if (!prompt) return
    let merge = false
    let resetRound = false
    if (prompt.kind === 'confirmed') {
      const yes = await actions.confirmDialog({
        title: '重新拣货',
        message: `${prompt.message}\n确认后会开始新一轮拣货，并清空/归档本机这一单上一轮的已完成标记。`,
        confirmText: '开始新一轮',
        cancelText: '取消'
      })
      if (!yes) return
      resetRound = true
    } else if (prompt.kind === 'merge') {
      const yes = await actions.confirmDialog({
        title: '合并拣货',
        message: prompt.message,
        confirmText: '合并拣货',
        cancelText: '只拣这张'
      })
      merge = !!yes
    }
    const others = merge ? findOtherUnconfirmedDocs(d, state.documents || []) : []
    const session = buildSessionFor([d.id, ...others.map(x => x.id)], d.id)
    if (!session) {
      actions.notify('error', '无法生成拣货清单，请刷新单据后重试')
      return
    }
    const saved = picking.activate(session, { reset: resetRound })
    if (!saved.ok) {
      actions.notify('error', saved.error || '无法保存拣货进度，请检查本机存储空间后重试')
      return
    }
    detailId.value = null
    showPickOverlay(session)
  } finally {
    pickingFlowBusy.value = false
  }
}

async function resetCurrentPick () {
  if (!pickSession.value) return
  const yes = await actions.confirmDialog({
    title: '重置本轮拣货进度？', danger: true,
    message: '只清空并归档本机这一轮的已完成标记，让所有商品回到待拣；不会撤销单据、库存或审计，也不会自动继续拣货。',
    confirmText: '重置本轮', cancelText: '取消'
  })
  if (!yes) return
  const out = picking.resetSession(pickSession.value)
  if (!out.ok) { actions.notify('error', out.error || '本机存储不可用，重置失败'); return }
  actions.notify('ok', '本轮拣货进度已重置，旧记录已归档')
}

watch(
  () => [state.documents, state.skus, state.locations, state.categories, state.combos, state.data_epoch, state.user?.id],
  () => { picking.reconcile() }
)
onMounted(() => {
  picking.reconcile()
  window.addEventListener('popstate', onPickPopState)
  // 首次进入「单据」时加载上次中断的拣货会话；应用被杀后重进仍会回到上次进度。
  resumeActivePick()
})
onUnmounted(() => {
  window.removeEventListener('popstate', onPickPopState)
})

// ---- v1.0.33：作废 / 悬置 / 编辑 收进「更多操作」底部面板 ----
// 与桌面同口径：只有草稿态才允许这三件事，所以面板按钮也只在草稿态渲染。
// 存 doc_id 而不是对象引用：单据刷新后 state.documents 会换新对象，
// 存旧引用的话面板上显示的还是过期的状态（虽然本面板只开在草稿态，防患而已）。
const moreId = ref(null)
const moreDoc = computed(() => {
  const d = state.documents?.find(d => d.id === moreId.value) || null
  return canManageDraft(d) ? d : null
})
const moreOpen = computed(() => !!moreDoc.value)
const canSuspend = d => !!d && !isPdd(d) && !!state.doc_types?.[d.doc_type]?.suspendable

function openMore (d) {
  if (!canManageDraft(d)) return
  detailId.value = null
  moreId.value = d.id
}
function closeMore () { moreId.value = null }

async function doVoid (d) {
  closeMore()
  const yes = await actions.confirmDialog({
    title: isPdd(d) ? '删除这张盘点单？' : '作废这张单据？', danger: true,
    message: isPdd(d)
      ? '删除后该库位立即解冻，可以重新录单。此操作只针对未确认的草稿盘点单。'
      : '界面叫「作废」，实为反向冲回库存影响、单据标为已作废留痕，不做物理删除。',
    confirmText: '确认', cancelText: '取消'
  })
  if (!yes) return
  const ok = await actions.removeDoc(d.id)
  if (ok) detailId.value = null
}

async function doSuspend (d) {
  closeMore()
  const first = await actions.confirmDialog({
    step: '第 1 / 2 次确认', title: `悬置 ${d.doc_no}？`, danger: true,
    message: '悬置后不可取消，只能通过「转期」迁移到下一期间。该单会被系统视作不存在，直到管理员转期。',
    confirmText: '继续', cancelText: '放弃'
  })
  if (!first) return
  const second = await actions.confirmDialog({
    step: '第 2 / 2 次确认', title: '确认悬置（不可撤销）', danger: true,
    message: '该单已造成的库存影响会被自动反向冲回；实物仍在现场并计入盘点的可用库存。确认后状态变为「已悬置」，只能由管理员转期。',
    detail: [`单号 ${d.doc_no}`, `${d.type_label}`, '系统会写一条反向流水，不删除原流水'],
    confirmText: '确认悬置', cancelText: '返回'
  })
  if (!second) return
  const ok = await actions.suspend(d.id)
  if (ok) detailId.value = null
}

async function doConfirm (d) {
  if (!isAdmin.value) { actions.notify('error', '只有管理员可以确认单据'); return }
    if (isPdd(d)) { actions.notify('warning', '盘点单请到电脑端「盘点工作台」操作，手机端仅提供只读查看'); return }
  const missing = d.doc_type === 'PDD'
    ? (d.lines || []).filter(l => l.counted_qty_i == null).length : 0
  const detail = [
    `类型：${d.type_label}`,
    `往来：${d.partner_name || '—'}`,
    `库位：${locName(d.loc_id)}${d.to_loc_id ? ' → ' + locName(d.to_loc_id) : ''}`,
    `共 ${(d.lines || []).length} 个商品`
  ]
  if (missing) detail.push(`⚠ 还有 ${missing} 个商品未录实盘数，确认会被服务端拒绝`)
  const yes = await actions.confirmDialog({
    title: `确认单据 ${d.doc_no}？`,
    // v1.0.33：与桌面同口径，明确写出「不可修改、不可删除」。
    message: d.doc_type === 'PDD'
      ? '盘点单一经确认不可反确认、不可修改、不可删除。系统会自动生成调整单记录账实差额。'
      : '已确认单据不可修改、不可删除。确认后库存按单据内容过账，无法撤回。如需更正，只能另开一张单据并链接本单，用负数行冲销。',
    detail,
    confirmText: '确认单据', cancelText: '再看一下', danger: true
  })
  if (!yes) return

  // 与桌面版同规则（v1.0.29）：口径改成「确认后 OH 仍为负」才提示。
  // 入库确认会把 PO 转成 OH（−5 + 8 = +3），能把负数补平的单不该再拦一道。
  const negatives = previewConfirmNegativeOH(d, state.balance)
  if (negatives.length) {
    const isInbound = d.doc_type === 'RKD'
    const ok = await actions.confirmDialog({
      title: `确认后仍有 ${negatives.length} 条负库存`,
      message: isInbound
        ? '这张入库单确认后，这些商品的可用库存仍是负数（入库数量不够补齐缺口）。确认仍会继续，工作台会持续提示。'
        : '这些商品可用库存已是负数（多为货未到先开单），本单确认不会改变它。确认仍会继续，工作台会持续提示。',
      table: negativeTable(negatives, { skus: state.skus, locations: state.locations }),
      confirmText: '仍然确认', cancelText: '返回检查', danger: true
    })
    if (!ok) return
  }
  // actions.confirm 内部成功后自动整量刷新（余额/单据/告警一起更新），不要重复拉。
  await actions.confirm(d.id)
}
</script>

<template>
  <div>
    <MobileDocCreate v-if="formOpen" :doc="formDoc" @close="closeForm" @created="onCreated" />
    <template v-else>
    <div class="m-doc-filters m-doc-status-filters" role="group" aria-label="单据状态与拣货筛选">
      <button type="button" :class="{ active: filter === 'draft' }" :aria-pressed="filter === 'draft'" @click="filter = 'draft'">待确认</button>
      <button
        v-for="p in MOBILE_DOC_PICK_OPTIONS"
        :key="p.key"
        type="button"
        :data-doc-pick-filter="p.key"
        :class="{ active: pickFilter === p.key }"
        :aria-pressed="pickFilter === p.key"
        @click="togglePickFilter(p.key)"
      >{{ p.label }}</button>
      <button type="button" :class="{ active: filter === 'confirmed' }" :aria-pressed="filter === 'confirmed'" @click="filter = 'confirmed'">已确认</button>
      <button type="button" :class="{ active: filter === 'suspended' }" :aria-pressed="filter === 'suspended'" @click="filter = 'suspended'">悬置</button>
      <button class="m-doc-clear" @click="clearFilters">清除</button>
    </div>
    <!-- 单据类型筛选：位于状态/拣货筛选的下一行；再次点击已选类型可取消。 -->
    <div class="m-doc-filters m-doc-type-filters" role="group" aria-label="单据类型筛选">
      <button
        v-for="t in MOBILE_DOC_TYPE_OPTIONS"
        :key="t.key"
        type="button"
        :data-doc-type-filter="t.key"
        :class="{ active: typeFilter === t.key }"
        :aria-pressed="typeFilter === t.key"
        @click="toggleTypeFilter(t.key)"
      >{{ t.label }}</button>
    </div>
    <div class="m-search-row m-doc-search-row">
      <input v-model="keyword" class="m-search" type="search" placeholder="搜单号 / 往来单位" />
      <button v-if="isAdmin" class="m-btn primary" @click="openCreate">开单</button>
    </div>
    <p v-if="!isAdmin" class="m-hint" style="margin:0 0 10px">当前为观察者账号，可查看单据，确认操作需管理员。</p>

    <button v-if="activeSavedSession && activeSavedProgress" type="button" class="mp-resume" @click="resumeActivePick">
      <span class="mp-resume-icon" aria-hidden="true">▶</span>
      <span class="mp-resume-copy">
        <b>继续拣货 · {{ activeSavedSession.customerName }}</b>
        <small>已拣 {{ activeSavedProgress.done.length }} / {{ activeSavedProgress.total }} 项 · 点击加载上次进度</small>
      </span>
      <span class="mp-resume-go">继续 ›</span>
    </button>

    <div
      v-for="d in shownDocs"
      :key="d.id"
      class="m-card tap m-doc-card"
      role="button"
      tabindex="0"
      :aria-label="`查看 ${cardTitle(d)} 单据详情`"
      @click="openDetail(d)"
      @keydown.enter.prevent="openDetail(d)"
      @keydown.space.prevent="openDetail(d)"
    >
      <div class="m-row">
        <h3 style="margin:0;flex:1;min-width:0">{{ cardTitle(d) }}</h3>
        <span class="m-hint m-detail-link" style="margin:0;white-space:nowrap">详情 ›</span>
      </div>
      <div class="m-row m-doc-tags">
        <span :class="docTypeClass(d.doc_type)">{{ d.type_label }}</span>
        <span class="m-tag" :class="d.status === 'draft' || d.status === 'suspended' ? 'amber' : d.status === 'confirmed' ? 'green' : 'gray'">{{ d.status_label }}</span>
        <span v-if="pickedInfo(d)?.allDone" class="m-tag mp-doc-picked-tag">已拣货</span>
        <span v-else-if="pickedInfo(d)" class="m-tag mp-doc-progress-tag">正在拣货 {{ pickedInfo(d).done }}/{{ pickedInfo(d).pending }}</span>
      </div>
      <div class="sub m-doc-no">{{ d.doc_no }}</div>
      <div class="sub m-doc-meta">{{ (d.created_at_text || '').slice(0, 16) }}<template v-if="ageLabel(d)"> · {{ ageLabel(d) }}</template> · {{ (d.lines || []).length }} 项 / 合计 <b>{{ totalQty(d) }}</b></div>
    </div>

    <div v-if="hasMoreDocs" class="m-row" style="justify-content:center;margin:10px 0">
      <button class="m-btn ghost small" @click="docLimit += DOC_BATCH">加载更多（还有 {{ docs.length - shownDocs.length }} 条）</button>
    </div>
    <div v-if="!docs.length" class="m-card"><div class="m-empty">没有符合条件的单据。</div></div>

    <!-- 单据详情由列表点击后直接以独立弹卡呈现；所有元信息/进度/关联/备注/明细/操作均迁入此卡。 -->
    <Teleport to="body">
      <div v-if="detailOpen" class="m-sheet-mask m-doc-detail-mask" @click="closeDetail"></div>
      <section
        v-if="detailOpen && detailDoc"
        class="m-sheet m-doc-detail"
        role="dialog"
        aria-modal="true"
        :aria-label="`${cardTitle(detailDoc)} 单据详情`"
        data-doc-detail-dialog
      >
        <header class="m-doc-detail-head">
          <div class="m-doc-detail-heading">
            <h3>{{ cardTitle(detailDoc) }}</h3>
            <div class="m-row m-doc-tags">
              <span :class="docTypeClass(detailDoc.doc_type)">{{ detailDoc.type_label }}</span>
              <span class="m-tag" :class="detailDoc.status === 'draft' || detailDoc.status === 'suspended' ? 'amber' : detailDoc.status === 'confirmed' ? 'green' : 'gray'">{{ detailDoc.status_label }}</span>
              <span v-if="pickedInfo(detailDoc)?.allDone" class="m-tag mp-doc-picked-tag">已拣货</span>
              <span v-else-if="pickedInfo(detailDoc)" class="m-tag mp-doc-progress-tag">正在拣货 {{ pickedInfo(detailDoc).done }}/{{ pickedInfo(detailDoc).pending }}</span>
              <span v-else-if="detailDoc.doc_type === 'CKD' && detailDoc.status === 'draft'" class="m-tag mp-doc-unpicked-tag">未拣货</span>
            </div>
          </div>
          <button type="button" class="m-sheet-x m-doc-detail-x" aria-label="关闭单据详情" @click="closeDetail">✕</button>
        </header>
        <div class="m-doc-detail-scroll">
          <div class="m-doc-detail-no">{{ detailDoc.doc_no }}</div>
          <div class="m-doc-detail-created">{{ (detailDoc.created_at_text || '').slice(0, 16) }}<template v-if="ageLabel(detailDoc)"> · {{ ageLabel(detailDoc) }}</template> · {{ (detailDoc.lines || []).length }} 项 / 合计 <b>{{ totalQty(detailDoc) }}</b></div>

          <!-- 与桌面同一信息层级：期间/库位/确认；备注上移到明细之前。 -->
          <div class="m-dd-meta">
            <span><em>期间</em>第 {{ state.periods.find(p => p.id === detailDoc.period_id)?.seq || '—' }} 期</span>
            <span><em>库位</em>{{ locText(detailDoc) }}</span>
            <span><em>确认</em>{{ detailDoc.confirmed_at_text && detailDoc.confirmed_at_text !== '—' ? detailDoc.confirmed_at_text : '未确认' }}</span>
          </div>
          <div v-if="pickedInfo(detailDoc)" class="mp-doc-progress" :class="{ 'is-doing': !pickedInfo(detailDoc).allDone }">
            <span class="mp-doc-progress-badge">{{ pickedInfo(detailDoc).allDone ? '已拣货' : '正在拣货' }}</span>
            <span>本机进度：已拣 <b>{{ pickedInfo(detailDoc).done }}</b> / {{ pickedInfo(detailDoc).total }} 项<template v-if="pickedInfo(detailDoc).allDone"> · 已全部拣完</template><template v-else> · 待拣 {{ pickedInfo(detailDoc).pending }} 项</template></span>
          </div>
          <div v-if="detailDoc.link_doc_no || boundStocktakeNo(detailDoc) || linkedToMeDocs(detailDoc).length" class="m-dd-rel">
            <em>关联</em>
            <span v-if="detailDoc.link_doc_no">本单链接 <a class="doc-no-link" @click="focusDoc(detailDoc.link_doc_no)">{{ detailDoc.link_doc_no }}</a></span>
            <span v-if="boundStocktakeNo(detailDoc)">绑定盘点单 <a class="doc-no-link" @click="focusDoc(boundStocktakeNo(detailDoc))">{{ boundStocktakeNo(detailDoc) }}</a></span>
            <span v-if="linkedToMeDocs(detailDoc).length">被 <template v-for="(x, i) in linkedToMeDocs(detailDoc)" :key="x.id"><a class="doc-no-link" @click="focusDoc(x.doc_no)">{{ x.doc_no }}</a><template v-if="i < linkedToMeDocs(detailDoc).length - 1">、</template></template> 链接</span>
          </div>
          <div v-if="detailDoc.note" class="m-dd-note"><em>备注</em>{{ detailDoc.note }}</div>

          <div v-if="detailDoc.doc_type === 'PDD' && detailDoc.lines?.length" class="m-dd-lines">
            <div class="m-dd-line" v-for="l in sortedLines(detailDoc)" :key="l.id">
              <span class="nm">{{ skuName(l.sku_id) }}<span v-if="skuCat(l.sku_id)" class="cat">{{ skuCat(l.sku_id) }}</span></span>
              <span class="qt">{{ l.counted_qty ?? '未录' }}</span>
              <span class="meta">账面 {{ l.book_qty ?? '—' }} · 差异 <b :class="diffOf(l) === '—' ? 'muted' : diffOf(l).startsWith('-') ? 'neg' : diffOf(l) === '0' ? 'zero' : 'pos'">{{ diffOf(l) }}</b><span v-if="skuSpec(l.sku_id)"> · {{ skuSpec(l.sku_id) }}</span></span>
            </div>
          </div>
          <div v-else-if="detailDoc.lines?.length" class="m-dd-lines">
            <div class="m-dd-line" v-for="l in sortedLines(detailDoc)" :key="l.id">
              <span class="nm">
                <span v-if="detailDoc.doc_type === 'ZHD'" class="side" :class="l.side === 'debit' ? 'in' : 'out'">{{ l.side === 'debit' ? '转入' : '转出' }}</span>
                {{ skuName(l.sku_id) }}<span v-if="skuCat(l.sku_id)" class="cat">{{ skuCat(l.sku_id) }}</span>
              </span>
              <span class="qt">{{ l.qty }}<em>{{ skuUnit(l.sku_id) }}</em><span v-if="workOf(l)" class="wk">（{{ workOf(l) }}）</span></span>
              <span class="meta">{{ detailDoc.doc_type === 'ZHD' ? locName(l.line_loc_id) + ' · ' : '' }}{{ skuSpec(l.sku_id) || '无规格' }}</span>
            </div>
          </div>

          <p v-if="isPdd(detailDoc)" class="m-hint" style="margin:14px 0 0">盘点单仅在电脑端「盘点工作台」操作，手机端仅提供只读查看。</p>
          <div v-else class="m-doc-detail-actions">
            <div class="m-btn-row">
              <button v-if="detailDoc.status === 'draft' && isAdmin" class="m-btn primary" :disabled="state.busy" @click="doConfirm(detailDoc)">确认这张单</button>
              <button
                v-if="canPickDocument(detailDoc)"
                type="button"
                class="m-btn mp-entry-btn"
                :class="{ primary: detailDoc.status === 'confirmed' || !isAdmin }"
                :disabled="pickingFlowBusy"
                data-pick-entry
                title="开始拣货"
                @click="beginPick(detailDoc)"
              >拣货</button>
              <!-- 作废 / 悬置 / 编辑 收进「更多操作」，与桌面同口径。 -->
              <button v-if="detailDoc.status === 'draft' && isAdmin" class="m-btn" @click="openMore(detailDoc)">更多操作</button>
            </div>
            <p v-if="detailDoc.status !== 'draft'" class="m-hint" style="margin:8px 0 0">该单据{{ detailDoc.status_label }}，不可再确认。</p>
          </div>
        </div>
        <footer class="m-doc-detail-foot">
          <button type="button" class="m-btn ghost wide m-doc-detail-close" @click="closeDetail">关闭</button>
        </footer>
      </section>

      <!-- 「更多操作」面板：Teleport 到 body，toast(z 60) 要能压在上面。 -->
      <div v-if="moreOpen" class="m-sheet-mask" @click="closeMore"></div>
      <div v-if="moreOpen" class="m-sheet" role="dialog" aria-modal="true">
        <div class="m-sheet-head">
          <span class="m-sheet-title">{{ moreDoc.doc_no }}</span>
          <button class="m-sheet-x" @click="closeMore">✕</button>
        </div>
        <div class="m-sheet-sub">{{ moreDoc.type_label }} · {{ moreDoc.status_label }}</div>
        <div class="m-sheet-list">
          <button v-if="canEdit(moreDoc)" class="m-sheet-item" @click="openEdit(moreDoc)">
            <span class="si-label">修改单据</span>
            <span class="si-hint">改库位 / 往来单位 / 备注 / 明细</span>
          </button>
          <button class="m-sheet-item" @click="doVoid(moreDoc)">
            <span class="si-label danger">{{ isPdd(moreDoc) ? '删除盘点单' : '作废' }}</span>
            <span class="si-hint">{{ isPdd(moreDoc) ? '删除草稿并解冻库位' : '反向冲回库存影响，单据留痕' }}</span>
          </button>
          <button v-if="canSuspend(moreDoc)" class="m-sheet-item" @click="doSuspend(moreDoc)">
            <span class="si-label">悬置</span>
            <span class="si-hint">视作不存在，需两次确认</span>
          </button>
        </div>
        <button class="m-btn wide" style="margin-top:12px" @click="closeMore">取消</button>
      </div>
    </Teleport>
    </template>
    <MobilePickMode v-if="pickOpen && pickSession" :session="pickSession" @close="closePick" @reset="resetCurrentPick" />
  </div>
</template>
