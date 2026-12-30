<script setup>
// ============================================================
// 手机端拣货模式（全屏页面）
//   · 长按商品 1 秒 → 弹出滑动解锁确认框 → 滑动到右侧后「完成拣货」才可点
//   · 标记完成同步写本机（Android 原子文件 / localStorage），不发任何网络请求
//   · 已拣货商品保留原分组位置，但用蓝色背景标识
// ============================================================
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useMobilePicking } from './useMobilePicking.js'
import { completionPrompt, completionTable } from '../core/mobilePicking.js'

const props = defineProps({
  session: { type: Object, required: true }
})
const emit = defineEmits(['close', 'reset'])

const { itemDone, progressOf, markDone } = useMobilePicking()

const progress = computed(() => progressOf(props.session))

const isDone = item => itemDone(props.session, item)
function sectionDoneCount (section) {
  return (section.items || []).filter(item => isDone(item)).length
}

// ---------- 长按 1 秒 ----------
const pressingKey = ref('')
let pressTimer = null
let pressOrigin = null

function clearPress () {
  if (pressTimer) clearTimeout(pressTimer)
  pressTimer = null
  pressingKey.value = ''
  pressOrigin = null
}
function onPressStart (event, item) {
  if (completeItem.value || isDone(item)) return
  if (event.pointerType === 'mouse' && event.button !== 0) return
  if (event.isPrimary === false) return
  clearPress()
  pressingKey.value = item.key
  pressOrigin = { id: event.pointerId, x: event.clientX, y: event.clientY }
  pressTimer = setTimeout(() => {
    pressTimer = null
    pressingKey.value = ''
    pressOrigin = null
    if (!isDone(item)) openComplete(item)
  }, 1000)
}
function onPressMove (event) {
  if (!pressOrigin || event.pointerId !== pressOrigin.id) return
  if (Math.hypot(event.clientX - pressOrigin.x, event.clientY - pressOrigin.y) > 12) clearPress()
}
function onPressEnd (event) {
  if (pressOrigin && event.pointerId !== pressOrigin.id) return
  clearPress()
}
function onPressLeave (event) {
  if (event.pointerType === 'mouse') clearPress()
}

// ---------- 完成拣货对话框 ----------
const completeItem = ref(null)
const saving = ref(false)
const saveError = ref('')
const completeTitle = completionPrompt()
const completeTableData = computed(() => completionTable(completeItem.value))

function resetSlider () {
  sliderArmed.value = false
  sliderOffset.value = 0
  sliderDrag.value = false
  sliderMax.value = 0
  dragState = null
}
function openComplete (item) {
  clearPress()
  saveError.value = ''
  saving.value = false
  resetSlider()
  completeItem.value = item
  nextTick(() => {
    if (sliderThumb.value) sliderThumb.value.focus({ preventScroll: true })
  })
}
function cancelComplete () {
  if (saving.value) return
  completeItem.value = null
  saveError.value = ''
  resetSlider()
}

// ---------- 滑动解锁 ----------
const sliderTrack = ref(null)
const sliderThumb = ref(null)
const sliderArmed = ref(false)
const sliderOffset = ref(0)
const sliderMax = ref(0)
const sliderDrag = ref(false)
let dragState = null

const sliderPct = computed(() => {
  if (sliderArmed.value) return 100
  if (!sliderMax.value) return 0
  return Math.max(0, Math.min(100, Math.round((sliderOffset.value / sliderMax.value) * 100)))
})
const sliderThumbStyle = computed(() => ({
  transform: `translateX(${sliderArmed.value ? sliderMax.value : sliderOffset.value}px)`,
  transition: sliderDrag.value ? 'none' : 'transform .16s ease'
}))
const sliderFillStyle = computed(() => ({
  width: sliderArmed.value ? '100%' : `${Math.min(100, 24 + sliderPct.value * .76)}%`
}))

function measureSlider () {
  const track = sliderTrack.value
  const thumb = sliderThumb.value
  if (!track || !thumb) return 0
  // 轨道 62px 含 1px 边框，内高 60px；滑块 54px，故内缩 (60-54)/2 = 3px。
  // 横向最大位移 = 轨道内宽 - 滑块宽 - 左右各 3px，保证起点/终点都与轨道圆帽同心。
  sliderMax.value = Math.max(1, track.clientWidth - thumb.offsetWidth - 6)
  return sliderMax.value
}
function armSlider () {
  if (sliderArmed.value) return
  sliderDrag.value = false
  sliderArmed.value = true
  sliderOffset.value = sliderMax.value
  dragState = null
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(12)
  } catch {}
}
function beginSlide (event) {
  if (sliderArmed.value || saving.value) return
  measureSlider()
  dragState = { id: event.pointerId, startX: event.clientX }
  sliderDrag.value = true
  sliderOffset.value = 0
  try { event.currentTarget.setPointerCapture(event.pointerId) } catch {}
  if (event.pointerType === 'mouse') event.preventDefault()
}
function moveSlide (event) {
  if (!dragState || event.pointerId !== dragState.id || sliderArmed.value) return
  const max = sliderMax.value || measureSlider()
  if (!max) return
  const offset = Math.max(0, Math.min(max, event.clientX - dragState.startX))
  sliderOffset.value = offset
  const threshold = max - Math.max(2, Math.min(9, max * 0.04))
  if (offset >= threshold) armSlider()
}
function endSlide (event) {
  if (!dragState || event.pointerId !== dragState.id) return
  if (!sliderArmed.value) sliderOffset.value = 0
  dragState = null
  sliderDrag.value = false
}
function onSliderKey (event) {
  if (sliderArmed.value) return
  if (event.key === 'End' || event.key === 'ArrowRight') {
    event.preventDefault()
    measureSlider()
    armSlider()
  } else if (event.key === 'Home') {
    event.preventDefault()
    sliderOffset.value = 0
  }
}

// ---------- 完成拣货：先同步落盘成功，再更新蓝色状态 ----------
const toast = ref('')
let toastTimer = null
function showToast (text) {
  toast.value = text
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = ''; toastTimer = null }, 2400)
}
function doComplete () {
  if (!sliderArmed.value || saving.value || !completeItem.value) return
  const item = completeItem.value
  saving.value = true
  saveError.value = ''
  const remaining = progress.value.pending.filter(entry => entry.key !== item.key).length
  const result = markDone(props.session, item, remaining === 0)
  saving.value = false
  if (!result.ok) {
    saveError.value = '本机保存失败，未标记完成，请重试'
    return
  }
  completeItem.value = null
  resetSlider()
  showToast(`「${item.name}」已拣货完成，进度已保存到本机`)
}

function onKeydown (event) {
  if (event.key === 'Escape' && completeItem.value) {
    event.preventDefault()
    cancelComplete()
  }
}
watch(() => props.session?.key, () => {
  clearPress()
  cancelComplete()
})
onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => {
  clearPress()
  if (toastTimer) clearTimeout(toastTimer)
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div class="mp-page" role="dialog" aria-modal="true" aria-label="拣货模式">
    <header class="mp-head">
      <button type="button" class="mp-back" aria-label="返回单据列表" @click="emit('close')">‹ 返回</button>
      <h1>拣货模式</h1>
      <span v-if="session.merged" class="mp-merge-chip">合并拣货</span>
    </header>

    <div class="mp-body">
      <section class="mp-hero" aria-label="拣货单据信息">
        <div class="mp-customer-row">
          <div>
            <span class="mp-eyebrow">客户名称</span>
            <h2 class="mp-customer">{{ session.customerName }}<small v-if="session.merged" class="mp-merged-mark">（{{ session.mergedSuffix }}）</small></h2>
          </div>
          <span class="mp-status-pill" :class="{ confirmed: session.statusLabel.replace(/\s/g, '') === '已确认' }">{{ session.statusLabel }}</span>
        </div>
        <div class="mp-doc-chips" aria-label="包含的单据">
          <span v-for="doc in session.docSummaries" :key="doc.id" class="mp-doc-chip">{{ doc.docNo }}</span>
        </div>
        <dl class="mp-meta">
          <div><dt>单据类型</dt><dd>{{ session.typeLabel }}</dd></div>
          <div><dt>开单时间</dt><dd>{{ session.openedAtText }}</dd></div>
          <div><dt>库位</dt><dd>{{ session.locationsText }}</dd></div>
          <div><dt>确认状态</dt><dd>{{ session.statusLabel }}</dd></div>
        </dl>
      </section>

      <div class="mp-progress-row" aria-label="拣货进度">
        <span>已拣货项/待拣货项</span>
        <strong>{{ progress.done.length }}/{{ progress.pending.length }}</strong>
      </div>
      <div class="mp-progress-tools">
        <button type="button" class="mp-btn ghost small mp-reset-btn" :disabled="saving" @click="emit('reset')">重置本轮进度</button>
      </div>

      <div v-if="!session.items.length" class="mp-empty">该单据当前没有可拣货的商品。</div>

      <section v-for="section in session.sections" :key="section.key" class="mp-section" :class="{ ship: section.kind === 'ship' }">
        <div class="mp-sec-head">
          <h3>{{ section.title }}<span v-if="section.kind === 'ship'" class="mp-sec-tag">优先</span></h3>
          <span>{{ sectionDoneCount(section) }}/{{ section.items.length }} 已拣</span>
        </div>
        <div class="mp-items">
          <article
            v-for="item in section.items"
            :key="item.key"
            class="mp-item"
            :class="{ done: isDone(item), pressing: pressingKey === item.key }"
            :data-sku-id="item.skuId"
            role="button"
            tabindex="0"
            :aria-disabled="isDone(item) ? 'true' : 'false'"
            :aria-label="`${item.name}，规格${item.spec || '无规格'}，数量${item.qtyText}，${isDone(item) ? '已拣货' : '待拣货'}`"
            @pointerdown="onPressStart($event, item)"
            @pointermove="onPressMove"
            @pointerup="onPressEnd"
            @pointercancel="onPressEnd"
            @pointerleave="onPressLeave"
            @contextmenu.prevent
            @keydown.enter.prevent="!isDone(item) && openComplete(item)"
            @keydown.space.prevent="!isDone(item) && openComplete(item)"
          >
            <h4 class="mp-item-name">{{ item.name }}</h4>
            <span class="mp-item-state">{{ isDone(item) ? '已拣货' : '待拣货' }}</span>
            <span class="mp-item-spec"><em>规格</em>{{ item.spec || '无规格' }}</span>
            <span class="mp-item-qty"><em>数量</em><strong>{{ item.qtyText }}</strong></span>
            <span v-if="pressingKey === item.key" class="mp-press-bar" aria-hidden="true"></span>
          </article>
        </div>
      </section>

      <div v-if="session.items.length && !progress.pending.length" class="mp-all-done">✓ 全部商品已拣货完成，进度已保存在本机</div>
      <div class="mp-save-note">进度自动保存在本机</div>
    </div>

    <Teleport to="body">
      <div v-if="completeItem" class="mp-complete-layer">
        <div class="mp-complete-mask" @click="cancelComplete"></div>
        <div class="mp-complete" role="dialog" aria-modal="true" aria-labelledby="mp-complete-title" aria-describedby="mp-complete-detail">
          <div class="mp-complete-head">
            <h3 id="mp-complete-title" class="mp-complete-title">{{ completeTitle }}</h3>
            <button type="button" class="mp-complete-x" aria-label="关闭完成拣货对话框" :disabled="saving" @click="cancelComplete">✕</button>
          </div>
          <div id="mp-complete-detail" class="mp-complete-table-wrap">
            <table class="mp-complete-table" :class="{ 'has-work-unit': completeTableData.hasWorkUnit }">
              <thead><tr><th v-for="h in completeTableData.headers" :key="h">{{ h }}</th></tr></thead>
              <tbody><tr><td v-for="(c, i) in completeTableData.cells" :key="i" :class="{ 'mp-complete-name': i === 0 }">{{ c }}</td></tr></tbody>
            </table>
          </div>

          <div ref="sliderTrack" class="mp-slider" :class="{ armed: sliderArmed, dragging: sliderDrag }">
            <div class="mp-slider-fill" :style="sliderFillStyle"></div>
            <span class="mp-slider-text">{{ sliderArmed ? '已滑动到右侧' : '滑动滑块到右侧' }}</span>
            <div
              ref="sliderThumb"
              class="mp-slider-thumb"
              :style="sliderThumbStyle"
              role="slider"
              tabindex="0"
              aria-label="滑动解锁完成拣货"
              :aria-valuemin="0"
              :aria-valuemax="100"
              :aria-valuenow="sliderPct"
              @pointerdown="beginSlide"
              @pointermove="moveSlide"
              @pointerup="endSlide"
              @pointercancel="endSlide"
              @keydown="onSliderKey"
            >
              <span aria-hidden="true">{{ sliderArmed ? '✓' : '❯❯' }}</span>
            </div>
          </div>
          <p v-if="sliderArmed" class="mp-slider-hint">已解锁，请点击「完成拣货」</p>
          <p v-if="saveError" class="mp-save-error" role="alert">{{ saveError }}</p>

          <div class="mp-complete-actions">
            <button type="button" class="mp-btn ghost" :disabled="saving" @click="cancelComplete">取消</button>
            <button type="button" class="mp-btn primary" data-complete-pick :disabled="!sliderArmed || saving" @click="doComplete">完成拣货</button>
          </div>
        </div>
      </div>
    </Teleport>

    <div v-if="toast" class="mp-toast" role="status">{{ toast }}</div>
  </div>
</template>
