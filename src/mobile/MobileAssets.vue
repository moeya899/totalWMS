<script setup>
// 移动端资产管理 v2：卡片=资产记录（数量+保管人+四维）；入库单建卡、出库单按数量转出、盘点单核数量。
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

// ---------------- 轻量底部弹层 ----------------
const sheet = ref('') // outbound | inbound | return | stocktake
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

// ---------------- 盘点 ----------------
const st = reactive({ id: null, docNo: '', status: 'draft', scopeLabel: '', note: '', rows: [] })
function stLines (id) { return data.stocktakeLines.filter(l => Number(l.stocktake_id) === Number(id)) }
function openStocktake (s) {
  Object.assign(st, { id: Number(s.id), docNo: s.doc_no, status: s.status, scopeLabel: s.scope_label, note: s.note || '', rows: stLines(s.id).map(l => ({ lineId: Number(l.id), assetId: Number(l.asset_id), asset_no: l.asset_no, name: l.name, book_qty: Number(l.book_qty), book_custodian: l.book_custodian, actual: l.actual_qty == null ? '' : String(l.actual_qty), remark: l.remark || '' })) })
  sheet.value = 'stocktake'
}
const stEditable = computed(() => sheet.value === 'stocktake' && st.status === 'draft' && isAdmin.value)
function stDiff (r) { const t = String(r.actual).trim(); if (!/^\d+$/.test(t)) return null; return Number(t) - Number(r.book_qty) }
function stPayload () { return { note: st.note, counts: st.rows.map(r => ({ lineId: r.lineId, actualQty: String(r.actual).trim() === '' ? null : String(r.actual).trim(), remark: r.remark })) } }
async function saveSt () {
  if (saving.value) return; saving.value = true
  try { await api.saveAssetStocktake(st.id, stPayload()); await load(); actions.notify('ok', '盘点草稿已保存') } catch (e) { actions.notify('error', e.message) } finally { saving.value = false }
}
async function confirmSt () {
  if (saving.value) return
  const bad = st.rows.find(r => !/^\d+$/.test(String(r.actual).trim())); if (bad) return actions.notify('error', `「${bad.name}」实盘数量未填好`)
  saving.value = true
  try { await api.saveAssetStocktake(st.id, stPayload()); const r = await api.confirmAssetStocktake(st.id); closeSheet(); await load(); actions.notify('ok', `盘点单 ${r.stocktake.doc_no} 已确认：盘盈 ${r.stocktake.gain} 件，盘亏 ${r.stocktake.loss} 件`) } catch (e) { actions.notify('error', e.message) } finally { saving.value = false }
}
function stCounted (s) { return stLines(s.id).filter(l => l.actual_qty != null).length }
function stDiffCount (s) { return stLines(s.id).filter(l => l.actual_qty != null && Number(l.actual_qty) !== Number(l.book_qty)).length }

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
</script>

<template>
  <div class="ma2">
    <div class="ma2-head"><h2>资产管理</h2></div>
    <div class="ma2-tabs">
      <button :class="{ on: tab === 'cards' }" @click="tab = 'cards'">资产卡片</button>
      <button :class="{ on: tab === 'docs' }" @click="tab = 'docs'">单据</button>
      <button :class="{ on: tab === 'stocktakes' }" @click="tab = 'stocktakes'">盘点</button>
      <button :class="{ on: tab === 'ledger' }" @click="tab = 'ledger'">流水</button>
    </div>

    <div v-if="loadError" class="ma2-msg">加载失败：{{ loadError }} <button @click="load">重试</button></div>
    <div v-else-if="loading && !data.assets.length" class="ma2-msg">正在加载…</div>
    <template v-else>
      <!-- 卡片 -->
      <template v-if="tab === 'cards'">
        <div class="ma2-stats"><span>卡片 <b>{{ stats.cards }}</b></span><span>数量 <b>{{ stats.qty }}</b></span><span>仓库在管 <b>{{ stats.wh }}</b></span></div>
        <div class="ma2-bar"><button class="ma2-btn primary" :disabled="!isAdmin" @click="openInbound">＋ 资产入库单</button><button class="ma2-btn" :disabled="!isAdmin" @click="openOutbound([])">资产出库单</button></div>
        <div class="ma2-filter"><input v-model="kw" placeholder="编号 / 名称 / 型号 / SN / 保管人" /><select v-model="custFilter"><option value="">全部保管人</option><option v-for="c in custOptions" :key="c" :value="c">{{ c }}</option></select></div>
        <div v-if="!filtered.length" class="ma2-empty">没有符合条件的资产</div>
        <div v-for="a in filtered" :key="a.id" class="ma2-card" @click="openDetail(a)">
          <div class="ma2-card-top"><strong>{{ a.name }}</strong><span class="ma2-qty">× {{ a.qty }}</span></div>
          <div class="ma2-sub">{{ a.asset_no }} · {{ a.model || '无型号' }}<template v-if="a.sn"> · SN {{ a.sn }}</template></div>
          <div class="ma2-tags"><span class="ma2-tag" :class="a.custodian === WAREHOUSE ? 'blue' : 'amber'">{{ a.custodian }}</span><span v-for="k in PERF_KEYS" :key="k" class="ma2-tag" :class="{ amber: k === 'inspection' && a.inspection_review_status === 'pending' }">{{ perfMobileText(k, a) }}</span></div>
        </div>
      </template>

      <!-- 单据 -->
      <template v-else-if="tab === 'docs'">
        <div class="ma2-bar"><button class="ma2-btn primary" :disabled="!isAdmin" @click="openInbound">＋ 资产入库单</button><button class="ma2-btn" :disabled="!isAdmin" @click="openOutbound([])">资产出库单</button></div>
        <div v-if="!data.docs.length" class="ma2-empty">还没有单据</div>
        <div v-for="d in data.docs" :key="d.id" class="ma2-card" @click="openDoc = d.id">
          <div class="ma2-card-top"><strong>{{ DOC_LABEL[d.doc_type] || d.doc_type }}</strong><span class="ma2-tag green">已确认</span></div>
          <div class="ma2-sub mono">{{ d.doc_no }} · {{ d.created_at_text }}</div>
          <div class="ma2-sub">{{ docSummary(d) }}</div>
        </div>
      </template>

      <!-- 盘点 -->
      <template v-else-if="tab === 'stocktakes'">
        <div class="ma2-bar"><span class="ma2-sub">盘点请在电脑端发起；手机可继续录入草稿或查看已确认盘点单。</span></div>
        <div v-if="!data.stocktakes.length" class="ma2-empty">还没有盘点单</div>
        <div v-for="s in data.stocktakes" :key="s.id" class="ma2-card" @click="openStocktake(s)">
          <div class="ma2-card-top"><strong class="mono">{{ s.doc_no }}</strong><span class="ma2-tag" :class="s.status === 'confirmed' ? 'green' : 'amber'">{{ s.status === 'confirmed' ? '已确认' : '草稿' }}</span></div>
          <div class="ma2-sub">{{ s.scope_label }} · 共 {{ stLines(s.id).length }} 项，已盘 {{ stCounted(s) }} 项<template v-if="stDiffCount(s)"> · 差异 {{ stDiffCount(s) }} 项</template></div>
        </div>
      </template>

      <!-- 流水 -->
      <template v-else>
        <div class="ma2-filter"><input v-model="ledgerKw" placeholder="资产 / 单据号 / 操作人 / 备注" /><select v-model="ledgerCat"><option value="">全部业务</option><option v-for="o in LEDGER_CATEGORY_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option></select></div>
        <p class="ma2-hint" style="margin-top:0">数量均为正数，方向看业务类型：入库、出库、盘盈、盘亏、收回；资产没有库位，所在地看保管人。</p>
        <div v-if="!mobileLedger.length" class="ma2-empty">没有符合条件的流水</div>
        <div v-for="l in mobileLedger" :key="l.id" class="ma2-card" @click="assetOf(l.asset_id) && openDetail(assetOf(l.asset_id))">
          <div class="ma2-card-top"><strong>{{ ledgerActionLabel(l) }}</strong><span class="ma2-qty">{{ ledgerQty(l) }}</span></div>
          <div class="ma2-sub">{{ l.at_text }} · {{ ledgerDocOf(l) }} · {{ l.actor || '—' }}</div>
          <div class="ma2-sub">资产名称：{{ assetOf(l.asset_id)?.name || '—' }}</div>
          <div class="ma2-sub">资产编号：<span class="mono">{{ assetOf(l.asset_id)?.asset_no || '—' }}</span></div>
          <div class="ma2-tags"><span class="ma2-tag blue">保管人：{{ ledgerCustodianFlow(l) }}</span><span v-if="l.note" class="ma2-tag">{{ l.note }}</span></div>
        </div>
        <div v-if="mobileLedgerAll.length > mobileLedger.length" class="ma2-hint">仅显示最近 {{ mobileLedger.length }} 条（共 {{ mobileLedgerAll.length }} 条），可用筛选缩小范围；完整查询与导出请在电脑端「资产流水」操作。</div>
      </template>
    </template>

    <!-- 卡片详情 -->
    <div v-if="detail" class="ma2-overlay" @click.self="closeDetail">
      <div class="ma2-sheet">
        <div class="ma2-sheet-head"><strong>资产卡片</strong><button @click="closeDetail">×</button></div>
        <div class="ma2-sheet-body">
          <div class="ma2-title">{{ detail.name }} <span class="ma2-sub">{{ detail.model }}</span></div>
          <div class="ma2-sub mono">{{ detail.asset_no }}</div>
          <div class="ma2-info"><span>保管人</span><b :class="detail.custodian === WAREHOUSE ? 'blue-text' : 'amber-text'">{{ detail.custodian }}</b></div>
          <div class="ma2-info"><span>数量</span><b>{{ detail.qty }}</b></div>
          <div class="ma2-info"><span>分类</span><b>{{ catOf(detail.category_id)?.name || '—' }}</b></div>
          <div class="ma2-info"><span>品牌 / 规格</span><b>{{ detail.brand || '—' }} / {{ detail.spec || '—' }}</b></div>
          <div class="ma2-info"><span>SN（选填）</span><b>{{ detail.sn || '—' }}</b></div>
          <div class="ma2-info"><span>单价</span><b>¥{{ fmtMoney(detail.price_i) }}</b></div>
          <div class="ma2-info"><span>购入日期</span><b>{{ detail.acquired_at }}</b></div>
          <div class="ma2-info"><span>备注</span><b>{{ detail.remark || '—' }}</b></div>
          <div class="ma2-sec">资产照片（{{ detailPhotos.length }}）</div>
          <div class="ma2-photo-bar">
            <button class="ma2-btn" :disabled="!isAdmin || !!photoBusy" @click="pickAssetPhoto(true)">拍照</button>
            <button class="ma2-btn" :disabled="!isAdmin || !!photoBusy" @click="pickAssetPhoto(false)">上传图片</button>
            <span v-if="photoBusy" class="ma2-sub">{{ photoBusy }}</span>
          </div>
          <input ref="cameraInput" type="file" accept="image/*" capture="environment" hidden @change="onAssetPhotoPicked" />
          <input ref="albumInput" type="file" accept="image/*" hidden @change="onAssetPhotoPicked" />
          <div v-if="detailPhotos.length" class="ma2-photo-grid">
            <div v-for="p in detailPhotos" :key="p.id" class="ma2-photo"><img v-if="photoCache[p.id]?.url" :src="photoCache[p.id].url" :alt="p.original_name || '资产照片'" /><span v-else>{{ photoCache[p.id]?.error || '加载中…' }}</span></div>
          </div>
          <div v-else class="ma2-hint">还没有照片。</div>
          <div class="ma2-sec">性能四维 <small>状况随时可编辑，不再有状态分类</small></div>
          <div class="ma2-grid4">
            <label v-for="k in PERF_KEYS" :key="k"><span>{{ perfMobileLabel(k) }}</span>
              <select v-if="editing" v-model="editForm[k]" @change="perfChange(k)"><option v-for="(v, opt) in ASSET_PERF_VALUES[k]" :key="opt" :value="opt" :disabled="(k === 'func_state' && isUninspected(editForm.inspection) && opt !== 'unknown') || (k === 'func_state' && opt === 'runnable' && editForm.inspection !== 'ok')">{{ v }}</option></select>
              <b v-else>{{ assetPerfLabel(k, detail[k]) }}</b>
            </label>
          </div>
          <template v-if="editing">
            <div class="ma2-grid2">
              <label><span>品牌</span><input v-model="editForm.brand" /></label>
              <label><span>型号</span><input v-model="editForm.model" /></label>
              <label><span>规格</span><input v-model="editForm.spec" /></label>
              <label><span>SN（选填）</span><input v-model="editForm.sn" /></label>
              <label><span>单价（元）</span><input v-model="editForm.price" inputmode="decimal" /></label>
              <label><span>备注</span><input v-model="editForm.remark" /></label>
              <label style="grid-column:1/-1"><span>改动原因（选填）</span><input v-model="editForm.reason" /></label>
            </div>
          </template>
        </div>
        <div class="ma2-sheet-foot">
          <template v-if="editing"><button class="ma2-btn" @click="editing = false">取消</button><button class="ma2-btn primary" :disabled="saving" @click="saveEdit">保存改动</button></template>
          <template v-else>
            <button class="ma2-btn" :disabled="!isAdmin" @click="startEdit">编辑属性</button>
            <button v-if="detail.custodian === WAREHOUSE" class="ma2-btn primary" :disabled="!isAdmin" @click="openOutbound([detail.id])">出库</button>
            <button v-else class="ma2-btn primary" :disabled="!isAdmin" @click="openReturn(detail)">收回</button>
          </template>
        </div>
      </div>
    </div>

    <!-- 通用底部弹层 -->
    <div v-if="sheet" class="ma2-overlay" @click.self="closeSheet">
      <div class="ma2-sheet">
        <div class="ma2-sheet-head"><strong>{{ sheet === 'inbound' ? '新建资产入库单（新资产建档）' : sheet === 'outbound' ? '新建资产出库单' : sheet === 'return' ? '收回资产' : '盘点单 ' + st.docNo }}</strong><button @click="closeSheet">×</button></div>
        <div class="ma2-sheet-body">
          <!-- 入库 -->
          <template v-if="sheet === 'inbound'">
            <label class="ma2-f"><span>资产类别</span><select v-model="inForm.catId" @change="inCatChange"><option v-for="c in data.cats.filter(c => c.active)" :key="c.id" :value="c.id">{{ c.code }} · {{ c.name }}</option></select></label>
            <label class="ma2-f"><span>资产名称 *</span><select v-model="inForm.itemId" @change="inItemChange"><option v-if="!activeItemsOfCat(inForm.catId).length" value="">（该类别下还没有活跃的资产名称，请先在基础资料维护）</option><option v-for="it in activeItemsOfCat(inForm.catId)" :key="it.id" :value="it.id">{{ it.name }}（{{ it.code || it.abbr }}）</option></select></label>
            <div class="ma2-grid2">
              <label class="ma2-f"><span>数量 *</span><input v-model="inForm.qty" inputmode="numeric" /></label>
              <label class="ma2-f"><span>品牌</span><input v-model="inForm.brand" /></label>
              <label class="ma2-f"><span>型号</span><input v-model="inForm.model" /></label>
              <label class="ma2-f"><span>规格</span><input v-model="inForm.spec" /></label>
              <label class="ma2-f"><span>SN（选填，不唯一）</span><input v-model="inForm.sn" /></label>
              <label class="ma2-f"><span>购入日期 *</span><input v-model="inForm.acquiredAt" type="date" /></label>
              <label class="ma2-f"><span>单价（元）</span><input v-model="inForm.priceYuan" inputmode="decimal" placeholder="0.00" /></label>
            </div>
            <div class="ma2-grid2">
              <label class="ma2-f" v-for="k in PERF_KEYS" :key="k"><span>{{ perfMobileLabel(k) }}</span><select v-model="inForm[k]" @change="inPerfChange(k)"><option v-for="(v, opt) in ASSET_PERF_VALUES[k]" :key="opt" :value="opt" :disabled="(k === 'func_state' && isUninspected(inForm.inspection) && opt !== 'unknown') || (k === 'func_state' && opt === 'runnable' && inForm.inspection !== 'ok')">{{ v }}</option></select></label>
            </div>
            <label class="ma2-f"><span>供应商（选填）</span><select v-model="inForm.partnerId"><option value="">不填</option><option v-for="s in data.suppliers.filter(x => x.active === 1)" :key="s.id" :value="s.id">{{ s.name }}</option></select></label>
            <label class="ma2-f"><span>备注</span><input v-model="inForm.remark" placeholder="选填，如 一堆扫描枪" /></label>
            <p class="ma2-hint">新资产只能从入库单进来，一行建一张卡。手机端一次建一张卡，多行请在电脑端操作。未质检时功能状态固定为未知。</p>
          </template>

          <!-- 出库 -->
          <template v-else-if="sheet === 'outbound'">
            <div class="ma2-chips"><button v-for="r in OUT_REASONS" :key="r" class="ma2-chip" :class="{ on: outForm.reason === r }" @click="outForm.reason = r">{{ r }}</button></div>
            <label v-if="outForm.reason === '销售'" class="ma2-f"><span>客户 *</span><select v-model="outForm.partnerId"><option value="">请选择客户</option><option v-for="c in activeCustomers" :key="c.id" :value="c.id">{{ c.name }}</option></select></label>
            <label v-else class="ma2-f"><span>{{ outForm.reason === '领用' ? '领用人（保管人） *' : '保管人去向' }}</span><input v-model="outForm.recipient" :placeholder="outForm.reason === '领用' ? '如 张伟' : '如 店铺/客户名称或说明'" /></label>
            <label class="ma2-f"><span>备注</span><input v-model="outForm.note" placeholder="选填" /></label>
            <div class="ma2-sec">选择仓库卡片 <small>只能从「仓库」出库；数量可小于卡片数量</small></div>
            <div v-if="!outCandidates.length" class="ma2-empty">没有仓库在管的资产</div>
            <div v-for="a in outCandidates" :key="a.id" class="ma2-pick">
              <input type="checkbox" :checked="!!outSel[a.id]" @change="outToggle(a.id, $event.target.checked)" />
              <div class="ma2-pick-main"><b>{{ a.name }}</b><span class="ma2-sub">{{ a.asset_no }} · 卡上 {{ a.qty }} 件</span></div>
              <template v-if="outSel[a.id]"><input v-model="outSel[a.id]" class="ma2-qtyinput" inputmode="numeric" /><span class="ma2-sub">件</span></template>
            </div>
          </template>

          <!-- 收回 -->
          <template v-else-if="sheet === 'return'">
            <p class="ma2-hint">把这张卡的保管人改回「仓库」；资产没有库位，不新建卡，履历新增一条收回。</p>
            <label class="ma2-f"><span>备注</span><input v-model="returnForm.note" placeholder="选填" /></label>
          </template>

          <!-- 盘点 -->
          <template v-else-if="sheet === 'stocktake'">
            <div class="ma2-sub">{{ st.scopeLabel }} · 共 {{ st.rows.length }} 项，已盘 {{ st.rows.filter(r => String(r.actual).trim() !== '').length }} 项</div>
            <div v-for="r in st.rows" :key="r.lineId" class="ma2-st-row">
              <div class="ma2-pick-main"><b>{{ r.name }}</b><span class="ma2-sub">{{ r.asset_no }} · {{ r.book_custodian }} · 账面 {{ r.book_qty }}</span></div>
              <input v-if="stEditable" v-model="r.actual" class="ma2-qtyinput" inputmode="numeric" placeholder="实盘" />
              <span v-else>{{ r.actual === '' ? '—' : r.actual }}</span>
              <span v-if="stDiff(r) !== null" class="ma2-tag" :class="stDiff(r) === 0 ? 'green' : stDiff(r) > 0 ? 'blue' : 'red'">{{ stDiff(r) === 0 ? '相符' : stDiff(r) > 0 ? '盘盈 ' + stDiff(r) + ' 件' : '盘亏 ' + (-stDiff(r)) + ' 件' }}</span>
            </div>
            <p class="ma2-hint">差异 = 实盘 − 账面。确认后盘盈补数量、盘亏减数量；未建档的盘盈实物请走资产入库单。</p>
          </template>
        </div>
        <div class="ma2-sheet-foot">
          <button class="ma2-btn" @click="closeSheet">取消</button>
          <button v-if="sheet === 'inbound'" class="ma2-btn primary" :disabled="!isAdmin || saving" @click="submitInbound">确认入库</button>
          <button v-else-if="sheet === 'outbound'" class="ma2-btn primary" :disabled="!isAdmin || saving" @click="submitOutbound">确认出库（{{ outPicked.length }} 项）</button>
          <button v-else-if="sheet === 'return'" class="ma2-btn primary" :disabled="!isAdmin || saving" @click="submitReturn">确认收回</button>
          <template v-else-if="sheet === 'stocktake'">
            <template v-if="stEditable"><button class="ma2-btn" :disabled="saving" @click="saveSt">保存草稿</button><button class="ma2-btn primary" :disabled="saving" @click="confirmSt">确认盘点</button></template>
          </template>
        </div>
      </div>
    </div>

    <!-- 单据详情 -->
    <div v-if="docDetail" class="ma2-overlay" @click.self="openDoc = null">
      <div class="ma2-sheet">
        <div class="ma2-sheet-head"><strong>{{ DOC_LABEL[docDetail.doc_type] || docDetail.doc_type }}</strong><button @click="openDoc = null">×</button></div>
        <div class="ma2-sheet-body">
          <div class="ma2-sub mono">{{ docDetail.doc_no }} · {{ docDetail.created_at_text }} · {{ docDetail.created_by }}</div>
          <div class="ma2-sub">{{ docSummary(docDetail) }}</div>
          <div v-if="docDetail.note" class="ma2-sub">备注：{{ docDetail.note }}</div>
          <div v-for="l in docLines(docDetail.id)" :key="l.id" class="ma2-docline">
            <template v-if="docDetail.doc_type === 'ZCRK'">
              <b>{{ assetOf(l.asset_id)?.name }}</b><span class="ma2-sub">{{ assetOf(l.asset_id)?.asset_no }} · 入库 {{ l.after_qty }} 件 · 保管人 {{ l.after_custodian }}</span>
            </template>
            <template v-else>
              <b>{{ assetOf(l.asset_id)?.name }} <span class="amber-text">出库 {{ docOutQty(l) }} 件</span></b><span class="ma2-sub">{{ assetOf(l.asset_id)?.asset_no }} · {{ l.before_custodian }} → {{ docDetail.recipient }}</span>
            </template>
          </div>
        </div>
        <div class="ma2-sheet-foot"><button class="ma2-btn" @click="openDoc = null">关闭</button></div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ma2 { padding-bottom: 90px; color: var(--wms-text, #edf3fc); font-size: 14px; }
.ma2-head h2 { margin: 0 0 10px; font-size: 20px; }
.ma2-tabs { display: flex; gap: 6px; margin-bottom: 12px; background: var(--wms-surface-2, #16243a); padding: 4px; border-radius: 10px; }
.ma2-tabs button { flex: 1; border: 0; background: transparent; color: var(--wms-text-2, #b1c2d9); padding: 9px 6px; border-radius: 8px; font-size: 14px; }
.ma2-tabs button.on { background: var(--wms-accent, #7ab8ff); color: #0b1a30; font-weight: 600; }
.ma2-msg, .ma2-empty { padding: 24px 12px; text-align: center; color: var(--wms-text-2, #b1c2d9); }
.ma2-stats { display: flex; gap: 8px; margin-bottom: 10px; }
.ma2-stats span { flex: 1; background: var(--wms-surface-2, #16243a); border: 1px solid var(--wms-border, #293f60); border-radius: 10px; padding: 10px 8px; text-align: center; font-size: 12px; color: var(--wms-text-2, #b1c2d9); }
.ma2-stats b { display: block; font-size: 18px; color: var(--wms-text, #edf3fc); margin-top: 2px; }
.ma2-bar { display: flex; gap: 8px; margin-bottom: 10px; align-items: center; flex-wrap: wrap; }
.ma2-btn { flex: 1; min-height: 40px; padding: 9px 12px; border-radius: 9px; border: 1px solid var(--wms-border, #293f60); background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); font-size: 14px; }
.ma2-btn.primary { background: var(--wms-accent, #7ab8ff); color: #0b1a30; border-color: transparent; font-weight: 600; }
.ma2-btn:disabled { opacity: .45; }
.ma2-filter { display: flex; gap: 8px; margin-bottom: 10px; }
.ma2-filter input { flex: 1.4; min-width: 0; }
.ma2-filter select { flex: 1; min-width: 0; }
.ma2-filter input, .ma2-filter select, .ma2-f input, .ma2-f select, .ma2-grid4 select, .ma2-grid2 input { min-height: 38px; width: 100%; border-radius: 8px; border: 1px solid var(--wms-border, #293f60); background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); padding: 6px 8px; font-size: 14px; }
.ma2-card { background: var(--wms-surface-2, #16243a); border: 1px solid var(--wms-border, #293f60); border-radius: 10px; padding: 11px 12px; margin-bottom: 8px; }
.ma2-card-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.ma2-card-top strong { font-size: 15px; }
.ma2-qty { font-weight: 700; color: var(--wms-accent, #7ab8ff); }
.ma2-sub { display: block; font-size: 12px; color: var(--wms-text-2, #b1c2d9); margin-top: 3px; word-break: break-all; }
.ma2-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.ma2-tag { display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 11px; background: var(--wms-surface-3, #1c2d48); color: var(--wms-text-2, #b1c2d9); }
.ma2-tag.blue { background: rgba(122, 184, 255, .18); color: #9cd0ff; }
.ma2-tag.amber { background: rgba(255, 190, 90, .18); color: #ffd08a; }
.ma2-tag.green { background: rgba(90, 210, 150, .18); color: #8ee8bd; }
.ma2-tag.red { background: rgba(255, 120, 130, .18); color: #ff9da6; }
.ma2-tag.gray { background: rgba(180, 190, 205, .15); color: #b8c4d6; }
.ma2-overlay { position: fixed; inset: 0; z-index: 90; background: rgba(0, 0, 0, .58); display: flex; align-items: flex-end; justify-content: center; }
.ma2-sheet { width: 100%; max-height: 90vh; background: var(--wms-surface, #111c30); color: var(--wms-text, #edf3fc); border-radius: 16px 16px 0 0; display: flex; flex-direction: column; border: 1px solid var(--wms-border-strong, #3a557c); }
.ma2-sheet-head { display: flex; justify-content: space-between; align-items: center; padding: 13px 15px; border-bottom: 1px solid var(--wms-border, #293f60); font-size: 16px; }
.ma2-sheet-head button { width: 30px; height: 30px; border-radius: 50%; border: 1px solid var(--wms-border, #293f60); background: transparent; color: var(--wms-text, #edf3fc); font-size: 20px; }
.ma2-sheet-body { padding: 12px 15px; overflow: auto; flex: 1; }
.ma2-sheet-foot { display: flex; gap: 8px; padding: 10px 15px 14px; border-top: 1px solid var(--wms-border, #293f60); }
.ma2-title { font-size: 18px; font-weight: 600; }
.ma2-info { display: flex; justify-content: space-between; gap: 12px; padding: 8px 0; border-bottom: 1px solid rgba(122, 160, 210, .12); font-size: 13px; }
.ma2-info span { color: var(--wms-text-2, #b1c2d9); flex: none; }
.ma2-info b { text-align: right; font-weight: 500; word-break: break-all; }
.blue-text { color: #9cd0ff; }
.amber-text { color: #ffd08a; }
.ma2-sec { margin: 14px 0 8px; font-weight: 600; font-size: 14px; }
.ma2-sec small { font-weight: 400; color: var(--wms-text-2, #b1c2d9); font-size: 12px; margin-left: 6px; }
.ma2-grid4 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.ma2-grid4 label, .ma2-grid2 label, .ma2-f { display: block; font-size: 12px; color: var(--wms-text-2, #b1c2d9); }
.ma2-grid4 label span, .ma2-grid2 label span, .ma2-f span { display: block; margin-bottom: 3px; }
.ma2-grid4 b { display: block; color: var(--wms-text, #edf3fc); font-size: 13px; font-weight: 500; padding: 4px 0; }
.ma2-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 8px; }
.ma2-f { margin-bottom: 10px; }
.ma2-hint { font-size: 12px; color: var(--wms-text-2, #b1c2d9); line-height: 1.7; margin: 8px 0; }
.ma2-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.ma2-chip { padding: 7px 12px; border-radius: 999px; border: 1px solid var(--wms-border, #293f60); background: var(--wms-surface-2, #16243a); color: var(--wms-text-2, #b1c2d9); font-size: 13px; }
.ma2-chip.on { border-color: var(--wms-accent, #7ab8ff); color: var(--wms-text, #edf3fc); background: rgba(122, 184, 255, .16); }
.ma2-pick { display: flex; align-items: center; gap: 8px; padding: 9px 0; border-bottom: 1px solid rgba(122, 160, 210, .12); }
.ma2-pick-main { flex: 1; min-width: 0; }
.ma2-pick-main b { display: block; font-size: 14px; }
.ma2-qtyinput { width: 64px !important; text-align: center; min-height: 34px !important; border-radius: 8px; border: 1px solid var(--wms-border, #293f60); background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); }
.ma2-st-row { display: flex; align-items: center; gap: 8px; padding: 9px 0; border-bottom: 1px solid rgba(122, 160, 210, .12); }
.ma2-docline { padding: 9px 0; border-bottom: 1px solid rgba(122, 160, 210, .12); }
.ma2-photo-bar { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
.ma2-photo-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-bottom: 6px; }
.ma2-photo { aspect-ratio: 4 / 3; border-radius: 8px; overflow: hidden; background: var(--wms-surface-2, #16243a); display: flex; align-items: center; justify-content: center; font-size: 11px; color: var(--wms-text-2, #b1c2d9); }
.ma2-photo img { width: 100%; height: 100%; object-fit: cover; display: block; }
</style>
