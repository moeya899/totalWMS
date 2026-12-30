<script setup>
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue'
import { state, actions } from '../stores/useApp.js'
import { downloadBlob, downloadBytes } from '../api/index.js'
import { businessNowIso, businessDateTime, businessDateKey } from '../core/time.js'
import { workbookToBytes, buildStockCheckWorkbook } from '../core/excel.js'
import { CHECK_POOLS, CHECK_QTY_MODES, buildStockCheckModel } from '../core/stockCheck.js'
import { renderStockCheckImagePages } from '../core/stockCheckImage.js'
import { ensureExportFonts } from '../core/exportTheme.js'
import InfoTip from './InfoTip.vue'

const emit = defineEmits(['close'])

const loading = ref(true)
const loadError = ref('')
const rows = ref([])
const locIds = ref([])
const poolKeys = ref(CHECK_POOLS.map(p => p.key))
const nonzero = ref(false)
const qtyMode = ref('min')
const outFormat = ref('excel')
const busy = ref(false)
const formError = ref('')

const locationOptions = computed(() => {
  const seen = new Map()
  for (const r of rows.value) {
    const id = Number(r.loc_id)
    if (!seen.has(id)) seen.set(id, { id, name: r.loc_name || `#${id}`, code: r.loc_code || '' })
  }
  return [...seen.values()]
})

async function load () {
  loading.value = true
  loadError.value = ''
  const r = await actions.queryBalance({}, { silent: true, onError: e => { loadError.value = e?.message || '读取库存余额失败' } })
  if (!r) {
    if (!loadError.value) loadError.value = '读取库存余额失败'
    loading.value = false
    return
  }
  rows.value = r.rows || []
  locIds.value = locationOptions.value.map(l => l.id)
  loading.value = false
}
onMounted(() => {
  load()
  window.addEventListener('keydown', onKeydown, true)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true))

function onKeydown (e) {
  if (e.key !== 'Escape' || state.dialog) return
  e.preventDefault()
  e.stopPropagation()
  if (!busy.value) emit('close')
}

const allLocsSelected = computed(() => locationOptions.value.length > 0 && locIds.value.length === locationOptions.value.length)
const allPoolsSelected = computed(() => poolKeys.value.length === CHECK_POOLS.length)

function selectAllLocs () { locIds.value = locationOptions.value.map(l => l.id) }
function clearLocs () { locIds.value = [] }
function selectAllPools () { poolKeys.value = CHECK_POOLS.map(p => p.key) }
function clearPools () { poolKeys.value = [] }

const model = computed(() => buildStockCheckModel(rows.value, state.skus || [], {
  locIds: locIds.value,
  poolKeys: poolKeys.value,
  nonzero: nonzero.value,
  qtyMode: qtyMode.value
}))

const qtyModeLabel = computed(() => CHECK_QTY_MODES.find(m => m.value === qtyMode.value)?.label || '')
const locsText = computed(() => {
  const all = model.value.allLocations
  if (!all.length) return '—'
  if (allLocsSelected.value) return `全部库位（${all.length} 个）`
  const names = all.filter(l => locIds.value.includes(l.id)).map(l => l.name)
  return names.length ? names.join('、') : '未选择'
})
const poolsText = computed(() => {
  if (allPoolsSelected.value) return `全部库存池（${CHECK_POOLS.length} 项）`
  const labels = CHECK_POOLS.filter(p => poolKeys.value.includes(p.key)).map(p => p.label)
  return labels.length ? labels.join('、') : '未选择'
})
function nowText (nowIso = businessNowIso()) {
  return businessDateTime(nowIso)
}
function dateStamp (nowIso = businessNowIso()) {
  return businessDateKey(nowIso)
}

function validate () {
  formError.value = ''
  if (loading.value) { formError.value = '库存数据还在读取中，请稍候'; return false }
  if (!locationOptions.value.length) { formError.value = '没有可导出的库位'; return false }
  if (!locIds.value.length) { formError.value = '请至少选择一个库位'; return false }
  if (!poolKeys.value.length) { formError.value = '请至少选择一个库存池'; return false }
  if (!model.value.products.length) {
    formError.value = nonzero.value
      ? '当前筛选条件下没有非 0 的库存项，无法导出'
      : '当前筛选条件下没有可列示的库存条目，无法导出'
    return false
  }
  return true
}

function noteRows (timeText) {
  return [
    ['盘点核对表 · 导出说明'],
    ['导出时刻', timeText],
    ['库位范围', locsText.value],
    ['库存池', poolsText.value],
    ['只看非 0', nonzero.value ? '是（值为 0 的库位-库存池不列示；商品若无任何可见条目也不列示）' : '否（全部列示，含 0）'],
    ['显示格式', qtyModeLabel.value],
    ['商品数', model.value.products.length],
    ['库存条目数', model.value.entryCount],
    ['数据范围', `商品 ${model.value.totalSkus} 个 × 库位 ${model.value.allLocations.length} 个 × 库存池 ${CHECK_POOLS.length} 项（待入库数量 / 可用库存 / 已分配数量 / 总库存）`],
    ['口径说明', '总库存 = 可用库存 + 已分配数量（不含待入库数量）。数量以最小销售单元为账面基准；同时显示作业单元时，按商品配置的换算比例附在括号中（如 1000支（100提））。']
  ]
}

async function doExport () {
  if (busy.value || !validate()) return
  busy.value = true
  const nowIso = businessNowIso()
  const timeText = nowText(nowIso)
  const stamp = dateStamp(nowIso)
  try {
    if (outFormat.value === 'excel') {
      const wb = buildStockCheckWorkbook({ products: model.value.products, noteRows: noteRows(timeText), generatedAt: nowIso })
      await downloadBytes(workbookToBytes(wb), `盘点核对表-${stamp}.xlsx`)
      actions.notify('ok', `已导出盘点核对表（${model.value.products.length} 个商品 / ${model.value.entryCount} 条库存项）`)
      busy.value = false
      emit('close')
      return
    }
    const imageNote = `${locsText.value} · ${poolsText.value} · ${nonzero.value ? '只看非 0' : '含 0'} · ${qtyModeLabel.value} ｜ 导出 ${timeText} ｜ ${model.value.products.length} 个商品 · ${model.value.entryCount} 条库存项`
    await ensureExportFonts(document.body.innerText)
    const { pages } = renderStockCheckImagePages({ model: model.value, noteText: imageNote })
    if (pages.length > 1) {
      const yes = await actions.confirmDialog({
        title: `将下载 ${pages.length} 张图片`,
        message: '核对表内容较长，已自动分页。浏览器可能逐张询问是否允许下载，请允许本站的多次下载。',
        confirmText: '开始下载', cancelText: '取消'
      })
      if (!yes) { busy.value = false; return }
    }
    for (let i = 0; i < pages.length; i++) {
      const suffix = pages.length > 1 ? `-${i + 1}` : ''
      try {
        await downloadBlob(new Blob([pages[i].bytes], { type: 'image/png' }), `盘点核对表-${stamp}${suffix}.png`)
      } catch (e) {
        throw new Error(`第 ${i + 1} 张保存失败：${e?.message || '未知错误'}${i ? `（前 ${i} 张已保存）` : ''}`)
      }
    }
    actions.notify('ok', `已导出盘点核对表图片（${pages.length} 张，共 ${model.value.products.length} 个商品 / ${model.value.entryCount} 条库存项）`)
    busy.value = false
    emit('close')
  } catch (e) {
    busy.value = false
    actions.notify('error', e?.message || '导出盘点核对表失败')
  }
}
</script>

<template>
  <Teleport to="body">
    <div class="sc-mask" :class="{ busy }" @click="busy ? null : emit('close')"></div>
    <div class="sc-modal" role="dialog" aria-modal="true" aria-label="导出盘点核对表">
      <div class="sc-head">
        <div>
          <h3>导出盘点核对表<InfoTip place="right" :width="420">读取全部库位、库存池、商品的库存余额，再按下方条件筛选列示；不会改动任何数据。</InfoTip></h3>
        </div>
        <button type="button" class="sc-x" :disabled="busy" title="关闭" @click="emit('close')">×</button>
      </div>

      <div class="sc-body">
        <div v-if="loading" class="sc-state">正在读取全部库存余额…</div>
        <div v-else-if="loadError" class="sc-state err">
          <div>{{ loadError }}</div>
          <button type="button" class="btn small" @click="load">重试</button>
        </div>
        <template v-else>
          <div class="sc-summary">
            <span class="tag tag-gray">数据源 {{ model.totalSkus }} 个商品 · {{ model.allLocations.length }} 个库位 · {{ CHECK_POOLS.length }} 个库存池</span>
            <span class="tag tag-green">本次将导出 <b>{{ model.products.length }}</b> 个商品 · <b>{{ model.entryCount }}</b> 条库存项</span>
          </div>

          <div class="sc-sec">
            <div class="sc-sec-head">
              <span class="sc-sec-title">库位</span>
              <span class="sc-sec-actions">
                <button type="button" class="link-btn" @click="selectAllLocs">全选</button>
                <button type="button" class="link-btn" @click="clearLocs">清空</button>
              </span>
            </div>
            <div class="sc-checks">
              <label v-for="l in locationOptions" :key="l.id" class="sc-check">
                <input v-model="locIds" type="checkbox" :value="l.id" />
                <span>{{ l.name }}</span>
              </label>
              <span v-if="!locationOptions.length" class="muted">暂无库位</span>
            </div>
          </div>

          <div class="sc-sec">
            <div class="sc-sec-head">
              <span class="sc-sec-title">库存池<InfoTip place="right" :width="360">总库存 = 可用库存 + 已分配数量（不含待入库数量）。</InfoTip></span>
              <span class="sc-sec-actions">
                <button type="button" class="link-btn" @click="selectAllPools">全选</button>
                <button type="button" class="link-btn" @click="clearPools">清空</button>
              </span>
            </div>
            <div class="sc-checks">
              <label v-for="p in CHECK_POOLS" :key="p.key" class="sc-check">
                <input v-model="poolKeys" type="checkbox" :value="p.key" />
                <span>{{ p.label }}</span>
              </label>
            </div>
          </div>

          <div class="sc-sec">
            <div class="sc-sec-title">筛选与显示</div>
            <div style="display:flex;align-items:center;margin-bottom:8px">
              <label class="sc-check sc-block" style="margin-bottom:0">
                <input v-model="nonzero" type="checkbox" />
                <span>只看非 0</span>
              </label>
              <InfoTip place="right" :width="360">值为 0 的「库位-库存池」不列示；某商品筛选后没有任何可见条目时，整个商品也不列示。</InfoTip>
            </div>
            <div class="sc-radio-row">
              <span class="sc-radio-label">显示格式<InfoTip place="up" :width="360">同时显示作业单元时，数量写成「2356箱（…提）」；未配置的商品只显示最小销售单元。</InfoTip></span>
              <label v-for="m in CHECK_QTY_MODES" :key="m.value" class="radio-chip">
                <input v-model="qtyMode" type="radio" :value="m.value" /> {{ m.label }}
              </label>
            </div>
          </div>

          <div class="sc-sec">
            <div class="sc-sec-title">导出格式</div>
            <div class="sc-fmt-row">
              <label class="sc-fmt" :class="{ active: outFormat === 'excel' }">
                <input v-model="outFormat" type="radio" value="excel" />
                <span><b>Excel</b><small>.xlsx · 序号 + 商品名称 + 缩进条目，另附导出说明页</small></span>
              </label>
              <label class="sc-fmt" :class="{ active: outFormat === 'image' }">
                <input v-model="outFormat" type="radio" value="image" />
                <span><b>图片</b><small>PNG 高清 · 两列商品卡片，每商品带序号，内容较长自动分张</small></span>
              </label>
            </div>
          </div>

          <div class="sc-note">
            <div><b>当前条件：</b>{{ locsText }} · {{ poolsText }} · {{ nonzero ? '只看非 0' : '含 0' }} · {{ qtyModeLabel }}</div>
          </div>
        </template>
      </div>

      <div class="sc-foot">
        <span v-if="formError" class="sc-err">{{ formError }}</span>
        <span class="sc-foot-gap"></span>
        <button type="button" class="btn ghost" :disabled="busy" @click="emit('close')">取消</button>
        <button type="button" class="btn primary" :disabled="busy || loading || !!loadError" @click="doExport">
          {{ busy ? '正在生成…' : (outFormat === 'excel' ? '导出 Excel' : '导出图片') }}
        </button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* Teleported modal: consume the same WMS tokens as the main desktop system. */
.sc-mask { position: fixed; inset: 0; z-index: calc(var(--z-modal-mask) + 2); background: var(--wms-mask, rgba(2, 7, 16, .72)); backdrop-filter: none; }
.sc-modal {
  position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%);
  z-index: calc(var(--z-modal-mask) + 3);
  width: min(680px, calc(100vw - 32px)); max-height: 92vh; max-height: 92dvh; display: flex; flex-direction: column;
  background: var(--wms-surface, #14223b); border: 1px solid var(--wms-border-strong, #3c5d8c);
  border-radius: 12px; box-shadow: var(--wms-shadow-overlay, 0 18px 50px -18px rgba(0, 0, 0, .72)); color: var(--wms-text, #edf3fc); overflow: hidden;
}
.sc-head { padding: 13px 18px 11px; display: flex; align-items: center; justify-content: space-between; gap: 10px; border-bottom: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.sc-head h3 { margin: 0; color: var(--wms-text, #edf3fc); font-size: 17px; font-weight: 600; line-height: 24px; display: flex; align-items: center; gap: 6px; }
.sc-sub { font-size: 12px; margin-top: 2px; color: var(--wms-text-3, #8fa5c1); line-height: 1.5; }
.sc-x {
  display: inline-flex; align-items: center; justify-content: center; padding: 0;
  border: 1px solid var(--wms-border, #293f60); background: var(--wms-surface-2, #16243a); color: var(--wms-text-2, #b1c2d9);
  font-size: 20px; line-height: 1; width: 30px; height: 30px; border-radius: 50%; cursor: pointer; flex: 0 0 auto;
}
.sc-x:hover:not(:disabled) { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.sc-x:disabled { opacity: .5; cursor: not-allowed; }
.sc-body { padding: 12px 18px 14px; overflow: auto; flex: 1; }
.sc-state { padding: 28px 0; text-align: center; color: var(--wms-text-3, #8fa5c1); font-size: 13px; display: flex; flex-direction: column; align-items: center; gap: 10px; }
.sc-state.err { color: var(--wms-danger, #ff8b98); }
.sc-summary { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.sc-summary .tag { border-radius: 4px; padding: 2px 7px; font-size: 12px; }
.sc-summary .tag b { font-weight: 600; }
.sc-sec { margin-bottom: 13px; }
.sc-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 5px; }
.sc-sec-title { font-size: 12.5px; font-weight: 600; display: block; margin-bottom: 5px; color: var(--wms-text-2, #b1c2d9); }
.sc-sec-head .sc-sec-title { margin-bottom: 0; }
.sc-sec-actions { display: flex; gap: 6px; }
.link-btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 28px; padding: 3px 9px; border: 1px solid var(--wms-border, #293f60); border-radius: 4px;
  background: var(--wms-surface-2, #16243a); color: var(--wms-text-2, #b1c2d9); font-size: 12px; font-weight: 500; line-height: 1.4; cursor: pointer;
  box-shadow: none; transition: background .14s ease;
}
.link-btn:hover { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.link-btn:active { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); }
.sc-checks {
  display: flex; flex-wrap: wrap; gap: 7px 10px; padding: 9px 11px;
  border: 1px solid var(--wms-border-soft, #213451); border-radius: 6px; background: var(--wms-surface-2, #16243a);
}
.sc-check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; color: var(--wms-text, #edf3fc); }
.sc-check.sc-block { display: flex; align-items: flex-start; line-height: 1.5; padding: 8px 10px; border: 1px solid var(--wms-border-soft, #213451); border-radius: 6px; background: var(--wms-surface-2, #16243a); margin-bottom: 8px; }
.sc-check.sc-block input { margin-top: 2px; }
.sc-hint { font-size: 12px; line-height: 1.55; color: var(--wms-text-3, #8fa5c1); margin-top: 5px; }
.sc-radio-row { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
.sc-radio-label { font-size: 12.5px; color: var(--wms-text-2, #b1c2d9); margin-right: 2px; }
.radio-chip { display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; border: 1px solid var(--wms-border, #293f60); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); font-size: 12.5px; cursor: pointer; user-select: none; }
.sc-fmt-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.sc-fmt {
  display: flex; align-items: flex-start; gap: 8px; padding: 9px 10px; cursor: pointer;
  border: 1px solid var(--wms-border, #293f60); border-radius: 6px; background: var(--wms-surface-2, #16243a); transition: background .14s, box-shadow .14s;
}
.sc-fmt input { margin-top: 3px; }
.sc-fmt b { display: block; font-size: 13px; color: var(--wms-text, #edf3fc); }
.sc-fmt small { display: block; margin-top: 2px; font-size: 12px; line-height: 1.45; color: var(--wms-text-3, #8fa5c1); }
.sc-fmt.active { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); box-shadow: inset 0 0 0 1px var(--wms-accent, #7ab8ff); }
.sc-note {
  padding: 8px 11px; border: 1px solid var(--wms-border, #293f60); border-radius: 6px;
  background: var(--wms-surface-2, #16243a); font-size: 12.5px; line-height: 1.55; color: var(--wms-text-2, #b1c2d9);
}
.sc-note .sc-hint { margin-top: 3px; }
.sc-foot {
  padding: 10px 18px 12px; border-top: 1px solid var(--wms-border, #293f60); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; background: var(--wms-header-bg, #13223a);
}
.sc-foot-gap { flex: 1; }
.sc-err { color: var(--wms-danger, #ff8b98); font-size: 12.5px; }
.sc-modal .btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 34px; padding: 6px 13px;
  border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc);
  font-family: var(--font-sans); font-size: 13px; font-weight: 500; line-height: 1.35; box-shadow: none; filter: none;
}
.sc-modal .btn:hover:not(:disabled) { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.sc-modal .btn.primary { background: var(--wms-accent, #7ab8ff); border-color: var(--wms-accent, #7ab8ff); color: var(--wms-on-accent, #071426); font-weight: 600; box-shadow: none; filter: none; }
.sc-modal .btn.primary:hover:not(:disabled) { background: var(--wms-accent-strong, #a9d4ff); border-color: var(--wms-accent-strong, #a9d4ff); color: var(--wms-on-accent, #071426); }
.sc-modal .btn:disabled { background: var(--wms-surface-2, #16243a); border-color: var(--wms-border-soft, #213451); color: var(--wms-text-3, #8fa5c1); opacity: 1; }
.sc-modal input[type="checkbox"], .sc-modal input[type="radio"] {
  appearance: none; -webkit-appearance: none; width: 16px; height: 16px; min-width: 16px; min-height: 16px; box-sizing: border-box; flex: 0 0 16px; margin: 0; padding: 0;
  border: 1.5px solid var(--wms-border-strong, #3a557c); border-radius: 3px; background: var(--wms-input-bg, #0c1729); box-shadow: none; display: inline-grid; place-content: center;
}
.sc-modal input[type="checkbox"]::after { content: ""; width: 8px; height: 4px; border-left: 2px solid var(--wms-on-accent, #071426); border-bottom: 2px solid var(--wms-on-accent, #071426); transform: rotate(-45deg) translate(1px, -1px); display: none; }
.sc-modal input[type="checkbox"]:checked, .sc-modal input[type="radio"]:checked { background: var(--wms-accent, #7ab8ff); border-color: var(--wms-accent, #7ab8ff); }
.sc-modal input[type="checkbox"]:checked::after { display: block; }
.sc-modal input[type="radio"] { border-radius: 50%; }
.sc-modal input[type="radio"]:checked { box-shadow: inset 0 0 0 4px var(--wms-surface, #111c30); }
/* 该弹窗 Teleport 到 body，不在 .shell 内，悬停反馈单独声明；已选中态保持强调色与对勾/圆环。 */
.sc-modal input[type="checkbox"]:hover:not(:disabled):not(:checked),
.sc-modal input[type="radio"]:hover:not(:disabled):not(:checked) {
  border-color: var(--wms-accent, #7ab8ff);
  background: var(--wms-accent-soft, rgba(122, 184, 255, .14));
}
.sc-modal input[type="checkbox"]:checked:hover:not(:disabled),
.sc-modal input[type="radio"]:checked:hover:not(:disabled) {
  border-color: var(--wms-accent-strong, #a9d4ff);
  background: var(--wms-accent-strong, #a9d4ff);
}
@media (max-width: 640px) {
  .sc-modal { width: calc(100vw - 20px); max-height: 94vh; max-height: 94dvh; }
  .sc-head, .sc-body, .sc-foot { padding-left: 14px; padding-right: 14px; }
  .sc-fmt-row { grid-template-columns: 1fr; }
}
</style>
