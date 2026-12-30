<script setup>
// 资产管理 v2（记录驱动）：卡片 = 资产记录（可单件也可一批）；四维描述状况，可随时编辑；
// 「保管人」记录东西在谁手里（默认仓库）；入库单建卡、出库单按数量转出并写原因、盘点单核数量。
import { reactive, ref, computed, watch, onMounted, onUnmounted, onActivated } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import { api, downloadBytes, downloadBlob } from '../api/index.js'
import { compressAssetPhoto, formatKb } from '../core/assetPhoto.js'
import { businessDateKey, businessDateTime, currentBusinessDateKey, toEpochMillis } from '../core/time.js'
import { workbookToBytes } from '../core/excel.js'
import { ledgerRowsToCsv } from '../core/csv.js'
import * as XLSX from 'xlsx'
import {
  LEDGER_CATEGORY_OPTIONS, ledgerCategory, ledgerActionLabel, ledgerTone,
  ledgerQtyText, ledgerCustodianFlow, ledgerDocNo
} from '../core/assetLedger.js'
import {
  ASSET_WAREHOUSE, ASSET_OUT_REASONS, ASSET_DOC_TYPE_UI, ASSET_PERF_UI,
  ASSET_PERF_KEYS, assetPerfLabel, assetPerfTone as assetPerfToneOf
} from '../core/assetDicts.js'
import InfoTip from '../components/InfoTip.vue'

const WAREHOUSE = ASSET_WAREHOUSE
const OUT_REASONS = ASSET_OUT_REASONS
const DOC_TYPE = ASSET_DOC_TYPE_UI
const PERF = ASSET_PERF_UI
const PERF_KEYS = ASSET_PERF_KEYS
const isUninspected = v => v === 'unchecked' || v === 'unable'
const perfText = assetPerfLabel
const perfTone = assetPerfToneOf
const isReviewPending = a => a?.inspection_review_status === 'pending'
const assetPerfText = (k, a) => (k === 'inspection' && isReviewPending(a)) ? '性能待复核' : perfText(k, a[k])
const assetPerfTone = (k, a) => (k === 'inspection' && isReviewPending(a)) ? 'tag-amber' : perfTone(k, a[k])

const SECTIONS = { cards: { title: '资产卡片' }, docs: { title: '资产单据' }, stocktakes: { title: '资产盘点' }, ledger: { title: '资产流水' } }
const tab = computed(() => state.route === 'assets-docs' ? 'docs' : state.route === 'assets-stocktakes' ? 'stocktakes' : state.route === 'assets-ledger' ? 'ledger' : 'cards')
const section = computed(() => SECTIONS[tab.value])
const saving = ref(false)

// ---------------- 数据 ----------------
const data = reactive({
  actor: '', cats: [], items: [], assets: [], docs: [], lines: [], ledger: [], changes: [], photos: [],
  customers: [], suppliers: [], stocktakes: [], stocktakeLines: []
})
const loading = ref(false)
const loadError = ref('')
let loadSeq = 0
async function load () {
  const seq = ++loadSeq
  loading.value = true
  loadError.value = ''
  try {
    const next = await api.assetState()
    if (seq !== loadSeq) return
    if (Array.isArray(next.assets)) {
      next.assets = next.assets.map(a => (isUninspected(a.inspection) && a.func_state !== 'unknown') ? { ...a, func_state: 'unknown' } : a)
    }
    Object.assign(data, next)
  } catch (e) {
    if (seq !== loadSeq) return
    loadError.value = e.message || '资产数据加载失败'
  } finally { if (seq === loadSeq) loading.value = false }
}
watch(() => state.route, r => { closeActionMenu(); if (r.startsWith('assets-') && state.user) load() })
watch(() => state.dataVersion, () => { if (state.user && state.route.startsWith('assets-')) load() })
let activatedOnce = false
onActivated(() => {
  if (!activatedOnce) { activatedOnce = true; return }
  if (state.user && state.route.startsWith('assets-')) load()
})
onMounted(() => {
  load()
  document.addEventListener('keydown', onGlobalKey, true)
  document.addEventListener('scroll', closeActionMenu, true)
  window.addEventListener('resize', closeActionMenu)
})
onUnmounted(() => {
  document.removeEventListener('keydown', onGlobalKey, true)
  document.removeEventListener('scroll', closeActionMenu, true)
  window.removeEventListener('resize', closeActionMenu)
  clearTimeout(copyAssetNoTimer)
  revokeAllPhotoUrls()
})

const assetMap = computed(() => new Map(data.assets.map(a => [Number(a.id), a])))
const catMap = computed(() => new Map(data.cats.map(c => [Number(c.id), c])))
const itemMap = computed(() => new Map(data.items.map(i => [Number(i.id), i])))
const lineMap = computed(() => new Map(data.lines.map(l => [Number(l.id), l])))
const linesByDoc = computed(() => {
  const m = new Map()
  for (const l of data.lines) { const k = Number(l.document_id); if (!m.has(k)) m.set(k, []); m.get(k).push(l) }
  return m
})
const ledgerByAsset = computed(() => {
  const m = new Map()
  for (const l of data.ledger) { const k = Number(l.asset_id); if (!m.has(k)) m.set(k, []); m.get(k).push(l) }
  return m
})
const changesByAsset = computed(() => {
  const m = new Map()
  for (const c of data.changes) { const k = Number(c.asset_id); if (!m.has(k)) m.set(k, []); m.get(k).push(c) }
  return m
})
const stocktakeLinesBySt = computed(() => {
  const m = new Map()
  for (const l of data.stocktakeLines) { const k = Number(l.stocktake_id); if (!m.has(k)) m.set(k, []); m.get(k).push(l) }
  return m
})
const assetOf = id => assetMap.value.get(Number(id))
const catOf = id => catMap.value.get(Number(id))
const linesOfDoc = id => linesByDoc.value.get(Number(id)) || []
const activeCats = computed(() => data.cats.filter(c => Number(c.active) === 1))
const activeItemsOfCat = catId => data.items.filter(i => Number(i.category_id) === Number(catId) && Number(i.active) === 1)
const activeCustomers = computed(() => data.customers.filter(c => c.active === 1))
const activeSuppliers = computed(() => data.suppliers.filter(s => s.active === 1))
const isWarehouse = a => a.custodian === WAREHOUSE
const custodianTone = a => isWarehouse(a) ? 'tag-blue' : 'tag-amber'
const fmtMoney = i => (Number(i || 0) / 10000).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtTime = iso => { if (!iso) return '—'; return businessDateTime(iso) || String(iso) }
const fmtDay = v => {
  if (!v) return '—'
  const s = String(v).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  return businessDateKey(v) || s || '—'
}
const today = computed(() => currentBusinessDateKey(state.server_time || undefined))
const docTypeOf = k => DOC_TYPE[k] || { label: k || '单据', cls: 'tag-gray' }

// ---------------- 卡片列表 ----------------
const view = reactive({ mode: 'group', kw: '', cat: '', custodian: '', expanded: new Set() })
const custodianOptions = computed(() => {
  const set = new Set([WAREHOUSE])
  for (const a of data.assets) if (a.custodian) set.add(a.custodian)
  return [...set]
})
const activeAssets = computed(() => data.assets.filter(a => Number(a.qty) > 0))
const filtered = computed(() => {
  const kw = view.kw.trim().toLowerCase()
  return activeAssets.value.filter(a => {
    if (view.cat && Number(a.category_id) !== Number(view.cat)) return false
    if (view.custodian && a.custodian !== view.custodian) return false
    if (!kw) return true
    return [a.asset_no, a.name, a.sn, a.model, a.brand, a.spec, a.custodian].join(' ').toLowerCase().includes(kw)
  }).sort((x, y) => String(x.asset_no).localeCompare(String(y.asset_no)))
})
const groups = computed(() => {
  const map = new Map()
  for (const a of filtered.value) {
    const k = a.name + '\u0000' + (a.model || '')
    if (!map.has(k)) map.set(k, { key: k, name: a.name, model: a.model || '', items: [] })
    map.get(k).items.push(a)
  }
  const out = [...map.values()]
  out.sort((x, y) => x.name.localeCompare(y.name, 'zh') || x.model.localeCompare(y.model, 'zh'))
  return out
})
function toggleGroup (key) { const s = new Set(view.expanded); s.has(key) ? s.delete(key) : s.add(key); view.expanded = s }
const groupQty = g => g.items.reduce((s, a) => s + Number(a.qty), 0)
const stats = computed(() => {
  const list = activeAssets.value
  const totalQty = list.reduce((s, a) => s + Number(a.qty), 0)
  const whQty = list.filter(isWarehouse).reduce((s, a) => s + Number(a.qty), 0)
  return {
    cards: list.length, totalQty, warehouseQty: whQty, externalQty: totalQty - whQty,
    warehouseCards: list.filter(isWarehouse).length, externalCards: list.filter(a => !isWarehouse(a)).length,
    value: list.reduce((s, a) => s + Number(a.price_i) * Number(a.qty), 0)
  }
})
const selectedIds = ref([])
const selectedAssets = computed(() => selectedIds.value.map(id => assetOf(id)).filter(Boolean))
const selectedWarehouse = computed(() => selectedAssets.value.length > 0 && selectedAssets.value.every(a => isWarehouse(a) && Number(a.qty) > 0))
function isSel (id) { return selectedIds.value.includes(Number(id)) }
function toggleSel (id, on) { const n = Number(id); selectedIds.value = on ? [...new Set([...selectedIds.value, n])] : selectedIds.value.filter(x => x !== n) }
function toggleAll (on) { selectedIds.value = on ? filtered.value.map(a => Number(a.id)) : [] }
watch(() => [view.mode, view.kw, view.cat, view.custodian], () => { selectedIds.value = [] })
function rangeText (g) {
  if (g.items.length === 1) return g.items[0].asset_no
  const first = String(g.items[0].asset_no)
  const prefix = first.split('-').slice(0, -1).join('-')
  const last = String(g.items[g.items.length - 1].asset_no).split('-').pop()
  return `${prefix} ${first.split('-').pop()}–${last}`
}

// ---------------- 弹窗层级栈 ----------------
const assetLayerStack = ref([])
function raiseAssetLayer (key) { assetLayerStack.value = [...assetLayerStack.value.filter(k => k !== key), key] }
function dropAssetLayer (key) { assetLayerStack.value = assetLayerStack.value.filter(k => k !== key) }
function isFrontAssetLayer (key) { return assetLayerStack.value[assetLayerStack.value.length - 1] === key }
// 独立 confirm/dialog 由主系统全局层处理；这里只管理资产内部弹层。

// ---------------- 卡片弹窗 ----------------
const cardId = ref(null)
const cardEditing = ref(false)
const editForm = reactive({ model: '', sn: '', brand: '', spec: '', price: '', remark: '', appearance: '', func_state: '', inspection: '', accessories: '', reason: '' })
const cardAsset = computed(() => (cardId.value ? assetOf(cardId.value) : null))
const cardError = ref('')
const reviewNote = ref('')
const reviewSaving = ref(false)
const copiedAssetNo = ref(false)
let copyAssetNoTimer = null
function onPerfChange (target, k) {
  if (k === 'inspection') {
    if (isUninspected(target.inspection)) target.func_state = 'unknown'
    else if (target.func_state === 'runnable' && target.inspection !== 'ok') target.func_state = 'unknown'
  }
  if (k === 'func_state' && target.func_state === 'runnable' && target.inspection !== 'ok') target.func_state = 'unknown'
}
function assetPriceError (raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return '金额格式不正确：请输入非负数字，最多 2 位小数（如 299.00）'
  const [intPart, fracPart = ''] = text.split('.')
  if (intPart.length + fracPart.length > 13) return '金额超出系统可处理上限'
  const cents = BigInt(intPart) * 100n + BigInt((fracPart + '00').slice(0, 2))
  if (cents * 100n > BigInt(Number.MAX_SAFE_INTEGER)) return '金额超出系统可处理上限'
  return ''
}
function openCard (id) {
  const n = Number(id)
  if (!assetOf(n)) return
  cardId.value = n
  cardEditing.value = false
  viewerId.value = null
  cardError.value = ''
  reviewNote.value = ''
  raiseAssetLayer('card')
}
function closeCard () { cardId.value = null; cardEditing.value = false; viewerId.value = null; dropAssetLayer('card') }
async function confirmInspectionReview () {
  const a = cardAsset.value
  if (!a || reviewSaving.value) return
  const note = reviewNote.value.trim()
  if (note.length < 2) return actions.notify('error', '请填写复核依据或核对说明（至少 2 个字）')
  reviewSaving.value = true
  try {
    const r = await api.reviewAssetInspection(a.id, { result: 'confirmed', note })
    await load()
    reviewNote.value = ''
    actions.notify('ok', `已确认 ${a.asset_no} 的质检复核依据：${r.reviewed_by} · ${r.reviewed_at_text}`)
  } catch (e) { actions.notify('error', e.message) } finally { reviewSaving.value = false }
}
function startEdit () {
  const a = cardAsset.value
  if (!a) return
  Object.assign(editForm, {
    model: a.model || '', sn: a.sn || '', brand: a.brand || '', spec: a.spec || '',
    price: (Number(a.price_i) / 10000).toFixed(2), remark: a.remark || '',
    appearance: a.appearance, func_state: isUninspected(a.inspection) ? 'unknown' : a.func_state,
    inspection: a.inspection, accessories: a.accessories, reason: ''
  })
  cardEditing.value = true
}
async function saveEdit () {
  if (saving.value) return
  const a = cardAsset.value
  if (!a) return
  const priceErr = assetPriceError(editForm.price)
  if (priceErr) return actions.notify('error', priceErr)
  const set = {
    model: editForm.model, sn: editForm.sn, brand: editForm.brand, spec: editForm.spec,
    price: editForm.price, remark: editForm.remark,
    appearance: editForm.appearance, func_state: editForm.func_state,
    inspection: editForm.inspection, accessories: editForm.accessories
  }
  saving.value = true
  try {
    const r = await api.updateAsset(a.id, set, editForm.reason)
    cardEditing.value = false
    await load()
    actions.notify('ok', r.changed ? `已保存 ${r.changed} 项改动，履历已记录` : '没有改动')
  } catch (e) { actions.notify('error', e.message) } finally { saving.value = false }
}
async function copyAssetNo () {
  const text = cardAsset.value?.asset_no
  if (!text) return
  let ok = false
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true } } catch { ok = false }
  if (!ok) {
    try {
      const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.top = '-1000px'; ta.style.opacity = '0'
      document.body.appendChild(ta); ta.select(); ok = document.execCommand('copy'); document.body.removeChild(ta)
    } catch { ok = false }
  }
  if (ok) { copiedAssetNo.value = true; clearTimeout(copyAssetNoTimer); copyAssetNoTimer = setTimeout(() => { copiedAssetNo.value = false }, 1600) } else actions.notify('error', `复制失败，请手动选中资产编号：${text}`)
}

// ---------------- 卡片照片 ----------------
const photoCache = reactive({})
const photoBusy = ref('')
const photoInput = ref(null)
const viewerId = ref(null)
const cardPhotos = computed(() => (cardAsset.value ? data.photos.filter(p => Number(p.asset_id) === Number(cardAsset.value.id)) : []))
const photoEntry = id => photoCache[Number(id)] || null
const viewerPhoto = computed(() => cardPhotos.value.find(p => Number(p.id) === Number(viewerId.value)) || null)
const viewerIndex = computed(() => cardPhotos.value.findIndex(p => Number(p.id) === Number(viewerId.value)))
function revokeAllPhotoUrls () { for (const k of Object.keys(photoCache)) { if (photoCache[k]?.url) URL.revokeObjectURL(photoCache[k].url); delete photoCache[k] } }
async function syncPhotoBlobs () {
  const ids = new Set(cardPhotos.value.map(p => Number(p.id)))
  for (const k of Object.keys(photoCache)) { if (!ids.has(Number(k))) { if (photoCache[k]?.url) URL.revokeObjectURL(photoCache[k].url); delete photoCache[k] } }
  await Promise.all([...ids].map(async id => {
    if (photoCache[id]) return
    photoCache[id] = { url: '', loading: true, error: '' }
    try { const blob = await api.assetPhotoBlob(id); const cur = photoCache[id]; if (!cur) return; cur.url = URL.createObjectURL(blob); cur.loading = false } catch (e) { const cur = photoCache[id]; if (cur) { cur.loading = false; cur.error = e.message || '照片加载失败' } }
  }))
}
watch(() => cardPhotos.value.map(p => p.id).join(','), () => { syncPhotoBlobs() })
function pickPhoto () { if (!isAdmin.value || photoBusy.value) return; const el = photoInput.value; if (el) el.click() }
function blobToDataUrl (blob) { return new Promise((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result || '')); fr.onerror = () => reject(new Error('照片读取失败')); fr.readAsDataURL(blob) }) }
async function onPhotoPicked (e) {
  const input = e?.target; const file = input?.files?.[0]; if (input) input.value = ''
  if (!file || !cardAsset.value || photoBusy.value) return
  const assetId = cardAsset.value.id
  photoBusy.value = '正在压缩照片…'
  try {
    const out = await compressAssetPhoto(file)
    photoBusy.value = `正在上传照片（${formatKb(out.blob.size)}）…`
    const dataUrl = await blobToDataUrl(out.blob)
    await api.uploadAssetPhoto({ assetId, data: dataUrl, name: out.name, width: out.width, height: out.height })
    await load(); actions.notify('ok', `照片已上传（压缩后 ${formatKb(out.blob.size)}）`)
  } catch (err) { actions.notify('error', err.message || '照片上传失败') } finally { photoBusy.value = '' }
}
async function deletePhoto (id) {
  if (!isAdmin.value || photoBusy.value) return
  const p = cardPhotos.value.find(x => Number(x.id) === Number(id)); if (!p) return
  const yes = await actions.confirmDialog({ title: '删除这张资产照片？', message: `将从「${cardAsset.value?.name || '该资产'}」的资产卡片中删除照片「${p.original_name || '资产照片'}」（${formatKb(p.size)}）。`, detail: ['删除后无法恢复；其他照片、资产资料与履历不受影响。', '删除操作会写入审计日志，操作人可追溯。'], confirmText: '确认删除', cancelText: '取消', danger: true })
  if (!yes) return
  photoBusy.value = '正在删除照片…'
  try { await api.deleteAssetPhoto(id); if (Number(viewerId.value) === Number(id)) viewerId.value = null; await load(); actions.notify('ok', '资产照片已删除') } catch (err) { actions.notify('error', err.message || '照片删除失败') } finally { photoBusy.value = '' }
}
function openViewer (id) { viewerId.value = Number(id) }
function closeViewer () { viewerId.value = null }
function stepViewer (delta) { const i = viewerIndex.value + delta; if (i < 0 || i >= cardPhotos.value.length) return; viewerId.value = cardPhotos.value[i].id }

// ---------------- 列表行「操作」弹出菜单 ----------------
// 展开明细与逐张视图每行只保留一个“操作”按钮；菜单 fixed 定位挂在页面根节点，不受表格滚动容器裁剪。
const actionMenu = reactive({ open: false, assetId: null, top: 0, left: 0 })
const actionMenuAsset = computed(() => (actionMenu.assetId == null ? null : assetOf(actionMenu.assetId) || null))
function isActionMenuFor (id) { return actionMenu.open && Number(actionMenu.assetId) === Number(id) }
function closeActionMenu () { if (actionMenu.open) { actionMenu.open = false; actionMenu.assetId = null } }
function toggleActionMenu (ev, a) {
  if (!a) return
  if (isActionMenuFor(a.id)) { closeActionMenu(); return }
  const rect = ev.currentTarget.getBoundingClientRect()
  const menuWidth = 172
  const menuHeight = 170
  let left = rect.right - menuWidth
  if (left < 8) left = 8
  if (left + menuWidth > window.innerWidth - 8) left = window.innerWidth - menuWidth - 8
  let top = rect.bottom + 6
  if (top + menuHeight > window.innerHeight - 8) top = Math.max(8, rect.top - menuHeight - 6)
  Object.assign(actionMenu, { open: true, assetId: Number(a.id), left: Math.round(left), top: Math.round(top) })
}
function onActionMenuPick (kind) {
  const a = actionMenuAsset.value
  if (!a) { closeActionMenu(); return }
  closeActionMenu()
  if (kind === 'view') openCard(a.id)
  else if (kind === 'edit') { openCard(a.id); startEdit() }
  else if (kind === 'out') { if (!isWarehouse(a)) return; openOutbound([a.id]) }
  else if (kind === 'return') { if (isWarehouse(a)) return; openReturn(a) }
}
function onGlobalKey (e) {
  if (e.key === 'Escape' && actionMenu.open) { e.preventDefault(); closeActionMenu(); return }
  if (!viewerId.value) return
  if (e.key === 'Escape') { e.preventDefault(); viewerId.value = null }
  else if (e.key === 'ArrowLeft') stepViewer(-1)
  else if (e.key === 'ArrowRight') stepViewer(1)
}

// ---------------- 履历 ----------------
function timelineOf (id) {
  const out = []
  for (const l of ledgerByAsset.value.get(Number(id)) || []) {
    let text = ''; let cls = ''
    const a = assetOf(id)
    const delta = Number(l.qty_delta || 0)
    if (l.action === 'create') {
      text = `入库 ${delta} 件，保管人「${l.to_custodian || WAREHOUSE}」`
    } else if (l.action === 'out') {
      if (delta < 0) text = `部分出库 ${-delta} 件，剩余 ${a ? a.qty : ''} 件仍在${l.to_custodian || WAREHOUSE}`
      else text = `出库，保管人「${l.from_custodian || '—'}」→「${l.to_custodian || '—'}」`
    } else if (l.action === 'out_split') {
      text = `出库拆出 ${delta} 件，保管人「${l.to_custodian}」`
    } else if (l.action === 'return') {
      text = `收回（数量不变），保管人「${l.from_custodian}」→「${l.to_custodian || WAREHOUSE}」`
    } else if (l.action === 'stocktake_gain') {
      text = `盘盈 ${delta} 件`
    } else if (l.action === 'stocktake_loss') {
      text = `盘亏 ${-delta} 件`; cls = 'void'
    } else text = ''
    if (!text) continue
    if (l.note && l.action !== 'create' && l.action !== 'out' && l.action !== 'out_split') text += `　（${l.note}）`
    out.push({ at: l.at, at_text: l.at_text, text, cls, actor: l.actor, docId: l.document_id })
  }
  for (const c of changesByAsset.value.get(Number(id)) || []) {
    out.push({ at: c.at, at_text: c.at_text, cls: 'edit', actor: c.actor, docId: null, text: `${c.field}：${c.old_value || '空'} → ${c.new_value || '空'}${c.reason ? '　（' + c.reason + '）' : ''}` })
  }
  const review = assetOf(id)
  if (review?.inspection_review_status === 'confirmed' && review.inspection_reviewed_at_ms) {
    out.push({
      at: review.inspection_reviewed_at_ms, at_text: review.inspection_reviewed_at_text,
      cls: 'edit', actor: review.inspection_reviewed_by, docId: null,
      text: `质检复核已确认：${review.inspection_review_note || '已核对依据'}`
    })
  }
  return out.sort((x, y) => toEpochMillis(y.at) - toEpochMillis(x.at))
}
const cardTimeline = computed(() => (cardAsset.value ? timelineOf(cardAsset.value.id) : []))

// ---------------- 通用弹窗 ----------------
const dialog = ref(null) // { kind: 'docIn'|'docOut'|'return'|'newStocktake'|'stocktake' }
const dlgErr = ref('')
function openDialog (kind, extra = {}) { dlgErr.value = ''; dialog.value = { kind, ...extra } }
function closeDialog () { dialog.value = null; dlgErr.value = '' }
function dlgError (msg) { dlgErr.value = msg }

// ---------------- 入库单（新资产唯一入口） ----------------
let inLineSeq = 0
const inForm = reactive({ partnerId: '', note: '', lines: [] })
function blankInboundLine () {
  const cat = activeCats.value[0]
  const items = cat ? activeItemsOfCat(cat.id) : []
  const first = items[0]
  return {
    key: ++inLineSeq, catId: cat ? cat.id : '', itemId: first?.id || '', model: '', sn: '', brand: '', spec: first?.spec || '',
    qty: '1', acquiredAt: today.value, priceYuan: '',
    appearance: 'intact', func_state: 'unknown', inspection: 'unchecked', accessories: 'complete', remark: ''
  }
}
function openInbound () {
  if (!activeCats.value.length) return actions.notify('error', '还没有活跃的资产类别，请先到「基础资料 → 资产类别」维护')
  Object.assign(inForm, { partnerId: '', note: '', lines: [blankInboundLine()] })
  openDialog('docIn')
}
function addInboundLine () { inForm.lines.push(blankInboundLine()) }
function removeInboundLine (i) { if (inForm.lines.length <= 1) return; inForm.lines.splice(i, 1) }
function onInboundCat (line) { const items = activeItemsOfCat(line.catId); line.itemId = items[0]?.id || ''; line.spec = items[0]?.spec || '' }
function onInboundItem (line) { const it = itemMap.value.get(Number(line.itemId)); line.spec = it?.spec || '' }
const inboundAbbr = line => itemMap.value.get(Number(line.itemId))?.abbr || ''
const inboundPreview = line => {
  const cat = catOf(line.catId); const abbr = inboundAbbr(line); const yy = String(line.acquiredAt || today.value).slice(2, 4)
  return (cat && abbr) ? `${cat.code}-${abbr}-${yy}-####` : '—'
}
async function submitInbound () {
  if (saving.value) return
  if (!inForm.lines.length) return dlgError('请至少添加一行资产')
  for (let i = 0; i < inForm.lines.length; i++) {
    const l = inForm.lines[i]
    if (!l.itemId) return dlgError(`第 ${i + 1} 行：请选择资产名称（没有活跃名称请先到「基础资料 → 资产类别」维护）`)
    if (!/^\d+$/.test(String(l.qty).trim()) || Number(l.qty) < 1) return dlgError(`第 ${i + 1} 行：数量必须是大于 0 的整数`)
    if (!l.acquiredAt) return dlgError(`第 ${i + 1} 行：请选择购入日期`)
    const pe = assetPriceError(l.priceYuan); if (pe) return dlgError(`第 ${i + 1} 行：${pe}`)
  }
  saving.value = true
  try {
    const payload = {
      docType: 'ZCRK',
      partnerId: inForm.partnerId ? Number(inForm.partnerId) : undefined,
      note: inForm.note.trim(),
      lines: inForm.lines.map(l => ({
        itemId: Number(l.itemId), qty: Number(String(l.qty).trim()), model: l.model, sn: l.sn, brand: l.brand, spec: l.spec,
        acquiredAt: l.acquiredAt, priceYuan: l.priceYuan,
        appearance: l.appearance, func_state: l.func_state, inspection: l.inspection, accessories: l.accessories, remark: l.remark
      }))
    }
    const r = await api.createAssetDoc(payload)
    closeDialog(); await load()
    actions.notify('ok', `资产入库单 ${r.doc.doc_no} 已确认：新建 ${r.doc.count} 张卡，共 ${r.doc.total_qty} 件`)
  } catch (e) { dlgError(e.message) } finally { saving.value = false }
}

// ---------------- 出库单 ----------------
const outForm = reactive({ reason: '领用', partnerId: '', recipient: '', note: '', kw: '' })
const outSel = reactive({}) // assetId -> qty string
const openOutbound = (preselected = []) => {
  const cands = activeAssets.value.filter(isWarehouse)
  if (!cands.length) return actions.notify('error', '当前没有保管人为「仓库」的资产可供出库')
  Object.assign(outForm, { reason: '领用', partnerId: '', recipient: '', note: '', kw: '' })
  for (const k of Object.keys(outSel)) delete outSel[k]
  for (const id of preselected.map(Number)) {
    const a = assetOf(id)
    if (a && isWarehouse(a) && Number(a.qty) > 0) outSel[id] = '1'
  }
  openDialog('docOut')
}
watch(() => outForm.reason, r => {
  if (r === '报废') { if (!outForm.recipient || outForm.recipient === '领用' || outForm.recipient === '退供') outForm.recipient = '报废' }
  else if (r === '退供') { if (!outForm.recipient || outForm.recipient === '报废' || outForm.recipient === '领用') outForm.recipient = '退供' }
  else if (r === '领用') { if (outForm.recipient === '报废' || outForm.recipient === '退供') outForm.recipient = '' }
})
const outCandidates = computed(() => {
  const kw = outForm.kw.trim().toLowerCase()
  return activeAssets.value.filter(isWarehouse).filter(a => !kw || [a.asset_no, a.name, a.model, a.sn, a.brand].join(' ').toLowerCase().includes(kw))
})
const outPicked = computed(() => Object.keys(outSel).map(Number).map(id => assetOf(id)).filter(Boolean))
function outToggle (id, on) { const n = Number(id); if (on) { if (!outSel[n]) outSel[n] = '1' } else delete outSel[n] }
function outQtyError (a) {
  if (!a) return ''
  const t = String(outSel[a.id] ?? '').trim()
  if (!/^\d+$/.test(t) || Number(t) < 1) return '请输入大于 0 的整数'
  if (Number(t) > Number(a.qty)) return `最多 ${a.qty}`
  return ''
}
async function submitOutbound () {
  if (saving.value) return
  const picked = outPicked.value
  if (!picked.length) return dlgError('请勾选至少一张要出库的资产卡片')
  for (const a of picked) { const e = outQtyError(a); if (e) return dlgError(`${a.asset_no}（${a.name}）：${e}`) }
  if (outForm.reason === '销售') { if (!outForm.partnerId) return dlgError('销售出库必须选择客户') }
  else {
    if (outForm.reason === '领用' && !outForm.recipient.trim()) return dlgError('领用出库必须填写领用人（即保管人）')
    if (outForm.reason === '其他' && !outForm.recipient.trim()) return dlgError('原因选「其他」时必须填写保管人去向')
  }
  saving.value = true
  try {
    const payload = {
      docType: 'ZCCK', outReason: outForm.reason, note: outForm.note.trim(),
      lines: picked.map(a => ({ assetId: Number(a.id), qty: Number(String(outSel[a.id]).trim()) }))
    }
    if (outForm.reason === '销售') payload.partnerId = Number(outForm.partnerId)
    else payload.recipient = outForm.recipient.trim()
    const r = await api.createAssetDoc(payload)
    closeDialog(); selectedIds.value = []; await load()
    actions.notify('ok', `资产出库单 ${r.doc.doc_no} 已确认：出库 ${r.doc.total_qty} 件，保管人「${r.doc.recipient}」`)
  } catch (e) { dlgError(e.message) } finally { saving.value = false }
}

// ---------------- 收回 ----------------
const returnForm = reactive({ note: '' })
function openReturn (a) {
  if (!a) return
  returnForm.note = ''
  openDialog('return', { assetId: Number(a.id), assetNo: a.asset_no, custodian: a.custodian, qty: a.qty, name: a.name })
}
async function submitReturn () {
  if (saving.value) return
  saving.value = true
  try {
    const r = await api.returnAsset(dialog.value.assetId, { note: returnForm.note.trim() })
    closeDialog(); await load(); actions.notify('ok', `${r.asset_no} 已收回仓库（${r.qty} 件），保管人改为「仓库」`)
  } catch (e) { dlgError(e.message) } finally { saving.value = false }
}

// ---------------- 单据列表 / 详情（单据不可作废） ----------------
const docFilter = reactive({ kw: '', type: '', outReason: '', partnerId: '', creator: '', from: '', to: '' })
const docFilterActive = computed(() => Object.values(docFilter).some(v => String(v ?? '').trim() !== ''))
const resetDocsFilter = () => Object.assign(docFilter, { kw: '', type: '', outReason: '', partnerId: '', creator: '', from: '', to: '' })
const docPartnerOptions = computed(() => {
  const m = new Map()
  for (const d of data.docs) {
    if (d.partner_id == null || !d.partner_name) continue
    if (!m.has(Number(d.partner_id))) m.set(Number(d.partner_id), { id: Number(d.partner_id), name: d.partner_name, kind: d.doc_type === 'ZCRK' ? '供应商' : '客户' })
  }
  return [...m.values()].sort((a, b) => a.kind.localeCompare(b.kind, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN'))
})
const docCreatorOptions = computed(() => [...new Set(data.docs.map(d => String(d.created_by || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN')))
const docsDay = d => businessDateKey(d.created_at) || ''
const filteredDocs = computed(() => {
  const kw = docFilter.kw.trim().toLowerCase()
  return data.docs.filter(d => {
    if (docFilter.type && d.doc_type !== docFilter.type) return false
    if (docFilter.outReason && !(d.doc_type === 'ZCCK' && d.out_reason === docFilter.outReason)) return false
    if (docFilter.partnerId && Number(d.partner_id) !== Number(docFilter.partnerId)) return false
    if (docFilter.creator && String(d.created_by || '') !== docFilter.creator) return false
    const day = docsDay(d)
    if (docFilter.from && day < docFilter.from) return false
    if (docFilter.to && day > docFilter.to) return false
    if (!kw) return true
    const assetText = linesOfDoc(d.id).map(l => {
      const a = assetOf(l.asset_id); const split = assetOf(l.split_asset_id)
      return [a?.asset_no, a?.name, split?.asset_no, split?.name].filter(Boolean).join(' ')
    }).join(' ')
    const hay = [d.doc_no, d.note, d.recipient, d.partner_name, d.created_by, d.out_reason, docTypeOf(d.doc_type).label, assetText].join(' ').toLowerCase()
    return hay.includes(kw)
  })
})
const docId = ref(null)
const docDetail = computed(() => (docId.value ? data.docs.find(d => Number(d.id) === Number(docId.value)) : null))
const docLines = computed(() => (docDetail.value ? linesOfDoc(docDetail.value.id) : []))
function openDocDetail (id) { const n = Number(id); if (!data.docs.some(d => Number(d.id) === n)) return; docId.value = n; raiseAssetLayer('doc') }
function closeDocDetail () { docId.value = null; dropAssetLayer('doc') }
function outQtyOfLine (l) {
  if (l.split_asset_id) return Number(l.before_qty) - Number(l.after_qty)
  if (l.before_custodian !== l.after_custodian) return Number(l.before_qty)
  return Number(l.before_qty) - Number(l.after_qty)
}
// ---------------- 盘点 ----------------
const newStForm = reactive({ scopeType: 'all', scopeId: '', note: '' })
function openNewStocktake () { Object.assign(newStForm, { scopeType: 'all', scopeId: '', note: '' }); openDialog('newStocktake') }
async function submitNewStocktake () {
  if (saving.value) return
  if (newStForm.scopeType !== 'all' && !newStForm.scopeId) return dlgError('请选择要盘点的分类')
  saving.value = true
  try {
    const r = await api.createAssetStocktake({ scopeType: newStForm.scopeType, scopeId: newStForm.scopeType === 'all' ? undefined : Number(newStForm.scopeId), note: newStForm.note.trim() })
    closeDialog(); await load()
    actions.notify('ok', `盘点单 ${r.stocktake.doc_no} 已生成，共 ${r.stocktake.lines} 项`)
    openStocktake(r.stocktake.id)
  } catch (e) { dlgError(e.message) } finally { saving.value = false }
}
const stWork = reactive({ id: null, docNo: '', status: 'draft', scopeLabel: '', note: '', rows: [] })
function openStocktake (id) {
  const st = data.stocktakes.find(s => Number(s.id) === Number(id)); if (!st) return
  const lines = stocktakeLinesBySt.value.get(Number(id)) || []
  Object.assign(stWork, {
    id: Number(st.id), docNo: st.doc_no, status: st.status, scopeLabel: st.scope_label, note: st.note || '',
    rows: lines.map(l => ({ lineId: Number(l.id), assetId: Number(l.asset_id), asset_no: l.asset_no, name: l.name, book_qty: Number(l.book_qty), book_custodian: l.book_custodian, actual: l.actual_qty == null ? '' : String(l.actual_qty), remark: l.remark || '' }))
  })
  openDialog('stocktake', { stocktakeId: Number(id) })
}
const stEditable = computed(() => dialog.value?.kind === 'stocktake' && stWork.status === 'draft' && isAdmin.value)
function stDiff (row) {
  if (String(row.actual).trim() === '' || !/^\d+$/.test(String(row.actual).trim())) return null
  return Number(row.actual) - Number(row.book_qty)
}
function stDiffText (row) { const d = stDiff(row); if (d === null) return '未盘'; if (d === 0) return '相符'; return d > 0 ? `盘盈 ${d} 件` : `盘亏 ${-d} 件` }
async function saveStocktakeDraft (silent = false) {
  const payload = { note: stWork.note, counts: stWork.rows.map(r => ({ lineId: r.lineId, actualQty: String(r.actual).trim() === '' ? null : String(r.actual).trim(), remark: r.remark })) }
  await api.saveAssetStocktake(stWork.id, payload)
  if (!silent) { await load(); actions.notify('ok', '盘点草稿已保存') }
}
async function saveStocktakeClick () { if (saving.value) return; saving.value = true; try { await saveStocktakeDraft(false) } catch (e) { dlgError(e.message) } finally { saving.value = false } }
async function confirmStocktakeClick () {
  if (saving.value) return
  const bad = stWork.rows.find(r => String(r.actual).trim() === '' || !/^\d+$/.test(String(r.actual).trim()))
  if (bad) return dlgError(`「${bad.name} ${bad.asset_no}」的实盘数量还没填好（须为非负整数）`)
  saving.value = true
  try {
    await saveStocktakeDraft(true)
    const r = await api.confirmAssetStocktake(stWork.id)
    closeDialog(); await load(); actions.notify('ok', `盘点单 ${r.stocktake.doc_no} 已确认：盘盈 ${r.stocktake.gain} 件，盘亏 ${r.stocktake.loss} 件`)
  } catch (e) { dlgError(e.message) } finally { saving.value = false }
}
async function deleteDraftStocktake () {
  if (!dialog.value?.stocktakeId || saving.value) return
  const yes = await actions.confirmDialog({ title: '删除这张盘点草稿？', message: `盘点单 ${stWork.docNo} 尚未确认，删除后已填实盘数量不保留。`, confirmText: '删除草稿', cancelText: '取消', danger: true })
  if (!yes) return
  saving.value = true
  try { await api.deleteAssetStocktake(stWork.id); closeDialog(); await load(); actions.notify('ok', '盘点草稿已删除') } catch (e) { dlgError(e.message) } finally { saving.value = false }
}
function stocktakeOf (id) { return data.stocktakes.find(s => Number(s.id) === Number(id)) }
function stDiffCount (st) { return (stocktakeLinesBySt.value.get(Number(st.id)) || []).filter(l => l.actual_qty != null && Number(l.actual_qty) !== Number(l.book_qty)).length }
function stCounted (st) { return (stocktakeLinesBySt.value.get(Number(st.id)) || []).filter(l => l.actual_qty != null).length }
function stLineQtyText (st) { const lines = stocktakeLinesBySt.value.get(Number(st.id)) || []; const g = lines.filter(l => l.actual_qty != null && Number(l.actual_qty) > Number(l.book_qty)).reduce((s, l) => s + Number(l.actual_qty) - Number(l.book_qty), 0); const l = lines.filter(l => l.actual_qty != null && Number(l.actual_qty) < Number(l.book_qty)).reduce((s, l) => s + Number(l.book_qty) - Number(l.actual_qty), 0); return { gain: g, loss: l } }

// ---------------- 资产流水（asset_ledger 只追加流水查询） ----------------
const ledgerView = reactive({ kw: '', category: '', catId: '', custodian: '', actor: '', from: '', to: '', page: 1, pageSize: 50 })
const ledgerDay = l => businessDateKey(l.at) || ''
const ledgerLine = l => lineMap.value.get(Number(l.line_id)) || null
const ledgerAsset = l => assetOf(l.asset_id) || null
const ledgerDocOf = l => ledgerDocNo(l, data.docs, data.stocktakes)
const ledgerQty = l => ledgerQtyText(l, ledgerLine(l), ledgerAsset(l))
const ledgerCustodianOptions = computed(() => {
  const names = new Set()
  for (const a of data.assets) { const s = String(a.custodian || '').trim(); if (s) names.add(s) }
  for (const l of data.ledger) { for (const s of [l.from_custodian, l.to_custodian]) { const t = String(s || '').trim(); if (t) names.add(t) } }
  return [...names].sort((a, b) => (a === WAREHOUSE ? -1 : b === WAREHOUSE ? 1 : a.localeCompare(b, 'zh-CN')))
})
const ledgerActorOptions = computed(() => [...new Set(data.ledger.map(l => String(l.actor || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN')))
const filteredLedger = computed(() => {
  const kw = ledgerView.kw.trim().toLowerCase()
  return data.ledger.filter(l => {
    if (ledgerView.category && ledgerCategory(l) !== ledgerView.category) return false
    const a = ledgerAsset(l)
    if (ledgerView.catId && Number(a?.category_id) !== Number(ledgerView.catId)) return false
    if (ledgerView.custodian && l.from_custodian !== ledgerView.custodian && l.to_custodian !== ledgerView.custodian) return false
    if (ledgerView.actor && String(l.actor || '') !== ledgerView.actor) return false
    const day = ledgerDay(l)
    if (ledgerView.from && day < ledgerView.from) return false
    if (ledgerView.to && day > ledgerView.to) return false
    if (!kw) return true
    const hay = [a?.asset_no, a?.name, a?.model, a?.sn, catOf(a?.category_id)?.name, l.actor, l.note, ledgerDocOf(l), ledgerActionLabel(l), l.from_custodian, l.to_custodian].join(' ').toLowerCase()
    return hay.includes(kw)
  }).sort((a, b) => toEpochMillis(b.at) - toEpochMillis(a.at) || Number(b.id) - Number(a.id))
})
const ledgerSummary = computed(() => {
  let inbound = 0, outbound = 0, gain = 0, loss = 0
  const visible = new Set(filteredLedger.value.map(l => Number(l.id)))
  for (const l of filteredLedger.value) {
    const d = Number(l.qty_delta || 0)
    if (l.action === 'create' && d > 0) inbound += d
    else if (l.action === 'out') {
      if (d < 0) outbound += -d
      else { const q = Number(ledgerLine(l)?.before_qty); if (Number.isFinite(q) && q > 0) outbound += q }
    } else if (l.action === 'out_split' && d > 0) {
      // 同一出库明细的源行（action=out）与拆出行同时命中筛选时只算源行，避免重复；
      // 若筛选只留下拆出行（如按保管人张三），则按拆出数量计入出库合计，避免明明有出库却显示 0 件。
      const sourceVisible = filteredLedger.value.some(s => s.action === 'out' && Number(s.document_id) === Number(l.document_id) && Number(s.line_id) === Number(l.line_id) && visible.has(Number(s.id)))
      if (!sourceVisible) outbound += d
    } else if (l.action === 'stocktake_gain') gain += d
    else if (l.action === 'stocktake_loss') loss += -d
  }
  return { count: filteredLedger.value.length, inbound, outbound, gain, loss }
})
const ledgerPageCount = computed(() => Math.max(1, Math.ceil(filteredLedger.value.length / ledgerView.pageSize)))
const pagedLedger = computed(() => filteredLedger.value.slice((ledgerView.page - 1) * ledgerView.pageSize, ledgerView.page * ledgerView.pageSize))
watch(() => [ledgerView.kw, ledgerView.category, ledgerView.catId, ledgerView.custodian, ledgerView.actor, ledgerView.from, ledgerView.to], () => { ledgerView.page = 1 })
watch(ledgerPageCount, n => { if (ledgerView.page > n) ledgerView.page = n })
function resetLedgerFilter () { Object.assign(ledgerView, { kw: '', category: '', catId: '', custodian: '', actor: '', from: '', to: '', page: 1 }) }
function ledgerDocClickable (l) { return l.document_id != null && data.docs.some(d => Number(d.id) === Number(l.document_id)) }
function openLedgerDoc (l) {
  if (ledgerDocClickable(l)) return openDocDetail(Number(l.document_id))
  if (l.stocktake_id != null) { const st = stocktakeOf(l.stocktake_id); if (st) openStocktake(st.id) }
}
function ledgerStocktakeClickable (l) { return l.document_id == null && l.stocktake_id != null && !!stocktakeOf(l.stocktake_id) }
function ledgerExportTable () {
  const header = ['时间', '单据号/来源', '资产名称', '资产编号', '业务类型', '数量（不含正负号，方向见业务类型）', '保管人', '操作人', '备注']
  const rows = filteredLedger.value.map(l => {
    const a = ledgerAsset(l)
    return [l.at_text, ledgerDocOf(l) || '—', a?.name || '', a?.asset_no || '', ledgerActionLabel(l), ledgerQty(l), ledgerCustodianFlow(l), l.actor || '', l.note || '']
  })
  return { header, rows }
}
async function exportLedgerCsv () {
  const { header, rows } = ledgerExportTable()
  const csv = ledgerRowsToCsv(header, rows)
  try {
    // 统一走 downloadBlob：App 内只在原生确认落盘后返回；普通浏览器最多确认已交给浏览器。
    // 不再直接 a.click()，否则 App 的 <a download> 钩子还会另行弹一次结果，且失败时前端已先报了成功。
    const receipt = await downloadBlob(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `资产流水-${today.value}.csv`
    )
    actions.notify('ok', receipt.confirmed
      ? `已保存当前筛选的 ${rows.length} 条资产流水`
      : `已发起下载当前筛选的 ${rows.length} 条资产流水，请在浏览器下载列表查看`)
  } catch (e) {
    actions.notify('error', `导出资产流水 CSV 失败：${e?.message || '未知错误'}`)
  }
}
async function exportLedgerExcel () {
  const { header, rows } = ledgerExportTable()
  try {
    const ws = XLSX.utils.aoa_to_sheet([header, ...rows])
    ws['!cols'] = [{ wch: 20 }, { wch: 24 }, { wch: 18 }, { wch: 18 }, { wch: 10 }, { wch: 24 }, { wch: 16 }, { wch: 16 }, { wch: 32 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, '资产流水')
    await downloadBytes(workbookToBytes(wb), `资产流水-${today.value}.xlsx`)
    actions.notify('ok', `已导出当前筛选的 ${rows.length} 条资产流水到 Excel`)
  } catch (e) { actions.notify('error', e.message || '导出 Excel 失败') }
}

function tabHeaderTip () {
  if (tab.value === 'cards') return '卡片只记一条资产：数量、保管人（在谁手里，仓库就写仓库），以及外观/功能/质检/配件四维。资产没有库位概念。状况随时可点卡片编辑，不再有在库/损坏/待维修状态。'
  if (tab.value === 'docs') return '资产入库单是新建资产的唯一入口；资产出库单按卡片+数量出库并写原因与保管人去向。单据确认后只追加，不提供作废。'
  if (tab.value === 'stocktakes') return '盘点单按范围快照应盘清单：现场填实盘数量，确认后盘盈补数量、盘亏减数量，并写卡片履历。未建档的盘盈实物请另开资产入库单补录。'
  return '资产流水账 = asset_ledger 只追加流水，逐条可追溯到单据/盘点单与资产卡片。资产没有库位，所在地由保管人表达；数量一律显示为正数，方向看「业务类型」。支持关键词、业务类型和日期范围筛选，可导出当前筛选结果为 Excel 或 CSV。'
}
</script>

<template>
  <div class="assets-page">
    <div class="page-head">
      <div><h2>{{ section.title }} <InfoTip place="right" :width="420">{{ tabHeaderTip() }}</InfoTip></h2></div>
      <div class="row">
        <template v-if="tab === 'cards'">
          <button class="btn primary" :disabled="!isAdmin" @click="openInbound">新建资产入库单</button>
        </template>
        <template v-else-if="tab === 'docs'">
          <button class="btn primary" :disabled="!isAdmin" @click="openInbound">新建资产入库单</button>
          <button class="btn" :disabled="!isAdmin" @click="openOutbound([])">新建资产出库单</button>
        </template>
        <template v-else-if="tab === 'stocktakes'">
          <button class="btn primary" :disabled="!isAdmin" @click="openNewStocktake">新建盘点单</button>
        </template>
        <template v-else-if="tab === 'ledger'">
          <button class="btn primary" @click="exportLedgerExcel">导出 Excel</button>
          <button class="btn" @click="exportLedgerCsv">导出 CSV</button>
        </template>
      </div>
    </div>

    <div v-if="loadError" class="notice error">资产数据加载失败：{{ loadError }}<button class="btn small" style="margin-left:10px" @click="load">重试</button></div>
    <div v-else-if="loading && !data.assets.length" class="card"><div class="empty">正在加载资产数据…</div></div>

    <template v-else>
      <!-- ================= 资产卡片 ================= -->
      <template v-if="tab === 'cards'">
        <div class="grid stats asset-stats">
          <div class="stat"><div class="label">资产卡片</div><div class="value">{{ stats.cards }}<span class="stat-unit">张</span></div></div>
          <div class="stat"><div class="label">数量合计</div><div class="value">{{ stats.totalQty }}<span class="stat-unit">件</span></div></div>
          <div class="stat"><div class="label">仓库在管</div><div class="value">{{ stats.warehouseQty }}<span class="stat-unit">件</span></div></div>
          <div class="stat"><div class="label">外部持有</div><div class="value">{{ stats.externalQty }}<span class="stat-unit">件</span></div></div>
          <div class="stat"><div class="label">原值合计</div><div class="value">¥{{ fmtMoney(stats.value) }}</div></div>
        </div>

        <div class="card asset-list-card">
          <div class="card-head">
            <span class="muted">{{ view.mode === 'group' ? `${groups.length} 种 · 共 ${filtered.length} 张卡` : `逐张显示 ${filtered.length} 张卡` }}</span>
            <div class="row">
              <div class="view-switch" role="group" aria-label="资产列表显示方式">
                <button type="button" :class="{ active: view.mode === 'group' }" :aria-pressed="view.mode === 'group'" @click="view.mode = 'group'">合并</button>
                <button type="button" :class="{ active: view.mode === 'flat' }" :aria-pressed="view.mode === 'flat'" @click="view.mode = 'flat'">逐张</button>
              </div>
              <InfoTip place="left" :width="420">「合并」按名称+型号归组，展开到每张卡；「逐张」可勾选多张卡合并开一张出库单。出库只能从「仓库」名下的卡转出；已出库的卡在卡片里点「收回」回仓库，不用再开入库单。</InfoTip>
            </div>
          </div>
          <div class="card-body">
            <div class="filter-bar">
              <div class="field"><label>关键词</label><input v-model="view.kw" placeholder="编号 / 名称 / SN / 型号 / 品牌 / 保管人" /></div>
              <div class="field"><label>分类</label>
                <select v-model="view.cat"><option value="">全部分类</option><option v-for="c in data.cats" :key="c.id" :value="c.id">{{ c.code }} · {{ c.name }}{{ c.active ? '' : '（停用）' }}</option></select>
              </div>
              <div class="field"><label>保管人</label>
                <select v-model="view.custodian"><option value="">全部</option><option v-for="c in custodianOptions" :key="c" :value="c">{{ c }}</option></select>
              </div>
              <div class="field" style="flex:0 0 auto"><label>&nbsp;</label><button class="btn" @click="view.kw = ''; view.cat = ''; view.custodian = ''; view.expanded = new Set()">重置</button></div>
            </div>
          </div>
          <div v-if="!filtered.length" class="card-body"><div class="empty">没有符合条件的资产。新资产请点右上角「新建资产入库单」建档。</div></div>
          <div v-else class="card-body tight scroll">
            <template v-if="view.mode === 'group'">
              <table class="asset-table asset-group-table">
                <colgroup>
                  <col style="width:30%" /><col style="width:16%" /><col style="width:10%" /><col style="width:10%" /><col style="width:34%" />
                </colgroup>
                <thead><tr>
                  <th>资产名称 / 型号</th><th>分类</th><th class="num">卡片数</th><th class="num">数量</th><th>编号区间</th>
                </tr></thead>
                <tbody>
                  <template v-for="g in groups" :key="g.key">
                    <tr class="group-row" :class="{ expanded: view.expanded.has(g.key) }" @click="toggleGroup(g.key)">
                      <td><div class="asset-group-name"><span class="group-caret">{{ view.expanded.has(g.key) ? '▾' : '▸' }}</span><strong>{{ g.name }}</strong><span class="muted small">{{ g.model || '无型号' }}</span></div></td>
                      <td class="muted small">{{ catOf(g.items[0].category_id)?.name || '' }}</td>
                      <td class="num">{{ g.items.length }}</td>
                      <td class="num"><strong>{{ groupQty(g) }}</strong></td>
                      <td class="small muted asset-range">{{ rangeText(g) }}</td>
                    </tr>
                    <tr v-if="view.expanded.has(g.key)" class="group-detail">
                      <td colspan="5" class="group-detail-cell">
                        <div class="asset-subtable-wrap">
                        <table class="subtable asset-subtable">
                          <colgroup>
                            <col style="width:216px" /><col style="width:88px" /><col style="width:360px" /><col style="width:132px" /><col />
                          </colgroup>
                          <thead><tr><th>资产编号 / SN</th><th class="num">数量</th><th>性能（外观 · 功能 · 质检 · 配件）</th><th>保管人</th><th class="ops-head">操作</th></tr></thead>
                          <tbody>
                            <tr v-for="a in g.items" :key="a.id">
                              <td><button type="button" class="asset-code asset-code-link" title="查看资产卡片" @click.stop="openCard(a.id)">{{ a.asset_no }}</button><div v-if="a.sn" class="asset-sn muted small">SN {{ a.sn }}</div></td>
                              <td class="num asset-qty"><strong>{{ a.qty }}</strong></td>
                              <td><div class="perf-tags"><span v-for="k in PERF_KEYS" :key="k" class="tag" :class="assetPerfTone(k, a)">{{ assetPerfText(k, a) }}</span></div></td>
                              <td><span class="tag" :class="custodianTone(a)">{{ a.custodian }}</span></td>
                              <td><div class="row-actions ops-actions"><button class="btn small action-trigger" :class="{ active: isActionMenuFor(a.id) }" aria-haspopup="menu" :aria-expanded="isActionMenuFor(a.id)" @click.stop="toggleActionMenu($event, a)">操作<span class="trigger-caret">▾</span></button></div></td>
                            </tr>
                          </tbody>
                        </table>
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>
            </template>

            <template v-else>
              <table class="flat-table asset-table asset-flat-table">
                <colgroup>
                  <col style="width:40px" /><col style="width:252px" /><col style="width:116px" /><col style="width:88px" /><col style="width:360px" /><col style="width:132px" /><col />
                </colgroup>
                <thead><tr>
                  <th class="check-cell"><input type="checkbox" :checked="selectedIds.length > 0 && selectedIds.length === filtered.length" @change="toggleAll($event.target.checked)" /></th>
                  <th>资产编号 / 名称</th><th>分类</th><th class="num">数量</th><th>性能（外观 · 功能 · 质检 · 配件）</th><th>保管人</th><th class="ops-head">操作</th>
                </tr></thead>
                <tbody>
                  <tr v-for="a in filtered" :key="a.id">
                    <td class="check-cell"><input type="checkbox" :checked="isSel(a.id)" @change="toggleSel(a.id, $event.target.checked)" /></td>
                    <td><button type="button" class="asset-code asset-code-link" title="查看资产卡片" @click.stop="openCard(a.id)">{{ a.asset_no }}</button><div class="asset-name-line"><strong>{{ a.name }}</strong><span v-if="a.model" class="muted small">{{ a.model }}</span></div><div v-if="a.sn" class="asset-sn muted small">SN {{ a.sn }}</div></td>
                    <td class="small muted">{{ catOf(a.category_id)?.name || '' }}</td>
                    <td class="num asset-qty"><strong>{{ a.qty }}</strong></td>
                    <td><div class="perf-tags"><span v-for="k in PERF_KEYS" :key="k" class="tag" :class="assetPerfTone(k, a)">{{ assetPerfText(k, a) }}</span></div></td>
                    <td><span class="tag" :class="custodianTone(a)">{{ a.custodian }}</span></td>
                    <td><div class="row-actions ops-actions"><button class="btn small action-trigger" :class="{ active: isActionMenuFor(a.id) }" aria-haspopup="menu" :aria-expanded="isActionMenuFor(a.id)" @click.stop="toggleActionMenu($event, a)">操作<span class="trigger-caret">▾</span></button></div></td>
                  </tr>
                </tbody>
              </table>
            </template>
          </div>
        </div>

        <div v-if="view.mode === 'flat' && selectedIds.length" class="batch-bar">
          <span>已选 <strong>{{ selectedIds.length }}</strong> 张卡</span>
          <button class="btn small primary" :disabled="!selectedWarehouse || !isAdmin" @click="openOutbound(selectedIds)">批量出库</button>
          <button class="btn small" @click="selectedIds = []">清除选择</button>
        </div>
      </template>

      <!-- ================= 资产单据 ================= -->
      <template v-else-if="tab === 'docs'">
        <div class="card asset-surface-card">
          <div class="card-head"><span class="muted">共 {{ filteredDocs.length }} 张单据{{ docFilterActive ? '（全部 ' + data.docs.length + ' 张）' : '' }} · 单据确认后只追加、不可作废，点行可查看明细</span></div>
          <div class="card-body">
            <div class="filter-bar asset-filter-bar docs-filter-bar">
              <div class="field"><label>关键词</label><input v-model="docFilter.kw" placeholder="单号 / 资产编号或名称 / 保管人 / 往来单位 / 备注" /></div>
              <div class="field"><label>单据类型</label>
                <select v-model="docFilter.type"><option value="">全部类型</option><option value="ZCRK">资产入库单</option><option value="ZCCK">资产出库单</option></select>
              </div>
              <div class="field"><label>出库原因</label><select v-model="docFilter.outReason"><option value="">全部原因</option><option v-for="r in OUT_REASONS" :key="r" :value="r">{{ r }}</option></select></div>
              <div class="field"><label>往来单位</label><select v-model="docFilter.partnerId"><option value="">全部单位</option><option v-for="p in docPartnerOptions" :key="p.id" :value="p.id">{{ p.kind }} · {{ p.name }}</option></select></div>
              <div class="field"><label>制单人</label><select v-model="docFilter.creator"><option value="">全部制单人</option><option v-for="a in docCreatorOptions" :key="a" :value="a">{{ a }}</option></select></div>
              <div class="field"><label>开始日期</label><input v-model="docFilter.from" type="date" /></div>
              <div class="field"><label>结束日期</label><input v-model="docFilter.to" type="date" /></div>
              <div class="filter-reset-field"><button class="btn" :disabled="!docFilterActive" @click="resetDocsFilter">重置</button></div>
            </div>
          </div>
          <div v-if="!filteredDocs.length" class="card-body"><div class="empty">没有符合条件的单据</div></div>
          <div v-else class="card-body tight scroll">
            <table class="asset-common-table clickable-rows docs-table">
              <thead><tr><th style="width:220px">单号</th><th style="width:124px">类型</th><th>摘要</th><th style="width:172px">时间</th></tr></thead>
              <tbody>
                <tr v-for="d in filteredDocs" :key="d.id" style="cursor:pointer" @click="openDocDetail(d.id)">
                  <td class="mono">{{ d.doc_no }}</td>
                  <td><span class="tag" :class="docTypeOf(d.doc_type).cls">{{ docTypeOf(d.doc_type).label }}</span></td>
                  <td class="small">
                    <template v-if="d.doc_type === 'ZCRK'">新建 {{ linesOfDoc(d.id).length }} 张卡 · 共 {{ linesOfDoc(d.id).reduce((s, l) => s + Number(l.after_qty || 0), 0) }} 件<span v-if="d.partner_name" class="muted">　供应商：{{ d.partner_name }}</span></template>
                    <template v-else><span class="tag tag-amber">{{ d.out_reason }}</span> {{ linesOfDoc(d.id).length }} 项 · 保管人 → <strong>{{ d.recipient }}</strong></template>
                  </td>
                  <td class="small muted">{{ d.created_at_text }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>

      <!-- ================= 资产盘点 ================= -->
      <template v-else-if="tab === 'stocktakes'">
        <div class="card asset-surface-card">
          <div class="card-head"><span class="muted">草稿可继续录入；确认后按实盘与账面的差异自动盘盈补数量 / 盘亏减数量，并写履历</span></div>
          <div v-if="!data.stocktakes.length" class="card-body"><div class="empty">还没有盘点单。点右上角「新建盘点单」开始：可全盘或按分类盘。</div></div>
          <div v-else class="card-body tight scroll">
            <table class="asset-common-table clickable-rows stocktake-table">
              <thead><tr><th style="width:208px">盘点单号</th><th style="width:156px">范围</th><th style="width:92px">状态</th><th>进度</th><th style="width:316px">创建 / 确认</th><th style="width:96px">操作</th></tr></thead>
              <tbody>
                <tr v-for="s in data.stocktakes" :key="s.id" @click="openStocktake(s.id)">
                  <td class="mono">{{ s.doc_no }}</td>
                  <td class="small">{{ s.scope_label }}</td>
                  <td><span class="tag" :class="s.status === 'confirmed' ? 'tag-green' : 'tag-amber'">{{ s.status === 'confirmed' ? '已确认' : '草稿' }}</span></td>
                  <td class="small">
                    共 {{ (stocktakeLinesBySt.get(Number(s.id)) || []).length }} 项，已盘 {{ stCounted(s) }} 项
                    <template v-if="s.status === 'confirmed'"><span class="tag tag-blue" style="margin-left:6px">盘盈 {{ stLineQtyText(s).gain }} 件</span><span class="tag tag-red" style="margin-left:4px">盘亏 {{ stLineQtyText(s).loss }} 件</span></template>
                    <template v-else-if="stDiffCount(s)"><span class="tag tag-amber" style="margin-left:6px">差异 {{ stDiffCount(s) }} 项</span></template>
                  </td>
                  <td class="small muted stamp-cell">
                    <div class="stamp-line"><span class="stamp-k">创建</span>{{ s.created_at_text }}</div>
                    <div v-if="s.confirmed_at_text" class="stamp-line"><span class="stamp-k">确认</span>{{ s.confirmed_at_text }} · {{ s.confirmed_by }}</div>
                  </td>
                  <td @click.stop><button class="btn small" @click="openStocktake(s.id)">{{ s.status === 'draft' ? '盘点' : '查看' }}</button></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>

      <!-- ================= 资产流水 ================= -->
      <template v-else-if="tab === 'ledger'">
        <div class="card asset-surface-card">
          <div class="card-head">
            <span class="muted">只追加的资产变动流水：入库建卡、出库、收回、盘盈盘亏；点单据号或资产编号可下钻查看原单 / 卡片</span>
          </div>
          <div class="card-body">
            <div class="filter-bar asset-filter-bar ledger-filter-bar">
              <div class="field"><label>关键词</label><input v-model="ledgerView.kw" placeholder="资产编号 / 名称 / 型号 / SN / 单据号 / 保管人 / 操作人 / 备注" /></div>
              <div class="field"><label>业务类型</label>
                <select v-model="ledgerView.category"><option value="">全部业务</option><option v-for="o in LEDGER_CATEGORY_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option></select>
              </div>
              <div class="field"><label>资产类别</label><select v-model="ledgerView.catId"><option value="">全部类别</option><option v-for="c in data.cats" :key="c.id" :value="c.id">{{ c.code }} · {{ c.name }}</option></select></div>
              <div class="field"><label>保管人</label><select v-model="ledgerView.custodian"><option value="">全部保管人</option><option v-for="n in ledgerCustodianOptions" :key="n" :value="n">{{ n }}</option></select></div>
              <div class="field"><label>操作人</label><select v-model="ledgerView.actor"><option value="">全部操作人</option><option v-for="a in ledgerActorOptions" :key="a" :value="a">{{ a }}</option></select></div>
              <div class="field"><label>开始日期</label><input v-model="ledgerView.from" type="date" /></div>
              <div class="field"><label>结束日期</label><input v-model="ledgerView.to" type="date" /></div>
              <div class="filter-reset-field"><button class="btn" @click="resetLedgerFilter">重置</button></div>
            </div>
            <div class="ledger-summary">
              <span>查询结果 <b>{{ ledgerSummary.count }}</b> 条</span>
              <span>入库 <b>{{ ledgerSummary.inbound }}</b> 件</span>
              <span>出库 <b>{{ ledgerSummary.outbound }}</b> 件</span>
              <span>盘盈 <b>{{ ledgerSummary.gain }}</b> 件</span>
              <span>盘亏 <b>{{ ledgerSummary.loss }}</b> 件</span>
              <span class="muted small">数量均为正数，方向看「业务类型」；同一出库的源行与拆出行同时命中时不重复计入合计</span>
            </div>
          </div>
          <div v-if="!filteredLedger.length" class="card-body"><div class="empty">没有符合条件的流水</div></div>
          <div v-else class="card-body tight scroll">
            <table class="flat-table ledger-table asset-common-table">
                <colgroup>
                  <col style="width:154px" /><col style="width:172px" /><col style="width:82px" /><col style="width:138px" /><col style="width:86px" /><col style="width:86px" /><col style="width:100px" /><col style="width:108px" /><col style="width:200px" />
                </colgroup>
                <thead><tr>
                  <th>时间</th><th>单据号 / 来源</th><th>资产名称</th><th>资产编号</th><th>业务类型</th><th class="num">数量</th><th>保管人</th><th>操作人</th><th>备注</th>
                </tr></thead>
                <tbody>
                  <tr v-for="l in pagedLedger" :key="l.id">
                    <td class="small muted ledger-time">{{ l.at_text }}</td>
                    <td class="small">
                      <button v-if="ledgerDocClickable(l) || ledgerStocktakeClickable(l)" class="lnk" style="font-family:var(--mono)" @click="openLedgerDoc(l)">{{ ledgerDocOf(l) || '查看来源' }}</button>
                      <span v-else class="muted">{{ ledgerDocOf(l) || '—' }}</span>
                    </td>
                    <td class="small ledger-asset-name"><span :title="assetOf(l.asset_id)?.name || '—'">{{ assetOf(l.asset_id)?.name || '—' }}</span></td>
                    <td class="small ledger-asset-code"><button v-if="assetOf(l.asset_id)" class="lnk" :title="'查看资产卡片：' + (assetOf(l.asset_id)?.asset_no || '')" @click="openCard(l.asset_id)"><code>{{ assetOf(l.asset_id)?.asset_no }}</code></button><span v-else class="muted">—</span></td>
                    <td><span class="tag" :class="ledgerTone(l)">{{ ledgerActionLabel(l) }}</span></td>
                    <td class="num"><strong>{{ ledgerQty(l) }}</strong></td>
                    <td class="small ledger-custodian" :title="ledgerCustodianFlow(l)">{{ ledgerCustodianFlow(l) }}</td>
                    <td class="small ledger-actor" :title="l.actor || '—'">{{ l.actor || '—' }}</td>
                    <td class="small muted ledger-note" :title="l.note || '—'">{{ l.note || '—' }}</td>
                  </tr>
                </tbody>
            </table>
          </div>
          <div v-if="filteredLedger.length" class="card-body">
            <div class="ledger-pager">
              <span class="muted small">第 {{ ledgerView.page }} / {{ ledgerPageCount }} 页 · 每页 {{ ledgerView.pageSize }} 条 · 共 {{ filteredLedger.length }} 条</span>
              <div class="row">
                <button class="btn small" :disabled="ledgerView.page <= 1" @click="ledgerView.page = Math.max(1, ledgerView.page - 1)">上一页</button>
                <button class="btn small" :disabled="ledgerView.page >= ledgerPageCount" @click="ledgerView.page = Math.min(ledgerPageCount, ledgerView.page + 1)">下一页</button>
              </div>
            </div>
          </div>
        </div>
      </template>

    </template>

    <!-- ================= 资产卡片弹窗 ================= -->
    <template v-if="cardAsset">
      <div class="mask asset-layer-mask" :class="{ 'layer-front': isFrontAssetLayer('card') }" @click="closeCard"></div>
      <div class="center-dialog asset-card-dialog" :class="{ 'layer-front': isFrontAssetLayer('card') }" role="dialog" aria-modal="true" aria-label="资产卡片">
        <div class="cd-head"><div><strong style="font-size:15px">资产卡片</strong></div><button class="x" @click="closeCard">×</button></div>
        <div class="cd-body">
          <div class="asset-title-line">
            <h3>{{ cardAsset.name }} <span class="muted" style="font-size:14px">{{ cardAsset.model }}</span></h3>
            <span class="asset-no-group"><code>{{ cardAsset.asset_no }}</code><button class="btn small copy-no-btn" :class="{ copied: copiedAssetNo }" @click="copyAssetNo">{{ copiedAssetNo ? '已复制' : '复制编号' }}</button></span>
          </div>

          <div class="sec-title">资产现状 <InfoTip place="left" :width="380">状况看四维（外观/功能/质检/配件），随时可点「编辑属性」更新并写履历；保管人写东西在谁手里，在仓库就写「仓库」，领用写领用人，在店铺/客户处写店铺或客户名称。资产没有库位概念。数量、保管人不能在这里改，走入库/出库/收回/盘点。</InfoTip></div>
          <div class="asset-summary">
            <div class="summary-item"><span class="k">保管人</span><span class="v"><span class="tag" :class="custodianTone(cardAsset)">{{ cardAsset.custodian }}</span></span></div>
            <div class="summary-item"><span class="k">数量</span><span class="v"><strong>{{ cardAsset.qty }}</strong> 件{{ isUninspected(cardAsset.inspection) ? ' · 未质检' : '' }}</span></div>
          </div>

          <div class="sec-title">性能（四维）</div>
          <div class="af-grid">
            <div v-for="k in PERF_KEYS" :key="k" class="af-item">
              <span class="k">{{ PERF[k].label }}</span>
              <span class="v">
                <select v-if="cardEditing" v-model="editForm[k]" @change="onPerfChange(editForm, k)">
                  <option v-for="(v, opt) in PERF[k].options" :key="opt" :value="opt" :disabled="(k === 'func_state' && isUninspected(editForm.inspection) && opt !== 'unknown') || (k === 'func_state' && opt === 'runnable' && editForm.inspection !== 'ok')">{{ v[0] }}</option>
                </select>
                <span v-else class="tag" :class="assetPerfTone(k, cardAsset)">{{ assetPerfText(k, cardAsset) }}</span>
              </span>
            </div>
          </div>

          <template v-if="isReviewPending(cardAsset)">
            <div class="review-panel" :class="{ confirmed: cardAsset.inspection_review_status === 'confirmed' }">
              <div class="review-title"><span class="tag tag-amber">历史质检结论待复核</span><span class="small muted">该卡在升级前已登记“性能合格 / 可运行”，旧默认值可能没有留下实际质检依据。</span></div>
              <p class="small">请业务核对实物或质检记录：有依据的保留原结论并在此登记依据；无依据的请点「编辑属性」改为未质检/未知，编辑更正后徽标会自动消除。</p>
              <template v-if="isAdmin">
                <textarea v-model="reviewNote" rows="2" maxlength="500" placeholder="填写复核依据，例如：已核对 2026-12-28 质检记录/实测通电与出光正常，复核人…"></textarea>
                <div class="review-actions"><button class="btn small primary" :disabled="reviewSaving || reviewNote.trim().length < 2" @click="confirmInspectionReview">{{ reviewSaving ? '提交中…' : '确认已核对质检依据' }}</button><span class="small muted">观察者不可修改，仅管理员可确认</span></div>
              </template>
            </div>
          </template>

          <div class="sec-title">基本信息</div>
          <div class="af-grid">
            <div class="af-item"><span class="k">资产类别</span><span class="v">{{ catOf(cardAsset.category_id)?.code }} · {{ catOf(cardAsset.category_id)?.name }}</span></div>
            <div class="af-item"><span class="k">品牌</span><span class="v"><input v-if="cardEditing" v-model="editForm.brand" /><template v-else>{{ cardAsset.brand || '—' }}</template></span></div>
            <div class="af-item"><span class="k">型号</span><span class="v"><input v-if="cardEditing" v-model="editForm.model" /><template v-else>{{ cardAsset.model || '—' }}</template></span></div>
            <div class="af-item"><span class="k">{{ cardEditing ? 'SN（选填）' : 'SN' }}</span><span class="v"><input v-if="cardEditing" v-model="editForm.sn" placeholder="可空，不要求唯一" /><template v-else>{{ cardAsset.sn || '—' }}</template></span></div>
            <div class="af-item"><span class="k">规格</span><span class="v"><input v-if="cardEditing" v-model="editForm.spec" /><template v-else>{{ cardAsset.spec || '—' }}</template></span></div>
            <div class="af-item"><span class="k">单价</span><span class="v"><input v-if="cardEditing" v-model="editForm.price" inputmode="decimal" /><template v-else>¥ {{ fmtMoney(cardAsset.price_i) }}</template></span></div>
            <div class="af-item"><span class="k">购入日期</span><span class="v">{{ fmtDay(cardAsset.acquired_at) }}</span></div>
            <div class="af-item"><span class="k">建档</span><span class="v">{{ fmtTime(cardAsset.created_at) }} · {{ cardAsset.created_by }}</span></div>
            <div class="af-item" style="grid-column:1 / -1"><span class="k">备注</span><span class="v"><input v-if="cardEditing" v-model="editForm.remark" /><template v-else>{{ cardAsset.remark || '—' }}</template></span></div>
            <div v-if="cardEditing" class="af-item" style="grid-column:1 / -1"><span class="k">改动原因</span><span class="v"><input v-model="editForm.reason" placeholder="选填，会写入履历" /></span></div>
          </div>

          <div class="sec-title photo-title">
            <span>资产照片（{{ cardPhotos.length }}）<InfoTip place="left" :width="360">上传后自动压到不超过 100KB（优先 WebP、回退 JPEG），自动摆正方向并去除 EXIF；原图不会上传到服务器。</InfoTip></span>
            <span v-if="isAdmin" class="photo-actions"><button class="btn small" :disabled="!!photoBusy" @click="pickPhoto">上传图片</button></span>
          </div>
          <input ref="photoInput" type="file" accept="image/*" hidden class="photo-file" @change="onPhotoPicked" />
          <div v-if="photoBusy" class="notice info" style="margin:0 0 10px">{{ photoBusy }}</div>
          <div v-if="cardPhotos.length" class="photo-grid">
            <div v-for="p in cardPhotos" :key="p.id" class="photo-thumb" :title="p.original_name || '资产照片'" @click="openViewer(p.id)">
              <div class="photo-frame"><img v-if="photoEntry(p.id)?.url" :src="photoEntry(p.id).url" :alt="p.original_name || '资产照片'" loading="lazy" /><span v-else class="photo-ph">{{ photoEntry(p.id)?.error ? '加载失败' : '加载中…' }}</span></div>
              <button v-if="isAdmin" class="photo-del" title="删除照片" aria-label="删除照片" :disabled="!!photoBusy" @click.stop="deletePhoto(p.id)">×</button>
              <div class="photo-meta"><span>{{ p.created_at_text }}</span><span>{{ formatKb(p.size) }}</span></div>
            </div>
          </div>
          <div v-else class="photo-empty">{{ isAdmin ? '还没有照片，点「上传图片」给这项资产留档。' : '该资产还没有上传照片。' }}</div>

          <div class="sec-title">履历（{{ cardTimeline.length }} 条）</div>
          <ul class="tl">
            <li v-for="(t, i) in cardTimeline" :key="i" :class="t.cls">
              <div class="when">{{ t.at_text }}</div>
              <div class="what">{{ t.text }} <button v-if="t.docId" class="lnk" @click="openDocDetail(t.docId)">{{ data.docs.find(d => Number(d.id) === Number(t.docId))?.doc_no }}</button></div>
              <div class="actor">{{ t.actor }}</div>
            </li>
            <li v-if="!cardTimeline.length" class="muted">无记录</li>
          </ul>
        </div>
        <div class="cd-foot">
          <template v-if="cardEditing">
            <button class="btn" @click="cardEditing = false">取消</button>
            <button class="btn primary" :disabled="saving" @click="saveEdit">{{ saving ? '保存中…' : '保存改动' }}</button>
          </template>
          <template v-else>
            <button class="btn" :disabled="!isAdmin" @click="startEdit">编辑属性</button>
            <button v-if="isWarehouse(cardAsset)" class="btn" :disabled="!isAdmin" @click="openOutbound([cardAsset.id])">出库</button>
            <button v-else class="btn primary" :disabled="!isAdmin" @click="openReturn(cardAsset)">收回</button>
          </template>
        </div>
      </div>
    </template>

    <!-- ================= 照片查看器 ================= -->
    <template v-if="viewerPhoto">
      <div class="photo-viewer" @click="closeViewer">
        <button class="pv-close" title="关闭" @click.stop="closeViewer">×</button>
        <button v-if="viewerIndex > 0" class="pv-nav prev" title="上一张" @click.stop="stepViewer(-1)">‹</button>
        <img v-if="photoEntry(viewerPhoto.id)?.url" class="pv-img" :src="photoEntry(viewerPhoto.id).url" :alt="viewerPhoto.original_name || '资产照片'" @click.stop />
        <div v-else class="pv-loading">{{ photoEntry(viewerPhoto.id)?.error || '照片加载中…' }}</div>
        <button v-if="viewerIndex < cardPhotos.length - 1" class="pv-nav next" title="下一张" @click.stop="stepViewer(1)">›</button>
        <div class="pv-bar" @click.stop><span class="pv-name">{{ viewerPhoto.original_name || '资产照片' }}</span><span class="muted">{{ viewerPhoto.created_at_text }} · {{ formatKb(viewerPhoto.size) }} · {{ viewerPhoto.created_by }}</span><span class="muted">{{ viewerIndex + 1 }} / {{ cardPhotos.length }}</span><button v-if="isAdmin" class="pv-del" :disabled="!!photoBusy" @click="deletePhoto(viewerPhoto.id)">删除此照片</button></div>
      </div>
    </template>

    <!-- ================= 单据详情 ================= -->
    <template v-if="docDetail">
      <div class="mask asset-layer-mask" :class="{ 'layer-front': isFrontAssetLayer('doc') }" @click="closeDocDetail"></div>
      <div class="center-dialog asset-doc-dialog" :class="{ 'layer-front': isFrontAssetLayer('doc') }" role="dialog" aria-modal="true" aria-label="单据详情">
        <div class="cd-head"><div><strong style="font-size:15px">单据详情</strong></div><button class="x" @click="closeDocDetail">×</button></div>
        <div class="cd-body">
          <div class="row" style="gap:10px">
            <code style="font-size:15px;font-weight:700">{{ docDetail.doc_no }}</code>
            <span class="tag" :class="docTypeOf(docDetail.doc_type).cls">{{ docTypeOf(docDetail.doc_type).label }}</span>
          </div>
          <div class="af-grid" style="margin-top:10px">
            <div class="af-item"><span class="k">制单</span><span class="v">{{ docDetail.created_at_text }} · {{ docDetail.created_by }}</span></div>
            <template v-if="docDetail.doc_type === 'ZCRK'">
              <div class="af-item"><span class="k">供应商</span><span class="v">{{ docDetail.partner_name || '未填写' }}</span></div>
              <div class="af-item"><span class="k">入库结果</span><span class="v">新建 {{ docLines.length }} 张卡，共 {{ docLines.reduce((s, l) => s + Number(l.after_qty || 0), 0) }} 件</span></div>
            </template>
            <template v-else>
              <div class="af-item"><span class="k">出库原因</span><span class="v"><span class="tag tag-amber">{{ docDetail.out_reason }}</span></span></div>
              <div class="af-item"><span class="k">保管人（去向）</span><span class="v">{{ docDetail.recipient }}<template v-if="docDetail.partner_name">（客户：{{ docDetail.partner_name }}）</template></span></div>
            </template>
            <div class="af-item" v-if="docDetail.note"><span class="k">备注</span><span class="v">{{ docDetail.note }}</span></div>
          </div>
          <div class="sec-title">明细（{{ docLines.length }} 项）</div>
          <table class="flat-table">
            <template v-if="docDetail.doc_type === 'ZCRK'">
              <thead><tr><th style="width:250px">新建卡片</th><th style="width:110px">入库数量</th><th>初始四维（入库时） / 卡片当前备注</th></tr></thead>
              <tbody><tr v-for="l in docLines" :key="l.id">
                <td><button class="lnk" @click="openCard(l.asset_id)"><code>{{ assetOf(l.asset_id)?.asset_no || '（已不存在）' }}</code></button><div class="muted small">{{ assetOf(l.asset_id)?.name }} {{ assetOf(l.asset_id)?.model }}<template v-if="assetOf(l.asset_id)?.sn"> · SN {{ assetOf(l.asset_id)?.sn }}</template></div></td>
                <td><strong>{{ l.after_qty }} 件</strong></td>
                <td class="small"><span v-for="k in PERF_KEYS" :key="k" class="tag" :class="perfTone(k, l['after_' + k])" style="font-size:11px;margin-right:4px">{{ perfText(k, l['after_' + k]) }}</span><div v-if="assetOf(l.asset_id)?.remark" class="muted" style="margin-top:3px">{{ assetOf(l.asset_id).remark }}</div></td>
              </tr></tbody>
            </template>
            <template v-else>
              <thead><tr><th style="width:230px">资产</th><th style="width:90px">出库数量</th><th style="width:170px">保管人变化</th><th>说明</th></tr></thead>
              <tbody><tr v-for="l in docLines" :key="l.id">
                <td><button class="lnk" @click="openCard(l.asset_id)"><code>{{ assetOf(l.asset_id)?.asset_no }}</code></button><div class="muted small">{{ assetOf(l.asset_id)?.name }} {{ assetOf(l.asset_id)?.model }}</div></td>
                <td><strong>{{ outQtyOfLine(l) }} 件</strong></td>
                <td class="small">{{ l.before_custodian }} → <b>{{ l.split_asset_id ? docDetail.recipient : l.after_custodian }}</b></td>
                <td class="small muted">
                  <template v-if="l.split_asset_id">部分出库：原卡剩 {{ l.after_qty }} 件在{{ l.after_custodian }}；拆出新卡 <button class="lnk" @click="openCard(l.split_asset_id)"><code>{{ assetOf(l.split_asset_id)?.asset_no }}</code></button></template>
                  <template v-else>整卡转出</template>
                </td>
              </tr></tbody>
            </template>
          </table>
        </div>
        <div class="cd-foot">
          <button class="btn" @click="closeDocDetail">关闭</button>
        </div>
      </div>
    </template>

    <!-- ================= 弹窗 ================= -->
    <template v-if="dialog">
      <div class="mask dialog-mask" @click="closeDialog"></div>
      <div class="asset-modal" :class="{ wide: ['docOut','newStocktake','return'].includes(dialog.kind), xwide: ['docIn','stocktake'].includes(dialog.kind) }">
        <div class="am-head">
          <h3 v-if="dialog.kind === 'docIn'">新建资产入库单 <InfoTip place="right" :width="380">新资产的唯一入口：一行建一张卡，初始资料在行内一并填写。数量可以是 1，也可以是一批（如「一堆扫描枪」写 10）。编号确认后自动生成、终身不变。</InfoTip></h3>
          <h3 v-else-if="dialog.kind === 'docOut'">新建资产出库单 <span class="muted">{{ outPicked.length }} 项</span> <InfoTip place="right" :width="400">只能从保管人为「仓库」的卡出库。数量可小于卡片数量：部分出库时原卡留在仓库，领出的数量拆成一张新卡，保管人写去向（领用人 / 店铺 / 客户名称）。</InfoTip></h3>
          <h3 v-else-if="dialog.kind === 'return'">收回 {{ dialog.assetNo }} <span class="muted small">（{{ dialog.name }} × {{ dialog.qty }}）</span></h3>
          <h3 v-else-if="dialog.kind === 'newStocktake'">新建资产盘点单</h3>
          <h3 v-else-if="dialog.kind === 'stocktake'">盘点单 <code>{{ stWork.docNo }}</code> <span class="tag" :class="stWork.status === 'confirmed' ? 'tag-green' : 'tag-amber'">{{ stWork.status === 'confirmed' ? '已确认' : '草稿' }}</span></h3>
          <button class="x" @click="closeDialog">×</button>
        </div>
        <div class="am-body">
          <div v-if="dlgErr" class="form-error">{{ dlgErr }}</div>

          <!-- 入库单 -->
          <template v-if="dialog.kind === 'docIn'">
            <div class="form-grid">
              <div class="field"><label>供应商（选填）</label><select v-model="inForm.partnerId"><option value="">不填</option><option v-for="s in activeSuppliers" :key="s.id" :value="s.id">{{ s.code }} · {{ s.name }}</option></select></div>
              <div class="field"><label>单据备注（选填）</label><input v-model="inForm.note" placeholder="如 采购到货 / 盘盈补录 / 领用退库" /></div>
            </div>
            <div class="in-lines">
              <div v-for="(line, idx) in inForm.lines" :key="line.key" class="line-card">
                <div class="line-card-head"><strong>第 {{ idx + 1 }} 行 · 一张新卡片 <code class="muted">{{ inboundPreview(line) }}</code></strong><button v-if="inForm.lines.length > 1" class="btn small" type="button" @click="removeInboundLine(idx)">移除本行</button></div>
                <div class="line-grid">
                  <div class="field"><label>资产类别<span class="required">*</span></label><select v-model="line.catId" @change="onInboundCat(line)"><option v-for="c in activeCats" :key="c.id" :value="c.id">{{ c.code }} · {{ c.name }}</option></select></div>
                  <div class="field"><label>资产名称<span class="required">*</span></label><select v-model="line.itemId" @change="onInboundItem(line)"><option v-if="!activeItemsOfCat(line.catId).length" value="">（该类别下还没有活跃的资产名称）</option><option v-for="it in activeItemsOfCat(line.catId)" :key="it.id" :value="it.id">{{ it.name }}（{{ it.code || it.abbr }}）</option></select></div>
                  <div class="field"><label>数量<span class="required">*</span></label><input v-model="line.qty" inputmode="numeric" placeholder="1" /></div>
                  <div class="field"><label>品牌</label><input v-model="line.brand" placeholder="如 得力" /></div>
                  <div class="field"><label>型号</label><input v-model="line.model" placeholder="如 DL-882" /></div>
                  <div class="field"><label>规格</label><input v-model="line.spec" placeholder="如 2100W" /></div>
                  <div class="field"><label>SN（选填，不要求唯一）</label><input v-model="line.sn" placeholder="可留空，如 一堆扫描枪" /></div>
                  <div class="field"><label>购入日期<span class="required">*</span></label><input v-model="line.acquiredAt" type="date" /></div>
                  <div class="field"><label>单价（元）</label><input v-model="line.priceYuan" inputmode="decimal" placeholder="0.00" /></div>
                  <div class="field"><label>外观成色</label><select v-model="line.appearance"><option v-for="(v, opt) in PERF.appearance.options" :key="opt" :value="opt">{{ v[0] }}</option></select></div>
                  <div class="field"><label>功能状态</label><select v-model="line.func_state" @change="onPerfChange(line, 'func_state')"><option v-for="(v, opt) in PERF.func_state.options" :key="opt" :value="opt" :disabled="(isUninspected(line.inspection) && opt !== 'unknown') || (opt === 'runnable' && line.inspection !== 'ok')">{{ v[0] }}</option></select></div>
                  <div class="field"><label>质检</label><select v-model="line.inspection" @change="onPerfChange(line, 'inspection')"><option v-for="(v, opt) in PERF.inspection.options" :key="opt" :value="opt">{{ v[0] }}</option></select></div>
                  <div class="field"><label>配件</label><select v-model="line.accessories"><option v-for="(v, opt) in PERF.accessories.options" :key="opt" :value="opt">{{ v[0] }}</option></select></div>
                  <div class="field inbound-remark"><label>备注</label><input v-model="line.remark" placeholder="选填：外观划痕 / 含充电器说明书 / 盘盈补录" /></div>
                </div>
              </div>
            </div>
            <button class="btn small" type="button" @click="addInboundLine">＋ 添加一行资产</button>
            <p class="hint">未质检 / 无法质检时功能状态固定为「未知」；仅「性能合格」可选「可运行」。确认后立即建卡，数量与保管人（仓库）生效；资产没有库位，所在地由保管人表达。</p>
          </template>

          <!-- 出库单 -->
          <template v-else-if="dialog.kind === 'docOut'">
            <div class="form-grid">
              <div class="field"><label>出库原因<span class="required">*</span></label>
                <div class="reason-chips"><label v-for="r in OUT_REASONS" :key="r" class="radio-chip" :class="{ on: outForm.reason === r }"><input v-model="outForm.reason" type="radio" :value="r" />{{ r }}</label></div>
              </div>
              <div v-if="outForm.reason === '销售'" class="field"><label>客户<span class="required">*</span></label><select v-model="outForm.partnerId"><option value="">请选择客户</option><option v-for="c in activeCustomers" :key="c.id" :value="c.id">{{ c.code }} · {{ c.name }}</option></select></div>
              <div v-else class="field"><label>{{ outForm.reason === '领用' ? '领用人（保管人）' : '保管人去向' }}<span v-if="outForm.reason === '领用' || outForm.reason === '其他'" class="required">*</span></label><input v-model="outForm.recipient" :placeholder="outForm.reason === '领用' ? '如 张伟' : outForm.reason === '报废' ? '默认：报废（可改为回收商等）' : outForm.reason === '退供' ? '默认：退供（可改为供应商名）' : '如 某某店铺 / 某客户名称 / 其他说明'" /></div>
            </div>
            <div class="field"><label>备注</label><input v-model="outForm.note" placeholder="选填，如 外派项目组领用 / 屏幕破损报废" /></div>
            <div class="sec-title">选择要出库的资产（仅列出保管人为「仓库」的卡片）</div>
            <div class="field"><label>筛选</label><input v-model="outForm.kw" placeholder="编号 / 名称 / 型号 / SN / 品牌" /></div>
            <div class="pick-list out-pick-list">
              <div v-for="a in outCandidates" :key="a.id" class="pick-row out-pick-row" :class="{ picked: !!outSel[a.id] }" @click="outToggle(a.id, !outSel[a.id])">
                <input type="checkbox" :checked="!!outSel[a.id]" @click.stop @change.stop="outToggle(a.id, $event.target.checked)" />
                <code class="out-code">{{ a.asset_no }}</code>
                <span class="pick-name">{{ a.name }} <span class="muted small">{{ a.model || '' }}</span></span>
                <span v-if="outSel[a.id] && outQtyError(a)" class="out-qty-error">{{ outQtyError(a) }}</span>
                <span v-else class="out-stock small muted">库存 {{ a.qty }} 件</span>
                <span v-if="outSel[a.id]" class="out-qty-wrap" @click.stop>
                  <span class="small out-qty-label">出库</span>
                  <input v-model="outSel[a.id]" class="qty-input out-qty" inputmode="numeric" aria-label="出库数量" />
                  <span class="small out-qty-label">件</span>
                </span>
              </div>
              <div v-if="!outCandidates.length" class="empty" style="padding:14px">没有符合条件的仓库资产</div>
            </div>
            <p class="hint out-hint">勾选资产后直接在行内填写出库数量。数量小于卡片数量时：原卡留在仓库并减少数量，拆出一张新卡给{{ outForm.reason === '销售' ? '客户' : '保管人' }}。</p>
          </template>

          <!-- 收回 -->
          <template v-else-if="dialog.kind === 'return'">
            <p style="margin-top:0">这张卡当前保管人是 <b>{{ dialog.custodian }}</b>，数量 <b>{{ dialog.qty }}</b>。收回后保管人改回「仓库」；卡片不新建，履历新增一条「收回」。</p>
            <div class="field"><label>备注</label><input v-model="returnForm.note" placeholder="选填，如 离职归还 / 店铺撤店收回" /></div>
          </template>

          <!-- 新建盘点 -->
          <template v-else-if="dialog.kind === 'newStocktake'">
            <div class="form-grid">
              <div class="field"><label>盘点范围</label><select v-model="newStForm.scopeType"><option value="all">全部资产（数量大于 0）</option><option value="category">按分类</option></select></div>
              <div v-if="newStForm.scopeType === 'category'" class="field"><label>分类</label><select v-model="newStForm.scopeId"><option value="">请选择分类</option><option v-for="c in data.cats" :key="c.id" :value="c.id">{{ c.code }} · {{ c.name }}</option></select></div>
              <div class="field" style="grid-column:1 / -1"><label>备注</label><input v-model="newStForm.note" placeholder="选填，如 2026 年 12 月月末盘点" /></div>
            </div>
            <p class="hint">确认后系统会把范围内每张数量大于 0 的卡片及账面数量快照成应盘清单。盘点期间请尽量暂停该范围的出入库；若卡片数量或保管人发生变化，确认时会被拦下并要求重新发起盘点。</p>
          </template>

          <!-- 盘点作业 -->
          <template v-else-if="dialog.kind === 'stocktake'">
            <div class="row" style="gap:10px;flex-wrap:wrap">
              <span class="tag tag-blue">{{ stWork.scopeLabel }}</span>
              <span class="muted small">共 {{ stWork.rows.length }} 项，已盘 {{ stWork.rows.filter(r => String(r.actual).trim() !== '').length }} 项</span>
              <span v-if="stWork.status === 'draft'" class="tag tag-amber">草稿：填好实盘数量后点「保存草稿」或直接「确认盘点」</span>
              <span v-else class="tag tag-green">已确认 · 数量已按差异调整</span>
            </div>
            <div class="table-scroll" style="margin-top:10px;max-height:52vh;overflow:auto">
              <table class="flat-table st-table">
                <thead><tr><th style="width:210px">资产</th><th style="width:110px">保管人</th><th class="num" style="width:80px">账面数量</th><th style="width:110px">实盘数量</th><th style="width:80px">差异</th><th>备注</th></tr></thead>
                <tbody>
                  <tr v-for="r in stWork.rows" :key="r.lineId">
                    <td><button class="lnk" @click="openCard(r.assetId)"><code>{{ r.asset_no }}</code></button><div class="muted small">{{ r.name }}</div></td>
                    <td class="small">{{ r.book_custodian }}</td>
                    <td class="num"><strong>{{ r.book_qty }}</strong></td>
                    <td><input v-if="stEditable" v-model="r.actual" class="qty-input" inputmode="numeric" placeholder="未盘" style="width:90px" /><span v-else>{{ r.actual === '' ? '—' : r.actual }}</span></td>
                    <td><span v-if="stDiff(r) === null" class="muted small">未盘</span><span v-else class="tag" :class="stDiff(r) === 0 ? 'tag-green' : stDiff(r) > 0 ? 'tag-blue' : 'tag-red'">{{ stDiffText(r) }}</span></td>
                    <td><input v-if="stEditable" v-model="r.remark" placeholder="选填" style="width:100%" /><span v-else class="small muted">{{ r.remark || '—' }}</span></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-if="stEditable" class="field" style="margin-top:10px"><label>盘点备注</label><input v-model="stWork.note" placeholder="选填，如 待查明原因" /></div>
            <div v-else class="st-note-readonly"><span class="k">盘点备注</span><span class="v">{{ stWork.note || '—' }}</span></div>
            <p class="hint">差异口径：实盘 − 账面。正数为盘盈（卡片数量增加到实盘），负数为盘亏（减少到实盘）。四维与卡片不符的，请直接在卡片上点编辑更新，不算数量差异。未建档的盘盈实物请另开资产入库单补录。</p>
          </template>

        </div>
        <div class="am-foot">
          <span v-if="dialog.kind === 'docOut'" class="hint out-foot-sum">已选 <b>{{ outPicked.length }}</b> 项 · 合计出库 <b>{{ outPicked.reduce((s, a) => s + (Number(outSel[a.id]) || 0), 0) }}</b> 件</span>
          <span v-if="dialog.kind === 'docIn'" class="hint" style="margin-right:auto">共 {{ inForm.lines.length }} 行资产</span>
          <button v-if="dialog.kind !== 'stocktake' || stEditable" class="btn" @click="closeDialog">取消</button>
          <button v-if="dialog.kind === 'docIn'" class="btn primary" :disabled="!isAdmin || saving" @click="submitInbound">{{ saving ? '提交中…' : '确认入库并生成卡片' }}</button>
          <button v-else-if="dialog.kind === 'docOut'" class="btn primary" :disabled="!isAdmin || saving" @click="submitOutbound">{{ saving ? '提交中…' : '确认出库' }}</button>
          <button v-else-if="dialog.kind === 'return'" class="btn primary" :disabled="!isAdmin || saving" @click="submitReturn">{{ saving ? '提交中…' : '确认收回' }}</button>
          <button v-else-if="dialog.kind === 'newStocktake'" class="btn primary" :disabled="!isAdmin || saving" @click="submitNewStocktake">{{ saving ? '生成中…' : '生成应盘清单' }}</button>
          <template v-else-if="dialog.kind === 'stocktake'">
            <button v-if="stEditable" class="btn danger" :disabled="saving" @click="deleteDraftStocktake">删除草稿</button>
            <button v-if="stEditable" class="btn" :disabled="saving" @click="saveStocktakeClick">{{ saving ? '处理中…' : '保存草稿' }}</button>
            <button v-if="stEditable" class="btn primary" :disabled="saving" @click="confirmStocktakeClick">{{ saving ? '处理中…' : '确认盘点' }}</button>
            <button v-if="!stEditable" class="btn primary" @click="closeDialog">关闭</button>
          </template>
        </div>
      </div>
    </template>

    <!-- ================= 列表行「操作」弹出菜单 ================= -->
    <template v-if="actionMenu.open && actionMenuAsset">
      <div class="asset-action-backdrop" @click="closeActionMenu"></div>
      <div class="asset-action-menu" role="menu" :style="{ top: actionMenu.top + 'px', left: actionMenu.left + 'px' }" :aria-label="actionMenuAsset.asset_no + ' 操作'">
        <div class="asset-action-title">{{ actionMenuAsset.name }} <span class="muted">{{ actionMenuAsset.asset_no }}</span></div>
        <button class="asset-action-item" role="menuitem" @click="onActionMenuPick('view')">查看卡片</button>
        <button class="asset-action-item" role="menuitem" @click="onActionMenuPick('edit')">编辑属性</button>
        <div class="asset-action-sep"></div>
        <button v-if="isWarehouse(actionMenuAsset)" class="asset-action-item primary" role="menuitem" :disabled="!isAdmin" @click="onActionMenuPick('out')">出库</button>
        <button v-else class="asset-action-item primary" role="menuitem" :disabled="!isAdmin" @click="onActionMenuPick('return')">收回</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.mono, code { font-family: var(--mono, ui-monospace, Consolas, monospace); }
.small { font-size: 12px; }
.subtable { width: 100%; border-collapse: collapse; margin: 2px 0 6px; }
.subtable th { background: var(--gem-canvas, #faf9f9); color: var(--gem-ink-muted, #444746); font-size: 11.5px; padding: 7px 10px; border-bottom: 0; }
.subtable td { padding: 8px 10px; border-bottom: 1px solid rgba(31, 31, 31, .055); font-size: 12.5px; }
.subtable tbody tr:last-child td { border-bottom: none; }
.group-detail td { background: var(--surface); }
.flat-table th:last-child, .flat-table td:last-child { position: sticky; right: 0; z-index: 1; background: var(--surface); box-shadow: -10px 0 12px -12px rgba(0, 0, 0, .10); }
.flat-table th:last-child { background: var(--gem-canvas, #faf9f9); }
.flat-table th, .flat-table td { padding-left: 8px; padding-right: 8px; }
.st-table th:last-child, .st-table td:last-child { position: static; box-shadow: none; }
.ledger-table th:last-child, .ledger-table td:last-child { position: static; box-shadow: none; }
.ledger-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 18px; margin: 4px 0 12px; padding: 10px 12px; border-radius: 8px; background: var(--gem-surface-chip, #f2f0f0); font-size: 13px; color: var(--gem-ink-muted, #444746); }
.ledger-summary b { color: var(--gem-ink, #1f1f1f); font-family: var(--mono); }
.ledger-pager { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
.batch-bar { position: fixed; left: 50%; transform: translateX(-50%); bottom: 22px; z-index: 36; display: flex; align-items: center; gap: 10px; border: 0; box-shadow: 0 16px 48px -12px rgba(0, 0, 0, .20); background: var(--gem-surface, #fff); border-radius: 8px; padding: 10px 16px; flex-wrap: wrap; }
.asset-title-line { display:flex; align-items:center; flex-wrap:wrap; gap:10px 28px; }
.asset-title-line h3 { margin:0; font-size:17px; font-weight:500; }
.asset-no-group { display:inline-flex; align-items:center; flex-wrap:wrap; gap:8px; }
.asset-no-group code { font-size:14px; }
.copy-no-btn.copied { color:var(--gem-green, #137333); border-color:transparent; background:var(--gem-green-soft, #e6f4ea); }
.asset-summary { display:grid; grid-template-columns:minmax(0, 1fr) minmax(0, 1fr); gap:10px; }
.summary-item { display:flex; align-items:center; gap:10px; padding:12px 14px; border:0; border-radius:6px; background:var(--gem-surface-chip, #f2f0f0); min-width:0; }
.summary-item .k { flex:none; color:var(--muted); font-size:12.5px; }
.summary-item .v { min-width:0; font-size:13px; overflow-wrap:anywhere; }
@media (max-width:720px) { .asset-summary { grid-template-columns:1fr; } }
.row-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.sec-title { font-size: 13px; font-weight: 540; margin: 20px 0 8px; padding-bottom: 6px; border-bottom: 1px solid rgba(31, 31, 31, .06); color: var(--gem-ink, #1f1f1f); }
.af-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 22px; }
@media (max-width: 720px) { .af-grid { grid-template-columns: 1fr; } }
.af-item { display: flex; gap: 10px; padding: 9px 0; border-bottom: 1px solid rgba(31, 31, 31, .055); font-size: 13px; align-items: center; }
.af-item .k { flex: 0 0 92px; color: var(--muted); font-size: 12.5px; }
.af-item .v { flex: 1; min-width: 0; word-break: break-word; }
.af-item .v input, .af-item .v select { width: 100%; }
.tl { list-style: none; margin: 0; padding: 0; }
.tl li { position: relative; padding: 0 0 14px 22px; font-size: 13px; }
.tl li::before { content: ''; position: absolute; left: 4px; top: 6px; width: 8px; height: 8px; border-radius: 50%; background: var(--gem-primary, #9dd2ff); }
.tl li::after { content: ''; position: absolute; left: 7px; top: 16px; bottom: 0; width: 1px; background: rgba(31, 31, 31, .07); }
.tl li:last-child::after { display: none; }
.tl li.edit::before { background: var(--muted); border-radius: 1px; }
.tl li.void::before { background: var(--red); }
.tl .when { font-family: var(--mono); font-size: 11.5px; color: var(--muted); }
.tl .actor { color: var(--muted); font-size: 11.5px; }
.lnk { border: 0; background: none; padding: 0; color: var(--gem-link, #0b57d0); cursor: pointer; font: inherit; text-decoration: none; border-bottom: 1px dashed rgba(11, 87, 208, .42); }
.photo-title { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.photo-actions { display: flex; gap: 8px; }
.photo-file { display: none !important; }
.photo-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(138px, 1fr)); gap: 10px; }
.photo-thumb { position: relative; border: 0; border-radius: 6px; overflow: hidden; background: var(--gem-surface, #fff); cursor: zoom-in; transition: box-shadow .15s, transform .15s; }
.photo-del { position: absolute; top: 6px; right: 6px; width: 24px; height: 24px; border-radius: 50%; border: 1px solid rgba(255, 255, 255, .75); background: rgba(31, 31, 31, .62); color: #fff; font-size: 16px; line-height: 1; cursor: pointer; display: flex; align-items: center; justify-content: center; padding: 0; z-index: 2; }
.photo-del:hover:not(:disabled) { background: var(--gem-red, #b3261e); color: #fff; }
.photo-del:disabled { opacity: .5; cursor: not-allowed; }
.photo-thumb:hover { box-shadow: 0 2px 8px -2px rgba(0, 0, 0, .16); transform: translateY(-1px); }
.photo-frame { aspect-ratio: 4 / 3; display: flex; align-items: center; justify-content: center; background: var(--gem-canvas, #faf9f9); overflow: hidden; }
.photo-frame img { width: 100%; height: 100%; object-fit: cover; display: block; }
.photo-ph { font-size: 12px; color: var(--muted); }
.photo-meta { display: flex; justify-content: space-between; gap: 6px; padding: 5px 8px; font-size: 11.5px; color: var(--muted); font-family: var(--mono); }
.photo-empty { padding: 11px 14px; border: 1px dashed var(--wms-border-soft); border-radius: 8px; background: var(--wms-surface-2); color: var(--wms-text-3); font-size: 12.5px; line-height: 18px; text-align: center; }
.photo-viewer { position: fixed; inset: 0; z-index: calc(var(--z-modal-mask) + 6); background: rgba(31, 31, 31, .88); display: flex; align-items: center; justify-content: center; padding: 52px 64px 68px; }
.pv-img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 6px; box-shadow: 0 18px 60px rgba(0, 0, 0, .45); background: #fff; cursor: default; }
.pv-loading { color: #f2f2f2; font-size: 14px; }
.pv-close { position: absolute; top: 12px; right: 16px; width: 38px; height: 38px; border-radius: 50%; border: 0; background: rgba(255, 255, 255, .16); color: #fff; font-size: 26px; line-height: 1; cursor: pointer; }
.pv-close:hover, .pv-nav:hover { background: rgba(255, 255, 255, .3); }
.pv-nav { position: absolute; top: 50%; transform: translateY(-50%); width: 42px; height: 54px; border: 0; border-radius: 6px; background: rgba(255, 255, 255, .16); color: #fff; font-size: 32px; line-height: 1; cursor: pointer; }
.pv-nav.prev { left: 12px; }
.pv-nav.next { right: 12px; }
.pv-bar { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); max-width: calc(100vw - 32px); display: flex; align-items: center; gap: 14px; flex-wrap: wrap; justify-content: center; padding: 8px 16px; border-radius: 8px; background: rgba(0, 0, 0, .58); color: #f2f2f2; font-size: 12px; }
.pv-bar .muted { color: #c4c7c5; }
.pv-name { max-width: 40vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pv-del { border: 0; background: rgba(255, 255, 255, .14); color: #ffd4d0; border-radius: 4px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
.pv-del:hover:not(:disabled) { background: rgba(179, 38, 30, .85); border-color: transparent; color: #fff; }
.pv-del:disabled { opacity: .5; cursor: not-allowed; }
@media (max-width: 720px) { .photo-viewer { padding: 48px 12px 76px; } .pv-nav { width: 34px; height: 46px; font-size: 26px; } .pv-bar { gap: 8px; font-size: 11.5px; } }

.asset-modal { position: fixed; z-index: calc(var(--z-toast) + 2); left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(700px, 94vw); max-height: 92vh; display: flex; flex-direction: column; background: var(--wms-surface, #111c30); color: var(--wms-text, #edf3fc); border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 12px; box-shadow: var(--wms-shadow-overlay, 0 18px 50px -18px rgba(0, 0, 0, .72)); overflow: hidden; }
.asset-modal.wide { width: min(820px, 95vw); }
.asset-modal.xwide { width: min(1040px, 96vw); }
.am-head { padding: 12px 18px 10px; display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; border-bottom: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.am-head h3 { margin: 3px 0 0; color: var(--wms-text, #edf3fc); font-size: 17px; font-weight: 600; line-height: 24px; }
.am-body { padding: 14px 18px 16px; overflow: auto; flex: 1; color: var(--wms-text, #edf3fc); }
.am-foot { padding: 10px 18px 12px; border-top: 1px solid var(--wms-border, #293f60); display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; background: var(--wms-header-bg, #13223a); }
.x { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border: 1px solid var(--wms-border, #293f60); border-radius: 50%; background: var(--wms-surface-2, #16243a); font-size: 20px; color: var(--wms-text-2, #b1c2d9); cursor: pointer; line-height: 1; padding: 0; }
.x:hover { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.form-error { margin: 0 0 12px; padding: 9px 12px; border: 1px solid rgba(255, 139, 152, .36); border-radius: 6px; background: rgba(255, 139, 152, .1); color: var(--wms-danger, #ff8b98); font-size: 12.5px; font-weight: 500; }
.pick-list { max-height: 200px; overflow: auto; border: 1px solid var(--wms-border, #293f60); border-radius: 6px; background: var(--wms-surface-2, #16243a); }
.pick-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-bottom: 1px solid var(--wms-border-soft, #213451); color: var(--wms-text, #edf3fc); cursor: pointer; font-size: 12.5px; }
.pick-row:last-child { border-bottom: none; }
.pick-row:hover { background: var(--wms-surface-3, #1c2d48); }
.pick-row .pick-name, .picked-row .pick-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pick-row input[type="checkbox"] { flex: 0 0 auto; }
.picked-box { max-height: 140px; overflow: auto; border: 1px solid var(--wms-border, #293f60); border-radius: 6px; background: var(--wms-surface-2, #16243a); margin: 10px 0; }
.picked-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-bottom: 1px solid var(--wms-border-soft, #213451); color: var(--wms-text, #edf3fc); font-size: 12.5px; }
.picked-row:last-child { border-bottom: none; }
.radio-chip { display: inline-flex; align-items: center; gap: 7px; padding: 7px 10px; border: 1px solid var(--wms-border, #293f60); border-radius: 4px; background: var(--wms-surface-2, #16243a); color: var(--wms-text-2, #b1c2d9); font-size: 12.5px; cursor: pointer; user-select: none; }
.radio-chip.on { border-color: var(--wms-accent, #7ab8ff); color: var(--wms-text, #edf3fc); background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); }
.radio-chip input { display: none; }
.reason-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.check-row { display: flex; align-items: center; gap: 8px; font-size: 12.5px; margin: 2px 0 12px; }
.in-lines { display: flex; flex-direction: column; gap: 10px; margin-bottom: 10px; }
.line-card { border: 1px solid var(--wms-border, #293f60); border-radius: 8px; padding: 10px 12px 12px; background: var(--wms-surface-2, #16243a); }
.line-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; font-size: 13px; }
.line-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px 12px; }
.line-grid .field { margin: 0; min-width: 0; }
@media (max-width: 820px) { .line-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.qty-input { text-align: center; }

/* ===== 单据弹窗内表格：全部单元格一起响应悬停，右侧“说明”列不再被固定底色盖住 ===== */
.asset-doc-dialog .flat-table th:last-child,
.asset-doc-dialog .flat-table td:last-child {
  position: static;
  box-shadow: none;
  background: transparent;
}
.asset-doc-dialog .flat-table tbody tr td { transition: background-color .12s ease; }
.asset-doc-dialog .flat-table tbody tr:hover td { background: var(--wms-row-hover); }
.st-table th:last-child, .st-table td:last-child, .ledger-table th:last-child, .ledger-table td:last-child { background: transparent; }

/* ===== 资产列表重排：表头与分组行不再比内容行更深；固定列宽；整行一致悬停 ===== */
.assets-page .asset-list-card .card-body.tight.scroll { background: var(--wms-surface); }
.assets-page .asset-list-card .asset-table { table-layout: fixed; width: 100%; }
.assets-page .asset-list-card .asset-group-table { min-width: 900px; }
.assets-page .asset-list-card .asset-flat-table { min-width: 1120px; }
.assets-page .asset-list-card .asset-subtable {
  width: 100%; min-width: 920px; table-layout: fixed; border-collapse: collapse; margin: 0;
}

/* 表头：与内容同底（浅色主题下为白底），用字重、字色和分隔线建立层级，不再用更深的蓝灰底压住内容 */
.assets-page .asset-list-card .asset-table > thead > tr > th,
.assets-page .asset-list-card .asset-subtable > thead > tr > th {
  background: var(--wms-surface) !important;
  color: var(--wms-text-2);
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  letter-spacing: .01em;
  padding: 10px 14px;
  border-bottom: 1px solid var(--wms-border);
  white-space: nowrap;
}
.assets-page .asset-list-card .asset-subtable > thead > tr > th {
  padding-top: 9px; padding-bottom: 9px;
  border-bottom-color: var(--wms-border-soft);
}
.assets-page .asset-list-card .asset-table > thead > tr > th.num,
.assets-page .asset-list-card .asset-subtable > thead > tr > th.num { text-align: right; padding-right: 16px; }
.assets-page .asset-list-card .asset-table > thead > tr > th.ops-head,
.assets-page .asset-list-card .asset-subtable > thead > tr > th.ops-head { text-align: right; padding-right: 16px; }
.assets-page .asset-list-card .asset-table > thead > tr > th.check-cell { padding-left: 14px; padding-right: 4px; }

/* 分组行：与卡片同底，靠加粗名称、折叠箭头和底部分隔线区分；悬停整行浅蓝高亮 */
.assets-page .asset-list-card .asset-group-table tbody tr.group-row { cursor: pointer; }
.assets-page .asset-list-card .asset-group-table tbody tr.group-row > td {
  background: var(--wms-surface) !important;
  color: var(--wms-text);
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--wms-border-soft);
  transition: background-color .12s ease;
}
.assets-page .asset-list-card .asset-group-table tbody tr.group-row:hover > td { background: var(--wms-accent-soft) !important; }
.assets-page .asset-list-card .asset-group-table tbody tr.group-row.expanded > td:first-child { box-shadow: inset 3px 0 0 var(--wms-accent); }
.assets-page .asset-list-card .asset-group-name { display: flex; align-items: center; gap: 8px; min-width: 0; }
.assets-page .asset-list-card .group-caret { flex: none; width: 14px; text-align: center; color: var(--wms-text-3); font-size: 12px; }
.assets-page .asset-list-card .group-row.expanded .group-caret { color: var(--wms-accent); }
.assets-page .asset-list-card .asset-group-name strong { color: var(--wms-text); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.assets-page .asset-list-card .asset-group-name .small { color: var(--wms-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.assets-page .asset-list-card .tag-row { display: flex; flex-wrap: wrap; gap: 4px; }
.assets-page .asset-list-card .asset-range { font-family: var(--mono, ui-monospace, Consolas, monospace); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* 展开区：缩进的独立圆角子表，头与内容同底，鼠标经过任意资产行整行高亮 */
.assets-page .asset-list-card .asset-group-table tbody tr.group-detail > td.group-detail-cell,
.assets-page .asset-list-card .asset-group-table tbody tr.group-detail:hover > td.group-detail-cell {
  background: var(--wms-surface) !important;
  padding: 2px 14px 14px 28px;
  border-bottom: 1px solid var(--wms-border-soft);
}
.assets-page .asset-list-card .asset-subtable-wrap {
  overflow-x: auto; overflow-y: hidden;
  background: var(--wms-surface);
  border: 1px solid var(--wms-border-soft);
  border-radius: 8px;
}
.assets-page .asset-list-card .asset-subtable tbody tr td {
  background: transparent;
  color: var(--wms-text);
  font-family: var(--font-sans);
  font-size: 13px;
  line-height: 20px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--wms-border-soft);
  vertical-align: middle;
  transition: background-color .12s ease;
}
.assets-page .asset-list-card .asset-subtable tbody tr:last-child td { border-bottom: none; }
.assets-page .asset-list-card .asset-subtable tbody tr:hover td { background: var(--wms-accent-soft) !important; }
.assets-page .asset-list-card .asset-code { font-family: var(--mono, ui-monospace, Consolas, monospace); font-size: 13px; font-weight: 600; letter-spacing: .01em; line-height: 19px; color: var(--wms-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.assets-page .asset-list-card button.asset-code-link {
  appearance: none; -webkit-appearance: none; display: inline-block; max-width: 100%;
  margin: 0; padding: 0; border: 0; background: transparent;
  color: var(--wms-accent-strong); text-align: left; cursor: pointer;
  text-decoration: underline; text-decoration-style: dotted; text-decoration-thickness: 1px; text-underline-offset: 3px;
  transition: color .12s ease;
}
.assets-page .asset-list-card button.asset-code-link:hover { color: var(--wms-accent); text-decoration-style: solid; }
.assets-page .asset-list-card button.asset-code-link:focus-visible { outline: 2px solid var(--wms-focus-ring); outline-offset: 2px; border-radius: 3px; }
.assets-page .asset-list-card .asset-sn { margin-top: 2px; color: var(--wms-text-3); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; }
.assets-page .asset-list-card .asset-name-line { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; margin-top: 2px; }
.assets-page .asset-list-card .asset-name-line strong { font-weight: 600; color: var(--wms-text); }
.assets-page .asset-list-card .asset-name-line .small { color: var(--wms-text-3); }
.assets-page .asset-list-card .asset-qty { padding-right: 16px !important; }
.assets-page .asset-list-card .asset-qty strong { font-family: var(--mono, ui-monospace, Consolas, monospace); font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
.assets-page .asset-list-card .perf-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.assets-page .asset-list-card .perf-tags .tag { margin: 0; font-size: 11px; line-height: 18px; padding: 2px 7px; white-space: nowrap; }
.assets-page .asset-list-card .ops-actions { flex-wrap: nowrap; justify-content: flex-end; gap: 6px; }
.assets-page .asset-list-card .ops-actions .btn.small { min-width: 46px; padding-left: 10px; padding-right: 10px; }

/* 逐张表格：同样固定列宽，所有列（含右侧吸附的操作列）在悬停时一起高亮 */
.assets-page .asset-list-card .asset-flat-table > tbody > tr > td { background: var(--wms-surface); transition: background-color .12s ease; }
.assets-page .asset-list-card .asset-flat-table > tbody > tr:hover > td { background: var(--wms-accent-soft) !important; }
.assets-page .asset-list-card .asset-flat-table > thead > tr > th:last-child { background: var(--wms-surface) !important; }
.assets-page .asset-list-card .asset-flat-table > tbody > tr > td:last-child { background: var(--wms-surface); }
.assets-page .asset-list-card .asset-flat-table > tbody > tr:hover > td:last-child { background: var(--wms-accent-soft) !important; }
.assets-page .asset-list-card .check-cell { text-align: center; padding-left: 8px !important; padding-right: 4px !important; }
.assets-page .asset-list-card .check-cell input { margin: 0; vertical-align: middle; }

/* ===== 资产卡片 · 顶部指标：5 项等宽一排放完，不再 3+2 留下空洞 ===== */
.assets-page .asset-stats {
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}
.assets-page .asset-stats .stat { padding: 14px 16px; min-width: 0; }
.assets-page .asset-stats .stat .label { font-size: 12px; font-weight: 500; color: var(--wms-text-2); letter-spacing: .01em; }
.assets-page .asset-stats .stat .value { display: flex; align-items: baseline; gap: 4px; margin-top: 6px; font-family: var(--mono, ui-monospace, Consolas, monospace); font-variant-numeric: tabular-nums; white-space: nowrap; }
.assets-page .asset-stats .stat-unit { font-family: var(--font-sans); font-size: 12px; font-weight: 500; color: var(--wms-text-3); letter-spacing: 0; }
@media (max-width: 1180px) { .assets-page .asset-stats { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (max-width: 720px) { .assets-page .asset-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.assets-page .inbound-remark { grid-column: span 3; }
@media (max-width: 820px) { .assets-page .line-grid .inbound-remark { grid-column: 1 / -1; } }

/* ===== 出库单弹窗：原因改成分段胶囊；勾选后数量直接写在行内，不再重复显示一整套已选列表 ===== */
.assets-page .asset-modal .radio-chip {
  position: relative; min-width: 56px; justify-content: center;
  padding: 7px 14px; border-radius: 999px;
  transition: background-color .12s ease, border-color .12s ease, color .12s ease;
}
.assets-page .asset-modal .radio-chip input {
  position: absolute; opacity: 0; width: 0; height: 0; margin: 0; padding: 0; border: 0; pointer-events: none;
}
.assets-page .asset-modal .radio-chip:hover { border-color: var(--wms-accent); color: var(--wms-text); }
.assets-page .asset-modal .radio-chip.on {
  background: var(--wms-accent); border-color: var(--wms-accent); color: var(--wms-on-accent); font-weight: 600;
}
.assets-page .asset-modal .out-pick-list { max-height: 248px; margin-top: 8px; border-radius: 8px; }
.assets-page .asset-modal .out-pick-row { padding: 10px 12px; gap: 10px; transition: background-color .12s ease; }
.assets-page .asset-modal .out-pick-row.picked { background: var(--wms-accent-soft); }
.assets-page .asset-modal .out-pick-row .out-code { flex: none; font-size: 12px; }
.assets-page .asset-modal .out-stock { flex: none; min-width: 76px; text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.assets-page .asset-modal .out-qty-wrap { display: inline-flex; align-items: center; gap: 6px; flex: none; }
.assets-page .asset-modal .out-qty-label { color: var(--wms-text-2); white-space: nowrap; }
.assets-page .asset-modal .out-qty { width: 64px; min-height: 32px; padding: 4px 6px; text-align: center; font-variant-numeric: tabular-nums; }
.assets-page .asset-modal .out-qty-error { flex: none; color: var(--wms-danger); font-size: 12px; white-space: nowrap; }
.assets-page .asset-modal .out-hint { margin: 10px 0 0; }
.assets-page .out-foot-sum { margin-right: auto; }

/* ===== 与「单据」页同款外壳：表格满宽贴边、吸顶表头、整页高度内滚动 ===== */
.assets-page .card-body.tight.scroll { max-height: calc(100vh - 520px); min-height: 200px; overflow: auto; }
.assets-page .card-body.tight.scroll > table { min-width: max-content; }
/* 展开区子表不参与吸顶，避免与主表表头叠在一起 */
.assets-page .card-body.tight.scroll .asset-subtable thead th { position: static; }

/* ===== 资产管理各子页共用表格语言：与卡片列表一致的白底表头、清晰分隔、整行悬停 ===== */
.assets-page .asset-common-table { table-layout: fixed; width: 100%; }
.assets-page .asset-common-table > thead > tr > th {
  background: var(--wms-surface) !important;
  color: var(--wms-text-2);
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  letter-spacing: .01em;
  padding: 10px 14px;
  border-bottom: 1px solid var(--wms-border);
  white-space: nowrap;
}
.assets-page .asset-common-table > tbody > tr > td {
  background: var(--wms-surface);
  transition: background-color .12s ease;
}
.assets-page .asset-common-table > tbody > tr:hover > td { background: var(--wms-row-hover) !important; }
.assets-page .asset-common-table.clickable-rows > tbody > tr { cursor: pointer; }
.assets-page .asset-common-table.clickable-rows > tbody > tr:hover > td { background: var(--wms-accent-soft) !important; }
.assets-page .asset-common-table > thead > tr > th.num { text-align: right; padding-right: 16px; }
.assets-page .asset-common-table > tbody > tr > td.num { padding-right: 16px; }

/* 单据 / 流水：多维度筛选按两行四列排布，第一列关键词略宽；窄屏自动降为两列 / 一列 */
.assets-page .docs-filter-bar,
.assets-page .ledger-filter-bar {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) repeat(3, minmax(0, 1fr));
  gap: 12px 14px;
  align-items: end;
}
.assets-page .docs-filter-bar .field,
.assets-page .ledger-filter-bar .field { min-width: 0; margin: 0; }
.assets-page .docs-filter-bar .filter-reset-field,
.assets-page .ledger-filter-bar .filter-reset-field { display: flex; align-items: flex-end; align-self: end; }
.assets-page .docs-filter-bar .filter-reset-field .btn,
.assets-page .ledger-filter-bar .filter-reset-field .btn { min-width: 96px; }
@media (max-width: 1100px) {
  .assets-page .docs-filter-bar,
  .assets-page .ledger-filter-bar { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .assets-page .docs-filter-bar,
  .assets-page .ledger-filter-bar { grid-template-columns: minmax(0, 1fr); }
}
.assets-page .docs-table { min-width: 1020px; }
.assets-page .docs-table > tbody > tr > td { padding-top: 11px; padding-bottom: 11px; }

/* 盘点列表：创建/确认时间两行对齐，不再被挤成三行断字 */
.assets-page .stocktake-table { min-width: 1120px; }
.assets-page .stocktake-table > tbody > tr > td { padding-top: 12px; padding-bottom: 12px; }
.assets-page .stocktake-table .stamp-cell { white-space: nowrap; font-variant-numeric: tabular-nums; }
.assets-page .stocktake-table .stamp-line { line-height: 20px; white-space: nowrap; }
.assets-page .stocktake-table .stamp-k { display: inline-block; margin-right: 6px; color: var(--wms-text-3); font-size: 11.5px; }

/* 盘点详情：已确认/只读状态不再放一个灰掉的输入框，也不重复出现“取消 + 关闭” */
.assets-page .st-note-readonly {
  display: flex; align-items: baseline; gap: 12px;
  margin-top: 12px; padding: 9px 12px;
  border-radius: 6px; background: var(--wms-surface-2);
  font-size: 13px; line-height: 20px; color: var(--wms-text);
}
.assets-page .st-note-readonly .k { flex: none; color: var(--wms-text-3); font-size: 12.5px; }
.assets-page .st-note-readonly .v { min-width: 0; overflow-wrap: anywhere; }

/* 流水表：9 列合计 1126px（1440 桌面内容区可直接放下），备注保留 200px；窄容器整表横向滚动，不再把备注压成竖排 */
.assets-page .ledger-table { min-width: 1126px; }
.assets-page .ledger-table > thead > tr > th { padding: 10px 8px; }
.assets-page .ledger-table > tbody > tr > td { padding: 10px 8px; vertical-align: middle; }
.assets-page .ledger-table > thead > tr > th.num { padding-right: 10px; }
.assets-page .ledger-table > tbody > tr > td.num { padding-right: 10px; }
.assets-page .ledger-table .ledger-actor { white-space: nowrap; }
.assets-page .ledger-table .ledger-custodian,
.assets-page .ledger-table .ledger-note { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.assets-page .ledger-table .ledger-time { white-space: nowrap; font-family: var(--mono, ui-monospace, Consolas, monospace); font-size: 12px; }
.assets-page .ledger-table .ledger-asset-name span { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--wms-text); }
.assets-page .ledger-table .ledger-asset-code { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.assets-page .ledger-table .ledger-asset-code .lnk { white-space: nowrap; }
.assets-page .ledger-summary {
  background: var(--wms-surface-2);
  color: var(--wms-text-2);
  border: 1px solid var(--wms-border-soft);
  border-radius: 8px;
  padding: 9px 12px;
}
.assets-page .ledger-summary b { color: var(--wms-text); font-family: var(--mono, ui-monospace, Consolas, monospace); }

/* 弹窗明细表头：与页面里的资产表同底同分隔线，不再用更深的蓝灰底 */
.assets-page .asset-modal .st-table > thead > tr > th,
.assets-page .asset-doc-dialog .flat-table > thead > tr > th {
  background: var(--wms-surface) !important;
  color: var(--wms-text-2);
  font-family: var(--font-sans);
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  letter-spacing: .01em;
  padding: 9px 12px;
  border-bottom: 1px solid var(--wms-border-soft);
  white-space: nowrap;
}
.assets-page .asset-doc-dialog .flat-table > tbody > tr > td { padding-top: 11px; padding-bottom: 11px; }
.assets-page .asset-doc-dialog .af-item .k { flex-basis: 112px; white-space: nowrap; }

/* ===== 列表行「操作」：一个按钮 + 弹出菜单，替代并排的多个按钮 ===== */
.assets-page .asset-list-card .action-trigger { min-width: 66px; justify-content: center; gap: 4px; }
.assets-page .asset-list-card .action-trigger .trigger-caret { font-size: 10px; line-height: 1; opacity: .72; transform: translateY(1px); }
.assets-page .asset-list-card .action-trigger.active { border-color: var(--wms-accent); background: var(--wms-accent-soft); color: var(--wms-text); }
.assets-page .asset-action-backdrop { position: fixed; inset: 0; z-index: calc(var(--z-toast) - 4); background: transparent; }
.assets-page .asset-action-menu {
  position: fixed; z-index: calc(var(--z-toast) - 3); width: 172px; padding: 5px;
  display: flex; flex-direction: column; gap: 1px;
  background: var(--wms-surface); color: var(--wms-text);
  border: 1px solid var(--wms-border-strong); border-radius: 10px;
  box-shadow: var(--wms-shadow-overlay);
}
.assets-page .asset-action-title {
  padding: 6px 9px 7px; font-size: 12px; font-weight: 600; line-height: 18px;
  color: var(--wms-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.assets-page .asset-action-title .muted { margin-left: 4px; font-family: var(--mono, ui-monospace, Consolas, monospace); font-size: 11px; font-weight: 400; color: var(--wms-text-3); }
.assets-page .asset-action-item {
  display: flex; align-items: center; width: 100%; padding: 8px 10px;
  border: 0; border-radius: 6px; background: transparent;
  color: var(--wms-text); font-family: var(--font-sans); font-size: 13px; line-height: 20px;
  text-align: left; white-space: nowrap; cursor: pointer; transition: background-color .12s ease, color .12s ease;
}
.assets-page .asset-action-item:hover:not(:disabled), .assets-page .asset-action-item:focus-visible { background: var(--wms-accent-soft); color: var(--wms-text); outline: none; }
.assets-page .asset-action-item.primary { color: var(--wms-accent-strong); font-weight: 600; }
.assets-page .asset-action-item:disabled { opacity: .42; cursor: not-allowed; }
.assets-page .asset-action-sep { height: 1px; margin: 4px 6px; background: var(--wms-border-soft); }

/* 合并汇总：名称/编号区间为弹性内容列，卡片数与数量为窄数值列并统一右对齐 */
.assets-page .asset-list-card .asset-group-table > thead > tr > th.num,
.assets-page .asset-list-card .asset-group-table tbody tr.group-row > td.num { text-align: right; padding-right: 14px; font-variant-numeric: tabular-nums; }
.assets-page .asset-list-card .asset-group-table > thead > tr > th:first-child,
.assets-page .asset-list-card .asset-group-table tbody tr.group-row > td:first-child { padding-left: 14px; }
/* 历史质检结论复核：只读提示 + 管理员登记依据，不替代原四维值 */
.review-panel { margin: 12px 0 4px; padding: 12px 14px; border: 1px solid var(--wms-border); border-radius: 8px; background: var(--wms-surface-2); }
.review-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.review-panel p { margin: 7px 0; color: var(--wms-text-2); line-height: 1.65; }
.review-panel textarea { width: 100%; min-height: 58px; padding: 8px 10px; border: 1px solid var(--wms-border); border-radius: 6px; background: var(--wms-input-bg); color: var(--wms-text); font: inherit; resize: vertical; }
.review-panel textarea:focus { outline: none; border-color: var(--wms-accent); box-shadow: 0 0 0 3px var(--wms-focus-ring); }
.review-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin-top: 8px; }
</style>
