<script setup>
import { ref, computed, watch, inject, onActivated, onDeactivated } from 'vue'
import { state, actions } from '../stores/useApp'
import { downloadBlob } from '../api/index.js'
import { dualQtyText, fmtNum } from '../core/format.js'
import { MOBILE_CANVAS_LIMITS } from '../core/dailyReportImage.js'
import { renderStockBalanceImagePages } from '../core/stockBalanceImage.js'
import { ensureExportFonts } from '../core/exportTheme.js'
import { businessDateTime, businessDateKey, businessNowIso } from '../core/time.js'
import InfoTip from '../components/InfoTip.vue'

const { nav, focus } = inject('mobileNav', { nav: () => {}, focus: ref(null) })
const mode = ref('balance') // balance | ledger
// 余额搜索只认商品名称：输入即按名称命中过滤，联想项也只按名称匹配（编码 / 规格不参与）。
const keyword = ref('')
const balanceSkuId = ref('') // 从联想里点中某个商品时锁定它的 id
const balanceSkuOpen = ref(false)
const locId = ref('')       // 余额：库位筛选，'' = 全部
const comboId = ref('')     // 余额：商品组合模式，'' = 全部商品
// 库存项（v1.0.31 需求方 2026-12-08 口径）：可用库存 / 已分配数量 / 总库存。
// key 与 int 仍指向后端旧字段（oh_i / so_i / physical_i），只改给人看的 label。
const POOL_DEFS = [
  { key: 'oh', label: '可用库存', num: 'oh', int: 'oh_i' },
  { key: 'so', label: '已分配数量', num: 'so', int: 'so_i' },
  { key: 'physical', label: '总库存', num: 'physical', int: 'physical_i' }
]
const selectedPools = ref(['oh', 'so', 'physical'])
const activePools = computed(() => POOL_DEFS.filter(p => selectedPools.value.includes(p.key)))

// ---- 当前余额：首次进入默认条件即加载；筛选仍可一键重新查询 ----
const balanceData = ref(null) // null = 未查询过
const balanceGeneratedAt = ref('') // 与 balanceData 同一次查询响应的生成时刻
const balanceLoading = ref(false)
const balanceVersion = ref(-1) // 本次余额结果对应的 state.dataVersion
const balanceStale = computed(() => balanceData.value !== null && balanceVersion.value !== state.dataVersion)

// ---- 变动流水：净额口径 + 当期期间（隐式固定，不提供切换） ----
const ledgerData = ref([])
const ledgerLoading = ref(false)
const ledgerLoaded = ref(false)
const ledgerVersion = ref(-1) // 本次流水/等式对应的 state.dataVersion
const ledgerStale = computed(() => ledgerLoaded.value && ledgerVersion.value !== state.dataVersion)
const ledgerNote = ref('')
const equation = ref(null)
// 商品 / 库位 / 库存池直接摆在流水页上；库存池默认可用库存。
const ledgerSkuId = ref('')
const ledgerSkuQuery = ref('')
const ledgerSkuOpen = ref(false)
const ledgerLocId = ref('')
const ledgerPool = ref('OH')

const REASONS = {
  doc_create: '录入', doc_confirm: '确认', suspend_reverse: '悬置冲回',
  transfer_reapply: '转期重施', void_reverse: '作废冲回',
  draft_edit_reverse: '编辑冲回', draft_edit_apply: '编辑重施', balance_repair: '余额修正'
}
// key 是后端 stock_ledger.pool 的真实取值，不能改；只翻译显示名。
const POOLS = { PO: '待入库数量', OH: '可用库存', SO: '已分配数量' }
const LEDGER_POOLS = [
  { value: '', label: '全部池' },
  { value: 'PO', label: '待入库数量' },
  { value: 'OH', label: '可用库存' },
  { value: 'SO', label: '已分配数量' }
]

// 组合模式：只继承选择能力，编辑入口留在桌面版「基础资料 → 商品组合模式」。
const chosenCombo = computed(() => state.combos.find(c => Number(c.id) === Number(comboId.value)) || null)
const comboSkus = computed(() => chosenCombo.value ? new Set(chosenCombo.value.sku_ids.map(Number)) : null)
const locOptions = computed(() => state.locations || [])
const skuById = computed(() => new Map((state.skus || []).map(s => [Number(s.id), s])))

// 总库存 = 可用库存 + 已分配数量（与桌面 query/balance 的 physical_i 同一口径，不是另算的数）。
function poolInt (b, p) {
  if (p.key === 'physical') return Number(b.oh_i || 0) + Number(b.so_i || 0)
  return Number(b[p.int] || 0)
}
// 数量显示统一走 dualQtyText：最小销售单元 + 作业单元换算，与桌面版逐字一致。
function poolText (b, p) {
  const base = p.key === 'physical' ? fmtNum(poolInt(b, p) / 10000) : b[p.num]
  return dualQtyText(base, poolInt(b, p), skuById.value.get(Number(b.sku_id)))
}
// 卡片上把换算括号折到第二行（用高度换宽度）；导出图片仍用 poolText 单行，列宽自适应。
function poolTextWrapped (b, p) {
  return poolText(b, p).replace('（', '\n').replace('）', '')
}

const balanceRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  const rows = balanceData.value || []
  return rows.filter(b => {
    if (locId.value && Number(b.loc_id) !== Number(locId.value)) return false
    if (comboSkus.value && !comboSkus.value.has(Number(b.sku_id))) return false
    // 数据可见性隐式只看可用库存：可用库存为 0 的行不出现，界面不给开关也不解释。
    if (Number(b.oh_i || 0) === 0) return false
    if (balanceSkuId.value) return Number(b.sku_id) === Number(balanceSkuId.value)
    if (!kw) return true
    return String(b.sku_name || '').toLowerCase().includes(kw)
  })
})
// 长列表分页：只渲染前 N 条，保留筛选状态与已有滚动位置，点「加载更多」追加。
const LIST_BATCH = 50
const balanceLimit = ref(LIST_BATCH)
const shownBalanceRows = computed(() => balanceRows.value.slice(0, balanceLimit.value))
const hasMoreBalance = computed(() => balanceRows.value.length > balanceLimit.value)
watch([keyword, balanceSkuId, locId, comboId], () => { balanceLimit.value = LIST_BATCH })
watch(balanceData, () => { balanceLimit.value = LIST_BATCH })

// 商品名称联想：只按名称命中，编码与规格不参与匹配。
function skuNameHits (text) {
  const kw = String(text || '').trim().toLowerCase()
  const skus = (state.skus || []).filter(s => !s.deleted_at)
  const hit = kw ? skus.filter(s => String(s.name || '').toLowerCase().includes(kw)) : skus
  return hit.slice(0, 20)
}
const balanceSkuHits = computed(() => skuNameHits(keyword.value))
const ledgerSkuHits = computed(() => skuNameHits(ledgerSkuQuery.value))

const ledgerFilterSummary = computed(() => {
  return [
    skuById.value.get(Number(ledgerSkuId.value))?.name || '全部商品',
    locOptions.value.find(l => Number(l.id) === Number(ledgerLocId.value))?.name || '全部库位',
    POOLS[ledgerPool.value] || '全部池'
  ].join(' · ')
})

const ledgerRows = computed(() => ledgerData.value)
const ledgerLimit = ref(LIST_BATCH)
const shownLedgerRows = computed(() => ledgerRows.value.slice(0, ledgerLimit.value))
const hasMoreLedger = computed(() => ledgerRows.value.length > ledgerLimit.value)
const ledgerViewSummary = ref('')

// 至少保留一个池，否则导出/界面都没有数量可看。
function togglePool (key) {
  const set = new Set(selectedPools.value)
  if (set.has(key)) {
    if (set.size === 1) return actions.notify('error', '至少要保留一个库存池')
    set.delete(key)
  } else set.add(key)
  selectedPools.value = POOL_DEFS.filter(p => set.has(p.key)).map(p => p.key)
}

let balanceSeq = 0
async function runBalanceQuery () {
  const seq = ++balanceSeq
  const dataVersion = state.dataVersion
  balanceLoading.value = true
  let err = null
  let loaded = false
  try {
    const out = await actions.queryBalance({}, { onError: e => { err = e } })
    if (seq !== balanceSeq) return
    if (out) {
      balanceData.value = out.rows || []
      balanceGeneratedAt.value = out.generated_at || businessNowIso()
      balanceVersion.value = dataVersion
      loaded = true
    }
    else actions.notify('error', err?.message || '余额查询失败')
  } finally {
    if (seq === balanceSeq) {
      balanceLoading.value = false
      // 请求期间数据又变了：本次结果已过期，立即按最新版本补查一次。
      if (loaded && stockActive && dataVersion !== state.dataVersion) refreshStaleInventory()
    }
  }
}

// 当期边界：期间起止直接取自服务器，作为流水窗口；期内闭合，四段等式才成立。
function periodBounds () {
  const p = state.period
  return { from: p?.start_at || '', to: p?.end_at || '' }
}

function buildEquation (r) {
  const sku = skuById.value.get(Number(r.sku_id))
  // 等式的四个格子放「数 + 单位」：手机每格约 80px，双单位括号会把数字挤成三行
  const q = i => `${fmtNum(i / 10000)}${String(sku?.unit || '').trim()}`
  const oi = Number(r.opening_i || 0), pi = Number(r.plus_i || 0)
  const mi = Number(r.minus_i || 0), ci = Number(r.closing_i || 0)
  const diff = ci - (oi + pi - mi)
  return {
    opening: q(oi), plus: q(pi), minus: q(mi), closing: q(ci),
    balanced: r.balanced === true && diff === 0,
    diffText: q(Math.abs(diff)),
    neg: { opening: oi < 0, plus: pi < 0, minus: mi < 0, closing: ci < 0 }
  }
}

let ledgerSeq = 0
async function runLedgerQuery () {
  const seq = ++ledgerSeq
  const dataVersion = state.dataVersion
  ledgerLoading.value = true
  let loaded = false
  const b = periodBounds()
  const skuId = ledgerSkuId.value
  const loc = ledgerLocId.value
  const pool = ledgerPool.value
  // 请求上下文快照：标题、明细、等式必须来自同一次筛选条件，避免快速切换时新旧错配。
  const ctx = {
    skuId, loc, pool, b,
    summary: [
      skuById.value.get(Number(skuId))?.name || '全部商品',
      locOptions.value.find(l => Number(l.id) === Number(loc))?.name || '全部库位',
      POOLS[pool] || '全部池'
    ].join(' · '),
    hasEquation: !!(skuId && loc && pool)
  }
  try {
    const params = { from: b.from, to: b.to, exclude_noise: 1 }
    if (skuId) params.sku_id = skuId
    if (loc) params.loc_id = loc
    if (pool) params.pool = pool
    let err = null
    const out = await actions.queryLedger(params, { onError: e => { err = e } })
    if (seq !== ledgerSeq) return
    if (!out) {
      actions.notify('error', err?.message || '流水查询失败')
      return
    }
    ledgerData.value = out.rows || []
    ledgerNote.value = out.note || ''
    ledgerLoaded.value = true
    loaded = true
    ledgerLimit.value = LIST_BATCH
    ledgerViewSummary.value = ctx.summary
    if (ctx.hasEquation) {
      let sumErr = null
      const s = await actions.queryLedgerSummary(
        { ...ctx.b, sku_id: ctx.skuId, loc_id: ctx.loc, pool: ctx.pool, exclude_noise: 1 },
        { onError: e => { sumErr = e } }
      )
      if (seq !== ledgerSeq) return
      if (s) equation.value = buildEquation(s)
      else {
        equation.value = null
        actions.notify('error', '恒等式计算失败：' + (sumErr?.message || '后端未返回聚合结果'))
      }
    } else {
      equation.value = null
    }
    ledgerVersion.value = dataVersion
  } finally {
    if (seq === ledgerSeq) {
      ledgerLoading.value = false
      if (loaded && stockActive && dataVersion !== state.dataVersion) refreshStaleInventory()
    }
  }
}

// KeepAlive 下页面切走不会卸载，查询结果也不会随 store.refresh 自动更新。
// 用 dataVersion 给结果打版本：未查过的不主动请求；查过的在写后失效，激活时或数据变化时按原筛选重查。
// 正在后台时不发请求，等下次 onActivated 再补；查询失败则保留旧结果并标 stale，禁止把旧余额当成新数据导出。
let stockActive = false
function refreshStaleInventory () {
  if (!stockActive) return
  const version = state.dataVersion
  if (balanceData.value !== null && balanceVersion.value !== version && !balanceLoading.value) void runBalanceQuery()
  if (ledgerLoaded.value && ledgerVersion.value !== version && !ledgerLoading.value) void runLedgerQuery()
  else if (mode.value === 'ledger' && !ledgerLoaded.value && !ledgerLoading.value) void runLedgerQuery()
}
watch(() => state.dataVersion, () => refreshStaleInventory())
onActivated(() => {
  stockActive = true
  if (balanceData.value === null && !balanceLoading.value) void runBalanceQuery()
  refreshStaleInventory()
})
onDeactivated(() => { stockActive = false })

// 联想面板：失焦后稍等再收起，保证「点选」先于「关闭」拿到点击。
let balanceBlurTimer = null
let ledgerBlurTimer = null
function openBalanceSku () {
  clearTimeout(balanceBlurTimer)
  balanceSkuOpen.value = true
}
function closeBalanceSoon () {
  clearTimeout(balanceBlurTimer)
  balanceBlurTimer = setTimeout(() => { balanceSkuOpen.value = false }, 160)
}
function openLedgerSku () {
  clearTimeout(ledgerBlurTimer)
  ledgerSkuOpen.value = true
}
function closeLedgerSoon () {
  clearTimeout(ledgerBlurTimer)
  ledgerBlurTimer = setTimeout(() => { ledgerSkuOpen.value = false }, 160)
}

// 余额：联想项点选后锁定该商品；继续打字则退回纯名称过滤。
function pickBalanceSku (s) {
  keyword.value = s.name
  balanceSkuId.value = s.id
  balanceSkuOpen.value = false
}
function onBalanceInput () {
  balanceSkuId.value = ''
  balanceSkuOpen.value = true
}

// 流水：点选商品立即查询；清空输入等同「全部商品」。
async function pickLedgerSku (s) {
  ledgerSkuQuery.value = s.name
  ledgerSkuId.value = s.id
  ledgerSkuOpen.value = false
  await runLedgerQuery()
}
async function onLedgerSkuInput () {
  ledgerSkuOpen.value = true
  if (ledgerSkuId.value) {
    ledgerSkuId.value = ''
    await runLedgerQuery()
  }
}
async function setLedgerPool (v) {
  if (ledgerPool.value === v) return
  ledgerPool.value = v
  await runLedgerQuery()
}

watch(mode, m => {
  if (m === 'ledger' && !ledgerLoading.value && (!ledgerLoaded.value || ledgerVersion.value !== state.dataVersion)) runLedgerQuery()
})

// 总览页带商品/库位/单号跳过来：直接把筛选条件填好，省得手机上再打一遍。
watch(focus, f => {
  if (!f) return
  if (f.locId) locId.value = Number(f.locId)
  balanceSkuId.value = f.skuId ? Number(f.skuId) : ''
  if (f.keyword) keyword.value = f.keyword
  else if (f.skuId) keyword.value = state.skus.find(s => s.id === f.skuId)?.name || ''
  mode.value = 'balance'
}, { immediate: true })

// 从余额卡片下钻：带商品 + 库位进流水，库存池沿用上次选择（默认可用库存），并求四段等式。
async function drillLedger (row) {
  if (balanceStale.value) return actions.notify('info', '库存数据正在更新，请稍候再查看流水')
  ledgerSkuId.value = row.sku_id
  ledgerSkuQuery.value = skuById.value.get(Number(row.sku_id))?.name || row.sku_name || ''
  ledgerLocId.value = row.loc_id
  keyword.value = ''
  mode.value = 'ledger'
  await runLedgerQuery()
}
function clearFilters () {
  keyword.value = ''
  balanceSkuId.value = ''
  balanceSkuOpen.value = false
  locId.value = ''
  comboId.value = ''
}

// ---- 导出图片：与界面完全同源；绘制与桌面共用 stockBalanceImage 统一 Mistral 主题 ----
async function exportImage () {
  if (!balanceRows.value.length) return actions.notify('error', '当前没有可导出的库存记录')
  if (balanceStale.value || balanceLoading.value) return actions.notify('error', '库存数据已更新，请重新查询最新余额后再导出')
  try {
    await ensureExportFonts(document.body.innerText)
    const rows = balanceRows.value
    const pools = activePools.value
    const cols = [
      { label: '商品', key: 'sku_name' },
      { label: '规格', key: 'spec' },
      { label: '库位', key: 'loc_name' },
      ...pools.map(p => ({ label: p.label, key: p.key, num: true, pool: p }))
    ]
    const cellText = (c, r) => c.pool ? poolText(r, c.pool) : (r[c.key] ?? '')
    const locLabel = locId.value ? (locOptions.value.find(l => Number(l.id) === Number(locId.value))?.name || '') : '全部库位'
    const comboLabel = chosenCombo.value?.name || '全部商品'
    const poolLabel = pools.map(p => p.label).join(' / ')
    // 图片与文件名描述的是这份余额快照，不是登录/刷新时的全局 server_time，更不是导出当下。
    const generatedAt = balanceGeneratedAt.value || businessNowIso()
    const stamp = businessDateKey(generatedAt) || businessDateKey(businessNowIso())
    const timeText = businessDateTime(generatedAt) || businessDateTime(businessNowIso())
    const perImage = 100
    const res = renderStockBalanceImagePages({
      title: '库存余额', ghost: 'Stock Balance', kicker: 'INVENTORY BALANCE',
      metaParts: [`${locLabel} · ${comboLabel}`, `库存池：${poolLabel}`, `${timeText} · 共 ${rows.length} 条`],
      columns: cols.map(c => ({ label: c.label, num: !!c.num })),
      rows: rows.map(r => cols.map(c => ({
        text: cellText(c, r),
        negative: !!(c.pool && poolInt(r, c.pool) < 0)
      }))),
      footerLabel: '库存余额 · 手机导出版', compact: true,
      limits: { ...MOBILE_CANVAS_LIMITS, min: MOBILE_CANVAS_LIMITS.min, step: 0.25 },
      wantScale: 2, maxScale: 4, targetBytes: 400 * 1024, perImage
    })
    for (let ci = 0; ci < res.pages.length; ci++) {
      const blob = new Blob([res.pages[ci].bytes], { type: 'image/png' })
      if (!res.pages[ci].bytes.length || blob.size <= 0) throw new Error(`第 ${ci + 1} 张图片为空，已取消导出`)
      const suffix = res.pages.length > 1 ? `-${ci + 1}` : ''
      try {
        await downloadBlob(blob, `库存余额-${stamp}${suffix}.png`)
      } catch (e) {
        throw new Error(`第 ${ci + 1} 张保存失败：${e?.message || '未知错误'}${ci ? `（前 ${ci} 张已保存）` : ''}`)
      }
    }
    actions.notify('ok', `已导出 ${res.pages.length} 张图片（${res.scale}x 高清），共 ${rows.length} 条`)
  } catch (e) {
    actions.notify('error', `导出图片失败：${e?.message || e}`)
  }
}
</script>

<template>
  <div>
    <div class="m-subtabs">
      <button :class="{ active: mode === 'balance' }" @click="mode = 'balance'">当前余额</button>
      <button :class="{ active: mode === 'ledger' }" @click="mode = 'ledger'">变动流水</button>
    </div>

    <template v-if="mode === 'balance'">
      <!-- 库存池：pill 标签，选中实心、未选描边，一眼看出当前显示哪几个池 -->
      <div class="m-pills">
        <button v-for="p in POOL_DEFS" :key="p.key" class="m-pill"
                :class="{ active: selectedPools.includes(p.key) }" @click="togglePool(p.key)">{{ p.label }}</button>
        <InfoTip :width="320" style="align-self:center;margin-left:0">点库存卡片可查该商品在该库位的流水；括号内为作业单元换算，与电脑端同口径。</InfoTip>
      </div>

      <!-- 库位 + 商品组合模式：原生 select，手机上弹系统滚轮，比自绘下拉好点 -->
      <div class="m-filter-row">
        <select v-model="locId" class="m-select" aria-label="库位筛选">
          <option value="">全部库位</option>
          <option v-for="l in locOptions" :key="l.id" :value="l.id">{{ l.name }}</option>
        </select>
        <select v-model="comboId" class="m-select" aria-label="商品组合模式">
          <option value="">全部商品</option>
          <option v-for="c in state.combos" :key="c.id" :value="c.id">{{ c.name }}（{{ c.sku_ids.length }}）</option>
        </select>
      </div>
      <div class="m-search-row m-suggest-wrap">
        <input v-model="keyword" class="m-search" type="search" placeholder="搜商品名称"
               @focus="openBalanceSku" @input="onBalanceInput" @blur="closeBalanceSoon" />
        <div v-if="balanceSkuOpen && balanceSkuHits.length" class="m-suggest">
          <button v-for="s in balanceSkuHits" :key="s.id" class="m-suggest-item" @click="pickBalanceSku(s)">{{ s.name }}</button>
        </div>
      </div>

      <!-- 默认空态：用户点查询后才加载余额 -->
      <div v-if="!balanceData" class="m-card">
        <div class="m-empty" style="padding:16px 8px 8px">当前余额尚未加载</div>
        <button class="m-btn primary wide" :disabled="balanceLoading" @click="runBalanceQuery">{{ balanceLoading ? '查询中…' : '查询当前余额' }}</button>
      </div>

      <template v-else>
        <div class="m-row" style="margin-bottom:10px">
          <button class="m-btn small" :disabled="!balanceRows.length || balanceStale || balanceLoading" @click="exportImage">导出图片</button>
          <button class="m-btn ghost small" :disabled="balanceLoading" @click="runBalanceQuery">{{ balanceLoading ? '查询中…' : '重新查询' }}</button>
          <span class="m-hint" style="margin:0">共 {{ balanceRows.length }} 条</span>
          <span class="m-spacer"></span>
          <button v-if="keyword || locId || comboId" class="m-btn ghost small" @click="clearFilters">清除筛选</button>
        </div>
        <p v-if="balanceStale" class="m-hint" style="color:var(--red);margin:0 0 10px">
          {{ balanceLoading ? '库存数据已更新，正在重新查询最新余额…' : '当前余额是更新前的旧结果，请点击“重新查询”后再使用或导出。' }}
        </p>
        <div v-for="(b, i) in shownBalanceRows" :key="`${b.sku_id}-${b.loc_id}-${i}`" class="m-card tap" @click="drillLedger(b)">
          <h3>{{ b.sku_name }}</h3>
          <div class="sub">{{ b.loc_name }} · {{ b.sku_code }}<span v-if="b.spec"> · {{ b.spec }}</span></div>
          <div class="m-pools" :style="{ gridTemplateColumns: `repeat(${activePools.length}, minmax(0, 1fr))` }">
            <div v-for="p in activePools" :key="p.key" class="m-pool"
                 :class="[p.key, { neg: poolInt(b, p) < 0 }]">
              <span>{{ p.label }}</span><b class="dual-qty">{{ poolTextWrapped(b, p) }}</b>
            </div>
          </div>
        </div>
        <div v-if="hasMoreBalance" class="m-row" style="justify-content:center;margin:10px 0">
          <button class="m-btn ghost small" @click="balanceLimit += LIST_BATCH">加载更多（还有 {{ balanceRows.length - shownBalanceRows.length }} 条）</button>
        </div>
        <div v-if="!balanceRows.length" class="m-card"><div class="m-empty">没有匹配的商品或库位。</div></div>
      </template>
    </template>

    <template v-else>
      <!-- 商品 / 库位 / 库存池直接摆在流水页上，不再收进设置面板 -->
      <div class="m-pills">
        <button v-for="p in LEDGER_POOLS" :key="p.value" class="m-pill"
                :class="{ active: ledgerPool === p.value }" @click="setLedgerPool(p.value)">{{ p.label }}</button>
      </div>
      <div class="m-filter-row">
        <div class="m-suggest-wrap">
          <input v-model="ledgerSkuQuery" class="m-search" type="search" placeholder="搜商品名称"
                 @focus="openLedgerSku" @input="onLedgerSkuInput" @blur="closeLedgerSoon" />
          <div v-if="ledgerSkuOpen && ledgerSkuHits.length" class="m-suggest">
            <button v-for="s in ledgerSkuHits" :key="s.id" class="m-suggest-item" @click="pickLedgerSku(s)">{{ s.name }}</button>
          </div>
        </div>
        <select v-model="ledgerLocId" class="m-select" aria-label="库位筛选" @change="runLedgerQuery">
          <option value="">全部库位</option>
          <option v-for="l in locOptions" :key="l.id" :value="l.id">{{ l.name }}</option>
        </select>
      </div>
      <div class="m-row" style="margin-bottom:10px">
        <span class="m-tag gray">{{ ledgerViewSummary || ledgerFilterSummary }}</span>
        <span class="m-spacer"></span>
        <span class="m-hint" style="margin:0">{{ ledgerRows.length }} 条</span>
        <button v-if="ledgerStale && !ledgerLoading" class="m-btn ghost small" @click="runLedgerQuery">重新查询</button>
      </div>
      <p v-if="ledgerStale" class="m-hint" style="color:var(--red);margin:0 0 10px">
        {{ ledgerLoading ? '库存数据已更新，正在重新查询最新流水与等式…' : '当前流水与等式是更新前的旧结果，请重新查询后再对账。' }}
      </p>

      <div v-if="equation" class="m-card m-eq-card">
        <table class="m-eq-table">
          <thead>
            <tr><th>期初</th><th>增加</th><th>减少</th><th>期末</th></tr>
          </thead>
          <tbody>
            <tr>
              <td :class="{ neg: equation.neg.opening }">{{ equation.opening }}</td>
              <td :class="{ neg: equation.neg.plus }">{{ equation.plus }}</td>
              <td :class="{ neg: equation.neg.minus }">{{ equation.minus }}</td>
              <td :class="{ neg: equation.neg.closing }">{{ equation.closing }}</td>
            </tr>
          </tbody>
        </table>
        <div class="m-eq-verdict">
          <span class="m-tag" :class="equation.balanced ? 'green' : 'red'">{{ equation.balanced ? '等式成立' : `等式不成立（差 ${equation.diffText}）` }}</span>
        </div>
      </div>
      <p v-else-if="ledgerLoaded && !ledgerLoading" class="m-hint" style="margin:0 0 10px">选择商品 + 库位 + 库存池后显示期初 + 增加 − 减少 = 期末。</p>

      <div v-if="ledgerLoading" class="m-card"><div class="m-empty">正在查询流水…</div></div>
      <template v-else>
        <div v-for="r in shownLedgerRows" :key="r.id" class="m-card">
          <div class="m-row">
            <span class="m-tag gray">{{ r.at_text }}</span>
            <span class="m-spacer"></span>
            <b :style="{ color: r.delta_i < 0 ? 'var(--red)' : 'var(--accent)' }">{{ r.delta }}</b>
          </div>
          <h3 style="margin-top:8px">{{ r.sku_name }}</h3>
          <div class="sub">{{ r.loc_name }} · {{ POOLS[r.pool] || r.pool }} · {{ REASONS[r.reason] || r.reason }}</div>
          <div class="m-row" style="margin-top:8px">
            <span v-if="r.doc_no" class="m-tag gray" @click="nav('docs', { docNo: r.doc_no })">{{ r.doc_no }} →</span>
            <span class="m-hint" style="margin:0">{{ r.partner_name || '—' }}</span>
          </div>
        </div>
        <div v-if="hasMoreLedger" class="m-row" style="justify-content:center;margin:10px 0">
          <button class="m-btn ghost small" @click="ledgerLimit += LIST_BATCH">加载更多（还有 {{ ledgerRows.length - shownLedgerRows.length }} 条）</button>
        </div>
        <div v-if="!ledgerRows.length" class="m-card"><div class="m-empty">没有匹配的流水。</div></div>
        <p v-if="ledgerNote" class="m-hint">{{ ledgerNote }}</p>
      </template>
    </template>

  </div>
</template>
