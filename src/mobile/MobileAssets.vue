<script setup>
// 移动端资产管理：卡片=资产记录（数量+保管人+四维）；入库单建卡、出库单按数量转出、收回改保管人。
// 界面结构与「单据」页同款（分段筛选条 / 搜索行 / 卡片列表 / 详情弹卡），不再自带 ma2 那套独立样式；
// 盘点只在电脑端操作，手机端不再提供盘点入口。
import { reactive, ref, computed, watch, onMounted, onActivated, onUnmounted } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import { api } from '../api/index.js'
import { businessDateTime, currentBusinessDateKey } from '../core/time.js'
import { compressAssetPhoto, formatKb } from '../core/assetPhoto.js'
import {
  LEDGER_CATEGORY_OPTIONS, ledgerCategory, ledgerActionLabel,
  ledgerQtyText, ledgerCustodianFlow, ledgerDocNo
} from '../core/assetLedger.js'
import {
  ASSET_WAREHOUSE, ASSET_OUT_REASONS, ASSET_DOC_TYPE_UI, ASSET_PERF_UI,
  ASSET_PERF_KEYS, ASSET_PERF_VALUES, assetPerfLabel
} from '../core/assetDicts.js'

const WAREHOUSE = ASSET_WAREHOUSE
const OUT_REASONS = ASSET_OUT_REASONS
const DOC_LABEL = Object.fromEntries(Object.entries(ASSET_DOC_TYPE_UI).map(([k, v]) => [k, v.label]))
const PERF = ASSET_PERF_UI
const PERF_KEYS = ASSET_PERF_KEYS
const perfMobileLabel = k => PERF[k].mobileLabel || PERF[k].label
const perfMobileText = (k, a) => (k === 'inspection' && a?.inspection_review_status === 'pending') ? '性能待复核' : assetPerfLabel(k, a?.[k])
const isUninspected = v => v === 'unchecked' || v === 'unable'
const fmtMoney = i => (Number(i || 0) / 10000).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtTime = iso => businessDateTime(iso, { seconds: false }) || '—'
const today = computed(() => currentBusinessDateKey(state.server_time || undefined))

const tab = ref('cards')
const saving = ref(false)
// stocktakes / stocktakeLines 仍随 assetState 一起取回：流水页要用它们把盘盈/盘亏行还原成盘点单号。
const data = reactive({ assets: [], docs: [], lines: [], customers: [], suppliers: [], cats: [], items: [], stocktakes: [], stocktakeLines: [], photos: [], ledger: [], changes: [] })
const loading = ref(false), loadError = ref('')
let seq = 0
async function load () {
  const my = ++seq; loading.value = true; loadError.value = ''
  try { const next = await api.assetState(); if (my !== seq) return; Object.assign(data, next) }
  catch (e) { if (my === seq) loadError.value = e.message || '加载失败' }
  finally { if (my === seq) loading.value = false }
}
watch(() => state.dataVersion, () => { if (state.user) load() })
let activatedOnce = false
onActivated(() => { if (!activatedOnce) { activatedOnce = true; return } if (state.user) load() })
onMounted(load)

const assetMap = computed(() => new Map(data.assets.map(a => [Number(a.id), a])))
const catMap = computed(() => new Map(data.cats.map(c => [Number(c.id), c])))
const assetOf = id => assetMap.value.get(Number(id))
const catOf = id => catMap.value.get(Number(id))
const lineMap = computed(() => new Map(data.lines.map(l => [Number(l.id), l])))
const activeItemsOfCat = id => data.items.filter(i => Number(i.category_id) === Number(id) && Number(i.active) === 1)
const activeAssets = computed(() => data.assets.filter(a => Number(a.qty) > 0))
const activeCustomers = computed(() => data.customers.filter(c => c.active === 1))

// ---------------- 卡片 ----------------
const kw = ref(''), custFilter = ref('')
const filtered = computed(() => {
  const q = kw.value.trim().toLowerCase()
  return activeAssets.value.filter(a => (!custFilter.value || a.custodian === custFilter.value) && (!q || [a.asset_no, a.name, a.model, a.sn, a.custodian].join(' ').toLowerCase().includes(q)))
})
const custOptions = computed(() => [...new Set([WAREHOUSE, ...data.assets.map(a => a.custodian).filter(Boolean)])])
const stats = computed(() => ({
  qty: activeAssets.value.reduce((s, a) => s + Number(a.qty), 0),
  wh: activeAssets.value.filter(a => a.custodian === WAREHOUSE).reduce((s, a) => s + Number(a.qty), 0),
  cards: activeAssets.value.length
}))
const detailId = ref(null)
const detail = computed(() => detailId.value ? assetOf(detailId.value) : null)
function closeDetail () { detailId.value = null; editing.value = false }
const editing = ref(false)
const editForm = reactive({})
function openDetail (a) { detailId.value = Number(a.id); editing.value = false; syncPhotos() }

// 卡片照片：沿用与桌面相同的压缩（≤100KB，WebP 优先回退 JPEG）与鉴权 blob 读取
const photoCache = reactive({})
const photoBusy = ref('')
const cameraInput = ref(null)
const albumInput = ref(null)
const detailPhotos = computed(() => detail.value ? data.photos.filter(p => Number(p.asset_id) === Number(detail.value.id)) : [])
function revokePhotos () { for (const k of Object.keys(photoCache)) { if (photoCache[k]?.url) URL.revokeObjectURL(photoCache[k].url); delete photoCache[k] } }
async function syncPhotos () {
  const ids = new Set(detailPhotos.value.map(p => Number(p.id)))
  for (const k of Object.keys(photoCache)) if (!ids.has(Number(k))) { if (photoCache[k]?.url) URL.revokeObjectURL(photoCache[k].url); delete photoCache[k] }
  await Promise.all([...ids].map(async id => {
    if (photoCache[id]) return
    photoCache[id] = { url: '', error: '' }
    try { const blob = await api.assetPhotoBlob(id); if (photoCache[id]) photoCache[id].url = URL.createObjectURL(blob) } catch (e) { if (photoCache[id]) photoCache[id].error = e.message || '加载失败' }
  }))
}
watch(() => detailPhotos.value.map(p => p.id).join(','), () => { if (detail.value) syncPhotos() })
onUnmounted(revokePhotos)
function pickAssetPhoto (camera) { if (!isAdmin.value || photoBusy.value) return; const el = camera ? cameraInput.value : albumInput.value; if (el) el.click() }
function assetPhotoToDataUrl (blob) { return new Promise((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result || '')); fr.onerror = () => reject(new Error('照片读取失败')); fr.readAsDataURL(blob) }) }
async function onAssetPhotoPicked (e) {
  const input = e?.target; const file = input?.files?.[0]; if (input) input.value = ''
  if (!file || !detail.value || photoBusy.value) return
  const assetId = detail.value.id
  photoBusy.value = '正在压缩照片…'
  try {
    const out = await compressAssetPhoto(file)
    photoBusy.value = `正在上传（${formatKb(out.blob.size)}）…`
    const dataUrl = await assetPhotoToDataUrl(out.blob)
    await api.uploadAssetPhoto({ assetId, data: dataUrl, name: out.name, width: out.width, height: out.height })
    await load(); await syncPhotos(); actions.notify('ok', `照片已上传（${formatKb(out.blob.size)}）`)
  } catch (e) { actions.notify('error', e.message || '照片上传失败') } finally { photoBusy.value = '' }
}
function startEdit () {
  const a = detail.value; if (!a) return
  Object.assign(editForm, { model: a.model || '', sn: a.sn || '', brand: a.brand || '', spec: a.spec || '', price: (Number(a.price_i) / 10000).toFixed(2), remark: a.remark || '', appearance: a.appearance, func_state: isUninspected(a.inspection) ? 'unknown' : a.func_state, inspection: a.inspection, accessories: a.accessories, reason: '' })
  editing.value = true
}
function perfChange (k) {
  if (k === 'inspection') { if (isUninspected(editForm.inspection)) editForm.func_state = 'unknown'; else if (editForm.func_state === 'runnable' && editForm.inspection !== 'ok') editForm.func_state = 'unknown' }
  if (k === 'func_state' && editForm.func_state === 'runnable' && editForm.inspection !== 'ok') editForm.func_state = 'unknown'
}
async function saveEdit () {
  const a = detail.value; if (!a || saving.value) return
  saving.value = true
  try {
    const r = await api.updateAsset(a.id, { model: editForm.model, sn: editForm.sn, brand: editForm.brand, spec: editForm.spec, price: editForm.price, remark: editForm.remark, appearance: editForm.appearance, func_state: editForm.func_state, inspection: editForm.inspection, accessories: editForm.accessories }, editForm.reason)
    editing.value = false; await load(); actions.notify('ok', r.changed ? `已保存 ${r.changed} 项改动` : '没有改动')
  } catch (e) { actions.notify('error', e.message) } finally { saving.value = false }
}

// ---------------- 弹卡（与单据页同款 m-sheet）----------------
const sheet = ref('') // inbound | outbound | return
const sheetTitle = computed(() => sheet.value === 'inbound' ? '新建资产入库单（新资产建档）' : sheet.value === 'outbound' ? '新建资产出库单' : '收回资产')
function closeSheet () { sheet.value = '' }

// 入库（单行建卡；多行请在电脑端操作）
const inForm = reactive({})
function openInbound () {
  const cat = data.cats.find(c => Number(c.active) === 1)
  const firstItem = cat ? activeItemsOfCat(cat.id)[0] : null
  Object.assign(inForm, { partnerId: '', note: '', catId: cat?.id || '', itemId: firstItem?.id || '', qty: '1', acquiredAt: today.value, brand: '', model: '', spec: firstItem?.spec || '', sn: '', priceYuan: '', appearance: 'intact', func_state: 'unknown', inspection: 'unchecked', accessories: 'complete', remark: '' })
  sheet.value = 'inbound'
}
function inCatChange () { const first = activeItemsOfCat(inForm.catId)[0]; inForm.itemId = first?.id || ''; inForm.spec = first?.spec || '' }
function inItemChange () { const it = activeItemsOfCat(inForm.catId).find(x => Number(x.id) === Number(inForm.itemId)); inForm.spec = it?.spec || '' }
function inPerfChange (k) {
  if (k === 'inspection') { if (isUninspected(inForm.inspection)) inForm.func_state = 'unknown'; else if (inForm.func_state === 'runnable' && inForm.inspection !== 'ok') inForm.func_state = 'unknown' }
  if (k === 'func_state' && inForm.func_state === 'runnable' && inForm.inspection !== 'ok') inForm.func_state = 'unknown'
}
async function submitInbound () {
  if (saving.value) return
  if (!inForm.itemId) return actions.notify('error', '请选择资产名称')
  if (!/^\d+$/.test(String(inForm.qty).trim()) || Number(inForm.qty) < 1) return actions.notify('error', '数量须为大于 0 的整数')
  saving.value = true
  try {
    const r = await api.createAssetDoc({ docType: 'ZCRK', partnerId: inForm.partnerId ? Number(inForm.partnerId) : undefined, note: inForm.note, lines: [{ itemId: Number(inForm.itemId), qty: Number(inForm.qty), model: inForm.model, sn: inForm.sn, brand: inForm.brand, spec: inForm.spec, acquiredAt: inForm.acquiredAt, priceYuan: inForm.priceYuan, appearance: inForm.appearance, func_state: inForm.func_state, inspection: inForm.inspection, accessories: inForm.accessories, remark: inForm.remark }] })
    closeSheet(); await load(); actions.notify('ok', `入库单 ${r.doc.doc_no} 已确认，生成 ${r.doc.count} 张卡共 ${r.doc.total_qty} 件`)
  } catch (e) { actions.notify('error', e.message) } finally { saving.value = false }
}

// 出库
const outForm = reactive({ reason: '领用', partnerId: '', recipient: '', note: '' })
const outSel = reactive({})
function openOutbound (preselected = []) {
  Object.assign(outForm, { reason: '领用', partnerId: '', recipient: '', note: '' })
  for (const k of Object.keys(outSel)) delete outSel[k]
  for (const id of preselected) { const a = assetOf(id); if (a && a.custodian === WAREHOUSE) outSel[Number(id)] = '1' }
  sheet.value = 'outbound'
}
watch(() => outForm.reason, r => {
  if (r === '报废') outForm.recipient = '报废'
  else if (r === '退供') outForm.recipient = '退供'
  else if (r === '领用' && (outForm.recipient === '报废' || outForm.recipient === '退供')) outForm.recipient = ''
})
const outCandidates = computed(() => activeAssets.value.filter(a => a.custodian === WAREHOUSE))
const outPicked = computed(() => Object.keys(outSel).map(Number).map(id => assetOf(id)).filter(Boolean))
function outToggle (id, on) { const n = Number(id); if (on) outSel[n] = '1'; else delete outSel[n] }
function outQtyErr (a) { const t = String(outSel[a.id] ?? '').trim(); if (!/^\d+$/.test(t) || Number(t) < 1) return '数量须为大于0的整数'; if (Number(t) > Number(a.qty)) return `最多 ${a.qty} 件`; return '' }
async function submitOutbound () {
  if (saving.value) return
  const picked = outPicked.value; if (!picked.length) return actions.notify('error', '请至少选择一张卡片')
  for (const a of picked) { const e = outQtyErr(a); if (e) return actions.notify('error', `${a.asset_no}：${e}`) }
  if (outForm.reason === '销售' && !outForm.partnerId) return actions.notify('error', '销售出库请选择客户')
  if ((outForm.reason === '领用' || outForm.reason === '其他') && !outForm.recipient.trim()) return actions.notify('error', outForm.reason === '领用' ? '请填写领用人' : '请填写保管人去向')
  saving.value = true
  try {
    const payload = { docType: 'ZCCK', outReason: outForm.reason, note: outForm.note, lines: picked.map(a => ({ assetId: Number(a.id), qty: Number(String(outSel[a.id]).trim()) })) }
    if (outForm.reason === '销售') payload.partnerId = Number(outForm.partnerId); else payload.recipient = outForm.recipient.trim()
    const r = await api.createAssetDoc(payload)
    closeSheet(); detailId.value = null; await load(); actions.notify('ok', `出库单 ${r.doc.doc_no} 已确认，共 ${r.doc.total_qty} 件 → ${r.doc.recipient}`)
  } catch (e) { actions.notify('error', e.message) } finally { saving.value = false }
}

// 收回
const returnForm = reactive({ note: '', assetId: null })
function openReturn (a) { Object.assign(returnForm, { note: '', assetId: Number(a.id) }); sheet.value = 'return' }
async function submitReturn () {
  if (saving.value) return
  saving.value = true
  try { const r = await api.returnAsset(returnForm.assetId, { note: returnForm.note }); closeSheet(); detailId.value = null; await load(); actions.notify('ok', `${r.asset_no} 已收回仓库（${r.qty} 件）`) }
  catch (e) { actions.notify('error', e.message) } finally { saving.value = false }
}

// ---------------- 单据 ----------------
const openDoc = ref(null)
const docDetail = computed(() => openDoc.value ? data.docs.find(d => Number(d.id) === Number(openDoc.value)) : null)
function docLines (id) { return data.lines.filter(l => Number(l.document_id) === Number(id)) }
function docSummary (d) {
  const ls = docLines(d.id)
  if (d.doc_type === 'ZCRK') return `新建 ${ls.length} 张卡 · 共 ${ls.reduce((s, l) => s + Number(l.after_qty || 0), 0)} 件`
  return `${d.out_reason} · ${ls.length} 项 → ${d.recipient}`
}
function docOutQty (l) {
  if (l.split_asset_id || Number(l.before_qty) !== Number(l.after_qty)) return Math.max(0, Number(l.before_qty) - Number(l.after_qty))
  return Number(l.before_qty)
}

// ---------------- 流水 ----------------
const ledgerKw = ref(''), ledgerCat = ref('')
const ledgerLine = l => lineMap.value.get(Number(l.line_id)) || null
const ledgerAsset = l => assetOf(l.asset_id) || null
const ledgerDocOf = l => ledgerDocNo(l, data.docs, data.stocktakes) || '—'
const ledgerQty = l => ledgerQtyText(l, ledgerLine(l), ledgerAsset(l))
const mobileLedgerAll = computed(() => {
  const q = ledgerKw.value.trim().toLowerCase()
  return data.ledger.filter(l => {
    if (ledgerCat.value && ledgerCategory(l) !== ledgerCat.value) return false
    if (!q) return true
    const a = ledgerAsset(l)
    return [a?.asset_no, a?.name, a?.model, l.actor, l.note, ledgerDocOf(l), ledgerActionLabel(l)].join(' ').toLowerCase().includes(q)
  }).sort((a, b) => new Date(b.at) - new Date(a.at) || Number(b.id) - Number(a.id))
})
const mobileLedger = computed(() => mobileLedgerAll.value.slice(0, 300))
function openLedgerAsset (l) { const a = ledgerAsset(l); if (a) openDetail(a) }
</script>

<template>
  <div>
    <!-- 模块切换：与单据页同款分段筛选条 -->
    <div class="m-doc-filters m-doc-type-filters" role="group" aria-label="资产模块切换">
      <button type="button" :class="{ active: tab === 'cards' }" :aria-pressed="tab === 'cards'" @click="tab = 'cards'">资产卡片</button>
      <button type="button" :class="{ active: tab === 'docs' }" :aria-pressed="tab === 'docs'" @click="tab = 'docs'">单据</button>
      <button type="button" :class="{ active: tab === 'ledger' }" :aria-pressed="tab === 'ledger'" @click="tab = 'ledger'">流水</button>
    </div>

    <div v-if="loadError" class="m-card">
      <div class="m-empty">加载失败：{{ loadError }}</div>
      <div class="m-btn-row"><button class="m-btn" @click="load">重试</button></div>
    </div>
    <div v-else-if="loading && !data.assets.length" class="m-card"><div class="m-empty">正在加载…</div></div>
    <template v-else>
      <!-- 资产卡片 -->
      <template v-if="tab === 'cards'">
        <div class="m-search-row m-doc-search-row">
          <input v-model="kw" class="m-search" type="search" placeholder="编号 / 名称 / 型号 / SN / 保管人" />
          <button v-if="isAdmin" class="m-btn primary" @click="openInbound">入库单</button>
        </div>
        <div class="m-filter-row">
          <select v-model="custFilter" class="m-select" aria-label="按保管人筛选">
            <option value="">全部保管人</option>
            <option v-for="c in custOptions" :key="c" :value="c">{{ c }}</option>
          </select>
          <button class="m-btn" :disabled="!isAdmin" @click="openOutbound([])">资产出库单</button>
        </div>
        <div class="m-card">
          <div class="m-pools" style="margin-top:0">
            <div class="m-pool"><span>卡片</span><b>{{ stats.cards }}</b></div>
            <div class="m-pool"><span>数量</span><b>{{ stats.qty }}</b></div>
            <div class="m-pool"><span>仓库在管</span><b>{{ stats.wh }}</b></div>
          </div>
        </div>
        <div v-if="!filtered.length" class="m-card"><div class="m-empty">没有符合条件的资产</div></div>
        <div
          v-for="a in filtered"
          :key="a.id"
          class="m-card tap m-doc-card"
          role="button"
          tabindex="0"
          :aria-label="`查看资产 ${a.name}`"
          @click="openDetail(a)"
          @keydown.enter.prevent="openDetail(a)"
          @keydown.space.prevent="openDetail(a)"
        >
          <div class="m-row">
            <h3 style="margin:0;flex:1;min-width:0">{{ a.name }}</h3>
            <span class="m-hint m-detail-link" style="margin:0;white-space:nowrap">× {{ a.qty }}</span>
          </div>
          <div class="m-row m-doc-tags">
            <span class="m-tag" :class="a.custodian === WAREHOUSE ? 'green' : 'amber'">{{ a.custodian }}</span>
            <span v-for="k in PERF_KEYS" :key="k" class="m-tag" :class="{ amber: k === 'inspection' && a.inspection_review_status === 'pending' }">{{ perfMobileText(k, a) }}</span>
          </div>
          <div class="sub m-doc-no">{{ a.asset_no }}</div>
          <div class="sub m-doc-meta">{{ a.model || '无型号' }}<template v-if="a.sn"> · SN {{ a.sn }}</template></div>
        </div>
      </template>

      <!-- 单据 -->
      <template v-else-if="tab === 'docs'">
        <div class="m-btn-row">
          <button class="m-btn primary" :disabled="!isAdmin" @click="openInbound">＋ 资产入库单</button>
          <button class="m-btn" :disabled="!isAdmin" @click="openOutbound([])">资产出库单</button>
        </div>
        <div v-if="!data.docs.length" class="m-card"><div class="m-empty">还没有单据</div></div>
        <div
          v-for="d in data.docs"
          :key="d.id"
          class="m-card tap m-doc-card"
          role="button"
          tabindex="0"
          :aria-label="`查看单据 ${d.doc_no}`"
          @click="openDoc = d.id"
          @keydown.enter.prevent="openDoc = d.id"
          @keydown.space.prevent="openDoc = d.id"
        >
          <div class="m-row">
            <h3 style="margin:0;flex:1;min-width:0">{{ DOC_LABEL[d.doc_type] || d.doc_type }}</h3>
            <span class="m-tag green">已确认</span>
          </div>
          <div class="sub m-doc-no">{{ d.doc_no }} · {{ d.created_at_text }}</div>
          <div class="sub m-doc-meta">{{ docSummary(d) }}</div>
        </div>
      </template>

      <!-- 流水 -->
      <template v-else>
        <div class="m-search-row m-doc-search-row">
          <input v-model="ledgerKw" class="m-search" type="search" placeholder="资产 / 单据号 / 操作人 / 备注" />
        </div>
        <select v-model="ledgerCat" class="m-select" aria-label="按业务类型筛选" style="margin-bottom:10px">
          <option value="">全部业务</option>
          <option v-for="o in LEDGER_CATEGORY_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
        <p class="m-hint" style="margin:0 0 10px">数量均为正数，方向看业务类型：入库、出库、盘盈、盘亏、收回；资产没有库位，所在地看保管人。</p>
        <div v-if="!mobileLedger.length" class="m-card"><div class="m-empty">没有符合条件的流水</div></div>
        <div
          v-for="l in mobileLedger"
          :key="l.id"
          class="m-card tap m-doc-card"
          role="button"
          tabindex="0"
          :aria-label="`查看资产 ${assetOf(l.asset_id)?.name || ''}`"
          @click="openLedgerAsset(l)"
          @keydown.enter.prevent="openLedgerAsset(l)"
          @keydown.space.prevent="openLedgerAsset(l)"
        >
          <div class="m-row">
            <h3 style="margin:0;flex:1;min-width:0">{{ ledgerActionLabel(l) }}</h3>
            <span class="m-hint m-detail-link" style="margin:0;white-space:nowrap">{{ ledgerQty(l) }}</span>
          </div>
          <div class="m-row m-doc-tags">
            <span class="m-tag">保管人：{{ ledgerCustodianFlow(l) }}</span>
            <span v-if="l.note" class="m-tag">{{ l.note }}</span>
          </div>
          <div class="sub m-doc-no">{{ l.at_text }} · {{ ledgerDocOf(l) }} · {{ l.actor || '—' }}</div>
          <div class="sub m-doc-meta">资产名称：{{ assetOf(l.asset_id)?.name || '—' }} · 资产编号：{{ assetOf(l.asset_id)?.asset_no || '—' }}</div>
        </div>
        <p v-if="mobileLedgerAll.length > mobileLedger.length" class="m-hint">仅显示最近 {{ mobileLedger.length }} 条（共 {{ mobileLedgerAll.length }} 条），可用筛选缩小范围；完整查询与导出请在电脑端「资产流水」操作。</p>
      </template>
    </template>

    <!-- 资产卡片详情：与单据详情同款弹卡 -->
    <div v-if="detail" class="m-sheet-mask m-doc-detail-mask" @click="closeDetail"></div>
    <section v-if="detail" class="m-sheet m-doc-detail" role="dialog" aria-modal="true" :aria-label="`资产卡片 ${detail.asset_no}`">
      <header class="m-doc-detail-head">
        <div class="m-doc-detail-heading">
          <h3>{{ detail.name }}</h3>
          <div class="m-row m-doc-tags">
            <span class="m-tag" :class="detail.custodian === WAREHOUSE ? 'green' : 'amber'">{{ detail.custodian }}</span>
            <span class="m-tag">× {{ detail.qty }}</span>
          </div>
        </div>
        <button type="button" class="m-sheet-x m-doc-detail-x" aria-label="关闭资产卡片" @click="closeDetail">✕</button>
      </header>
      <div class="m-doc-detail-scroll">
        <div class="m-doc-detail-no">{{ detail.asset_no }}</div>
        <div class="m-doc-detail-created">{{ detail.model || '无型号' }}<template v-if="detail.sn"> · SN {{ detail.sn }}</template></div>
        <div class="m-dd-meta">
          <span><em>分类</em>{{ catOf(detail.category_id)?.name || '—' }}</span>
          <span><em>单价</em>¥{{ fmtMoney(detail.price_i) }}</span>
          <span><em>品牌 / 规格</em>{{ detail.brand || '—' }} / {{ detail.spec || '—' }}</span>
          <span><em>购入</em>{{ detail.acquired_at }}</span>
        </div>
        <div v-if="detail.remark" class="m-dd-note"><em>备注</em>{{ detail.remark }}</div>

        <div class="m-sec-title">资产照片 <small>{{ detailPhotos.length }} 张</small></div>
        <div class="m-btn-row">
          <button class="m-btn" :disabled="!isAdmin || !!photoBusy" @click="pickAssetPhoto(true)">拍照</button>
          <button class="m-btn" :disabled="!isAdmin || !!photoBusy" @click="pickAssetPhoto(false)">上传图片</button>
        </div>
        <p v-if="photoBusy" class="m-hint">{{ photoBusy }}</p>
        <input ref="cameraInput" type="file" accept="image/*" capture="environment" hidden @change="onAssetPhotoPicked" />
        <input ref="albumInput" type="file" accept="image/*" hidden @change="onAssetPhotoPicked" />
        <div v-if="detailPhotos.length" class="ma-photo-grid">
          <div v-for="p in detailPhotos" :key="p.id" class="ma-photo"><img v-if="photoCache[p.id]?.url" :src="photoCache[p.id].url" :alt="p.original_name || '资产照片'" /><span v-else>{{ photoCache[p.id]?.error || '加载中…' }}</span></div>
        </div>
        <p v-else class="m-hint">还没有照片。</p>

        <div class="m-sec-title">性能四维 <small>状况随时可编辑，不再有状态分类</small></div>
        <template v-if="editing">
          <div v-for="k in PERF_KEYS" :key="k" class="m-field">
            <label>{{ perfMobileLabel(k) }}</label>
            <select v-model="editForm[k]" class="m-select" @change="perfChange(k)"><option v-for="(v, opt) in ASSET_PERF_VALUES[k]" :key="opt" :value="opt" :disabled="(k === 'func_state' && isUninspected(editForm.inspection) && opt !== 'unknown') || (k === 'func_state' && opt === 'runnable' && editForm.inspection !== 'ok')">{{ v }}</option></select>
          </div>
          <div class="m-field"><label>品牌</label><input v-model="editForm.brand" /></div>
          <div class="m-field"><label>型号</label><input v-model="editForm.model" /></div>
          <div class="m-field"><label>规格</label><input v-model="editForm.spec" /></div>
          <div class="m-field"><label>SN（选填）</label><input v-model="editForm.sn" /></div>
          <div class="m-field"><label>单价（元）</label><input v-model="editForm.price" inputmode="decimal" /></div>
          <div class="m-field"><label>备注</label><input v-model="editForm.remark" /></div>
          <div class="m-field"><label>改动原因（选填）</label><input v-model="editForm.reason" /></div>
        </template>
        <dl v-else class="m-kv">
          <template v-for="k in PERF_KEYS" :key="k"><dt>{{ perfMobileLabel(k) }}</dt><dd>{{ assetPerfLabel(k, detail[k]) }}</dd></template>
        </dl>
      </div>
      <footer class="m-doc-detail-foot">
        <div class="m-btn-row">
          <template v-if="editing">
            <button class="m-btn" @click="editing = false">取消</button>
            <button class="m-btn primary" :disabled="saving" @click="saveEdit">保存改动</button>
          </template>
          <template v-else>
            <button class="m-btn" :disabled="!isAdmin" @click="startEdit">编辑属性</button>
            <button v-if="detail.custodian === WAREHOUSE" class="m-btn primary" :disabled="!isAdmin" @click="openOutbound([detail.id])">出库</button>
            <button v-else class="m-btn primary" :disabled="!isAdmin" @click="openReturn(detail)">收回</button>
          </template>
        </div>
      </footer>
    </section>

    <!-- 入库 / 出库 / 收回：与单据详情同款弹卡 -->
    <div v-if="sheet" class="m-sheet-mask m-doc-detail-mask" @click="closeSheet"></div>
    <section v-if="sheet" class="m-sheet m-doc-detail" role="dialog" aria-modal="true" :aria-label="sheetTitle">
      <header class="m-doc-detail-head">
        <div class="m-doc-detail-heading"><h3>{{ sheetTitle }}</h3></div>
        <button type="button" class="m-sheet-x m-doc-detail-x" aria-label="关闭" @click="closeSheet">✕</button>
      </header>
      <div class="m-doc-detail-scroll">
        <!-- 入库 -->
        <template v-if="sheet === 'inbound'">
          <div class="m-field">
            <label>资产类别</label>
            <select v-model="inForm.catId" class="m-select" @change="inCatChange"><option v-for="c in data.cats.filter(c => c.active)" :key="c.id" :value="c.id">{{ c.code }} · {{ c.name }}</option></select>
          </div>
          <div class="m-field">
            <label>资产名称 <i class="req">*</i></label>
            <select v-model="inForm.itemId" class="m-select" @change="inItemChange"><option v-if="!activeItemsOfCat(inForm.catId).length" value="">（该类别下还没有活跃的资产名称，请先在基础资料维护）</option><option v-for="it in activeItemsOfCat(inForm.catId)" :key="it.id" :value="it.id">{{ it.name }}（{{ it.code || it.abbr }}）</option></select>
          </div>
          <div class="m-field"><label>数量 <i class="req">*</i></label><input v-model="inForm.qty" inputmode="numeric" /></div>
          <div class="m-field"><label>品牌</label><input v-model="inForm.brand" /></div>
          <div class="m-field"><label>型号</label><input v-model="inForm.model" /></div>
          <div class="m-field"><label>规格</label><input v-model="inForm.spec" /></div>
          <div class="m-field"><label>SN（选填，不唯一）</label><input v-model="inForm.sn" /></div>
          <div class="m-field"><label>购入日期 <i class="req">*</i></label><input v-model="inForm.acquiredAt" type="date" /></div>
          <div class="m-field"><label>单价（元）</label><input v-model="inForm.priceYuan" inputmode="decimal" placeholder="0.00" /></div>
          <div v-for="k in PERF_KEYS" :key="k" class="m-field">
            <label>{{ perfMobileLabel(k) }}</label>
            <select v-model="inForm[k]" class="m-select" @change="inPerfChange(k)"><option v-for="(v, opt) in ASSET_PERF_VALUES[k]" :key="opt" :value="opt" :disabled="(k === 'func_state' && isUninspected(inForm.inspection) && opt !== 'unknown') || (k === 'func_state' && opt === 'runnable' && inForm.inspection !== 'ok')">{{ v }}</option></select>
          </div>
          <div class="m-field">
            <label>供应商（选填）</label>
            <select v-model="inForm.partnerId" class="m-select"><option value="">不填</option><option v-for="s in data.suppliers.filter(x => x.active === 1)" :key="s.id" :value="s.id">{{ s.name }}</option></select>
          </div>
          <div class="m-field"><label>备注</label><input v-model="inForm.remark" placeholder="选填，如 一堆扫描枪" /></div>
          <p class="m-hint">新资产只能从入库单进来，一行建一张卡。手机端一次建一张卡，多行请在电脑端操作。未质检时功能状态固定为未知。</p>
        </template>

        <!-- 出库 -->
        <template v-else-if="sheet === 'outbound'">
          <div class="m-chips">
            <button v-for="r in OUT_REASONS" :key="r" type="button" class="m-chip" :class="{ active: outForm.reason === r }" @click="outForm.reason = r">{{ r }}</button>
          </div>
          <div v-if="outForm.reason === '销售'" class="m-field">
            <label>客户 <i class="req">*</i></label>
            <select v-model="outForm.partnerId" class="m-select"><option value="">请选择客户</option><option v-for="c in activeCustomers" :key="c.id" :value="c.id">{{ c.name }}</option></select>
          </div>
          <div v-else class="m-field">
            <label>{{ outForm.reason === '领用' ? '领用人（保管人）' : '保管人去向' }} <i v-if="outForm.reason === '领用'" class="req">*</i></label>
            <input v-model="outForm.recipient" :placeholder="outForm.reason === '领用' ? '如 张伟' : '如 店铺/客户名称或说明'" />
          </div>
          <div class="m-field"><label>备注</label><input v-model="outForm.note" placeholder="选填" /></div>
          <div class="m-sec-title">选择仓库卡片 <small>只能从「仓库」出库；数量可小于卡片数量</small></div>
          <div v-if="!outCandidates.length" class="m-empty">没有仓库在管的资产</div>
          <div v-for="a in outCandidates" :key="a.id" class="ma-pick">
            <input type="checkbox" :checked="!!outSel[a.id]" @change="outToggle(a.id, $event.target.checked)" />
            <div class="ma-pick-main"><b>{{ a.name }}</b><span class="sub">{{ a.asset_no }} · 卡上 {{ a.qty }} 件</span></div>
            <template v-if="outSel[a.id]"><input v-model="outSel[a.id]" class="ma-qty" inputmode="numeric" /><span class="sub">件</span></template>
          </div>
        </template>

        <!-- 收回 -->
        <template v-else>
          <p class="m-hint" style="margin-top:0">把这张卡的保管人改回「仓库」；资产没有库位，不新建卡，履历新增一条收回。</p>
          <div class="m-field"><label>备注</label><input v-model="returnForm.note" placeholder="选填" /></div>
        </template>
      </div>
      <footer class="m-doc-detail-foot">
        <div class="m-btn-row">
          <button class="m-btn" @click="closeSheet">取消</button>
          <button v-if="sheet === 'inbound'" class="m-btn primary" :disabled="!isAdmin || saving" @click="submitInbound">确认入库</button>
          <button v-else-if="sheet === 'outbound'" class="m-btn primary" :disabled="!isAdmin || saving" @click="submitOutbound">确认出库（{{ outPicked.length }} 项）</button>
          <button v-else class="m-btn primary" :disabled="!isAdmin || saving" @click="submitReturn">确认收回</button>
        </div>
      </footer>
    </section>

    <!-- 单据详情 -->
    <div v-if="docDetail" class="m-sheet-mask m-doc-detail-mask" @click="openDoc = null"></div>
    <section v-if="docDetail" class="m-sheet m-doc-detail" role="dialog" aria-modal="true" :aria-label="`${DOC_LABEL[docDetail.doc_type] || docDetail.doc_type} 详情`">
      <header class="m-doc-detail-head">
        <div class="m-doc-detail-heading">
          <h3>{{ DOC_LABEL[docDetail.doc_type] || docDetail.doc_type }}</h3>
          <div class="m-row m-doc-tags"><span class="m-tag green">已确认</span></div>
        </div>
        <button type="button" class="m-sheet-x m-doc-detail-x" aria-label="关闭单据详情" @click="openDoc = null">✕</button>
      </header>
      <div class="m-doc-detail-scroll">
        <div class="m-doc-detail-no">{{ docDetail.doc_no }}</div>
        <div class="m-doc-detail-created">{{ docDetail.created_at_text }} · {{ docDetail.created_by }}</div>
        <div class="m-doc-detail-created">{{ docSummary(docDetail) }}</div>
        <div v-if="docDetail.note" class="m-dd-note"><em>备注</em>{{ docDetail.note }}</div>
        <div class="m-dd-lines">
          <div v-for="l in docLines(docDetail.id)" :key="l.id" class="m-dd-line">
            <template v-if="docDetail.doc_type === 'ZCRK'">
              <span class="nm">{{ assetOf(l.asset_id)?.name }}</span>
              <span class="qt">入库 {{ l.after_qty }} 件</span>
              <span class="meta">{{ assetOf(l.asset_id)?.asset_no }} · 保管人 {{ l.after_custodian }}</span>
            </template>
            <template v-else>
              <span class="nm">{{ assetOf(l.asset_id)?.name }}</span>
              <span class="qt">出库 {{ docOutQty(l) }} 件</span>
              <span class="meta">{{ assetOf(l.asset_id)?.asset_no }} · {{ l.before_custodian }} → {{ docDetail.recipient }}</span>
            </template>
          </div>
        </div>
      </div>
      <footer class="m-doc-detail-foot">
        <button type="button" class="m-btn ghost wide m-doc-detail-close" @click="openDoc = null">关闭</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
/* 只保留资产特有的零件（照片墙、出库勾选行、数量框）；页面骨架全部走手机端共享样式，与「单据」页保持一致。 */
.ma-photo-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin: 8px 0 4px; }
.ma-photo { aspect-ratio: 4 / 3; border-radius: 8px; overflow: hidden; background: var(--wms-surface-2, var(--bg)); display: flex; align-items: center; justify-content: center; font-size: 11px; color: var(--wms-text-3, var(--muted)); }
.ma-photo img { width: 100%; height: 100%; object-fit: cover; display: block; }
.ma-pick { display: flex; align-items: center; gap: 8px; padding: 9px 0; border-bottom: 1px solid var(--wms-border, var(--line)); }
.ma-pick:last-child { border-bottom: 0; }
.ma-pick-main { flex: 1; min-width: 0; }
.ma-pick-main b { display: block; font-size: 14px; }
.ma-pick-main .sub, .ma-pick > .sub { font-size: 12px; color: var(--wms-text-3, var(--muted)); }
.ma-qty { width: 64px; min-height: 38px; text-align: center; border: 1px solid var(--wms-border, var(--line)); border-radius: 8px; background: var(--wms-surface-2, var(--bg)); color: var(--wms-text, var(--text)); font-size: 14px; }
</style>
