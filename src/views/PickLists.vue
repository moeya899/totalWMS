<script setup>
import { ref, reactive, computed, watch } from 'vue'
import ComboSelect from '../components/ComboSelect.vue'
import ComboManager from '../components/ComboManager.vue'
import DocNoLink from '../components/DocNoLink.vue'
import { state, actions } from '../stores/useApp.js'
import { qtyClass, STATUS_CLASS, localInputToIso, dualQtyText } from '../core/format.js'
import { downloadBytes, downloadBlob } from '../api/index.js'
import { workbookToCenteredBytes, buildPickListWorkbook, computePickList, pickSkuColCount } from '../core/excel.js'
import { pickDisplayCell, pickDisplayText, pickDisplayUnit } from '../core/pickDisplay.js'
import { renderPickImagePages, catSegments, isTotalRow, blockLabel } from '../core/pickImage.js'
import { ensureExportFonts } from '../core/exportTheme.js'
import { businessDateKey, businessParts, businessPrintTime, businessNowIso } from '../core/time.js'
import InfoTip from '../components/InfoTip.vue'
import SummaryTip from '../components/SummaryTip.vue'
import { useDragSort } from '../composables/useDragSort.js'

const STATUS_OPTIONS = [
  { value: 'draft', label: '待确认' }, { value: 'confirmed', label: '已确认' },
  { value: 'suspended', label: '已悬置' }, { value: 'voided', label: '已作废' }
]
const opts = reactive({
  // v1.0.15：默认只勾「已录入」；「已确认」由用户按需自行勾选。
  statuses: ['draft'],
  // 行粒度默认「按客户逐一列示并且不合并」：拣货现场按单核对，合并成一行就分不清是哪张单的货。
  rowMode: 'customer_each',
  // 表头默认「第 1 行直接是商品（严格单行）」，商品少时更省纵向空间。
  withCategoryRow: false,
  onlyNonEmpty: true,  // v1.0.15：默认隐藏本次无人下单的商品列
  showNote: false,     // v1.0.15：备注默认不显示，勾选后加在合计列右边
  comboSeparate: false,
  shipPickOptimize: true, // 「出货时拣」组合内的商品只显示作业单元（预览 + 图片）
  hideRowTotal: true      // 不显示每个客户行右侧的合计列（底部合计行保留）
})
// 「出货时拣」组合：按名称精确匹配；找不到就当没有，本选项不生效。
const SHIP_PICK_COMBO = '出货时拣'
const shipPickIds = computed(() => {
  const combo = state.combos.find(c => String(c.name || '').trim() === SHIP_PICK_COMBO)
  return new Set((combo?.sku_ids || []).map(Number))
})
const rowModeOptions = [
  { value: 'customer', label: '按客户合并（第一列 = 客户）' },
  { value: 'document', label: '按出库单逐单（第一列 = 单号）' },
  // v1.0.15：按②预览中的单据逐张列示，第一列显示客户名，同名客户不合并。
  { value: 'customer_each', label: '按客户逐一列示并且不合并（第一列 = 客户）' }
]
const headerOptions = [
  { value: 'true', label: '第 1 行类别分组 + 第 2 行商品' },
  { value: 'false', label: '第 1 行直接是商品（严格单行）' }
]
const categoryRowMode = computed({
  get: () => String(opts.withCategoryRow),
  set: v => { opts.withCategoryRow = v === 'true' }
})

// 上方筛选区 + 临时勾选；「加入预览」后才进入 stagedDocIds。
const filters = reactive({ keyword: '', partner_id: '', from: '', to: '' })
const pickIds = ref([])
const stagedDocIds = ref([])
const comboId = ref('')
const DOC_PAGE_SIZE = 50
const docPage = ref(1)
// 勾选只对当前筛选结果有意义：筛选一变就清空，避免「加入预览」带入看不见的单据
watch(() => [filters.keyword, filters.partner_id, filters.from, filters.to, opts.statuses.join()],
  () => { docPage.value = 1; pickIds.value = [] })

const allCkd = computed(() => state.documents.filter(d => d.doc_type === 'CKD')
  .slice().sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '') || Number(b.id) - Number(a.id)))
const partnerOptions = computed(() => [
  { value: '', label: '全部客户' },
  { value: 'none', label: '未指定客户' },
  ...state.partners.filter(p => p.kind === 'customer').map(p => ({
    value: p.id, label: p.name, sub: p.code, keywords: `${p.code} ${p.name}`
  }))
])
const skuNameOf = id => state.skus.find(s => Number(s.id) === Number(id))?.name || ''
// 起/止只选日期，按上海墙上时间补齐全天：起 00:00:00、止 23:59:59
const dayIso = (v, end) => v ? localInputToIso(`${v}T${end ? '23:59:59' : '00:00:00'}`) : null
const filteredCkd = computed(() => {
  const kw = filters.keyword.trim().toLowerCase()
  const from = dayIso(filters.from, false)
  const to = dayIso(filters.to, true)
  return allCkd.value.filter(d => {
    if (!opts.statuses.includes(d.status)) return false
    if (filters.partner_id === 'none' && d.partner_id) return false
    if (filters.partner_id && filters.partner_id !== 'none' && Number(d.partner_id) !== Number(filters.partner_id)) return false
    if (from && d.created_at < from) return false
    if (to && d.created_at > to) return false
    if (kw) {
      const hay = [d.doc_no, d.partner_name, d.note, ...d.lines.map(l => skuNameOf(l.sku_id))]
      if (!hay.some(v => String(v || '').toLowerCase().includes(kw))) return false
    }
    return true
  })
})
const docPageCount = computed(() => Math.max(1, Math.ceil(filteredCkd.value.length / DOC_PAGE_SIZE)))
const pagedDocs = computed(() => filteredCkd.value.slice((docPage.value - 1) * DOC_PAGE_SIZE, docPage.value * DOC_PAGE_SIZE))
// v1.0.14：预览顺序 = 加入顺序（先进在上），不再继承①列表的创建时刻倒序。
// 早期写法 state.documents.filter(...) 会按左侧列表顺序输出，改打乱加入顺序也无效。
const stagedDocs = computed(() => {
  const byId = new Map(state.documents.map(d => [Number(d.id), d]))
  return stagedDocIds.value.map(id => byId.get(Number(id))).filter(Boolean)
})
const chosenCombo = computed(() => state.combos.find(c => Number(c.id) === Number(comboId.value)) || null)
// 商品组合模式切回「全部商品」时，强制取消「商品组合单独列示」；取消后复选框随 !chosenCombo 灰化不可点。
// flush:'sync' 保证在同一个变更周期内先清掉勾选，再让界面呈现灰化的未勾选状态，导出不会再被旧勾选拦住。
watch(chosenCombo, combo => {
  if (!combo && opts.comboSeparate) opts.comboSeparate = false
}, { immediate: true, flush: 'sync' })
const noCustomerDocs = computed(() => state.documents.filter(d => d.doc_type === 'CKD' && !d.partner_id).length)

// 与单据录入一致：明细不铺开，悬停查看一行一个商品（含作业单元换算，负数由 SummaryTip 标红）
function detailLines (d) {
  return d.lines.map(l => {
    const sku = state.skus.find(s => Number(s.id) === Number(l.sku_id))
    return `${skuNameOf(l.sku_id) || '#' + l.sku_id}　${dualQtyText(l.qty, l.qty_i, sku)}`
  })
}
function toggleStatus (v) {
  // 允许取消到全不选：宁可列表空着并给出红字提示，也不留「勾选框看似空、实际仍按待确认过滤」的假象。
  const i = opts.statuses.indexOf(v)
  if (i >= 0) opts.statuses.splice(i, 1)
  else opts.statuses.push(v)
}
const noStatus = computed(() => opts.statuses.length === 0)
const isStaged = id => stagedDocIds.value.some(x => Number(x) === Number(id))
function togglePick (id) {
  if (isStaged(id)) return // 已在预览里的单不允许再勾选（复选框也灰化，这里是双保险）
  const i = pickIds.value.indexOf(id)
  if (i >= 0) pickIds.value.splice(i, 1)
  else pickIds.value.push(id)
}
// 按钮文案是「全选当前页」，只能勾当前页（pagedDocs）；用 filteredCkd 会把全部筛选结果一次勾上。
function selectAllFiltered () { pickIds.value = pagedDocs.value.map(d => d.id).filter(id => !isStaged(id)) }
function clearPicked () { pickIds.value = [] }

// 批量加入的排序对话框（局部 modal，不用全局 confirmDialog——那是个纯文本列表，放不下表格）。
// 列：单号 / 客户 / 创建时刻 / 状态 / 明细（悬停）/ 备注；排序方式可切换，合理的排在最前。
const SORT_MODES = [
  { value: 'smart', label: '推荐：先客户后时刻（同客户单据相邻，按创建时刻）' },
  { value: 'created_asc', label: '创建时刻（早 → 晚）' },
  { value: 'created_desc', label: '创建时刻（晚 → 早）' },
  { value: 'doc_no', label: '单号顺序' },
  { value: 'customer', label: '客户名称' },
  { value: 'picked', label: '勾选顺序（上方列表原有顺序）' },
  { value: 'manual', label: '手动顺序（拖动调整）' }
]
const sortDialog = ref(null) // { ids, mode, rows }
const sortBoxRef = ref(null)
function openSortDialog () {
  const ids = pickIds.value.filter(id => !isStaged(id))
  if (!ids.length) return actions.notify('error', '请先在上方列表勾选要加入的出库单')
  const byId = new Map(state.documents.map(d => [Number(d.id), d]))
  const rows = ids.map(id => byId.get(Number(id))).filter(Boolean)
  sortDialog.value = { rows, mode: 'smart', pickedIndex: new Map(ids.map((id, i) => [Number(id), i])) }
}
function sortDialogRows () {
  const dlg = sortDialog.value
  if (!dlg) return []
  const rows = dlg.rows.slice()
  const at = d => String(d.created_at || '')
  const cust = d => String(d.partner_name || '未指定客户')
  // 手动顺序：rows 就是用户刚调好的次序，绝不能再按任何规则重排。
  if (dlg.mode === 'manual') return rows
  if (dlg.mode === 'created_asc') rows.sort((a, b) => at(a).localeCompare(at(b)) || Number(a.id) - Number(b.id))
  else if (dlg.mode === 'created_desc') rows.sort((a, b) => at(b).localeCompare(at(a)) || Number(b.id) - Number(a.id))
  else if (dlg.mode === 'doc_no') rows.sort((a, b) => String(a.doc_no).localeCompare(String(b.doc_no)))
  else if (dlg.mode === 'customer') rows.sort((a, b) => cust(a).localeCompare(cust(b), 'zh-CN') || at(b).localeCompare(at(a)))
  else if (dlg.mode === 'picked') rows.sort((a, b) => dlg.pickedIndex.get(Number(a.id)) - dlg.pickedIndex.get(Number(b.id)))
  else rows.sort((a, b) => cust(a).localeCompare(cust(b), 'zh-CN') || at(a).localeCompare(at(b)) || Number(a.id) - Number(b.id))
  return rows
}
// 拖动排序：把当前显示顺序固化到 rows，再按「源行 key → 指针所在目标行 key」做插入式移动。
// 拖过目标行即实时重排；↑↓ 按钮仍保留作为键盘/微调手段。
function moveSortRowTo (sourceKey, targetKey) {
  const dlg = sortDialog.value
  if (!dlg) return
  const ordered = sortDialogRows().slice()
  const from = ordered.findIndex(d => String(d.id) === String(sourceKey))
  const to = ordered.findIndex(d => String(d.id) === String(targetKey))
  if (from < 0 || to < 0 || from === to) return
  const moved = ordered.splice(from, 1)[0]
  const at = ordered.findIndex(d => String(d.id) === String(targetKey))
  ordered.splice(from < to ? at + 1 : at, 0, moved)
  dlg.rows = ordered
  dlg.mode = 'manual'
}
const { dragState: sortDrag, onHandleDown: onSortHandleDown } = useDragSort({
  container: sortBoxRef,
  immediate: true,
  touchHoldMs: 360,
  onMove: moveSortRowTo
})
function commitSortDialog () {
  const dlg = sortDialog.value
  if (!dlg) return
  stagedDocIds.value = [...stagedDocIds.value, ...sortDialogRows().map(d => d.id)]
  pickIds.value = pickIds.value.filter(id => !dlg.rows.some(r => Number(r.id) === Number(id)))
  sortDialog.value = null
  actions.notify('ok', `已按「${SORT_MODES.find(m => m.value === dlg.mode)?.label || ''}」加入预览 ${dlg.rows.length} 张`)
}
function cancelSortDialog () { sortDialog.value = null }

// 单张快速加入（不走排序对话框），仍保证先进在上。
function quickAddOne (id) {
  if (isStaged(id)) return
  stagedDocIds.value = [...stagedDocIds.value, id]
  pickIds.value = pickIds.value.filter(x => Number(x) !== Number(id))
}
function addToPreview () {
  if (!pickIds.value.some(id => !isStaged(id))) return actions.notify('error', '请先在上方列表勾选要加入的出库单')
  // 勾选超过一张才需要选顺序；只选一张直接追加，省一次弹窗。
  if (pickIds.value.length === 1) return quickAddOne(pickIds.value[0])
  openSortDialog()
}
function removeStaged (id) { stagedDocIds.value = stagedDocIds.value.filter(x => x !== id) }
function clearPreview () { stagedDocIds.value = [] }
function resetFilters () {
  Object.assign(filters, { keyword: '', partner_id: '', from: '', to: '' })
  opts.statuses = ['draft']
  docPage.value = 1
}

const payload = computed(() => ({
  categories: state.categories,
  skus: state.skus,
  partners: state.partners,
  documents: stagedDocs.value,
  categoryIds: [],
  partnerIds: [],
  // 预览/图片/Excel 只导出「已加入暂存」的单据；状态必须取这些单据自身的状态，
  // 不能再受左栏筛选复选框影响（加入后取消勾选 draft，暂存单据也应照样全部出现）。
  statuses: [...new Set(stagedDocs.value.map(d => d.status))],
  rowMode: opts.rowMode,
  withCategoryRow: opts.withCategoryRow,
  onlyNonEmpty: opts.onlyNonEmpty,
  showNote: opts.showNote,
  showRowTotal: !opts.hideRowTotal,
  comboSeparate: opts.comboSeparate && !!chosenCombo.value,
  skuIds: chosenCombo.value?.sku_ids || [],
  comboName: chosenCombo.value?.name || '',
  title: `${stagedDocs.value.length} 张出库单`
}))
// 预览、图片与 Excel 统一走新口径（单位栏列单位，数量格不重复带单位）
const displayPayload = computed(() => {
  const shipSet = opts.shipPickOptimize ? shipPickIds.value : null
  return {
    ...payload.value,
    pickText: (n, sku) => pickDisplayText(n, sku, shipSet),
    pickCell: (n, sku) => pickDisplayCell(n, sku, shipSet),
    pickUnit: sku => pickDisplayUnit(sku, shipSet)
  }
})
const preview = computed(() => computePickList(displayPayload.value))

const blocks = computed(() => preview.value.blocks || [])
// 预览顶部时间取服务端对齐当前时刻；每次 refresh 更新快照后重算，导出时另行取一次。
const previewNow = computed(() => {
  void state.server_time
  return businessNowIso()
})
const printTimePreview = computed(() => `打印时间 ${businessPrintTime(previewNow.value)}。`)
const skuHeaders = computed(() => preview.value.headers)
const dataRows = computed(() => preview.value.rows)

async function doExport () {
  if (!stagedDocs.value.length) return actions.notify('error', '请先在上方列表把出库单加入预览')
  if (opts.comboSeparate && !chosenCombo.value) return actions.notify('error', '请先选择一个商品组合，再启用「商品组合单独列示」')
  try {
    // Excel 打印时间与文件名共用本次导出时刻（上海时区）。
    const generatedAt = businessNowIso()
    const wb = buildPickListWorkbook({ ...displayPayload.value, generatedAt })
    const stamp = businessDateKey(generatedAt)
    await downloadBytes(workbookToCenteredBytes(wb), `合并拣货单-${stamp}.xlsx`)
    const mode = payload.value.comboSeparate ? `组合单独列示（${chosenCombo.value.name}）` : (chosenCombo.value?.name || '全部商品')
    actions.notify('ok', `已导出：${stagedDocs.value.length} 张出库单 / ${skuHeaders.value.length - 2} 个商品列 / ${mode}`)
  } catch (e) {
    actions.notify('error', `导出失败：${e?.message || '未知错误'}`)
  }
}

// 图片导出入口：任何异常都要弹提示，不能「点了没反应」。
async function exportPickImage () {
  try {
    return await doExportPickImage()
  } catch (e) {
    console.error('[pick-image]', e)
    return actions.notify('error', `导出图片失败：${e?.message || e}`)
  }
}

// 按页面预览的块结构画 PNG；放大渲染保证清晰度（目标约 800KB）。
async function doExportPickImage () {
  if (!stagedDocs.value.length) return actions.notify('error', '请先在上方列表把出库单加入预览')
  if (opts.comboSeparate && !chosenCombo.value) return actions.notify('error', '请先选择一个商品组合，再启用「商品组合单独列示」')
  // 图片标题、打印时间与下载文件名共用本次导出时刻（上海时区）。
  const generatedAt = businessNowIso()
  const stamp = businessDateKey(generatedAt)
  const printTime = `打印时间 ${businessPrintTime(generatedAt)}。`
  const pTitle = businessParts(generatedAt)
  const title = `合并拣货单-${pTitle.month}月${pTitle.day}日`
  const note = `${stagedDocs.value.length} 张出库单 · 模式：${payload.value.comboSeparate ? `组合单独列示（${chosenCombo.value.name}）` : (chosenCombo.value?.name || '全部商品')} · ${blocks.value.reduce((n, b) => n + pickSkuColCount(b.headers), 0)} 个商品列`
  await ensureExportFonts(document.body.innerText)
  const res = renderPickImagePages({ blocks: blocks.value, title, printTime, note })
  if (!res.ok) return actions.notify('error', res.message)
  if (res.pages.length > 1) {
    const yes = await actions.confirmDialog({
      title: '将下载 ' + res.pages.length + ' 张图片',
      message: '内容较多，按页拆成了多张。浏览器可能逐张询问是否允许下载，建议允许本站的多次下载。',
      confirmText: '开始下载'
    })
    if (!yes) return
  }
  for (let i = 0; i < res.pages.length; i++) {
    const suffix = res.pages.length > 1 ? `-${i + 1}` : ''
    try {
      await downloadBlob(new Blob([res.pages[i]], { type: 'image/png' }), `合并拣货单-${stamp}${suffix}.png`)
    } catch (e) {
      throw new Error(`第 ${i + 1} 张保存失败：${e?.message || '未知错误'}${i ? `（前 ${i} 张已保存）` : ''}`)
    }
  }
  actions.notify('ok', `已导出 ${res.pages.length} 张图片（${res.scale}x 高清，首张约 ${Math.round(res.firstBytes.length / 1024)}KB）`)
}
</script>

<template>
  <div>
    <div class="page-head">
      <div class="pick-head">
        <h2>合并拣货单</h2>
        <InfoTip :width="520">先从上方列表按客户 / 状态 / 时间 / 关键字筛出单据，一批批加入预览；再用「商品组合模式」决定导出哪些商品（模式在「基础资料 → 商品组合模式」中维护，这里只能选择）。商品列顺序按「基础资料 → 商品类别」里设好的顺序横排。</InfoTip>
      </div>
    </div>

    <div class="pick-panels">
      <!-- 上：筛选 + 选择出库单 -->
      <div class="card pick-left">
        <div class="card-head">
          <h3>① 筛选并选出库单</h3>
          <span class="sub">已勾 {{ pickIds.length }} 张</span>
        </div>
        <div class="card-body" style="border-bottom:1px solid var(--line)">
          <div class="filter-bar" style="margin-bottom:8px">
            <div class="field"><label>关键字（单号 / 客户 / 备注 / 商品）</label><input v-model="filters.keyword" placeholder="例如 拿到公司 / 25016" /></div>
            <div class="field"><label>客户</label><ComboSelect v-model="filters.partner_id" :options="partnerOptions" placeholder="全部客户" /></div>
            <div class="field date-field"><label>创建起</label><input type="date" v-model="filters.from" /></div>
            <div class="field date-field"><label>创建止</label><input type="date" v-model="filters.to" /></div>
          </div>
          <div class="row" style="flex-wrap:wrap;gap:10px; font-size:12.5px">
            <span class="muted">单据状态：</span>
            <label v-for="s in STATUS_OPTIONS" :key="s.value" style="display:flex;gap:5px;align-items:center;white-space:nowrap">
              <input type="checkbox" :checked="opts.statuses.includes(s.value)" @change="toggleStatus(s.value)" />{{ s.label }}
            </label>
            <button class="btn small ghost" @click="resetFilters">重置筛选</button>
          </div>
        </div>
        <div class="card-body tight scroll" style="max-height:420px">
          <table>
            <thead><tr><th></th><th>单号</th><th>客户</th><th>创建时刻</th><th>状态</th><th>明细</th><th>备注</th></tr></thead>
            <tbody>
              <tr v-for="d in pagedDocs" :key="d.id" :class="{ 'already-staged': isStaged(d.id) }">
                <td :title="isStaged(d.id) ? '已经加入预览' : ''">
                  <input type="checkbox" :checked="pickIds.includes(d.id)" :disabled="isStaged(d.id)" @change="togglePick(d.id)" />
                </td>
                <td><DocNoLink :no="d.doc_no" /></td>
                <td>{{ d.partner_name || '未指定客户' }}</td>
                <td class="muted" style="white-space:nowrap">{{ d.created_at_text }}</td>
                <td><span :class="STATUS_CLASS[d.status]">{{ d.status_label }}</span></td>
                <td><SummaryTip :lines="detailLines(d)" /></td>
                <td class="muted" style="max-width:220px">{{ d.note || '—' }}</td>
              </tr>
              <tr v-if="!pagedDocs.length"><td colspan="7" class="empty"><span v-if="noStatus" class="status-empty-blink">单据状态没有选择</span><template v-else>没有符合条件的出库单，试试放宽筛选。</template></td></tr>
            </tbody>
          </table>
        </div>
        <div class="card-body" style="border-top:1px solid var(--line)">
          <div class="row" style="flex-wrap:wrap;gap:8px">
            <button class="btn small ghost" @click="selectAllFiltered">全选当前页</button>
            <button class="btn small ghost" @click="clearPicked">清空勾选</button>
            <button class="btn small primary" :disabled="!pickIds.length" @click="addToPreview">＋ 加入预览</button>
            <span class="muted">第 {{ docPage }} / {{ docPageCount }} 页 · 共 {{ filteredCkd.length }} 张</span>
            <button class="btn small" :disabled="docPage <= 1" @click="docPage--">上一页</button>
            <button class="btn small" :disabled="docPage >= docPageCount" @click="docPage++">下一页</button>
          </div>
          <div class="notice warn" v-if="noCustomerDocs" style="margin-top:8px">有 {{ noCustomerDocs }} 张历史出库单没有客户，会汇总到「未指定客户」行。</div>
        </div>
      </div>

      <!-- 下：预览清单 + 组合模式 + 表格形态 -->
      <div class="card">
        <div class="card-head">
          <h3>② 预览清单与导出范围</h3>
          <button class="btn small ghost" :disabled="!stagedDocs.length" @click="clearPreview">清空预览</button>
        </div>
        <div class="card-body">
          <div class="sub" style="margin-bottom:8px">已加入预览的单据（{{ stagedDocs.length }} 张）<InfoTip place="left" :width="320">按加入顺序排列，先加入的在上；一次勾选多张时会弹窗选择排序。导出只包含已加入预览的单据。</InfoTip></div>
          <div class="staged-list">
            <div v-for="(d, i) in stagedDocs" :key="d.id" class="staged-item">
              <span class="staged-no">{{ i + 1 }}</span>
              <DocNoLink :no="d.doc_no" />
              <span class="muted">{{ d.partner_name || '未指定客户' }} · {{ d.created_at_text }}</span>
              <button class="btn small ghost" @click="removeStaged(d.id)">移除</button>
            </div>
            <div v-if="!stagedDocs.length" class="empty" style="padding:18px">还没有加入单据。在上方列表勾选后可一张张或一批批加入。</div>
          </div>
        </div>
        <div class="card-body" style="border-top:1px solid var(--line)">
          <div class="sub" style="margin-bottom:10px">③ 表格形态</div>
          <div class="form-grid">
            <div class="field"><label>行粒度</label>
              <ComboSelect v-model="opts.rowMode" :options="rowModeOptions" :searchable="false" />
            </div>
            <div class="field"><label>表头</label>
              <ComboSelect v-model="categoryRowMode" :options="headerOptions" :searchable="false" />
            </div>
            <ComboManager v-model="comboId" label="商品组合模式" />
          </div>
          <div class="row pick-check-row">
            <label><input type="checkbox" v-model="opts.onlyNonEmpty" />隐藏未下单商品</label>
            <InfoTip place="left" :width="380">勾选后，本次预览单据里无人要货的商品不进表（录 0 或正负冲销抵消仍算下过单）。类别分组在 Excel 里是合并单元格。</InfoTip>
            <label><input type="checkbox" v-model="opts.showNote" />显示备注</label>
            <InfoTip place="left" :width="360">勾选后在④拣货矩阵预览的「合计」列右边增加备注列，导出 Excel / 图片同样包含。合并行显示该组各单据的备注（用「；」连接），逐单列示则显示该单备注。启用了「商品组合单独列示」时，备注只出现一次，放在表格较短的那一块。</InfoTip>
            <label><input type="checkbox" v-model="opts.hideRowTotal" />不显示右侧合计</label>
            <InfoTip place="left" :width="360">勾选后，每个客户行末尾的合计列不显示；底部的合计行不受影响。预览、导出图片和 Excel 同步生效。</InfoTip>
            <label><input type="checkbox" v-model="opts.shipPickOptimize" />商品优化显示</label>
            <InfoTip place="left" :width="420">勾选后，属于商品组合模式「出货时拣」的商品使用作业单元（如 200支/4箱 → 4 箱，单位栏显示「箱」）；其余商品显示最小销售单元，只有数量大于 1 个作业单元且有散货时（如 13盒）才在下方另列「1箱+1盒」。预览、导出图片和 Excel 同步生效。未建「出货时拣」模式时仅按最小销售单元显示。</InfoTip>
            <label :class="{ disabled: !chosenCombo }"><input type="checkbox" v-model="opts.comboSeparate" :disabled="!chosenCombo" />商品组合单独列示</label>
            <InfoTip place="left" :width="380">勾选后导出分两块：上块只列组合内商品，空两行，下块列其余商品；两块各自带表头与合计。需先选定一个商品组合。</InfoTip>
            <span class="muted" v-if="!shipPickIds.size">（未找到「出货时拣」组合，本项不生效）</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 预览 -->
    <div class="card" style="margin-top:16px">
      <div class="card-head">
        <h3>④ 拣货矩阵预览</h3>
        <div class="row">
          <span class="tag tag-blue">{{ blocks.reduce((n, b) => n + pickSkuColCount(b.headers), 0) }} 个商品列</span>
          <span class="tag tag-gray">{{ blocks.length }} 块 · {{ Math.max(0, dataRows.length - 1) }} 行客户合计</span>
          <span class="sub"><InfoTip place="left">横向可滚动；负数标红；导出文件单元格居中。</InfoTip></span>
        </div>
      </div>
      <div class="card-body tight">
        <div class="pick-title">合并拣货单</div>
        <div class="pick-print-time">{{ printTimePreview }}</div>
        <div class="pick-scroll" v-for="(block, bi) in blocks" :key="'b' + bi">
          <div v-if="blocks.length > 1" class="block-label">{{ blockLabel(bi, blocks.length) }}</div>
          <table class="pick-table">
            <thead>
              <tr v-if="catSegments(block.categoryRow, block.headers).length">
                <th v-for="(seg, i) in catSegments(block.categoryRow, block.headers)" :key="'c' + i" :colspan="seg.span" class="cat-head">{{ seg.label }}</th>
              </tr>
              <tr><th v-for="(h, i) in block.headers" :key="'h' + i">{{ h }}</th></tr>
              <tr v-if="block.units" class="unit-row"><th v-for="(u, i) in block.units" :key="'u' + i">{{ u }}</th></tr>
            </thead>
            <tbody>
              <tr v-for="(row, i) in block.rows" :key="i" :class="{ 'total-row': isTotalRow(block, i) }">
                <td v-for="(v, j) in row" :key="j" :class="j === 0 ? '' : ['num', qtyClass(String(block.cells?.[i]?.[j]?.main ?? v))]">
                  <template v-if="block.cells?.[i]?.[j]">
                    <div class="qty-main">{{ block.cells[i][j].main }}</div>
                    <div class="qty-sub" v-if="block.cells[i][j].sub">{{ block.cells[i][j].sub }}</div>
                  </template>
                  <template v-else>{{ v }}</template>
                </td>
              </tr>
              <tr v-if="!block.rows.length"><td :colspan="Math.max(1, block.headers.length)" class="empty">预览为空：先从上方列表加入出库单，或换一个商品组合模式。</td></tr>
            </tbody>
          </table>
          <div v-if="bi < blocks.length - 1" class="block-gap"></div>
        </div>
      </div>
      <div class="card-body" style="border-top:1px solid var(--line)">
        <div class="row" style="justify-content:flex-end;flex-wrap:wrap;gap:10px">
          <button class="btn" :disabled="!stagedDocs.length" @click="exportPickImage">导出拣货单图片</button>
          <button class="btn primary" :disabled="!stagedDocs.length" @click="doExport">导出拣货单 Excel</button>
        </div>
      </div>
    </div>

    <!-- 批量加入预览：选择排序方式 + 核对单据。Teleport 到 body 避免被卡片 overflow 裁掉。 -->
    <Teleport to="body">
      <!-- 点单号会打开详情浮层（z-index 46）；排序框临时降到 40 让详情可读，关掉详情自动恢复。
           不再点遮罩即关闭——误点一下就会丢掉刚调好的顺序。 -->
      <div v-if="sortDialog" class="sort-mask" :class="{ 'sort-mask-under': !!state.docDetail }">
        <div ref="sortBoxRef" class="sort-box">
          <div class="sort-head">
            <h3>选择加入预览的顺序</h3>
            <button class="btn small ghost" @click="cancelSortDialog">关闭</button>
          </div>
          <div class="sort-body">
            <div class="field" style="margin-bottom:12px">
              <label>排序方式</label>
              <select v-model="sortDialog.mode" style="width:100%;max-width:520px">
                <option v-for="m in SORT_MODES" :key="m.value" :value="m.value">{{ m.label }}</option>
              </select>
            </div>
            <div class="sort-drag-hint muted">按住行首的<b>点状拖动手柄</b>上下拖动可快速调整顺序（触屏需长按约 0.4 秒）；拖过其他行即实时重排，不必从底部一路往上挪。</div>
            <div class="sort-table-wrap">
              <table class="sort-table">
                <thead><tr><th style="width:70px">调整</th><th style="width:36px">序</th><th>单号</th><th>客户</th><th>创建时刻</th><th>状态</th><th>明细</th><th>备注</th></tr></thead>
                <tbody>
                  <tr v-for="(d, i) in sortDialogRows()" :key="d.id" :data-sort-key="String(d.id)"
                    :class="{ 'drag-row-active': sortDrag.active && sortDrag.key === String(d.id) }">
                    <td class="sort-move">
                      <button type="button" class="drag-handle" :disabled="sortDialogRows().length < 2"
                        :class="{ arming: sortDrag.arming && sortDrag.key === String(d.id) }"
                        title="按住拖动排序" aria-label="按住拖动排序"
                        @mousedown="onSortHandleDown($event, String(d.id))" @touchstart="onSortHandleDown($event, String(d.id))" @contextmenu.prevent>
                        <svg viewBox="0 0 12 16" width="11" height="15" aria-hidden="true" focusable="false"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/><circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/></svg>
                      </button>
                    </td>
                    <td class="num muted">{{ i + 1 }}</td>
                    <td><DocNoLink :no="d.doc_no" /></td>
                    <td>{{ d.partner_name || '未指定客户' }}</td>
                    <td class="muted" style="white-space:nowrap">{{ d.created_at_text }}</td>
                    <td><span :class="STATUS_CLASS[d.status]">{{ d.status_label }}</span></td>
                    <td><SummaryTip :lines="detailLines(d)" /></td>
                    <td class="muted" style="max-width:200px">{{ d.note || '—' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div class="sort-foot">
            <span class="muted">共 {{ sortDialog.rows.length }} 张</span>
            <div class="row" style="gap:8px">
              <button class="btn" @click="cancelSortDialog">取消</button>
              <button class="btn primary" @click="commitSortDialog">按此顺序加入预览</button>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.pick-panels { display: flex; flex-direction: column; gap: 16px; }
.pick-head { display: flex; align-items: center; gap: 2px; }
.pick-head h2 { margin-bottom: 0; }
.pick-check-row { gap: 4px 10px; font-size: 12.5px; }
.pick-check-row label { display: flex; gap: 6px; align-items: center; white-space: nowrap; }
.pick-check-row label.disabled { opacity: .5; cursor: not-allowed; }
.pick-check-row .info-tip { margin-left: -4px; }
.status-empty-blink { color: var(--red); font-weight: 600; animation: status-blink 1.1s ease-in-out infinite; }
@keyframes status-blink { 0%, 100% { opacity: 1; } 50% { opacity: .2; } }
.staged-list { max-height: 210px; overflow: auto; border: 1px solid var(--wms-border, #293f60); border-radius: 6px; background: var(--wms-surface-2, #16243a); }
.staged-item { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid rgba(31, 31, 31, .055); font-size: 12.5px; }
.staged-item:last-child { border-bottom: 0; }
.staged-item .btn { margin-left: auto; }
.pick-title { font-size: 17px; font-weight: 700; text-align: center; letter-spacing: 2px; margin: 4px 0 2px; }
.pick-print-time { font-size: 12px; color: var(--muted); text-align: center; margin-bottom: 10px; }
.block-label { font-size: 12px; font-weight: 600; color: var(--muted); margin: 2px 0 6px; }
/* 数量格：上行最小销售单元，下行作业单元小一号 */
.qty-main { line-height: 1.25; }
.qty-sub { line-height: 1.2; font-size: 11px; color: var(--muted); margin-top: 6px; }
.unit-row th { font-weight: 500; font-size: 12px; color: var(--muted); }
.block-gap { height: 26px; }
.already-staged { opacity: .55; }
.already-staged input[type=checkbox] { cursor: not-allowed; }
.staged-no { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 22px; border-radius: 4px; background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); color: var(--wms-accent, #7ab8ff); font-size: 11px; font-weight: 600; }

/* 批量加入排序对话框：Teleport 到 body，fixed 定位，浅色底 + 深色字（与工作区主题一致） */
.sort-mask { position: fixed; inset: 0; z-index: calc(var(--z-toast) + 5); background: var(--overlay); display: flex; align-items: center; justify-content: center; padding: 24px; }
.sort-mask-under { z-index: 40; } /* 低于详情浮层与遮罩即可，数值由自检脚本固定 */ /* 让详情浮层（z-index 45/46）盖上来 */
.sort-move { white-space: nowrap; }
.sort-drag-hint { font-size: 12px; line-height: 1.55; margin: -2px 0 8px; }
.sort-drag-hint b { color: var(--wms-accent, #7ab8ff); font-weight: 600; }
.sort-move .drag-handle {
  display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 32px; margin-right: 4px; padding: 0;
  border: 1px solid transparent; border-radius: 5px; background: transparent; color: var(--wms-text-3, #8fa5c1);
  cursor: grab; vertical-align: middle; touch-action: none; -ms-touch-action: none;
  -webkit-user-select: none; user-select: none; -webkit-touch-callout: none;
}
.sort-move .drag-handle svg { display: block; fill: currentColor; pointer-events: none; }
.sort-move .drag-handle:hover:not(:disabled) { color: var(--wms-text, #edf3fc); background: var(--wms-surface-2, #16243a); border-color: var(--wms-border, #293f60); }
.sort-move .drag-handle:active:not(:disabled), .sort-move .drag-handle.arming { cursor: grabbing; color: var(--wms-accent, #7ab8ff); background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); border-color: var(--wms-accent, #7ab8ff); }
.sort-move .drag-handle:disabled { opacity: .35; cursor: not-allowed; }
.sort-table tr.drag-row-active > td { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)) !important; box-shadow: inset 3px 0 0 var(--wms-accent, #7ab8ff); }
.sort-box { width: min(1080px, 96vw); max-height: 88dvh; display: flex; flex-direction: column; background: var(--wms-surface, #111c30); color: var(--wms-text, #edf3fc); border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 12px; box-shadow: var(--wms-shadow-overlay, 0 18px 50px -18px rgba(0, 0, 0, .72)); overflow: hidden; }
.sort-head { display: flex; align-items: center; justify-content: space-between; padding: 12px 18px; border-bottom: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.sort-head h3 { margin: 0; color: var(--wms-text, #edf3fc); font-size: 17px; font-weight: 600; line-height: 24px; }
.sort-body { padding: 12px 18px 14px; overflow: auto; flex: 1; }
.sort-body .field label { color: var(--wms-text-2, #b1c2d9); font-size: 12px; }
.sort-box select { min-height: 36px; padding: 6px 30px 6px 10px; border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-input-bg, #0c1729); color: var(--wms-text, #edf3fc); font-family: var(--font-sans); font-size: 13px; box-shadow: none; }
.sort-box .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 36px; padding: 7px 14px; border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); font-family: var(--font-sans); font-size: 13px; font-weight: 500; line-height: 1.35; box-shadow: none; filter: none; cursor: pointer; }
.sort-box .btn:hover:not(:disabled) { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.sort-box .btn.primary { background: var(--wms-accent, #7ab8ff); border-color: var(--wms-accent, #7ab8ff); color: var(--wms-on-accent, #071426); font-weight: 600; }
.sort-box .btn.primary:hover:not(:disabled) { background: var(--wms-accent-strong, #a9d4ff); border-color: var(--wms-accent-strong, #a9d4ff); color: var(--wms-on-accent, #071426); }
.sort-box .btn.ghost { background: transparent; border-color: var(--wms-border, #293f60); color: var(--wms-text-2, #b1c2d9); }
.sort-box .btn.small { min-height: 28px; padding: 3px 8px; font-size: 12px; border-radius: 5px; }
.sort-box .btn:disabled { opacity: .45; cursor: not-allowed; }
.sort-box .muted { color: var(--wms-text-3, #8fa5c1); }
.sort-table-wrap { max-height: 52vh; overflow: auto; border: 1px solid var(--wms-border, #293f60); border-radius: 6px; background: var(--wms-surface-2, #16243a); }
.sort-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.sort-table th { position: sticky; top: 0; z-index: 1; background: var(--wms-header-bg, #13223a); color: var(--wms-text-2, #b1c2d9); text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--wms-border, #293f60); font-size: 12px; font-weight: 600; white-space: nowrap; }
.sort-table td { padding: 7px 10px; color: var(--wms-text, #edf3fc); border-bottom: 1px solid var(--wms-border-soft, #213451); }
.sort-table tr:last-child td { border-bottom: 0; }
.sort-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 18px 12px; border-top: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
@media (max-width: 760px) { .sort-mask { padding: 8px; } .sort-box { width: 98vw; } }
</style>
