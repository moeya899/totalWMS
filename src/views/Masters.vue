<script setup>
import { reactive, computed, ref, watch, onMounted, onUnmounted, nextTick } from 'vue'
import ComboSelect from '../components/ComboSelect.vue'
import MasterImportPanel from '../components/MasterImportPanel.vue'
import ComboAdminPanel from '../components/ComboAdminPanel.vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import { MASTER_IMPORT_DEFS } from '../core/excel.js'
import { compressAssetPhoto, formatKb, PRODUCT_PHOTO_MAX_BYTES } from '../core/assetPhoto.js'
import { abbrOfName } from '../core/assetNo.js'
import { api } from '../api/index.js'
import InfoTip from '../components/InfoTip.vue'
import { useDragSort } from '../composables/useDragSort.js'

// 二级菜单：一个菜单只处理一个大类，避免所有资料挤在一页
const TABS = [
  { id: 'categories', label: '商品类别' },
  { id: 'skus', label: '商品' },
  { id: 'asset-cats', label: '资产类别' },
  { id: 'asset-items', label: '资产名称' },
  { id: 'suppliers', label: '供应商' },
  { id: 'customers', label: '客户' },
  { id: 'drivers', label: '司机' },
  { id: 'locations', label: '库位' },
  { id: 'combos', label: '商品组合模式' }
]
const tab = ref('categories')

// v0.12：基础资料导入导出面板。切换二级菜单时自动收起，避免上一个类别的面板残留。
const importOpen = ref(false)
const importKind = computed(() => (tab.value === 'suppliers' || tab.value === 'customers' || tab.value === 'skus' || tab.value === 'categories' || tab.value === 'locations') ? tab.value : '')
const importTitle = computed(() => MASTER_IMPORT_DEFS[importKind.value]?.label || '')
function toggleImport () { importOpen.value = !importOpen.value }
function switchTab (id) { tab.value = id; importOpen.value = false }

const sku = reactive({ code: '', name: '', spec: '', unit: '', work_unit: '', pack_ratio: '', category_id: '', parent_ids: [], parentPick: '' })
const loc = reactive({ code: '', name: '' })
const cat = reactive({ code: '', name: '' })
const partner = reactive({ kind: 'supplier', code: '', name: '' })
// 司机（v1.0.27）：只有姓名 / 车牌号 / 电话三项，没有编码。
// 车牌号统一转大写后再比唯一，避免「粤A12345」和「粤a12345」被当成两辆车。
const driver = reactive({ name: '', plate_no: '', phone: '' })
const driverEditId = ref(null)
const driverEditLabel = ref('')
const drivers = computed(() => state.drivers || [])
const activeDriverCount = computed(() => drivers.value.filter(isActive).length)
function resetDriverForm () {
  Object.assign(driver, { name: '', plate_no: '', phone: '' })
  driverEditId.value = null
  driverEditLabel.value = ''
}
function editDriver (d) {
  if (!isAdmin.value) return
  driverEditId.value = d.id
  driverEditLabel.value = d.name
  Object.assign(driver, { name: d.name, plate_no: d.plate_no || '', phone: d.phone || '' })
}
async function saveDriver () {
  const payload = {
    name: String(driver.name || '').trim(),
    plate_no: String(driver.plate_no || '').trim().toUpperCase(),
    phone: String(driver.phone || '').trim()
  }
  if (!payload.name) { await actions.notify('error', '司机姓名不能为空'); return }
  if (driverEditId.value != null) {
    const ok = await actions.updateDriver(driverEditId.value, payload)
    if (ok) resetDriverForm()
  } else {
    const ok = await actions.createMaster('drivers', payload)
    if (ok) resetDriverForm()
  }
}

// ---------------- 资产类别 / 资产名称（基础资料，资产名称页比照商品页） ----------------
const assetMasters = reactive({ cats: [], items: [], photos: [], loading: false, loaded: false, error: '' })
const isAssetActive = x => x?.active === undefined || x.active === true || Number(x.active) === 1
const assetCatForm = reactive({ code: '', name: '', sortOrder: '' })
const assetCatEditId = ref(null)
const assetCatEditLabel = ref('')
const assetCatItemCount = id => assetMasters.items.filter(i => Number(i.category_id) === Number(id)).length
const activeAssetCatCount = computed(() => assetMasters.cats.filter(isAssetActive).length)
const activeAssetItemCount = computed(() => assetMasters.items.filter(isAssetActive).length)
async function loadAssetMasters () {
  if (assetMasters.loading) return
  assetMasters.loading = true
  assetMasters.error = ''
  try {
    const r = await api.assetMasters()
    assetMasters.cats = r.cats || []
    assetMasters.items = r.items || []
    assetMasters.photos = r.photos || []
    assetMasters.loaded = true
  } catch (e) {
    assetMasters.error = e.message || '资产资料加载失败'
  } finally { assetMasters.loading = false }
}
function resetAssetCatForm () {
  Object.assign(assetCatForm, { code: '', name: '', sortOrder: '' })
  assetCatEditId.value = null
  assetCatEditLabel.value = ''
}
function editAssetCat (c) {
  if (!isAdmin.value) return
  assetCatEditId.value = Number(c.id)
  assetCatEditLabel.value = c.name
  Object.assign(assetCatForm, { code: c.code, name: c.name, sortOrder: String(c.sort_order ?? '') })
}
async function saveAssetCat () {
  if (!isAdmin.value) return
  const name = String(assetCatForm.name || '').trim()
  if (!name) { await actions.notify('error', '资产类别名称不能为空'); return }
  const payload = { name, sortOrder: Number(assetCatForm.sortOrder) || 0 }
  try {
    if (assetCatEditId.value != null) {
      await api.updateAssetCategory(assetCatEditId.value, payload)
      await loadAssetMasters()
      resetAssetCatForm()
      actions.notify('ok', `资产类别「${name}」已保存`)
    } else {
      const code = String(assetCatForm.code || '').trim().toUpperCase()
      if (!/^[A-Z]{2,4}$/.test(code)) { await actions.notify('error', '类别前缀必须是 2–4 位大写字母（进入资产编号）'); return }
      await api.createAssetCategory({ ...payload, code })
      await loadAssetMasters()
      resetAssetCatForm()
      actions.notify('ok', `资产类别「${name}」已新增，前缀 ${code}`)
    }
  } catch (e) { await actions.notify('error', e.message || '保存资产类别失败') }
}
async function toggleAssetCatActive (c) {
  if (!isAdmin.value) return
  try {
    await api.updateAssetCategory(c.id, { active: !isAssetActive(c) })
    await loadAssetMasters()
    actions.notify('ok', `资产类别「${c.name}」已设为${isAssetActive(c) ? '不活跃' : '活跃'}`)
  } catch (e) { await actions.notify('error', e.message || '切换状态失败') }
}

// ---- 资产名称列表：按资产类别顺序分组；类别内顺序按 sort_order，可拖动调整（比照商品） ----
const assetItemTableRef = ref(null)
const collapsedAssetItemGroups = ref([])
const assetItemGroupKey = g => String(g.id)
const assetItemGroups = computed(() => {
  let offset = 0
  const out = []
  for (const c of assetMasters.cats) {
    const items = assetMasters.items.filter(i => Number(i.category_id) === Number(c.id))
    if (!items.length) continue
    out.push({ id: Number(c.id), name: c.name, code: c.code, items, offset })
    offset += items.length
  }
  return out
})
const flatAssetItemIds = computed(() => assetItemGroups.value.flatMap(g => g.items.map(i => Number(i.id))))
const assetItemById = id => assetMasters.items.find(i => Number(i.id) === Number(id))
const isAssetItemGroupCollapsed = key => collapsedAssetItemGroups.value.includes(String(key))
function toggleAssetItemGroup (key) {
  const k = String(key)
  const i = collapsedAssetItemGroups.value.indexOf(k)
  if (i >= 0) collapsedAssetItemGroups.value.splice(i, 1)
  else collapsedAssetItemGroups.value.push(k)
}
function collapseAllAssetItemGroups () { collapsedAssetItemGroups.value = assetItemGroups.value.map(assetItemGroupKey) }
function expandAllAssetItemGroups () { collapsedAssetItemGroups.value = [] }
const allAssetItemGroupsCollapsed = computed(() => assetItemGroups.value.length > 0 && assetItemGroups.value.every(g => isAssetItemGroupCollapsed(assetItemGroupKey(g))))
const noAssetItemGroupCollapsed = computed(() => !collapsedAssetItemGroups.value.some(k => assetItemGroups.value.some(g => assetItemGroupKey(g) === k)))
function dropAssetItemTo (sourceKey, targetKey, pos) {
  if (!isAdmin.value) return
  const original = flatAssetItemIds.value.slice()
  const ids = original.slice()
  const from = ids.findIndex(id => String(id) === String(sourceKey))
  const to = ids.findIndex(id => String(id) === String(targetKey))
  if (from < 0 || to < 0 || from === to) return
  const src = assetItemById(ids[from]); const dst = assetItemById(ids[to])
  if (!src || !dst || Number(src.category_id) !== Number(dst.category_id)) return
  const movedId = ids.splice(from, 1)[0]
  const at = ids.findIndex(id => String(id) === String(targetKey))
  ids.splice(pos === 'after' ? at + 1 : at, 0, movedId)
  if (ids.join(',') === original.join(',')) return
  const group = assetItemGroups.value.find(g => Number(g.id) === Number(src.category_id))
  if (!group) return
  const itemOf = it => ({ id: Number(it.id), label: it.name, sub: it.spec || it.code || '' })
  const beforeItems = group.items.map(itemOf)
  const afterItems = ids.map(id => assetItemById(id)).filter(Boolean).filter(it => Number(it.category_id) === Number(src.category_id)).map(itemOf)
  const moved = assetItemById(movedId)
  const windowInfo = buildReorderRows(beforeItems, afterItems, movedId)
  if (!windowInfo) return
  openReorderPreview({
    kind: 'asset-items', title: `确认调整「${group.name}」内资产名称顺序？`,
    scopeLabel: `资产类别：${group.name}（共 ${beforeItems.length} 个资产名称，仅对比该类别）`, ids, movedId,
    movedLabel: moved ? moved.name : '', ...windowInfo
  })
}
const { dragState: assetItemDrag, onHandleDown: onAssetItemHandleDown } = useDragSort({
  container: assetItemTableRef, immediate: false, sameGroup: true, touchHoldMs: 360, onDrop: dropAssetItemTo
})

// ---- 新增 / 编辑资产名称：弹窗比照「商品」，支持类别、编码、名称、规格与多张图片 ----
const assetItemDialogOpen = ref(false)
const assetItemSaving = ref(false)
const assetItemEditId = ref(null)
const assetItemEditLabel = ref('')
const assetItemForm = reactive({ category_id: '', code: '', name: '', spec: '' })
const assetItemCodeTouched = ref(false)
const assetItemPhotoInput = ref(null)
const assetItemPhotoCache = reactive({})
const assetItemPhotoBusy = ref('')
const removedAssetItemPhotoIds = ref([])
const pendingAssetItemPhotos = ref([])
const assetItemViewerKey = ref('')
const assetItemGalleryId = ref(null)
let pendingAssetItemPhotoSeq = 0
const assetItemCodeInput = computed({
  get: () => assetItemForm.code,
  set: v => {
    assetItemCodeTouched.value = true
    assetItemForm.code = String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
  }
})
watch(() => assetItemForm.name, name => {
  if (assetItemDialogOpen.value && assetItemEditId.value == null && !assetItemCodeTouched.value) {
    assetItemForm.code = abbrOfName(String(name || '').trim())
  }
})
const photoCountOfAssetItem = id => assetMasters.photos.filter(p => Number(p.item_id) === Number(id)).length
const existingAssetItemPhotos = computed(() => (assetItemEditId.value == null
  ? []
  : assetMasters.photos.filter(p => Number(p.item_id) === Number(assetItemEditId.value))))
const galleryAssetItem = computed(() => (assetItemGalleryId.value == null ? null : assetItemById(assetItemGalleryId.value)))
const galleryAssetItemPhotos = computed(() => (assetItemGalleryId.value == null
  ? []
  : assetMasters.photos.filter(p => Number(p.item_id) === Number(assetItemGalleryId.value))))
const galleryAssetItemPhotoItems = computed(() => galleryAssetItemPhotos.value.map(p => ({
  key: 'g' + p.id, id: Number(p.id), pending: false, name: p.original_name || '资产图片',
  size: p.size, created_at_text: p.created_at_text, created_by: p.created_by
})))
const assetItemModalPhotos = computed(() => [
  ...existingAssetItemPhotos.value
    .filter(p => !removedAssetItemPhotoIds.value.includes(Number(p.id)))
    .map(p => ({
      key: 'e' + p.id, id: Number(p.id), pending: false, name: p.original_name || '资产图片',
      size: p.size, created_at_text: p.created_at_text, created_by: p.created_by
    })),
  ...pendingAssetItemPhotos.value.map(x => ({
    key: x.key, id: null, pending: true, name: x.name,
    size: x.blob.size, created_at_text: '待保存', created_by: state.user?.display_name || state.user?.username || ''
  }))
])
const neededAssetItemPhotoIds = computed(() => {
  const ids = new Set()
  if (assetItemDialogOpen.value || assetItemEditId.value != null) existingAssetItemPhotos.value.forEach(p => ids.add(Number(p.id)))
  if (assetItemGalleryId.value != null) galleryAssetItemPhotos.value.forEach(p => ids.add(Number(p.id)))
  return [...ids].sort((a, b) => a - b)
})
const viewerAssetGalleryPhoto = computed(() => galleryAssetItemPhotoItems.value.find(x => x.key === assetItemViewerKey.value) || null)
const viewerAssetItemPhoto = computed(() => viewerAssetGalleryPhoto.value || assetItemModalPhotos.value.find(x => x.key === assetItemViewerKey.value) || null)
const viewerAssetItemList = computed(() => (viewerAssetGalleryPhoto.value ? galleryAssetItemPhotoItems.value : assetItemModalPhotos.value))
const viewerAssetItemIndex = computed(() => viewerAssetItemList.value.findIndex(x => x.key === assetItemViewerKey.value))
const assetItemPhotoEntry = item => {
  if (!item) return null
  if (item.pending) {
    const p = pendingAssetItemPhotos.value.find(x => x.key === item.key)
    return p ? { url: p.previewUrl, error: '' } : null
  }
  return assetItemPhotoCache[Number(item.id)] || null
}
function resetAssetItemForm () {
  Object.assign(assetItemForm, { category_id: '', code: '', name: '', spec: '' })
  assetItemEditId.value = null
  assetItemEditLabel.value = ''
  assetItemCodeTouched.value = false
}
function clearAssetItemPhotoStaging () {
  removedAssetItemPhotoIds.value = []
  for (const p of pendingAssetItemPhotos.value) if (p.previewUrl) URL.revokeObjectURL(p.previewUrl)
  pendingAssetItemPhotos.value = []
  assetItemViewerKey.value = ''
  assetItemPhotoBusy.value = ''
}
function openCreateAssetItem () {
  if (!isAdmin.value) return
  resetAssetItemForm()
  clearAssetItemPhotoStaging()
  const defCat = assetMasters.cats.find(isAssetActive) || assetMasters.cats[0]
  assetItemForm.category_id = defCat ? defCat.id : ''
  assetItemDialogOpen.value = true
}
function editAssetItem (it) {
  if (!isAdmin.value) return
  assetItemEditId.value = Number(it.id)
  assetItemEditLabel.value = `${it.code || it.abbr || ''} ${it.name}`.trim()
  Object.assign(assetItemForm, { category_id: Number(it.category_id), code: it.code || it.abbr || '', name: it.name, spec: it.spec || '' })
  assetItemCodeTouched.value = true
  clearAssetItemPhotoStaging()
  assetItemDialogOpen.value = true
}
function closeAssetItemDialog (force = false) {
  if (!force && (assetItemSaving.value || assetItemPhotoBusy.value)) return
  assetItemDialogOpen.value = false
  assetItemViewerKey.value = ''
  clearAssetItemPhotoStaging()
  resetAssetItemForm()
}
function revokeAllAssetItemPhotoUrls () {
  for (const k of Object.keys(assetItemPhotoCache)) {
    if (assetItemPhotoCache[k]?.url) URL.revokeObjectURL(assetItemPhotoCache[k].url)
    delete assetItemPhotoCache[k]
  }
}
async function syncAssetItemPhotoBlobs () {
  const ids = new Set(neededAssetItemPhotoIds.value.map(Number))
  for (const k of Object.keys(assetItemPhotoCache)) {
    if (!ids.has(Number(k))) {
      if (assetItemPhotoCache[k]?.url) URL.revokeObjectURL(assetItemPhotoCache[k].url)
      delete assetItemPhotoCache[k]
    }
  }
  await Promise.all([...ids].map(async id => {
    if (assetItemPhotoCache[id]) return
    assetItemPhotoCache[id] = { url: '', loading: true, error: '' }
    try {
      const blob = await api.assetItemPhotoBlob(id)
      const cur = assetItemPhotoCache[id]
      if (!cur) return
      cur.url = URL.createObjectURL(blob)
      cur.loading = false
    } catch (e) {
      const cur = assetItemPhotoCache[id]
      if (cur) { cur.loading = false; cur.error = e.message || '图片加载失败' }
    }
  }))
}
watch(() => neededAssetItemPhotoIds.value.join(','), () => { syncAssetItemPhotoBlobs() })
function openAssetItemGallery (it) {
  if (!it) return
  assetItemViewerKey.value = ''
  assetItemGalleryId.value = Number(it.id)
}
function closeAssetItemGallery () {
  assetItemGalleryId.value = null
  assetItemViewerKey.value = ''
}
function pickAssetItemPhotos () {
  if (!isAdmin.value || assetItemPhotoBusy.value) return
  assetItemPhotoInput.value?.click()
}
async function onAssetItemPhotosPicked (e) {
  const input = e?.target
  const files = [...(input?.files || [])]
  if (input) input.value = ''
  if (!files.length || !assetItemDialogOpen.value || assetItemPhotoBusy.value) return
  const failures = []
  try {
    for (let i = 0; i < files.length; i++) {
      assetItemPhotoBusy.value = files.length > 1 ? `正在压缩图片（${i + 1} / ${files.length}）…` : '正在压缩图片…'
      try {
        const out = await compressAssetPhoto(files[i], '资产图片', PRODUCT_PHOTO_MAX_BYTES)
        pendingAssetItemPhotos.value.push({
          key: 'n' + (++pendingAssetItemPhotoSeq),
          blob: out.blob, width: out.width, height: out.height, name: out.name,
          previewUrl: URL.createObjectURL(out.blob)
        })
      } catch (err) {
        failures.push(`${files[i]?.name || '图片'}：${err.message || '压缩失败'}`)
      }
    }
  } finally { assetItemPhotoBusy.value = '' }
  if (failures.length) actions.notify('error', `有 ${failures.length} 张图片未加入：${failures[0]}${failures.length > 1 ? ` 等 ${failures.length} 张` : ''}`)
  else actions.notify('ok', `已添加 ${files.length} 张图片，保存资产名称后生效`)
}
function removeAssetItemModalPhoto (item) {
  if (!item || assetItemPhotoBusy.value) return
  if (item.pending) {
    const i = pendingAssetItemPhotos.value.findIndex(x => x.key === item.key)
    if (i >= 0) {
      URL.revokeObjectURL(pendingAssetItemPhotos.value[i].previewUrl)
      pendingAssetItemPhotos.value.splice(i, 1)
    }
  } else {
    const id = Number(item.id)
    if (!removedAssetItemPhotoIds.value.includes(id)) removedAssetItemPhotoIds.value.push(id)
  }
  if (assetItemViewerKey.value === item.key) assetItemViewerKey.value = ''
}
function openAssetItemViewer (item) { assetItemViewerKey.value = item.key }
function closeAssetItemViewer () { assetItemViewerKey.value = '' }
function stepAssetItemViewer (delta) {
  const list = viewerAssetItemList.value
  const i = viewerAssetItemIndex.value + delta
  if (i < 0 || i >= list.length) return
  assetItemViewerKey.value = list[i].key
}
function onAssetItemKeydown (e) {
  if (!assetItemDialogOpen.value && assetItemGalleryId.value == null) return
  if (e.key === 'Escape') {
    if (state.dialog) return
    e.preventDefault(); e.stopPropagation()
    if (assetItemViewerKey.value) { assetItemViewerKey.value = ''; return }
    if (assetItemDialogOpen.value) closeAssetItemDialog()
    else closeAssetItemGallery()
    return
  }
  if (!assetItemViewerKey.value) return
  if (e.key === 'ArrowLeft') { e.preventDefault(); stepAssetItemViewer(-1) }
  else if (e.key === 'ArrowRight') { e.preventDefault(); stepAssetItemViewer(1) }
}
async function uploadPendingAssetItemPhotos (itemId) {
  const list = pendingAssetItemPhotos.value.slice()
  let uploaded = 0
  const failures = []
  for (let i = 0; i < list.length; i++) {
    assetItemPhotoBusy.value = list.length > 1 ? `正在上传图片（${i + 1} / ${list.length}）…` : '正在上传图片…'
    try {
      const dataUrl = await blobToDataUrl(list[i].blob)
      await api.uploadAssetItemPhoto({ itemId, data: dataUrl, name: list[i].name, width: list[i].width, height: list[i].height })
      uploaded++
    } catch (err) {
      failures.push(`${list[i].name}：${err.message || '上传失败'}`)
    }
  }
  return { uploaded, failures }
}
async function applyAssetItemPhotoChanges (itemId) {
  let uploaded = 0
  const failures = []
  for (const id of removedAssetItemPhotoIds.value.slice()) {
    assetItemPhotoBusy.value = '正在删除图片…'
    try { await api.deleteAssetItemPhoto(id) } catch (err) { failures.push(`删除图片失败：${err.message || '未知错误'}`) }
  }
  if (pendingAssetItemPhotos.value.length) {
    const up = await uploadPendingAssetItemPhotos(itemId)
    uploaded = up.uploaded
    failures.push(...up.failures)
  }
  return { uploaded, failures }
}
async function saveAssetItem () {
  if (!isAdmin.value || assetItemSaving.value || assetItemPhotoBusy.value) return
  const isEdit = assetItemEditId.value != null
  const before = isEdit ? assetItemById(assetItemEditId.value) : null
  const categoryId = Number(assetItemForm.category_id)
  const name = String(assetItemForm.name || '').trim()
  const code = String(assetItemForm.code || '').trim().toUpperCase()
  const spec = String(assetItemForm.spec || '').trim()
  if (!categoryId) { await actions.notify('error', '请选择所属资产类别'); return }
  if (!name) { await actions.notify('error', '资产名称不能为空'); return }
  if (!isEdit && !/^[A-Z0-9]{1,8}$/.test(code)) { await actions.notify('error', '资产名称编码必须为 1–8 位大写字母或数字（如 SMQ、BG001）'); return }
  if (isEdit && code !== (before?.code || before?.abbr)) { await actions.notify('error', '资产名称编码一经创建不可更改'); return }
  const hasPhotoOps = removedAssetItemPhotoIds.value.length > 0 || pendingAssetItemPhotos.value.length > 0
  assetItemSaving.value = true
  try {
    if (isEdit) {
      const itemId = Number(assetItemEditId.value)
      const r = await api.updateAssetItem(itemId, { categoryId, name, spec })
      let photoError = '', uploaded = 0
      if (hasPhotoOps) {
        const res = await applyAssetItemPhotoChanges(itemId)
        uploaded = res.uploaded
        if (res.failures.length) photoError = res.failures[0] + (res.failures.length > 1 ? ` 等 ${res.failures.length} 项` : '')
      }
      closeAssetItemDialog(true)
      await loadAssetMasters()
      if (photoError) await actions.notify('error', `资产名称已保存，但图片处理失败：${photoError}`)
      else await actions.notify('ok', `资产名称「${name}」已保存${uploaded ? `（新上传 ${uploaded} 张图片）` : ''}${r.renamed_cards ? `；同步更新 ${r.renamed_cards} 张已有卡片名称` : ''}${r.moved_cards ? `；同步调整 ${r.moved_cards} 张已有卡片类别` : ''}`)
    } else {
      const out = await api.createAssetItem({ categoryId, name, code, spec })
      const newId = Number(out?.id)
      let uploaded = 0
      const failures = []
      if (newId > 0 && pendingAssetItemPhotos.value.length) {
        const up = await uploadPendingAssetItemPhotos(newId)
        uploaded = up.uploaded
        failures.push(...up.failures)
      }
      closeAssetItemDialog(true)
      await loadAssetMasters()
      if (failures.length) await actions.notify('error', `资产名称「${name}」已创建，但 ${failures.length} 张图片上传失败：${failures[0]}`)
      else await actions.notify('ok', `资产名称「${name}」已新增，编码 ${out?.code || code}${uploaded ? `，已上传 ${uploaded} 张图片` : ''}`)
    }
  } catch (e) {
    await actions.notify('error', e.message || '保存资产名称失败')
  } finally {
    assetItemSaving.value = false
    assetItemPhotoBusy.value = ''
  }
}
async function toggleAssetItemActive (it) {
  if (!isAdmin.value) return
  try {
    await api.updateAssetItem(it.id, { active: !isAssetActive(it) })
    await loadAssetMasters()
    actions.notify('ok', `资产名称「${it.name}」已设为${isAssetActive(it) ? '不活跃' : '活跃'}`)
  } catch (e) { await actions.notify('error', e.message || '切换状态失败') }
}
const isActive = x => x.active === undefined || x.active === true || Number(x.active) === 1
const catName = id => state.categories.find(c => Number(c.id) === Number(id))?.name || '未分类'
// v0.10 删除=物理删除，库里没有已删商品；此过滤保留作兼容防御（针对恢复的旧备份），
// 只列正常商品用于基础资料列表 / 新建下拉 / 编码联想 / 模板对照。
const liveSkus = computed(() => state.skus.filter(s => !s.deleted_at))
const skuLabel = s => `${s.code} ${s.name}${s.spec ? ' ' + s.spec : ''}`
const skuCount = id => liveSkus.value.filter(s => Number(s.category_id) === Number(id)).length
// v0.25 父子关系：废除「一个子只能一个父 / 只能两层」。礼盒 C 可同时挂 A、B 两个父，
// 父本身也能再挂父；只要沿父子边连通即同族，可用转换单做 1A+1B→1C。
const skuById = id => liveSkus.value.find(s => Number(s.id) === Number(id))
const parentName = id => id == null ? '—' : (skuById(id)?.name || `#${id}`)
const parentsText = s => {
  const ids = Array.isArray(s.parent_ids) ? s.parent_ids : (s.parent_id == null ? [] : [s.parent_id])
  return ids.length ? ids.map(parentName).join('、') : '—'
}
const parentOptions = computed(() => liveSkus.value
  .filter(s => Number(s.id) !== Number(editingId.value))              // 不能自己是自己的父
  .filter(s => !(sku.parent_ids || []).some(x => Number(x) === Number(s.id))) // 已选的不重复列
  .map(s => ({ value: s.id, label: skuLabel(s), keywords: `${s.code} ${s.name} ${s.spec}` })))
function addParent (value = sku.parentPick) {
  const id = value
  if (id == null || id === '') return
  if (!(sku.parent_ids || []).some(x => Number(x) === Number(id))) sku.parent_ids.push(Number(id))
  sku.parentPick = ''
}
function onParentPicked (opt) {
  if (opt && opt.value != null && opt.value !== '') addParent(opt.value)
}
function removeParent (id) { sku.parent_ids = sku.parent_ids.filter(x => Number(x) !== Number(id)) }
const suppliers = computed(() => state.partners.filter(p => p.kind === 'supplier'))
const customers = computed(() => state.partners.filter(p => p.kind === 'customer'))

// 活跃 / 不活跃：只影响「新建单据下拉框」，不删除数据、不清库存
async function toggleActive (kind, row) {
  await actions.setMasterActive(kind, row.id, !isActive(row))
}
const activeCounts = computed(() => ({
  categories: state.categories.filter(isActive).length,
  skus: liveSkus.value.filter(isActive).length,
  locations: state.locations.filter(isActive).length,
  partners: state.partners.filter(isActive).length
}))

const categoryOptions = computed(() => [
  { value: '', label: '未分类' },
  ...state.categories.map(c => ({
    value: c.id, label: c.name + (isActive(c) ? '' : '（停用）'),
    sub: c.code, keywords: `${c.code} ${c.name}`, tag: isActive(c) ? '' : '停用'
  }))
])

// state.categories 已按后端 sort_order 下发，这里直接按数组顺序展示与移动
const orderedCategories = computed(() => state.categories)

// 商品按类别分组：类别顺序 = categories.sort_order，类内顺序 = skus.sort_order。
// bootstrap 已按 sort_order 下发，这里直接沿用数组顺序，避免前后端两套排序口径。
const skuGroups = computed(() => {
  const groups = state.categories.map(c => ({ id: c.id, name: c.name, skus: [] }))
  const loose = { id: null, name: '未分类', skus: [] }
  for (const s of liveSkus.value) {
    const g = groups.find(x => x.id === s.category_id)
    ;(g || loose).skus.push(s)
  }
  return [...groups, loose].filter(g => g.skus.length)
})

// 大类折叠状态：默认全部展开；只折叠商品行，大类标题行始终保留。
const skuGroupKey = g => (g.id == null ? 'loose' : String(g.id))
const collapsedSkuGroups = ref([])
const isSkuGroupCollapsed = key => collapsedSkuGroups.value.includes(String(key))
function toggleSkuGroup (key) {
  const k = String(key)
  const list = collapsedSkuGroups.value
  const i = list.indexOf(k)
  if (i >= 0) list.splice(i, 1)
  else list.push(k)
}
function collapseAllSkuGroups () { collapsedSkuGroups.value = skuGroups.value.map(skuGroupKey) }
function expandAllSkuGroups () { collapsedSkuGroups.value = [] }
const allSkuGroupsCollapsed = computed(() => skuGroups.value.length > 0 && skuGroups.value.every(g => isSkuGroupCollapsed(skuGroupKey(g))))
const noSkuGroupCollapsed = computed(() => !collapsedSkuGroups.value.some(k => skuGroups.value.some(g => skuGroupKey(g) === k)))

// 表格是「分组展示」，但后端重排要的是完整的一维 id 排列。
// groupOffsets 记录每组在扁平数组里的起点，用于显示全局序号。
const flatSkuIds = computed(() => skuGroups.value.flatMap(g => g.skus.map(s => s.id)))
const groupOffsets = computed(() => {
  const out = []
  let n = 0
  for (const g of skuGroups.value) { out.push(n); n += g.skus.length }
  return out
})

// 拖拽排序（类别表 / 商品表）：非即时模式——拖动时只显示插入线；
// 松手不直接落库，先弹「变更前后顺序对比」确认框，用户同意后才执行。
// 商品只能在同类别组内拖动；类别可整表拖动。行内不再保留 ↑↓ 按钮。
const catTableRef = ref(null)
const skuTableRef = ref(null)
const reorderPreview = ref(null)
const reorderBusy = ref(false)
let reorderScrollState = null

function capturePageScroll () {
  const doc = document.scrollingElement || document.documentElement
  const main = document.querySelector('.main')
  const nav = document.querySelector('.sidebar nav')
  return {
    x: window.pageXOffset || (doc && doc.scrollLeft) || 0,
    y: window.pageYOffset || (doc && doc.scrollTop) || (document.body && document.body.scrollTop) || 0,
    main: main ? main.scrollTop : 0,
    nav: nav ? nav.scrollTop : 0
  }
}
function restorePageScroll (s) {
  if (!s) return
  try { window.scrollTo(s.x, s.y) } catch (e) {}
  const doc = document.scrollingElement || document.documentElement
  if (doc) doc.scrollTop = s.y
  if (document.body) document.body.scrollTop = s.y
  const main = document.querySelector('.main')
  if (main) main.scrollTop = s.main
  const nav = document.querySelector('.sidebar nav')
  if (nav) nav.scrollTop = s.nav
}
/**
 * 生成「变更前 / 变更后」对比行：最多 5 行，只取变更行所在序列（大类）。
 * 变更行 = 被拖动项的新位置 p；窗口尽量让它在第 3 行（居中）：
 *   start = clamp(p - 2, 0, n - 5)（n<=5 时 start=0）。
 * 例：序列只有 2 行且变更行在第 2 行 → 显示 2 行，变更行在最下面；
 *     序列 4 行且变更行在第 2 行 → 显示 4 行，变更行在第二行；
 *     序列 ≥5 行且变更行不在两端 → 显示 5 行，变更行在第 3 行居中。
 */
function buildReorderRows (beforeItems, afterItems, movedId) {
  const n = afterItems.length
  const p = afterItems.findIndex(x => String(x.id) === String(movedId))
  if (p < 0) return null
  const start = n <= 5 ? 0 : Math.max(0, Math.min(p - 2, n - 5))
  const end = Math.min(n, start + 5)
  const rows = []
  for (let i = start; i < end; i++) {
    const b = beforeItems[i] || null
    const a = afterItems[i] || null
    rows.push({
      key: i, position: i + 1, before: b, after: a,
      changed: i === p,
      shifted: i !== p && String(b && b.id) !== String(a && a.id)
    })
  }
  return { rows, total: n, start, end, changedRow: p - start + 1, changedIndex: p }
}
function openReorderPreview (draft) {
  if (!isAdmin.value || !draft) return
  reorderScrollState = capturePageScroll()
  reorderPreview.value = draft
}
function cancelReorderPreview () {
  if (reorderBusy.value) return
  reorderPreview.value = null
  // 未执行任何变更：保持用户原来位置
  restorePageScroll(reorderScrollState)
}
async function confirmReorderPreview () {
  const draft = reorderPreview.value
  if (!draft || reorderBusy.value) return
  reorderBusy.value = true
  const saved = reorderScrollState || capturePageScroll()
  try {
    let ok = false
    if (draft.kind === 'skus') ok = await actions.reorderSkus(draft.ids)
    else if (draft.kind === 'asset-items') {
      try {
        await api.reorderAssetItems(draft.ids)
        await loadAssetMasters()
        ok = true
      } catch (e) {
        await actions.notify('error', e.message || '保存资产名称顺序失败')
      }
    } else ok = await actions.reorderCategories(draft.ids)
    if (!ok) return
    reorderPreview.value = null
    // 重排成功后数据刷新可能改变表格高度/焦点：在下一帧与短暂延时后把滚动位置钉回弹框前的位置。
    const pinScroll = () => restorePageScroll(saved)
    await nextTick(); pinScroll()
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(pinScroll)
    setTimeout(pinScroll, 60)
    setTimeout(pinScroll, 240)
    setTimeout(pinScroll, 480)
  } finally {
    reorderBusy.value = false
  }
}
function dropCategoryTo (sourceKey, targetKey, pos) {
  if (!isAdmin.value) return
  const beforeItems = orderedCategories.value.map(c => ({ id: Number(c.id), label: c.name, sub: c.code || '' }))
  const original = beforeItems.map(x => x.id)
  const ids = original.slice()
  const from = ids.findIndex(id => String(id) === String(sourceKey))
  const to = ids.findIndex(id => String(id) === String(targetKey))
  if (from < 0 || to < 0 || from === to) return
  const movedId = ids.splice(from, 1)[0]
  const at = ids.findIndex(id => String(id) === String(targetKey))
  ids.splice(pos === 'after' ? at + 1 : at, 0, movedId)
  if (ids.join(',') === original.join(',')) return
  const byId = new Map(beforeItems.map(x => [x.id, x]))
  const afterItems = ids.map(id => byId.get(id))
  const moved = byId.get(movedId)
  const windowInfo = buildReorderRows(beforeItems, afterItems, movedId)
  if (!windowInfo) return
  openReorderPreview({
    kind: 'categories', title: '确认调整商品类别顺序？',
    scopeLabel: `商品类别（共 ${beforeItems.length} 项）`, ids, movedId,
    movedLabel: moved ? moved.label : '', ...windowInfo
  })
}
function dropSkuTo (sourceKey, targetKey, pos) {
  if (!isAdmin.value) return
  const original = flatSkuIds.value.slice()
  const ids = original.slice()
  const from = ids.findIndex(id => String(id) === String(sourceKey))
  const to = ids.findIndex(id => String(id) === String(targetKey))
  if (from < 0 || to < 0 || from === to) return
  const src = skuById(ids[from]); const dst = skuById(ids[to])
  if (!src || !dst) return
  const srcCat = src.category_id == null ? null : Number(src.category_id)
  const dstCat = dst.category_id == null ? null : Number(dst.category_id)
  if (srcCat !== dstCat) return
  const movedId = ids.splice(from, 1)[0]
  const at = ids.findIndex(id => String(id) === String(targetKey))
  ids.splice(pos === 'after' ? at + 1 : at, 0, movedId)
  if (ids.join(',') === original.join(',')) return
  const group = skuGroups.value.find(g => (g.id == null ? null : Number(g.id)) === srcCat)
  if (!group) return
  const itemOf = s => ({ id: Number(s.id), label: s.name, sub: s.spec || s.code || '' })
  const beforeItems = group.skus.map(itemOf)
  const afterItems = ids.map(id => skuById(id)).filter(Boolean)
    .filter(s => (s.category_id == null ? null : Number(s.category_id)) === srcCat).map(itemOf)
  const moved = skuById(movedId)
  const windowInfo = buildReorderRows(beforeItems, afterItems, movedId)
  if (!windowInfo) return
  openReorderPreview({
    kind: 'skus', title: `确认调整「${group.name}」内商品顺序？`,
    scopeLabel: `大类：${group.name}（共 ${beforeItems.length} 个商品，仅对比该大类）`, ids, movedId,
    movedLabel: moved ? moved.name : '', ...windowInfo
  })
}
const { dragState: catDrag, onHandleDown: onCatHandleDown } = useDragSort({
  container: catTableRef, immediate: false, touchHoldMs: 360, onDrop: dropCategoryTo
})
const { dragState: skuDrag, onHandleDown: onSkuHandleDown } = useDragSort({
  container: skuTableRef, immediate: false, sameGroup: true, touchHoldMs: 360, onDrop: dropSkuTo
})

// 商品创建后不可删除；仅编码永久锁定，其余字段可编辑并记入更改记录（图片与活跃状态照旧在各自入口维护）。
// v1.0.53：新增 / 编辑统一走顶部「新增商品」/ 行尾「编辑」打开的对话框，不再在页面底部常驻表单；
// 商品图片在对话框内先本地压缩暂存，新增与删除都在点击保存后才落库，取消 / 关闭不会产生脏数据。
const editingId = ref(null)
const editingLabel = ref('')
const skuDialogOpen = ref(false)
const skuSaving = ref(false)
const skuPhotoInput = ref(null)
const skuPhotoCache = reactive({})
const skuPhotoBusy = ref('')
const removedPhotoIds = ref([])
const pendingSkuPhotos = ref([])
const skuViewerKey = ref('')
const gallerySkuId = ref(null)
let pendingPhotoSeq = 0
// 编辑对话框下方的「更改记录」：每次打开现查，保存成功后重新打开即可看到刚写入的一条。
const skuHistory = ref([])
const skuHistoryLoading = ref(false)
const skuHistoryError = ref('')
let skuHistorySeq = 0
function invalidateSkuHistory () {
  skuHistorySeq++
  skuHistory.value = []
  skuHistoryLoading.value = false
  skuHistoryError.value = ''
}
async function loadSkuHistory (id) {
  const seq = ++skuHistorySeq
  skuHistory.value = []
  skuHistoryError.value = ''
  skuHistoryLoading.value = true
  try {
    const res = await api.skuHistory(id)
    if (seq !== skuHistorySeq) return
    skuHistory.value = Array.isArray(res?.rows) ? res.rows : []
  } catch (e) {
    if (seq !== skuHistorySeq) return
    skuHistoryError.value = e?.message || '更改记录加载失败'
  } finally {
    if (seq === skuHistorySeq) skuHistoryLoading.value = false
  }
}
const historyValue = v => (v == null || v === '') ? '（空）' : String(v)

const photoCountOfSku = id => (state.sku_photos || []).filter(p => Number(p.sku_id) === Number(id)).length
const existingSkuPhotos = computed(() => (editingId.value == null
  ? []
  : (state.sku_photos || []).filter(p => Number(p.sku_id) === Number(editingId.value))))
const gallerySku = computed(() => (gallerySkuId.value == null
  ? null
  : (state.skus || []).find(s => Number(s.id) === Number(gallerySkuId.value)) || null))
const galleryPhotos = computed(() => (gallerySkuId.value == null
  ? []
  : (state.sku_photos || []).filter(p => Number(p.sku_id) === Number(gallerySkuId.value))))
const galleryPhotoItems = computed(() => galleryPhotos.value.map(p => ({
  key: 'g' + p.id, id: Number(p.id), pending: false, name: p.original_name || '商品图片',
  size: p.size, created_at_text: p.created_at_text, created_by: p.created_by
})))
const skuModalPhotos = computed(() => [
  ...existingSkuPhotos.value
    .filter(p => !removedPhotoIds.value.includes(Number(p.id)))
    .map(p => ({
      key: 'e' + p.id, id: Number(p.id), pending: false, name: p.original_name || '商品图片',
      size: p.size, created_at_text: p.created_at_text, created_by: p.created_by
    })),
  ...pendingSkuPhotos.value.map(x => ({
    key: x.key, id: null, pending: true, name: x.name,
    size: x.blob.size, created_at_text: '待保存', created_by: state.user?.display_name || state.user?.username || ''
  }))
])
const neededSkuPhotoIds = computed(() => {
  const ids = new Set()
  if (skuDialogOpen.value || editingId.value != null) existingSkuPhotos.value.forEach(p => ids.add(Number(p.id)))
  if (gallerySkuId.value != null) galleryPhotos.value.forEach(p => ids.add(Number(p.id)))
  return [...ids].sort((a, b) => a - b)
})
const viewerGalleryPhoto = computed(() => galleryPhotoItems.value.find(x => x.key === skuViewerKey.value) || null)
const viewerSkuPhoto = computed(() => viewerGalleryPhoto.value || skuModalPhotos.value.find(x => x.key === skuViewerKey.value) || null)
const viewerSkuList = computed(() => (viewerGalleryPhoto.value ? galleryPhotoItems.value : skuModalPhotos.value))
const viewerSkuIndex = computed(() => viewerSkuList.value.findIndex(x => x.key === skuViewerKey.value))
const skuPhotoEntry = item => {
  if (!item) return null
  if (item.pending) {
    const p = pendingSkuPhotos.value.find(x => x.key === item.key)
    return p ? { url: p.previewUrl, error: '' } : null
  }
  return skuPhotoCache[Number(item.id)] || null
}

function resetSkuForm (keepCategory = true) {
  const keepCat = keepCategory ? sku.category_id : ''
  Object.assign(sku, { code: '', name: '', spec: '', unit: '', work_unit: '', pack_ratio: '', category_id: keepCat, parent_ids: [], parentPick: '' })
  editingId.value = null
  editingLabel.value = ''
}
function clearSkuPhotoStaging () {
  removedPhotoIds.value = []
  for (const p of pendingSkuPhotos.value) if (p.previewUrl) URL.revokeObjectURL(p.previewUrl)
  pendingSkuPhotos.value = []
  skuViewerKey.value = ''
  skuPhotoBusy.value = ''
}
function openCreateSku () {
  if (!isAdmin.value) return
  resetSkuForm(false)
  clearSkuPhotoStaging()
  invalidateSkuHistory()
  skuDialogOpen.value = true
}
function editSku (s) {
  if (!isAdmin.value) return
  editingId.value = s.id
  editingLabel.value = skuLabel(s)
  Object.assign(sku, {
    code: s.code, name: s.name, spec: s.spec, unit: s.unit,
    work_unit: s.work_unit || '', pack_ratio: s.work_unit ? String(s.pack_ratio) : '',
    category_id: s.category_id == null ? '' : s.category_id,
    parent_ids: Array.isArray(s.parent_ids) ? s.parent_ids.slice() : (s.parent_id == null ? [] : [s.parent_id]),
    parentPick: ''
  })
  clearSkuPhotoStaging()
  loadSkuHistory(s.id)
  skuDialogOpen.value = true
}
function closeSkuDialog (force = false) {
  if (!force && (skuSaving.value || skuPhotoBusy.value)) return
  skuDialogOpen.value = false
  skuViewerKey.value = ''
  clearSkuPhotoStaging()
  invalidateSkuHistory()
  resetSkuForm(false)
}
function cancelSkuDialog () { closeSkuDialog() }

function revokeAllSkuPhotoUrls () {
  for (const k of Object.keys(skuPhotoCache)) {
    if (skuPhotoCache[k]?.url) URL.revokeObjectURL(skuPhotoCache[k].url)
    delete skuPhotoCache[k]
  }
}
async function syncSkuPhotoBlobs () {
  const ids = new Set(neededSkuPhotoIds.value.map(Number))
  for (const k of Object.keys(skuPhotoCache)) {
    if (!ids.has(Number(k))) {
      if (skuPhotoCache[k]?.url) URL.revokeObjectURL(skuPhotoCache[k].url)
      delete skuPhotoCache[k]
    }
  }
  await Promise.all([...ids].map(async id => {
    if (skuPhotoCache[id]) return
    skuPhotoCache[id] = { url: '', loading: true, error: '' }
    try {
      const blob = await api.skuPhotoBlob(id)
      const cur = skuPhotoCache[id]
      if (!cur) return
      cur.url = URL.createObjectURL(blob)
      cur.loading = false
    } catch (e) {
      const cur = skuPhotoCache[id]
      if (cur) { cur.loading = false; cur.error = e.message || '图片加载失败' }
    }
  }))
}
watch(() => neededSkuPhotoIds.value.join(','), () => { syncSkuPhotoBlobs() })

function openSkuGallery (s) {
  if (!s) return
  skuViewerKey.value = ''
  gallerySkuId.value = s.id
}
function closeSkuGallery () {
  gallerySkuId.value = null
  skuViewerKey.value = ''
}

function pickSkuPhotos () {
  if (!isAdmin.value || skuPhotoBusy.value) return
  skuPhotoInput.value?.click()
}
async function onSkuPhotosPicked (e) {
  const input = e?.target
  const files = [...(input?.files || [])]
  if (input) input.value = ''
  if (!files.length || !skuDialogOpen.value || skuPhotoBusy.value) return
  const failures = []
  try {
    for (let i = 0; i < files.length; i++) {
      skuPhotoBusy.value = files.length > 1 ? `正在压缩图片（${i + 1} / ${files.length}）…` : '正在压缩图片…'
      try {
  const out = await compressAssetPhoto(files[i], '商品图片', PRODUCT_PHOTO_MAX_BYTES)
        pendingSkuPhotos.value.push({
          key: 'n' + (++pendingPhotoSeq),
          blob: out.blob, width: out.width, height: out.height, name: out.name,
          previewUrl: URL.createObjectURL(out.blob)
        })
      } catch (err) {
        failures.push(`${files[i]?.name || '图片'}：${err.message || '压缩失败'}`)
      }
    }
  } finally { skuPhotoBusy.value = '' }
  if (failures.length) actions.notify('error', `有 ${failures.length} 张图片未加入：${failures[0]}${failures.length > 1 ? ` 等 ${failures.length} 张` : ''}`)
  else actions.notify('ok', `已添加 ${files.length} 张图片，保存商品后生效`)
}
function removeModalPhoto (item) {
  if (!item || skuPhotoBusy.value) return
  if (item.pending) {
    const i = pendingSkuPhotos.value.findIndex(x => x.key === item.key)
    if (i >= 0) {
      URL.revokeObjectURL(pendingSkuPhotos.value[i].previewUrl)
      pendingSkuPhotos.value.splice(i, 1)
    }
  } else {
    const id = Number(item.id)
    if (!removedPhotoIds.value.includes(id)) removedPhotoIds.value.push(id)
  }
  if (skuViewerKey.value === item.key) skuViewerKey.value = ''
}
function openSkuViewer (item) { skuViewerKey.value = item.key }
function closeSkuViewer () { skuViewerKey.value = '' }
function stepSkuViewer (delta) {
  const list = viewerSkuList.value
  const i = viewerSkuIndex.value + delta
  if (i < 0 || i >= list.length) return
  skuViewerKey.value = list[i].key
}
function onSkuKeydown (e) {
  if (!skuDialogOpen.value && gallerySkuId.value == null) return
  if (e.key === 'Escape') {
    if (state.dialog) return
    e.preventDefault()
    e.stopPropagation()
    if (skuViewerKey.value) { skuViewerKey.value = ''; return }
    if (skuDialogOpen.value) closeSkuDialog()
    else closeSkuGallery()
    return
  }
  if (!skuViewerKey.value) return
  if (e.key === 'ArrowLeft') { e.preventDefault(); stepSkuViewer(-1) }
  else if (e.key === 'ArrowRight') { e.preventDefault(); stepSkuViewer(1) }
}
onMounted(() => {
  document.addEventListener('keydown', onSkuKeydown)
  document.addEventListener('keydown', onAssetItemKeydown)
  loadAssetMasters()
})
onUnmounted(() => {
  document.removeEventListener('keydown', onSkuKeydown)
  document.removeEventListener('keydown', onAssetItemKeydown)
  clearSkuPhotoStaging()
  revokeAllSkuPhotoUrls()
  clearAssetItemPhotoStaging()
  revokeAllAssetItemPhotoUrls()
})

function blobToDataUrl (blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result || ''))
    fr.onerror = () => reject(new Error('图片读取失败'))
    fr.readAsDataURL(blob)
  })
}
async function uploadPendingSkuPhotos (skuId) {
  const list = pendingSkuPhotos.value.slice()
  let uploaded = 0
  const failures = []
  for (let i = 0; i < list.length; i++) {
    skuPhotoBusy.value = list.length > 1 ? `正在上传图片（${i + 1} / ${list.length}）…` : '正在上传图片…'
    try {
      const dataUrl = await blobToDataUrl(list[i].blob)
      await api.uploadSkuPhoto({ skuId, data: dataUrl, name: list[i].name, width: list[i].width, height: list[i].height })
      uploaded++
    } catch (err) {
      failures.push(`${list[i].name}：${err.message || '上传失败'}`)
    }
  }
  return { uploaded, failures }
}
async function applySkuPhotoChanges (skuId) {
  let touched = false
  let uploaded = 0
  const failures = []
  for (const id of removedPhotoIds.value.slice()) {
    skuPhotoBusy.value = '正在删除图片…'
    try { await api.deleteSkuPhoto(id); touched = true } catch (err) { failures.push(`删除图片失败：${err.message || '未知错误'}`) }
  }
  if (pendingSkuPhotos.value.length) {
    const up = await uploadPendingSkuPhotos(skuId)
    uploaded = up.uploaded
    if (up.uploaded > 0) touched = true
    failures.push(...up.failures)
  }
  if (touched) await actions.refresh()
  if (failures.length) throw new Error(failures[0] + (failures.length > 1 ? ` 等 ${failures.length} 项` : ''))
  return { uploaded }
}

function skuRefCount (id) {
  let docs = 0, lines = 0
  for (const d of state.documents || []) {
    const hit = (d.lines || []).filter(l => Number(l.sku_id) === Number(id))
    if (hit.length) { docs++; lines += hit.length }
  }
  return { docs, lines }
}
async function confirmEditSku () {
  const before = state.skus.find(s => Number(s.id) === Number(editingId.value))
  const ref = skuRefCount(editingId.value)
  const norm = v => String(v ?? '').trim()
  const changed = []
  // 仅编码锁定；其余商品资料都可修改，保存前统一列出本次改动。
  if (norm(sku.name) !== norm(before?.name)) changed.push('名称')
  if (norm(sku.spec) !== norm(before?.spec)) changed.push('规格')
  if (String(sku.category_id ?? '') !== String(before?.category_id ?? '')) changed.push('所属类别')
  if (norm(sku.unit) !== norm(before?.unit)) changed.push('最小销售单元')
  if (norm(sku.work_unit) !== norm(before?.work_unit)) changed.push('作业单元')
  const ratioNext = norm(sku.work_unit) ? Number(norm(sku.pack_ratio)) : 1
  const ratioPrev = Number(before?.pack_ratio || 1)
  if (ratioNext !== ratioPrev) changed.push('换算比例')
  const unitFields = ['最小销售单元', '作业单元', '换算比例']
  const unitChanged = changed.some(x => unitFields.includes(x))
  const oldParents = (Array.isArray(before?.parent_ids) ? before.parent_ids : (before?.parent_id == null ? [] : [before.parent_id])).map(Number).sort((a, b) => a - b)
  const newParents = (sku.parent_ids || []).map(Number).sort((a, b) => a - b)
  const parentChanged = oldParents.join(',') !== newParents.join(',')
  if (parentChanged) changed.push('父级商品')
  if (!changed.length) return true // 什么都没改，不必确认
  const detail = ['编码已锁定、不可修改；其余改动保存后立即生效，并记入商品更改记录（改动人 / 改动时间 / 改动期间 / 改动内容）。']
  if (unitChanged) detail.push('最小销售单元 / 作业单元 / 换算比例是库存数量换算基准；修改后，历史单据与报表中该商品的单位显示和数量换算会按新口径解释，请确认后再保存。')
  if (parentChanged) detail.push('父级商品只影响转换单同族判定，不改动历史单据数量。')
  if (ref.docs) detail.push(`该商品当前出现在 ${ref.docs} 张单据、${ref.lines} 条明细中；历史单据仍保留并按更新后的商品资料显示。`)
  return actions.confirmDialog({
    title: '确认保存商品修改？',
    message: `即将修改「${editingLabel.value}」：${changed.join('、')}。`,
    detail,
    confirmText: '确认保存', cancelText: '取消'
  })
}

async function saveSku () {
  if (skuSaving.value || skuPhotoBusy.value) return
  const isEdit = editingId.value != null
  const before = isEdit ? state.skus.find(s => Number(s.id) === Number(editingId.value)) : null
  const norm = v => String(v ?? '').trim()
  const unitVal = norm(sku.unit)
  if (!unitVal) {
    await actions.notify('error', '最小销售单元为必填项：请填写该商品的账面单位（如 箱 / 提 / 支）')
    return
  }
  if (!norm(sku.name)) {
    await actions.notify('error', '商品名称不能为空')
    return
  }
  if (isEdit) {
    // 编码是唯一锁定字段：前端兜底 + 服务端 409 硬拒绝双保险。
    if (norm(sku.code) !== norm(before?.code)) {
      await actions.notify('error', '商品编码一经创建不可更改；名称、规格、类别、单位等其他资料可直接编辑')
      return
    }
  }
  const parentIds = (sku.parent_ids || []).map(Number)
  // 编辑时不提交 code（编码锁定），其余商品资料全部可改；每次实际变化由服务端写入 sku_change_log。
  const payload = isEdit
    ? {
        name: norm(sku.name),
        spec: norm(sku.spec),
        unit: unitVal,
        work_unit: norm(sku.work_unit),
        pack_ratio: norm(sku.work_unit) ? norm(sku.pack_ratio) : '',
        category_id: sku.category_id,
        parent_ids: parentIds
      }
    : {
        code: norm(sku.code), name: norm(sku.name), spec: norm(sku.spec),
        unit: unitVal, work_unit: norm(sku.work_unit), pack_ratio: norm(sku.work_unit) ? norm(sku.pack_ratio) : '',
        category_id: sku.category_id, parent_ids: parentIds
      }
  const pendingCount = pendingSkuPhotos.value.length
  const hasPhotoOps = removedPhotoIds.value.length > 0 || pendingCount > 0
  skuSaving.value = true
  try {
    if (isEdit) {
      if (!(await confirmEditSku())) return
      const skuId = Number(editingId.value)
      const ok = await actions.updateSku(skuId, payload)
      if (!ok) return
      let photoError = ''
      let uploaded = 0
      if (hasPhotoOps) {
        try {
          const r = await applySkuPhotoChanges(skuId)
          uploaded = r.uploaded
        } catch (err) {
          photoError = err.message || '图片处理失败'
          try { await actions.refresh() } catch {}
        }
      }
      closeSkuDialog(true)
      if (photoError) actions.notify('error', `商品信息已保存，但图片处理失败：${photoError}`)
      else if (hasPhotoOps) actions.notify('ok', uploaded ? `商品信息与图片已更新（新上传 ${uploaded} 张）` : '商品信息与图片已更新')
    } else {
      // 新增商品点击确认后的红色强警示弹窗：点「返回检查」或关闭弹窗都不会写入。
      const ack = await actions.confirmDialog({
        title: '重要提示：商品编码创建后不可更改',
        message: '商品一经创建，只有「编码」永久锁定、不可修改；名称、规格、所属类别、最小销售单元、作业单元、换算比例及父级商品之后都可以在编辑对话框中修改，每次改动都会记入更改记录。',
        detail: ['请再次核对商品编码是否填写正确。', '确认创建后立即生效；名称 + 规格不能与已有商品重复。'],
        confirmText: '我已了解，确认创建',
        cancelText: '返回检查',
        danger: true,
        severity: 'warning',
        red: true
      })
      if (!ack) return
      const nameForMsg = payload.name
      const out = await actions.createMaster('skus', payload)
      if (!out) return
      const newId = Number(out?.id)
      let uploaded = 0
      const failures = []
      if (newId > 0 && pendingCount > 0) {
        const up = await uploadPendingSkuPhotos(newId)
        uploaded = up.uploaded
        failures.push(...up.failures)
        await actions.refresh()
      } else if (pendingCount > 0) {
        failures.push('未获取到新商品 ID，图片未上传')
      }
      closeSkuDialog(true)
      if (failures.length) actions.notify('error', `商品「${nameForMsg}」已创建，但 ${failures.length} 张图片上传失败：${failures[0]}`)
      else if (pendingCount > 0) actions.notify('ok', `商品「${nameForMsg}」已创建，已上传 ${uploaded} 张图片`)
    }
  } finally {
    skuSaving.value = false
    skuPhotoBusy.value = ''
  }
}
async function addLoc () {
  const ok = await actions.createMaster('locations', { ...loc })
  if (ok) Object.assign(loc, { code: '', name: '' })
}
async function addCat () {
  const ok = await actions.createMaster('categories', { ...cat })
  if (ok) Object.assign(cat, { code: '', name: '' })
}
async function addPartnerFor (kind) {
  const ok = await actions.createMaster('partners', { ...partner, kind })
  if (ok) Object.assign(partner, { kind, code: '', name: '' })
}
function nextHint (prefix, list, field = 'code') {
  const nums = list.map(x => Number(String(x[field]).replace(/\D/g, ''))).filter(n => !isNaN(n))
  return prefix + String(Math.max(0, ...nums) + 1).padStart(3, '0')
}
</script>

<template>
  <div>
    <div class="page-head">
      <div><h2>基础资料 <InfoTip place="right" :width="380">类别与商品的上下顺序决定合并拣货单列顺序；不再使用的资料设为「不活跃」，库存与历史单据不受影响。点状态标签切换活跃/不活跃；停用资料不再供新建单据或每日报告选择，库存、盘点、查询和历史单据均保留。</InfoTip></h2></div>
      <div class="row">
        <span class="tag tag-green">活跃类别 {{ activeCounts.categories }}</span>
        <span class="tag tag-blue">活跃商品 {{ activeCounts.skus }}</span>
        <span class="tag tag-blue">活跃司机 {{ activeDriverCount }}</span>
        <span class="tag tag-blue">活跃库位 {{ activeCounts.locations }}</span>
      </div>
    </div>

    <div class="subtabs">
      <button v-for="t in TABS" :key="t.id" class="subtab" :class="{ active: tab === t.id }" @click="switchTab(t.id)">{{ t.label }}</button>
    </div>

    <!-- v0.12：五类基础资料共用的导入 / 导出工具条（权限页不适用） -->
    <div v-if="importKind" class="card" style="margin-top:12px">
      <div class="card-head">
        <h3>{{ importTitle }} · 批量导入 / 导出</h3>
        <div class="row">
          <span class="sub"><InfoTip place="left">系统给定 Excel 格式；模板下载与导出所有账号可用；导入仅管理员可用；编码与名称不可占用。</InfoTip></span>
          <button class="btn small" :disabled="!isAdmin" @click="toggleImport">{{ importOpen ? '收起导入面板' : '展开导入面板' }}</button>
        </div>
      </div>
      <div class="card-body" v-if="importOpen" style="border-top:1px solid var(--line)">
        <MasterImportPanel :kind="importKind" />
      </div>
    </div>

    <!-- 商品类别 -->
    <div v-if="tab === 'categories'" class="card" style="margin-top:14px">
      <div class="card-head"><h3>商品类别</h3><span class="sub"><InfoTip place="left" :width="400">顺序 = 合并拣货单列顺序；按住行首点状手柄上下拖动（触屏长按约 0.4 秒）。新类别默认排在末尾；排序仅影响新建单据下拉分组与合并拣货单列顺序，不改历史单据。类别名建后不可改，保证历史导出列标题可复现。</InfoTip></span></div>
      <div class="card-body" style="border-bottom:1px solid var(--line)">
        <div class="form-grid">
          <div class="field"><label>类别编码</label><input v-model="cat.code" :placeholder="nextHint('CAT', state.categories)" /></div>
          <div class="field"><label>类别名称</label><input v-model="cat.name" placeholder="如 常温奶 / 面条类" /></div>
        </div>
        <button class="btn primary" :disabled="!isAdmin" @click="addCat">新增类别</button>
      </div>
      <div class="card-body tight">
        <table ref="catTableRef">
          <colgroup><col style="width:72px" /><col style="width:72px" /><col style="width:150px" /><col /><col style="width:116px" /><col style="width:136px" /></colgroup>
          <thead><tr><th>顺序</th><th>调整</th><th>编码</th><th>类别名称</th><th>商品数</th><th>状态</th></tr></thead>
          <tbody>
            <tr v-for="(c, i) in orderedCategories" :key="c.id" :data-sort-key="String(c.id)"
              :class="{ 'drag-row-active': catDrag.active && catDrag.key === String(c.id), 'drag-over-before': catDrag.overKey === String(c.id) && catDrag.overPos === 'before', 'drag-over-after': catDrag.overKey === String(c.id) && catDrag.overPos === 'after' }">
              <td class="muted">{{ i + 1 }}</td>
              <td>
                <button type="button" class="drag-handle" :disabled="!isAdmin || orderedCategories.length < 2"
                  :class="{ arming: catDrag.arming && catDrag.key === String(c.id) }"
                  title="按住拖动排序" aria-label="按住拖动排序"
                  @mousedown="onCatHandleDown($event, String(c.id))" @touchstart="onCatHandleDown($event, String(c.id))" @contextmenu.prevent>
                  <svg viewBox="0 0 12 16" width="11" height="15" aria-hidden="true" focusable="false"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/><circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/></svg>
                </button>
              </td>
              <td><code>{{ c.code }}</code></td>
              <td><strong>{{ c.name }}</strong></td>
              <td class="muted">{{ skuCount(c.id) }} 个</td>
              <td><button class="tag tag-btn" :class="isActive(c) ? 'tag-green' : 'tag-off'" :disabled="!isAdmin" @click="toggleActive('categories', c)">{{ isActive(c) ? '● 活跃' : '○ 不活跃' }}</button></td>
            </tr>
            <tr v-if="!orderedCategories.length"><td colspan="6" class="empty">还没有类别，先建一个（如「常温奶」）</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 商品 -->
    <div v-else-if="tab === 'skus'" class="card" style="margin-top:14px">
      <div class="card-head">
        <h3>商品</h3>
        <div class="row sku-head-actions">
          <span class="sub"><InfoTip place="left" :width="440">类别内可按住行首点状手柄上下拖动（触屏长按约 0.4 秒）；点大类旁的折叠/展开按钮可收起或展开该大类，顶部可一键折叠/展开所有大类；可绑多个父级（供转换单组合/拆分用）；商品建后不可删除，<b>仅编码</b>建后永久不可改；名称、规格、所属类别、最小销售单元、作业单元、换算比例及父级商品均可在编辑对话框修改，并自动记入更改记录。</InfoTip></span>
          <button class="btn small" type="button" :disabled="!skuGroups.length || allSkuGroupsCollapsed" @click="collapseAllSkuGroups">折叠所有大类</button>
          <button class="btn small" type="button" :disabled="!skuGroups.length || noSkuGroupCollapsed" @click="expandAllSkuGroups">展开所有大类</button>
          <button class="btn primary" :disabled="!isAdmin" @click="openCreateSku">新增商品</button>
        </div>
      </div>
      <div class="card-body tight">
        <table ref="skuTableRef">
          <thead><tr><th>顺序</th><th>调整</th><th>类别</th><th>编码</th><th>名称</th><th>父级</th><th>图片</th><th>规格</th><th>最小销售单元</th><th>作业单元</th><th>比例</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            <template v-for="(g, gIdx) in skuGroups" :key="g.id || 'loose'">
              <tr><td colspan="13" class="group-row">
                <button type="button" class="group-toggle" :aria-expanded="!isSkuGroupCollapsed(skuGroupKey(g))" :title="isSkuGroupCollapsed(skuGroupKey(g)) ? '展开该大类' : '折叠该大类'" @click="toggleSkuGroup(skuGroupKey(g))">
                  <span class="group-caret" aria-hidden="true">{{ isSkuGroupCollapsed(skuGroupKey(g)) ? '▸' : '▾' }}</span>{{ isSkuGroupCollapsed(skuGroupKey(g)) ? '展开' : '折叠' }}
                </button>
                {{ g.name }} <span class="muted">（{{ g.skus.length }} 个商品{{ isSkuGroupCollapsed(skuGroupKey(g)) ? ' · 已折叠' : '' }}）</span>
              </td></tr>
              <template v-if="!isSkuGroupCollapsed(skuGroupKey(g))">
              <tr v-for="(s, sIdx) in g.skus" :key="s.id" :data-sort-key="String(s.id)" :data-sort-group="String(g.id || 'loose')"
                :class="{ 'drag-row-active': skuDrag.active && skuDrag.key === String(s.id), 'drag-over-before': skuDrag.overKey === String(s.id) && skuDrag.overPos === 'before', 'drag-over-after': skuDrag.overKey === String(s.id) && skuDrag.overPos === 'after' }">
                <td class="muted">{{ groupOffsets[gIdx] + sIdx + 1 }}</td>
                <td>
                  <button type="button" class="drag-handle" :disabled="!isAdmin || g.skus.length < 2"
                    :class="{ arming: skuDrag.arming && skuDrag.key === String(s.id) }"
                    title="按住拖动，可在同一类别内调整顺序" aria-label="按住拖动排序"
                    @mousedown="onSkuHandleDown($event, String(s.id))" @touchstart="onSkuHandleDown($event, String(s.id))" @contextmenu.prevent>
                    <svg viewBox="0 0 12 16" width="11" height="15" aria-hidden="true" focusable="false"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/><circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/></svg>
                  </button>
                </td>
                <td class="muted">{{ g.name }}</td><td><code>{{ s.code }}</code></td>
                <td><strong>{{ s.name }}</strong></td>
                <td class="muted">{{ parentsText(s) }}</td>
                <td>
                  <button v-if="photoCountOfSku(s.id)" class="tag tag-blue tag-btn photo-count-btn" :title="`查看「${s.name}」的全部图片`" @click="openSkuGallery(s)">{{ photoCountOfSku(s.id) }} 张</button>
                  <span v-else class="muted">—</span>
                </td>
                <td class="muted">{{ s.spec }}</td>
                <td>{{ s.unit }}</td>
                <td>{{ s.work_unit || '—' }}</td>
                <td class="muted">{{ s.work_unit ? '1:' + s.pack_ratio : '—' }}</td>
                <td><button class="tag tag-btn" :class="isActive(s) ? 'tag-green' : 'tag-off'" :disabled="!isAdmin" @click="toggleActive('skus', s)">{{ isActive(s) ? '● 活跃' : '○ 不活跃' }}</button></td>
                <td><button class="btn small ghost" :disabled="!isAdmin" @click="editSku(s)" title="编辑商品信息与图片">编辑</button></td>
              </tr>
              </template>
            </template>
            <tr v-if="!skuGroups.length"><td colspan="13" class="empty">还没有商品，点击右上角「新增商品」创建（如「酸奶」）</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 资产类别（独立模块：只维护类别本身） -->
    <div v-else-if="tab === 'asset-cats'" style="margin-top:14px">
      <div v-if="assetMasters.error" class="notice error" style="margin-bottom:12px">资产资料加载失败：{{ assetMasters.error }} <button class="btn small" @click="loadAssetMasters">重试</button></div>
      <div class="card">
        <div class="card-head">
          <h3>资产类别 <InfoTip place="left" :width="430">类别前缀会进入资产编号（如 BG-SMQ-26-0001 里的 BG），建后不可改。类别名称可编辑；点状态标签切换「活跃 / 不活跃」。不活跃的类别不会出现在资产入库单的资产类别下拉框，已有卡片和历史单据不受影响。资产数统计该类别下全部资产名称。</InfoTip></h3>
          <span class="sub">共 {{ assetMasters.cats.length }} 个类别 · 活跃 {{ activeAssetCatCount }} 个</span>
        </div>
        <div class="card-body tight">
          <div class="table-scroll">
          <table>
            <thead><tr><th style="width:70px">序号</th><th style="width:110px">前缀</th><th>类别名称</th><th class="num" style="width:110px">资产数</th><th style="width:140px">状态</th><th style="width:100px">操作</th></tr></thead>
            <tbody>
              <tr v-for="(c, i) in assetMasters.cats" :key="c.id">
                <td class="muted">{{ i + 1 }}</td>
                <td><code>{{ c.code }}</code></td>
                <td><strong>{{ c.name }}</strong></td>
                <td class="num">{{ assetCatItemCount(c.id) }}</td>
                <td><button class="tag tag-btn" :class="isAssetActive(c) ? 'tag-green' : 'tag-off'" :disabled="!isAdmin" @click="toggleAssetCatActive(c)">{{ isAssetActive(c) ? '● 活跃' : '○ 不活跃' }}</button></td>
                <td><button class="btn small ghost" :disabled="!isAdmin" @click="editAssetCat(c)" title="修改类别名称与排序">编辑</button></td>
              </tr>
              <tr v-if="!assetMasters.cats.length"><td colspan="6" class="empty">{{ assetMasters.loading ? '加载中…' : '还没有资产类别，请在下方新增（如 办公设备 / BG）' }}</td></tr>
            </tbody>
          </table>
          </div>
        </div>
        <div class="card-body" style="border-top:1px solid var(--line)">
          <div v-if="assetCatEditId != null" class="notice warn">正在<b>编辑</b>资产类别「{{ assetCatEditLabel }}」；前缀不可改。</div>
          <div class="form-grid">
            <div class="field"><label>类别前缀 <span class="required">*</span></label><input v-model="assetCatForm.code" :disabled="assetCatEditId != null" maxlength="4" style="text-transform:uppercase" placeholder="如 BG（2–4 位大写字母）" /></div>
            <div class="field"><label>类别名称 <span class="required">*</span></label><input v-model="assetCatForm.name" placeholder="如 办公设备" /></div>
            <div class="field"><label>排序（选填）</label><input v-model="assetCatForm.sortOrder" inputmode="numeric" placeholder="数字越小越靠前" /></div>
          </div>
          <div class="form-actions">
            <button class="btn primary" :disabled="!isAdmin" @click="saveAssetCat">{{ assetCatEditId != null ? '保存修改' : '新增资产类别' }}</button>
            <button v-if="assetCatEditId != null" class="btn ghost" @click="resetAssetCatForm">取消编辑</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 资产名称（比照商品页：按类别分组，组内拖动排序，顶部按钮弹窗新增） -->
    <div v-else-if="tab === 'asset-items'" class="card" style="margin-top:14px">
      <div class="card-head">
        <h3>资产名称</h3>
        <div class="row sku-head-actions">
          <span class="sub"><InfoTip place="left" :width="450">按资产类别分组，类别内可按住行首点状手柄上下拖动（触屏长按约 0.4 秒），松手后确认变更前后顺序；顶部可一键折叠/展开全部类别。点右上角「新增资产名称」在弹出的窗口里维护资产名称、类别、编码、规格和图片。编码进入资产编号，<b>建后永久不可改</b>；名称、规格、所属类别可在编辑窗口修改。改名/改类别会同步已有卡片的显示名称/类别，但已有资产编号不变。不活跃的资产名称不会出现在入库下拉框。</InfoTip></span>
          <button class="btn small" type="button" :disabled="!assetItemGroups.length || allAssetItemGroupsCollapsed" @click="collapseAllAssetItemGroups">折叠所有类别</button>
          <button class="btn small" type="button" :disabled="!assetItemGroups.length || noAssetItemGroupCollapsed" @click="expandAllAssetItemGroups">展开所有类别</button>
          <button class="btn primary" :disabled="!isAdmin" @click="openCreateAssetItem">新增资产名称</button>
        </div>
      </div>
      <div class="card-body tight">
        <table ref="assetItemTableRef">
          <thead><tr><th>顺序</th><th>调整</th><th>类别</th><th>编码</th><th>名称</th><th>图片</th><th>规格</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            <template v-for="(g, gIdx) in assetItemGroups" :key="g.id">
              <tr><td colspan="9" class="group-row">
                <button type="button" class="group-toggle" :aria-expanded="!isAssetItemGroupCollapsed(assetItemGroupKey(g))" :title="isAssetItemGroupCollapsed(assetItemGroupKey(g)) ? '展开该类别' : '折叠该类别'" @click="toggleAssetItemGroup(assetItemGroupKey(g))">
                  <span class="group-caret" aria-hidden="true">{{ isAssetItemGroupCollapsed(assetItemGroupKey(g)) ? '▸' : '▾' }}</span>{{ isAssetItemGroupCollapsed(assetItemGroupKey(g)) ? '展开' : '折叠' }}
                </button>
                {{ g.name }} <span class="muted">（{{ g.items.length }} 个资产名称{{ isAssetItemGroupCollapsed(assetItemGroupKey(g)) ? ' · 已折叠' : '' }}）</span>
              </td></tr>
              <template v-if="!isAssetItemGroupCollapsed(assetItemGroupKey(g))">
              <tr v-for="(it, itIdx) in g.items" :key="it.id" :data-sort-key="String(it.id)" :data-sort-group="String(g.id)"
                :class="{ 'drag-row-active': assetItemDrag.active && assetItemDrag.key === String(it.id), 'drag-over-before': assetItemDrag.overKey === String(it.id) && assetItemDrag.overPos === 'before', 'drag-over-after': assetItemDrag.overKey === String(it.id) && assetItemDrag.overPos === 'after' }">
                <td class="muted">{{ g.offset + itIdx + 1 }}</td>
                <td>
                  <button type="button" class="drag-handle" :disabled="!isAdmin || g.items.length < 2"
                    :class="{ arming: assetItemDrag.arming && assetItemDrag.key === String(it.id) }"
                    title="按住拖动，可在同一资产类别内调整顺序" aria-label="按住拖动排序"
                    @mousedown="onAssetItemHandleDown($event, String(it.id))" @touchstart="onAssetItemHandleDown($event, String(it.id))" @contextmenu.prevent>
                    <svg viewBox="0 0 12 16" width="11" height="15" aria-hidden="true" focusable="false"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/><circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/></svg>
                  </button>
                </td>
                <td class="muted">{{ g.name }}</td>
                <td><code>{{ it.code || it.abbr }}</code></td>
                <td><strong>{{ it.name }}</strong></td>
                <td>
                  <button v-if="photoCountOfAssetItem(it.id)" class="tag tag-blue tag-btn photo-count-btn" type="button" :title="`查看「${it.name}」的全部图片`" @click="openAssetItemGallery(it)">{{ photoCountOfAssetItem(it.id) }} 张</button>
                  <span v-else class="muted">—</span>
                </td>
                <td class="muted">{{ it.spec || '—' }}</td>
                <td><button class="tag tag-btn" :class="isAssetActive(it) ? 'tag-green' : 'tag-off'" :disabled="!isAdmin" @click="toggleAssetItemActive(it)">{{ isAssetActive(it) ? '● 活跃' : '○ 不活跃' }}</button></td>
                <td><button class="btn small ghost" :disabled="!isAdmin" @click="editAssetItem(it)" title="编辑资产名称信息与图片">编辑</button></td>
              </tr>
              </template>
            </template>
            <tr v-if="!assetItemGroups.length"><td colspan="9" class="empty">{{ assetMasters.loading ? '加载中…' : '还没有资产名称，点击右上角「新增资产名称」创建（如「扫描枪」）' }}</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 供应商 -->
    <div v-else-if="tab === 'suppliers'" class="card" style="margin-top:14px">
      <div class="card-head"><h3>供应商 <InfoTip place="left">入库单必须选择供应商；同名可以同时是供应商和客户。选错类型服务端会拒绝。</InfoTip></h3></div>
      <div class="card-body tight">
        <table>
          <thead><tr><th>编码</th><th>名称</th><th>状态</th></tr></thead>
          <tbody>
            <tr v-for="p in suppliers" :key="p.id"><td><code>{{ p.code }}</code></td><td><strong>{{ p.name }}</strong></td>
              <td><button class="tag tag-btn" :class="isActive(p) ? 'tag-green' : 'tag-off'" :disabled="!isAdmin" @click="toggleActive('partners', p)">{{ isActive(p) ? '● 活跃' : '○ 不活跃' }}</button></td></tr>
            <tr v-if="!suppliers.length"><td colspan="3" class="empty">暂无供应商</td></tr>
          </tbody>
        </table>
      </div>
      <div class="card-body" style="border-top:1px solid var(--line)">
        <div class="form-grid">
          <div class="field"><label>编码</label><input v-model="partner.code" :placeholder="nextHint('SUP', suppliers)" /></div>
          <div class="field"><label>名称</label><input v-model="partner.name" placeholder="如 华南乳业供应站" /></div>
        </div>
        <button class="btn primary" :disabled="!isAdmin" @click="addPartnerFor('supplier')">新增供应商</button>
      </div>
    </div>

    <!-- 客户 -->
    <div v-else-if="tab === 'customers'" class="card" style="margin-top:14px">
      <div class="card-head"><h3>客户 <InfoTip place="left">出库单必须选择客户；合并拣货单第一列即客户。同名可以同时是供应商和客户，系统按单据类型强制校验。</InfoTip></h3></div>
      <div class="card-body tight">
        <table>
          <thead><tr><th>编码</th><th>名称</th><th>状态</th></tr></thead>
          <tbody>
            <tr v-for="p in customers" :key="p.id"><td><code>{{ p.code }}</code></td><td><strong>{{ p.name }}</strong></td>
              <td><button class="tag tag-btn" :class="isActive(p) ? 'tag-green' : 'tag-off'" :disabled="!isAdmin" @click="toggleActive('partners', p)">{{ isActive(p) ? '● 活跃' : '○ 不活跃' }}</button></td></tr>
            <tr v-if="!customers.length"><td colspan="3" class="empty">暂无客户</td></tr>
          </tbody>
        </table>
      </div>
      <div class="card-body" style="border-top:1px solid var(--line)">
        <div class="form-grid">
          <div class="field"><label>编码</label><input v-model="partner.code" :placeholder="nextHint('CUS', customers)" /></div>
          <div class="field"><label>名称</label><input v-model="partner.name" placeholder="如 示例门店 A" /></div>
        </div>
        <button class="btn primary" :disabled="!isAdmin" @click="addPartnerFor('customer')">新增客户</button>
      </div>
    </div>

    <!-- 司机（v1.0.27）：每日报告「今日出货详情」按司机分组用 -->
    <div v-else-if="tab === 'drivers'" class="card" style="margin-top:14px">
      <div class="card-head">
        <h3>司机</h3>
        <span class="sub"><InfoTip place="left" :width="440">用于每日报告「今日出货详情」按司机分组。司机与客户<b>没有固定对应关系</b>：本资料只维护司机、车辆和电话，每次生成报告时临时将当天客户分到司机名下，不写回客户资料，改司机不影响历史单据。报告中的司机信息实时读取，修改立即生效；已导出的旧报告图片不会改变。新建司机默认活跃；停用后不再出现在每日报告「选择司机」中，已排好的分组不受影响，历史单据无关联。姓名必填且不可重名；车牌可留空，填写后须唯一。</InfoTip></span>
      </div>
      <div class="card-body tight">
        <table>
          <thead><tr><th>序号</th><th>姓名</th><th>车牌号</th><th>电话</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="(d, i) in drivers" :key="d.id">
              <td class="muted">{{ i + 1 }}</td>
              <td><strong>{{ d.name }}</strong></td>
              <td><code v-if="d.plate_no">{{ d.plate_no }}</code><span v-else class="muted">—</span></td>
              <td><span v-if="d.phone">{{ d.phone }}</span><span v-else class="muted">—</span></td>
              <td><button class="tag tag-btn" :class="isActive(d) ? 'tag-green' : 'tag-off'" :disabled="!isAdmin" @click="toggleActive('drivers', d)">{{ isActive(d) ? '● 活跃' : '○ 不活跃' }}</button></td>
              <td><button class="btn small ghost" :disabled="!isAdmin" @click="editDriver(d)" title="修改姓名 / 车牌号 / 电话">编辑</button></td>
            </tr>
            <tr v-if="!drivers.length"><td colspan="6" class="empty">还没有司机，先在下方新增（如「李师傅 / 粤A12345 / 138…」）</td></tr>
          </tbody>
        </table>
      </div>
      <div class="card-body" style="border-top:1px solid var(--line)">
        <div v-if="driverEditId != null" class="notice warn">
          正在<b>编辑</b>司机「{{ driverEditLabel }}」。
        </div>
        <div class="form-grid">
          <div class="field"><label>姓名 <span class="required">*</span></label><input v-model="driver.name" placeholder="如 李师傅" /></div>
          <div class="field"><label>车牌号（选填）</label><input v-model="driver.plate_no" placeholder="如 粤A12345" style="text-transform:uppercase" /></div>
          <div class="field"><label>电话（选填）</label><input v-model="driver.phone" placeholder="如 13800138000" /></div>
        </div>
        <div class="form-actions">
          <button class="btn primary" :disabled="!isAdmin" @click="saveDriver">{{ driverEditId != null ? '保存修改' : '新增司机' }}</button>
          <button v-if="driverEditId != null" class="btn ghost" @click="resetDriverForm">取消编辑</button>
        </div>
      </div>
    </div>

    <!-- 库位 -->
    <div v-else-if="tab === 'locations'" class="card" style="margin-top:14px">
      <div class="card-head"><h3>库位</h3></div>
      <div class="card-body tight">
        <table>
          <thead><tr><th>编码</th><th>名称</th><th>本期盘点状态</th><th>状态</th></tr></thead>
          <tbody>
            <tr v-for="l in state.locations" :key="l.id">
              <td><code>{{ l.code }}</code></td><td><strong>{{ l.name }}</strong></td>
              <td>
                <span v-if="state.frozen_loc_ids.includes(l.id)" class="tag tag-amber">盘点中 · 已冻结</span>
                <span v-else-if="state.documents.some(d => d.doc_type === 'PDD' && d.loc_id === l.id && d.period_id === state.period?.id && d.status === 'confirmed')" class="tag tag-green">已确认盘点单</span>
                <span v-else class="tag tag-gray">未盘点</span>
              </td>
              <td><button class="tag tag-btn" :class="isActive(l) ? 'tag-green' : 'tag-off'" :disabled="!isAdmin" @click="toggleActive('locations', l)">{{ isActive(l) ? '● 活跃' : '○ 不活跃' }}</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="card-body" style="border-top:1px solid var(--line)">
        <div class="form-grid">
          <div class="field"><label>编码</label><input v-model="loc.code" :placeholder="nextHint('LOC', state.locations)" /></div>
          <div class="field"><label>名称</label><input v-model="loc.name" placeholder="如 待检区" /></div>
        </div>
        <button class="btn primary" :disabled="!isAdmin" @click="addLoc">新增库位</button>
        <InfoTip place="right" :width="360">中途新增的库位也须在关期前补一张已确认盘点单（实盘数可为 0），否则无法结账。</InfoTip>
      </div>
    </div>

    <!-- 商品组合模式（v0.23）：唯一的新建 / 改动入口；其它页面只留下拉框 -->
    <ComboAdminPanel v-else-if="tab === 'combos'" />

    <!-- ================= 商品新增 / 编辑对话框（v1.0.53） ================= -->
    <Teleport to="body">
      <template v-if="skuDialogOpen">
        <div class="sku-modal-mask" @click="closeSkuDialog"></div>
        <div class="sku-modal" role="dialog" aria-modal="true" :aria-label="editingId != null ? '编辑商品' : '新增商品'">
          <div class="sku-modal-head">
            <div>
              <h3>{{ editingId != null ? '编辑商品' : '新增商品' }} <InfoTip place="left" :width="460">最小销售单元必填；作业单元与比例选填，但必须同时填或同时留空，比例须为 ≥1 的整数。名称 + 规格不可与其他商品重复。<b>商品建后不可删除；只有编码一经创建永久不可更改，名称、规格、所属类别、最小销售单元、作业单元、换算比例及父级商品均可在编辑对话框修改</b>（图片、活跃状态、类别内排序可继续维护）。每次保存会写入下方「更改记录」：改动人、改动时间、改动期间、逐项改动前后内容。<b>父级商品</b>（选填）：用于转换单同族判定，可挂多个父级，父级本身也能再有父；完全无父子关系的商品仍不可互相转换。</InfoTip></h3>
              <div v-if="editingId != null" class="muted sku-modal-sub">
                正在编辑「{{ editingLabel }}」 · 仅编码已锁定，其他资料可修改并自动记入更改记录
              </div>
            </div>
            <button class="x" title="关闭" aria-label="关闭" @click="closeSkuDialog">×</button>
          </div>

          <div class="sku-modal-body">
            <div class="form-grid">
              <div class="field"><label>编码 <small v-if="editingId != null" class="muted">（已锁定）</small></label><input v-model="sku.code" :disabled="editingId != null" :placeholder="nextHint('SKU', liveSkus)" /></div>
              <div class="field"><label>名称 <span class="required">*</span></label><input v-model="sku.name" placeholder="如 酸奶" /></div>
              <div class="field"><label>规格</label><input v-model="sku.spec" placeholder="如 200ml*12盒" /></div>
              <div class="field"><label>最小销售单元 <span class="required">*</span><small class="muted">（必填 · 账面基准）</small></label><input v-model="sku.unit" placeholder="必填，如 箱 / 提 / 支" /></div>
              <div class="field"><label>作业单元（选填）</label><input v-model="sku.work_unit" placeholder="如 提；留空 = 不启用双单位" /></div>
              <div class="field"><label>换算比例（选填） <InfoTip place="left" :width="360">仓库按作业单元拣货、店铺按最小销售单元零售。填 1 作业单元 = N 最小销售单元（如 1 提 = 16 支），录单可任选单位并实时换算，账面始终按最小销售单元记。修改单位或比例会记入下方更改记录；历史单据的显示口径会随主档更新。</InfoTip></label><input v-model="sku.pack_ratio" placeholder="如 16 = 1 提含 16 支" /></div>
              <div class="field"><label>所属类别</label>
                <ComboSelect v-model="sku.category_id" :options="categoryOptions" placeholder="未分类" />
              </div>
              <div class="field parent-field">
                <label>父级商品 <small class="muted">（选填 · 可多选，仅用于转换单同族判定）</small> <InfoTip place="left" :width="380">可加多个父级：礼盒 C 同时挂 A、B，则 A/B/C 同族，可用转换单做 1A+1B→1C；父级本身也能再有父。</InfoTip></label>
                <div v-if="sku.parent_ids.length" class="parent-picked">
                  <span v-for="pid in sku.parent_ids" :key="pid" class="parent-chip">{{ parentName(pid) }}
                    <button type="button" class="chip-x" title="移除该父级" @click="removeParent(pid)">×</button></span>
                </div>
                <ComboSelect v-model="sku.parentPick" :options="parentOptions"
                  :placeholder="sku.parent_ids.length ? '继续选择，可添加其他父级…' : '搜索并选择父级，选中即添加'"
                  @change="onParentPicked" />
                <div v-if="sku.parent_ids.length" class="parent-note muted">
                  已选 {{ sku.parent_ids.length }} 个父级，可继续添加或点 × 移除。
                </div>
              </div>
            </div>

            <div class="sku-photo-head">
              <div class="sku-sec-title">商品图片（{{ skuModalPhotos.length }}）</div>
              <div class="row">
                <button class="btn small" :disabled="!isAdmin || !!skuPhotoBusy" @click="pickSkuPhotos">
                  {{ skuPhotoBusy || '上传图片' }}
                </button>
                <InfoTip place="left" :width="400">支持一次选择多张；上传前自动压缩到不超过 100KB（优先 WebP、回退 JPEG），自动摆正方向并去除 EXIF，尽量保留商品细节与文字可读性。点击缩略图可放大查看；新增或移除图片在点击保存后生效。</InfoTip>
              </div>
            </div>
            <input ref="skuPhotoInput" type="file" accept="image/*" multiple class="photo-file" @change="onSkuPhotosPicked" />
            <div v-if="skuModalPhotos.length" class="photo-grid">
              <div v-for="item in skuModalPhotos" :key="item.key" class="photo-thumb" :class="{ pending: item.pending }" :title="item.name" @click="openSkuViewer(item)">
                <div class="photo-frame">
                  <img v-if="skuPhotoEntry(item)?.url" :src="skuPhotoEntry(item).url" :alt="item.name" loading="lazy" />
                  <span v-else class="photo-ph">{{ skuPhotoEntry(item)?.error ? '加载失败' : '加载中…' }}</span>
                  <span v-if="item.pending" class="photo-badge">待保存</span>
                </div>
                <button class="photo-del" title="移除图片" aria-label="移除图片" :disabled="!!skuPhotoBusy" @click.stop="removeModalPhoto(item)">×</button>
                <div class="photo-meta">
                  <span>{{ item.created_at_text }}</span>
                  <span>{{ formatKb(item.size) }}</span>
                </div>
              </div>
            </div>
            <div v-else class="photo-empty">还没有商品图片，点击「上传图片」添加。</div>

            <!-- 更改记录：仅编辑已有商品时显示；只增不改，随商品资料更新同事务写入 -->
            <div v-if="editingId != null" class="sku-history">
              <div class="sku-history-head">
                <div class="sku-sec-title">更改记录</div>
                <span class="muted sku-history-count">{{ skuHistoryLoading ? '加载中…' : `${skuHistory.length} 条` }}</span>
              </div>
              <div v-if="skuHistoryError" class="sku-history-empty error">{{ skuHistoryError }}</div>
              <div v-else-if="skuHistoryLoading" class="sku-history-empty">正在读取更改记录…</div>
              <div v-else-if="!skuHistory.length" class="sku-history-empty">暂无更改记录。保存后的每次改动都会在这里留痕。</div>
              <ol v-else class="sku-history-list">
                <li v-for="h in skuHistory" :key="h.id" class="sku-history-item">
                  <div class="sku-history-meta">
                    <strong>{{ h.actor_name || h.actor_username || '系统' }}</strong>
                    <span class="sku-history-time">{{ h.changed_at_text }}</span>
                    <span class="sku-history-period">{{ h.period_label }}</span>
                  </div>
                  <ul class="sku-history-changes">
                    <li v-for="(c, ci) in h.changes" :key="ci">
                      <span class="sku-history-field">{{ c.label }}</span>
                      <span v-if="c.text" class="sku-history-text">{{ c.text }}</span>
                      <template v-else>
                        <span class="sku-history-old">{{ historyValue(c.before) }}</span>
                        <span class="sku-history-arrow">→</span>
                        <span class="sku-history-new">{{ historyValue(c.after) }}</span>
                      </template>
                    </li>
                  </ul>
                </li>
              </ol>
            </div>
          </div>

          <div class="sku-modal-foot">
            <button class="btn" :disabled="skuSaving || !!skuPhotoBusy" @click="closeSkuDialog">取消</button>
            <button class="btn primary" :disabled="!isAdmin || skuSaving || !!skuPhotoBusy" @click="saveSku">
              {{ skuSaving ? '保存中…' : (editingId != null ? '保存修改' : '新增商品') }}
            </button>
          </div>
        </div>
      </template>
    </Teleport>

    <!-- ================= 商品图片总览对话框 ================= -->
    <Teleport to="body">
      <template v-if="gallerySku">
        <div class="sku-modal-mask" @click="closeSkuGallery"></div>
        <div class="sku-modal gallery-modal" role="dialog" aria-modal="true" aria-label="商品图片">
          <div class="sku-modal-head">
            <div>
              <h3>商品图片 · {{ gallerySku.name }} <InfoTip place="left">点图片放大；支持 ←/→ 切换、Esc 关闭。</InfoTip></h3>
              <div class="muted sku-modal-sub">
                {{ gallerySku.code }}<template v-if="gallerySku.spec"> · {{ gallerySku.spec }}</template> · 共 {{ galleryPhotos.length }} 张
              </div>
            </div>
            <button class="x" title="关闭" aria-label="关闭" @click="closeSkuGallery">×</button>
          </div>
          <div class="sku-modal-body">
            <div v-if="galleryPhotos.length" class="photo-grid">
              <div v-for="item in galleryPhotoItems" :key="item.key" class="photo-thumb" :title="item.name" @click="openSkuViewer(item)">
                <div class="photo-frame">
                  <img v-if="skuPhotoEntry(item)?.url" :src="skuPhotoEntry(item).url" :alt="item.name" loading="lazy" />
                  <span v-else class="photo-ph">{{ skuPhotoEntry(item)?.error ? '加载失败' : '加载中…' }}</span>
                </div>
                <div class="photo-meta">
                  <span>{{ item.created_at_text }}</span>
                  <span>{{ formatKb(item.size) }}</span>
                </div>
              </div>
            </div>
            <div v-else class="photo-empty">这个商品还没有图片。</div>
          </div>
          <div class="sku-modal-foot">
            <button class="btn" @click="closeSkuGallery">关闭</button>
          </div>
        </div>
      </template>
    </Teleport>

    <!-- ================= 商品图片查看器 ================= -->
    <Teleport to="body">
      <div v-if="viewerSkuPhoto" class="photo-viewer sku-photo-viewer" @click="closeSkuViewer">
        <button class="pv-close" title="关闭" @click.stop="closeSkuViewer">×</button>
        <button v-if="viewerSkuIndex > 0" class="pv-nav prev" title="上一张" @click.stop="stepSkuViewer(-1)">‹</button>
        <img v-if="skuPhotoEntry(viewerSkuPhoto)?.url" class="pv-img" :src="skuPhotoEntry(viewerSkuPhoto).url" :alt="viewerSkuPhoto.name" @click.stop />
        <div v-else class="pv-loading">{{ skuPhotoEntry(viewerSkuPhoto)?.error || '图片加载中…' }}</div>
        <button v-if="viewerSkuIndex < viewerSkuList.length - 1" class="pv-nav next" title="下一张" @click.stop="stepSkuViewer(1)">›</button>
        <div class="pv-bar" @click.stop>
          <span class="pv-name">{{ viewerSkuPhoto.name }}</span>
          <span class="muted">{{ viewerSkuPhoto.created_at_text }} · {{ formatKb(viewerSkuPhoto.size) }}{{ viewerSkuPhoto.created_by ? ' · ' + viewerSkuPhoto.created_by : '' }}</span>
          <span class="muted">{{ viewerSkuIndex + 1 }} / {{ viewerSkuList.length }}</span>
          <template v-if="skuDialogOpen">
            <button v-if="!viewerSkuPhoto.pending" class="pv-del" :disabled="!!skuPhotoBusy" @click="removeModalPhoto(viewerSkuPhoto)">移除此图片</button>
            <button v-else class="pv-del" :disabled="!!skuPhotoBusy" @click="removeModalPhoto(viewerSkuPhoto)">移除待上传图片</button>
          </template>
        </div>
      </div>
    </Teleport>

    <!-- ================= 资产名称新增 / 编辑对话框（比照商品弹窗） ================= -->
    <Teleport to="body">
      <template v-if="assetItemDialogOpen">
        <div class="sku-modal-mask" @click="closeAssetItemDialog"></div>
        <div class="sku-modal" role="dialog" aria-modal="true" :aria-label="assetItemEditId != null ? '编辑资产名称' : '新增资产名称'">
          <div class="sku-modal-head">
            <div>
              <h3>{{ assetItemEditId != null ? '编辑资产名称' : '新增资产名称' }} <InfoTip place="left" :width="450">所属资产类别、名称、编码必填，规格选填。编码进入资产编号（如 BG-SMQ-26-0001 的 SMQ），<b>创建后永久不可改</b>；新增时留空或未手动修改时，会按名称自动生成拼音编码作建议，也可以手动填写 1–8 位大写字母/数字。名称与规格、图片比照商品资料维护；资产名称建后不可删除，不使用可设为不活跃。</InfoTip></h3>
              <div v-if="assetItemEditId != null" class="muted sku-modal-sub">正在编辑「{{ assetItemEditLabel }}」 · 编码已锁定；名称、规格、类别与图片可修改</div>
            </div>
            <button class="x" title="关闭" aria-label="关闭" @click="closeAssetItemDialog">×</button>
          </div>
          <div class="sku-modal-body">
            <div class="form-grid">
              <div class="field"><label>所属资产类别 <span class="required">*</span></label>
                <select v-model="assetItemForm.category_id" :disabled="!assetMasters.cats.length">
                  <option v-for="c in assetMasters.cats" :key="c.id" :value="c.id">{{ c.code }} · {{ c.name }}{{ isAssetActive(c) ? '' : '（不活跃）' }}</option>
                </select>
              </div>
              <div class="field"><label>编码 <span class="required">*</span> <small v-if="assetItemEditId != null" class="muted">（已锁定）</small></label><input v-model="assetItemCodeInput" :disabled="assetItemEditId != null" maxlength="8" style="text-transform:uppercase" placeholder="自动取名称拼音，也可手填如 BG001" /></div>
              <div class="field"><label>名称 <span class="required">*</span></label><input v-model="assetItemForm.name" placeholder="如 扫描枪" /></div>
              <div class="field"><label>规格（选填）</label><input v-model="assetItemForm.spec" placeholder="如 有线二维 / 2100W" /></div>
            </div>
            <div class="sku-photo-head">
              <div class="sku-sec-title">资产图片（{{ assetItemModalPhotos.length }}）</div>
              <div class="row">
                <button class="btn small" type="button" :disabled="!isAdmin || !!assetItemPhotoBusy" @click="pickAssetItemPhotos">{{ assetItemPhotoBusy || '上传图片' }}</button>
                <InfoTip place="left" :width="400">支持一次选择多张；上传前自动压缩到约 100KB（优先 WebP、回退 JPEG），自动摆正方向并去除 EXIF。点击缩略图可放大查看；新增或移除图片在点击保存后生效，取消不会写入。</InfoTip>
              </div>
            </div>
            <input ref="assetItemPhotoInput" type="file" accept="image/*" multiple class="photo-file" @change="onAssetItemPhotosPicked" />
            <div v-if="assetItemModalPhotos.length" class="photo-grid">
              <div v-for="item in assetItemModalPhotos" :key="item.key" class="photo-thumb" :class="{ pending: item.pending }" :title="item.name" @click="openAssetItemViewer(item)">
                <div class="photo-frame">
                  <img v-if="assetItemPhotoEntry(item)?.url" :src="assetItemPhotoEntry(item).url" :alt="item.name" loading="lazy" />
                  <span v-else class="photo-ph">{{ assetItemPhotoEntry(item)?.error ? '加载失败' : '加载中…' }}</span>
                  <span v-if="item.pending" class="photo-badge">待保存</span>
                </div>
                <button class="photo-del" type="button" title="移除图片" aria-label="移除图片" :disabled="!!assetItemPhotoBusy" @click.stop="removeAssetItemModalPhoto(item)">×</button>
                <div class="photo-meta"><span>{{ item.created_at_text }}</span><span>{{ formatKb(item.size) }}</span></div>
              </div>
            </div>
            <div v-else class="photo-empty">还没有资产图片，点击「上传图片」添加。</div>
          </div>
          <div class="sku-modal-foot">
            <button class="btn" type="button" :disabled="assetItemSaving || !!assetItemPhotoBusy" @click="closeAssetItemDialog">取消</button>
            <button class="btn primary" type="button" :disabled="!isAdmin || assetItemSaving || !!assetItemPhotoBusy" @click="saveAssetItem">{{ assetItemSaving ? '保存中…' : (assetItemEditId != null ? '保存修改' : '新增资产名称') }}</button>
          </div>
        </div>
      </template>
    </Teleport>

    <!-- ================= 资产名称图片总览 ================= -->
    <Teleport to="body">
      <template v-if="galleryAssetItem">
        <div class="sku-modal-mask" @click="closeAssetItemGallery"></div>
        <div class="sku-modal gallery-modal" role="dialog" aria-modal="true" aria-label="资产图片">
          <div class="sku-modal-head">
            <div>
              <h3>资产图片 · {{ galleryAssetItem.name }} <InfoTip place="left">点图片放大；支持 ←/→ 切换、Esc 关闭。</InfoTip></h3>
              <div class="muted sku-modal-sub">{{ galleryAssetItem.code || galleryAssetItem.abbr }}<template v-if="galleryAssetItem.spec"> · {{ galleryAssetItem.spec }}</template> · 共 {{ galleryAssetItemPhotos.length }} 张</div>
            </div>
            <button class="x" title="关闭" aria-label="关闭" @click="closeAssetItemGallery">×</button>
          </div>
          <div class="sku-modal-body">
            <div v-if="galleryAssetItemPhotoItems.length" class="photo-grid">
              <div v-for="item in galleryAssetItemPhotoItems" :key="item.key" class="photo-thumb" :title="item.name" @click="openAssetItemViewer(item)">
                <div class="photo-frame">
                  <img v-if="assetItemPhotoEntry(item)?.url" :src="assetItemPhotoEntry(item).url" :alt="item.name" loading="lazy" />
                  <span v-else class="photo-ph">{{ assetItemPhotoEntry(item)?.error ? '加载失败' : '加载中…' }}</span>
                </div>
                <div class="photo-meta"><span>{{ item.created_at_text }}</span><span>{{ formatKb(item.size) }}</span></div>
              </div>
            </div>
            <div v-else class="photo-empty">这个资产名称还没有图片。</div>
          </div>
          <div class="sku-modal-foot"><button class="btn" type="button" @click="closeAssetItemGallery">关闭</button></div>
        </div>
      </template>
    </Teleport>

    <!-- ================= 资产名称图片查看器 ================= -->
    <Teleport to="body">
      <div v-if="viewerAssetItemPhoto" class="photo-viewer sku-photo-viewer" @click="closeAssetItemViewer">
        <button class="pv-close" title="关闭" @click.stop="closeAssetItemViewer">×</button>
        <button v-if="viewerAssetItemIndex > 0" class="pv-nav prev" title="上一张" @click="stepAssetItemViewer(-1)">‹</button>
        <img v-if="assetItemPhotoEntry(viewerAssetItemPhoto)?.url" class="pv-img" :src="assetItemPhotoEntry(viewerAssetItemPhoto).url" :alt="viewerAssetItemPhoto.name" @click.stop />
        <div v-else class="pv-loading">{{ assetItemPhotoEntry(viewerAssetItemPhoto)?.error || '图片加载中…' }}</div>
        <button v-if="viewerAssetItemIndex < viewerAssetItemList.length - 1" class="pv-nav next" title="下一张" @click="stepAssetItemViewer(1)">›</button>
        <div class="pv-bar" @click.stop>
          <span class="pv-name">{{ viewerAssetItemPhoto.name }}</span>
          <span class="muted">{{ viewerAssetItemPhoto.created_at_text }} · {{ formatKb(viewerAssetItemPhoto.size) }}{{ viewerAssetItemPhoto.created_by ? ' · ' + viewerAssetItemPhoto.created_by : '' }}</span>
          <span class="muted">{{ viewerAssetItemIndex + 1 }} / {{ viewerAssetItemList.length }}</span>
          <template v-if="assetItemDialogOpen">
            <button v-if="!viewerAssetItemPhoto.pending" class="pv-del" :disabled="!!assetItemPhotoBusy" @click="removeAssetItemModalPhoto(viewerAssetItemPhoto)">移除此图片</button>
            <button v-else class="pv-del" :disabled="!!assetItemPhotoBusy" @click="removeAssetItemModalPhoto(viewerAssetItemPhoto)">移除待上传图片</button>
          </template>
        </div>
      </div>
    </Teleport>

    <!-- 拖动排序确认框：只对比变更行所在大类 / 序列，最多 5 行，变更行高亮居中（边界自动贴边） -->
    <Teleport to="body">
      <div v-if="reorderPreview" class="reorder-mask" @click.self="cancelReorderPreview">
        <div class="reorder-dialog" role="dialog" aria-modal="true" aria-labelledby="reorder-dialog-title">
          <div class="reorder-head">
            <div>
              <h3 id="reorder-dialog-title">{{ reorderPreview.title }}</h3>
              <div class="reorder-scope">{{ reorderPreview.scopeLabel }}</div>
            </div>
          </div>
          <div class="reorder-body">
            <div class="reorder-hint">变更前后顺序对比（最多 5 行，仅取变更行所在{{ reorderPreview.kind === 'skus' ? '大类' : reorderPreview.kind === 'asset-items' ? '资产类别' : '序列' }}；高亮行为变更行）</div>
            <div v-if="reorderPreview.start > 0" class="reorder-more">… 上方还有 {{ reorderPreview.start }} 项</div>
            <table class="reorder-table">
              <thead><tr><th class="reorder-pos">位次</th><th>变更前</th><th class="reorder-arrow"></th><th>变更后</th></tr></thead>
              <tbody>
                <tr v-for="row in reorderPreview.rows" :key="row.key" :class="{ 'reorder-changed': row.changed, 'reorder-shifted': row.shifted }">
                  <td class="reorder-pos">{{ row.position }}</td>
                  <td class="reorder-cell reorder-old">
                    <span class="reorder-name">{{ row.before ? row.before.label : '—' }}</span>
                    <small v-if="row.before && row.before.sub" class="reorder-sub">{{ row.before.sub }}</small>
                  </td>
                  <td class="reorder-arrow" aria-hidden="true">→</td>
                  <td class="reorder-cell reorder-new">
                    <span class="reorder-name">{{ row.after ? row.after.label : '—' }}</span>
                    <small v-if="row.after && row.after.sub" class="reorder-sub">{{ row.after.sub }}</small>
                  </td>
                </tr>
              </tbody>
            </table>
            <div v-if="reorderPreview.end < reorderPreview.total" class="reorder-more">… 下方还有 {{ reorderPreview.total - reorderPreview.end }} 项</div>
            <p class="reorder-question">是否执行该变更？</p>
          </div>
          <div class="reorder-foot">
            <button type="button" class="btn" :disabled="reorderBusy" @click="cancelReorderPreview">取消</button>
            <button type="button" class="btn primary" :disabled="reorderBusy" @click="confirmReorderPreview">{{ reorderBusy ? '正在保存…' : '执行变更' }}</button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.sku-head-actions { display: flex; align-items: center; justify-content: flex-end; gap: 10px; flex-wrap: wrap; }
.photo-count-btn { cursor: pointer; font-weight: 500; }
.parent-field { grid-column: 2 / -1; }
.parent-picked { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 7px; }
.parent-note { margin-top: 5px; font-size: 11.5px; line-height: 1.5; color: var(--muted); }
.gallery-modal { width: min(720px, 95vw); }
.sku-modal-mask {
  position: fixed; inset: 0; z-index: calc(var(--z-modal-mask) + 4);
  background: var(--wms-mask, rgba(2, 7, 16, .72)); backdrop-filter: none;
}
.sku-modal {
  position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%);
  z-index: calc(var(--z-modal-mask) + 5);
  width: min(780px, 95vw); max-height: 92vh; display: flex; flex-direction: column;
  background: var(--wms-surface, #111c30); color: var(--wms-text, #edf3fc); border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 12px; box-shadow: var(--wms-shadow-overlay, 0 18px 50px -18px rgba(0, 0, 0, .72)); overflow: hidden;
}
.sku-modal-head { padding: 12px 18px 10px; display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; border-bottom: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.sku-modal-head h3 { margin: 0; color: var(--wms-text, #edf3fc); font-size: 17px; font-weight: 600; line-height: 24px; }
.sku-modal-sub { font-size: 12px; margin-top: 2px; color: var(--wms-text-3, #8fa5c1); }
.sku-modal-body { padding: 12px 18px 16px; overflow: auto; flex: 1; color: var(--wms-text, #edf3fc); }
.sku-modal-body .notice { margin: 0 0 12px; }
.sku-modal-foot {
  padding: 10px 18px 12px; border-top: 1px solid var(--wms-border, #293f60); display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; background: var(--wms-header-bg, #13223a);
}
.sku-photo-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 14px 0 8px; padding-bottom: 6px; border-bottom: 1px solid var(--wms-border-soft, #213451); }
.sku-sec-title { font-size: 13px; font-weight: 600; color: var(--wms-text, #edf3fc); }
.photo-file { display: none; }
.photo-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(138px, 1fr)); gap: 10px; }
.photo-thumb {
  position: relative; border: 1px solid var(--wms-border, #293f60); border-radius: 6px; overflow: hidden; background: var(--wms-surface-2, #16243a);
  cursor: zoom-in; transition: box-shadow .15s, transform .15s;
}
.photo-thumb.pending { box-shadow: inset 0 0 0 2px var(--gem-primary, #9dd2ff); }
.photo-thumb:hover { box-shadow: 0 2px 8px -2px rgba(0, 0, 0, .16); transform: translateY(-1px); }
.photo-frame { position: relative; aspect-ratio: 4 / 3; display: flex; align-items: center; justify-content: center; background: var(--gem-canvas, #faf9f9); overflow: hidden; }
.photo-frame img { width: 100%; height: 100%; object-fit: cover; display: block; }
.photo-ph { font-size: 12px; color: var(--muted); }
.photo-badge {
  position: absolute; left: 6px; top: 6px; padding: 1px 7px; border-radius: 4px;
  background: rgba(58, 42, 34, .72); color: #fff; font-size: 11px; line-height: 1.6;
}
.photo-del {
  position: absolute; top: 6px; right: 6px; width: 24px; height: 24px; border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, .75); background: rgba(31, 31, 31, .62); color: #fff;
  font-size: 16px; line-height: 1; cursor: pointer; display: flex; align-items: center; justify-content: center;
  padding: 0; z-index: 2;
}
.photo-del:hover:not(:disabled) { background: var(--gem-red, #b3261e); color: #fff; }
.photo-del:disabled { opacity: .5; cursor: not-allowed; }
.photo-meta { display: flex; justify-content: space-between; gap: 6px; padding: 5px 8px; font-size: 11.5px; color: var(--muted); font-family: var(--mono); }
.photo-empty { padding: 18px 16px; border: 1px dashed var(--wms-border, #293f60); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text-3, #8fa5c1); font-size: 12.5px; text-align: center; }
/* 商品更改记录时间线（编辑对话框底部） */
.sku-history { margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--wms-border-soft, #213451); }
.sku-history-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
.sku-history-count { font-size: 12px; }
.sku-history-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow: auto; }
.sku-history-item { padding: 9px 11px; border: 1px solid var(--wms-border-soft, #213451); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); font-size: 12.5px; }
.sku-history-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin-bottom: 5px; color: var(--wms-text-2, #b1c2d9); }
.sku-history-meta strong { color: var(--wms-text, #edf3fc); font-weight: 600; }
.sku-history-time { font-family: var(--mono, ui-monospace, Consolas, monospace); font-size: 11.5px; color: var(--wms-text-3, #8fa5c1); }
.sku-history-period { padding: 1px 7px; border-radius: 4px; background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); color: var(--wms-accent, #7ab8ff); font-size: 11.5px; font-weight: 600; white-space: nowrap; }
.sku-history-changes { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 3px; }
.sku-history-changes li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 6px; line-height: 1.55; overflow-wrap: anywhere; }
.sku-history-field { flex: 0 0 auto; font-weight: 600; color: var(--wms-text-2, #b1c2d9); }
.sku-history-field::after { content: '：'; }
.sku-history-old { color: var(--wms-text-3, #8fa5c1); text-decoration: line-through; text-decoration-color: rgba(255, 139, 152, .55); }
.sku-history-arrow { color: var(--wms-text-3, #8fa5c1); }
.sku-history-new { color: var(--wms-text, #edf3fc); font-weight: 600; }
.sku-history-text { color: var(--wms-text, #edf3fc); }
.sku-history-empty { padding: 12px; border: 1px dashed var(--wms-border, #293f60); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text-3, #8fa5c1); font-size: 12.5px; text-align: center; }
.sku-history-empty.error { color: var(--wms-danger, #ff8b98); }
.sku-photo-viewer { z-index: calc(var(--z-modal-mask) + 10); }
.photo-viewer {
  position: fixed; inset: 0; background: rgba(31, 31, 31, .88); display: flex; align-items: center; justify-content: center;
  padding: 52px 64px 68px;
}
.pv-img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 6px; box-shadow: 0 18px 60px rgba(0, 0, 0, .45); background: #fff; cursor: default; }
.pv-loading { color: #f2f2f2; font-size: 14px; }
.pv-close {
  position: absolute; top: 12px; right: 16px; width: 38px; height: 38px; border-radius: 50%;
  border: 0; background: rgba(255, 255, 255, .16); color: #fff; font-size: 26px; line-height: 1; cursor: pointer;
}
.pv-close:hover, .pv-nav:hover { background: rgba(255, 255, 255, .3); }
.pv-nav {
  position: absolute; top: 50%; transform: translateY(-50%); width: 42px; height: 54px; border: 0; border-radius: 6px;
  background: rgba(255, 255, 255, .16); color: #fff; font-size: 32px; line-height: 1; cursor: pointer;
}
.pv-nav.prev { left: 12px; }
.pv-nav.next { right: 12px; }
.pv-bar {
  position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); max-width: calc(100vw - 32px);
  display: flex; align-items: center; gap: 14px; flex-wrap: wrap; justify-content: center;
  padding: 8px 16px; border-radius: 8px; background: rgba(0, 0, 0, .58); color: #f2f2f2; font-size: 12px;
}
.pv-bar .muted { color: #c4c7c5; }
.pv-name { max-width: 40vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pv-del { border: 0; background: rgba(255, 255, 255, .14); color: #ffd4d0; border-radius: 4px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
.pv-del:hover:not(:disabled) { background: rgba(179, 38, 30, .85); border-color: transparent; color: #fff; }
.pv-del:disabled { opacity: .5; cursor: not-allowed; }
@media (max-width: 720px) {
  .sku-modal { width: 96vw; max-height: 94dvh; border-radius: 12px; }
  .sku-modal-head, .sku-modal-body, .sku-modal-foot { padding-left: 14px; padding-right: 14px; }
  .parent-field { grid-column: 1 / -1; }
  .photo-viewer { padding: 48px 12px 76px; }
  .pv-nav { width: 34px; height: 46px; font-size: 26px; }
  .pv-bar { gap: 8px; font-size: 11.5px; }
}
.sku-modal input:not([type="checkbox"]):not([type="radio"]):not([type="file"]),
.sku-modal select,
.sku-modal textarea {
  min-height: 36px; padding: 6px 10px; border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px;
  background: var(--wms-input-bg, #0c1729); color: var(--wms-text, #edf3fc); font-family: var(--font-sans); font-size: 13px; line-height: 20px; box-shadow: none;
}
.sku-modal input:focus,
.sku-modal select:focus,
.sku-modal textarea:focus { border-color: var(--wms-accent, #7ab8ff); box-shadow: 0 0 0 3px var(--wms-focus-ring, rgba(122, 184, 255, .24)); outline: none; }
.sku-modal input::placeholder,
.sku-modal textarea::placeholder { color: var(--wms-text-3, #8fa5c1); opacity: .9; }
.sku-modal .btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 36px; padding: 7px 14px;
  border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc);
  font-family: var(--font-sans); font-size: 13px; font-weight: 500; line-height: 1.35; box-shadow: none; filter: none; text-shadow: none;
}
.sku-modal .btn:hover:not(:disabled) { background: var(--wms-surface-3, #1c2d48); border-color: var(--wms-border-strong, #3a557c); color: var(--wms-text, #edf3fc); }
.sku-modal .btn.primary { background: var(--wms-accent, #7ab8ff); border-color: var(--wms-accent, #7ab8ff); color: var(--wms-on-accent, #071426); font-weight: 600; }
.sku-modal .btn.primary:hover:not(:disabled) { background: var(--wms-accent-strong, #a9d4ff); border-color: var(--wms-accent-strong, #a9d4ff); color: var(--wms-on-accent, #071426); }
.sku-modal .btn.ghost { background: transparent; border-color: var(--wms-border, #293f60); color: var(--wms-text-2, #b1c2d9); }
.sku-modal .btn.small { min-height: 30px; padding: 4px 9px; border-radius: 5px; font-size: 12px; }
.sku-modal .btn:disabled { opacity: .48; cursor: not-allowed; }
.sku-modal .combo-caret { color: var(--wms-text-3, #8fa5c1); }
.sku-modal .field label { color: var(--wms-text-2, #b1c2d9); }
.sku-modal .muted { color: var(--wms-text-3, #8fa5c1); }
/* 拖拽排序手柄（类别 / 商品表）：非即时模式，拖动中只亮插入线，松手才重排 */
.drag-handle { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 28px; margin-right: 2px; padding: 0; vertical-align: middle; border: 1px solid transparent; border-radius: 5px; background: transparent; color: var(--wms-text-3, #8fa5c1); cursor: grab; touch-action: none; -ms-touch-action: none; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
.drag-handle svg { display: block; fill: currentColor; pointer-events: none; }
.drag-handle:hover:not(:disabled) { color: var(--wms-text, #edf3fc); background: var(--wms-surface-2, #16243a); border-color: var(--wms-border, #293f60); }
.drag-handle:active:not(:disabled), .drag-handle.arming { cursor: grabbing; color: var(--wms-accent, #7ab8ff); background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); border-color: var(--wms-accent, #7ab8ff); }
.drag-handle:disabled { opacity: .3; cursor: not-allowed; }
tr.drag-row-active > td { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)) !important; }
tr.drag-row-active > td:first-child { box-shadow: inset 3px 0 0 var(--wms-accent, #7ab8ff); }
tr.drag-over-before > td { box-shadow: inset 0 2px 0 0 var(--wms-accent, #7ab8ff) !important; }
tr.drag-over-after > td { box-shadow: inset 0 -2px 0 0 var(--wms-accent, #7ab8ff) !important; }
/* 商品大类折叠 / 展开按钮 */
.group-toggle { display: inline-flex; align-items: center; gap: 3px; margin-right: 8px; padding: 2px 8px; border: 1px solid var(--wms-border, #293f60); border-radius: 4px; background: var(--wms-surface-2, #16243a); color: var(--wms-text-2, #b1c2d9); font-size: 12px; font-weight: 500; line-height: 1.5; cursor: pointer; vertical-align: middle; }
.group-toggle:hover { border-color: var(--wms-accent, #7ab8ff); color: var(--wms-accent, #7ab8ff); background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); }
.group-caret { font-size: 11px; line-height: 1; }
/* 拖拽排序确认框：变更前 / 变更后对比（最多 5 行，变更行高亮） */
.reorder-mask { position: fixed; inset: 0; z-index: calc(var(--z-toast) + 6); background: var(--wms-mask, rgba(2, 7, 16, .58)); display: flex; align-items: center; justify-content: center; padding: 20px; }
.reorder-dialog { width: min(620px, calc(100vw - 32px)); max-height: 88vh; overflow: hidden; display: flex; flex-direction: column; background: var(--wms-surface, #111c30); color: var(--wms-text, #edf3fc); border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 12px; box-shadow: var(--wms-shadow-overlay, 0 18px 50px -18px rgba(0, 0, 0, .72)); }
.reorder-head { padding: 14px 18px 10px; border-bottom: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.reorder-head h3 { margin: 0; font-size: 16px; font-weight: 600; line-height: 24px; color: var(--wms-text, #edf3fc); }
.reorder-scope { margin-top: 3px; font-size: 12.5px; color: var(--wms-text-3, #8fa5c1); }
.reorder-body { padding: 12px 18px 10px; overflow: auto; }
.reorder-hint { font-size: 12px; color: var(--wms-text-3, #8fa5c1); margin-bottom: 8px; line-height: 1.5; }
.reorder-more { font-size: 12px; color: var(--wms-text-3, #8fa5c1); padding: 4px 0; text-align: center; }
.reorder-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 13px; }
.reorder-table th { padding: 7px 10px; text-align: left; font-size: 12px; font-weight: 600; color: var(--wms-text-2, #b1c2d9); background: var(--wms-surface-2, #16243a); border-bottom: 1px solid var(--wms-border, #293f60); }
.reorder-table td { padding: 8px 10px; border-bottom: 1px solid var(--wms-border-soft, #213451); vertical-align: middle; color: var(--wms-text, #edf3fc); }
.reorder-table th.reorder-pos, .reorder-table td.reorder-pos { width: 52px; text-align: center; color: var(--wms-text-3, #8fa5c1); font-variant-numeric: tabular-nums; }
.reorder-table th.reorder-arrow, .reorder-table td.reorder-arrow { width: 30px; text-align: center; color: var(--wms-text-3, #8fa5c1); padding-left: 2px; padding-right: 2px; }
.reorder-cell { overflow: hidden; }
.reorder-name { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reorder-sub { display: block; margin-top: 1px; font-size: 11.5px; color: var(--wms-text-3, #8fa5c1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reorder-table tr.reorder-changed td { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); }
.reorder-table tr.reorder-changed td:first-child { box-shadow: inset 3px 0 0 var(--wms-accent, #7ab8ff); color: var(--wms-accent, #7ab8ff); font-weight: 700; }
.reorder-table tr.reorder-changed .reorder-old .reorder-name { color: var(--wms-text-3, #8fa5c1); text-decoration: line-through; }
.reorder-table tr.reorder-changed .reorder-new .reorder-name { color: var(--wms-text, #edf3fc); font-weight: 700; }
.reorder-table tr.reorder-shifted .reorder-old .reorder-name { color: var(--wms-text-3, #8fa5c1); }
.reorder-table tr.reorder-shifted .reorder-new .reorder-name { color: var(--wms-text, #edf3fc); font-weight: 600; }
.reorder-question { margin: 12px 0 2px; font-size: 13.5px; font-weight: 600; color: var(--wms-text, #edf3fc); }
.reorder-foot { padding: 10px 18px 12px; border-top: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); display: flex; justify-content: flex-end; gap: 8px; }
.reorder-dialog .btn { display: inline-flex; align-items: center; justify-content: center; min-height: 34px; padding: 6px 15px; border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); font-size: 13px; font-weight: 500; cursor: pointer; }
.reorder-dialog .btn:hover:not(:disabled) { background: var(--wms-surface-3, #1c2d48); }
.reorder-dialog .btn.primary { background: var(--wms-accent, #7ab8ff); border-color: var(--wms-accent, #7ab8ff); color: var(--wms-on-accent, #071426); font-weight: 600; }
.reorder-dialog .btn.primary:hover:not(:disabled) { background: var(--wms-accent-strong, #a9d4ff); border-color: var(--wms-accent-strong, #a9d4ff); }
.reorder-dialog .btn:disabled { opacity: .55; cursor: not-allowed; }
</style>
