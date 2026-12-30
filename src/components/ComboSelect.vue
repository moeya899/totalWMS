<script setup>
// ============================================================
// 应用内自绘下拉框 —— 不使用浏览器原生 <select> 弹窗。
// 原生 select 在预览 iframe / position:fixed 抽屉里会被 Chrome 定位到左上角，
// 且无法做编码联想、分组、标签。这里用 Teleport + fixed 面板，
// 坐标始终由触发框的 getBoundingClientRect() 计算，与页面缩放、抽屉滚动无关。
// 全 DOM 依赖集中在本组件，将来迁 uni-app 时只需替换这一个文件。
// ============================================================
import { ref, reactive, computed, nextTick, onBeforeUnmount } from 'vue'

const props = defineProps({
  modelValue: { default: null },
  // 打开但未输入时的候选项（可实现「先选类别 → 二级菜单只列该类别商品」）
  options: { type: Array, default: () => [] },
  // 输入关键字时的联想范围（默认与 options 相同；传全集即可跨类别联想）
  searchOptions: { type: Array, default: null },
  placeholder: { type: String, default: '请选择' },
  emptyText: { type: String, default: '没有匹配项' },
  disabled: { type: Boolean, default: false },
  searchable: { type: Boolean, default: true },
  maxHeight: { type: Number, default: 300 },
  // 自由文本模式：输入的内容本身作为 v-model 值（用于「自由文本 + 联想」筛选框）。
  // 默认 false —— 普通下拉必须点候选项才写入，避免打字过程中不断改单据字段。
  allowFree: { type: Boolean, default: false }
})
const emit = defineEmits(['update:modelValue', 'change', 'query'])

const wrap = ref(null)
const input = ref(null)
const panel = ref(null)
const open = ref(false)
const query = ref('')
const highlight = ref(0)
const pos = reactive({ left: 0, top: 0, bottom: 0, width: 240, maxHeight: 260, above: false })

const all = computed(() => [...props.options, ...(props.searchOptions || [])])
const selected = computed(() => all.value.find(o => String(o.value) === String(props.modelValue)))
const display = computed(() => selected.value?.label ?? (props.modelValue == null || props.modelValue === '' ? '' : String(props.modelValue)))

function haystack (o) {
  return [o.label, o.sub, o.keywords, o.group, o.code, o.name, o.value]
    .filter(v => v != null && v !== false).join(' ').toLowerCase()
}
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  const base = q ? (props.searchOptions || props.options) : props.options
  if (!q) return base.slice()
  const tokens = q.split(/\s+/).filter(Boolean)
  return base.filter(o => {
    const h = haystack(o)
    return tokens.every(t => h.includes(t))
  })
})
const rows = computed(() => {
  const out = []
  let last = null
  filtered.value.forEach((o, i) => {
    if (o.group && o.group !== last) {
      out.push({ type: 'group', label: o.group, key: `g-${i}-${o.group}` })
      last = o.group
    } else if (!o.group) last = null
    out.push({ type: 'option', option: o, index: i, key: `o-${i}-${o.value}` })
  })
  return out
})
const panelStyle = computed(() => {
  const s = { left: `${pos.left}px`, width: `${pos.width}px` }
  // 向上展开时锚定底边：面板高度随候选数变化，用 top 反推会留出大段空白
  if (pos.above) { s.bottom = `${pos.bottom}px`; s.top = 'auto' } else s.top = `${pos.top}px`
  return s
})

function reposition () {
  const el = wrap.value
  if (!el || !open.value) return
  const r = el.getBoundingClientRect()
  const vw = window.innerWidth, vh = window.innerHeight
  const width = Math.min(Math.max(r.width, 220), Math.max(240, vw - 16))
  const left = Math.max(8, Math.min(r.left, vw - width - 8))
  const want = Math.min(props.maxHeight, 48 + filtered.value.length * 34)
  const below = vh - r.bottom - 8
  const above = r.top - 8
  const flip = below < Math.min(want, 170) && above > below
  const h = Math.max(110, Math.min(props.maxHeight, flip ? above : below))
  pos.left = left
  pos.width = width
  pos.maxHeight = h
  pos.above = flip
  pos.top = flip ? 0 : r.bottom + 4
  pos.bottom = flip ? Math.max(8, vh - r.top + 6) : 0
}

function onDocDown (e) {
  if (wrap.value?.contains(e.target) || panel.value?.contains(e.target)) return
  close()
}
function doOpen () {
  if (props.disabled || open.value) return
  open.value = true
  query.value = props.allowFree && !selected.value ? String(props.modelValue ?? '') : ''
  emit('query', query.value)
  highlight.value = Math.max(0, filtered.value.findIndex(o => String(o.value) === String(props.modelValue)))
  document.addEventListener('pointerdown', onDocDown, true)
  window.addEventListener('scroll', reposition, true)
  window.addEventListener('resize', reposition)
  nextTick(reposition)
}
function close () {
  if (!open.value) return
  open.value = false
  query.value = ''
  emit('query', '')
  document.removeEventListener('pointerdown', onDocDown, true)
  window.removeEventListener('scroll', reposition, true)
  window.removeEventListener('resize', reposition)
}
function pick (o) {
  if (!o || o.disabled) return
  emit('update:modelValue', o.value)
  emit('change', o)
  close()
  input.value?.blur()
}
function onInput (e) {
  if (!props.searchable) return
  query.value = e.target.value
  highlight.value = 0
  emit('query', query.value)
  if (props.allowFree) emit('update:modelValue', query.value)
  nextTick(reposition)
}
function onKey (e) {
  if (props.disabled) return
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    if (!open.value) return doOpen()
    const n = filtered.value.length
    if (n) highlight.value = (highlight.value + (e.key === 'ArrowDown' ? 1 : -1) + n) % n
    return
  }
  if (e.key === 'Enter') {
    if (!open.value) return doOpen()
    e.preventDefault()
    const o = filtered.value[highlight.value]
    if (o && !o.disabled) pick(o)
    return
  }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); input.value?.blur(); return }
  if (e.key === 'Tab') close()
}
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocDown, true)
  window.removeEventListener('scroll', reposition, true)
  window.removeEventListener('resize', reposition)
})
</script>

<template>
  <div ref="wrap" class="combo" :class="{ 'is-open': open, 'is-disabled': disabled }">
    <input
      ref="input" class="combo-input" type="text" autocomplete="off" spellcheck="false"
      :value="open && searchable ? query : display"
      :placeholder="open && searchable ? (display || placeholder) : placeholder"
      :disabled="disabled" :readonly="!searchable"
      @focus="doOpen" @click="doOpen" @input="onInput" @keydown="onKey" />
    <span class="combo-caret" aria-hidden="true">▾</span>

    <Teleport to="body">
      <div v-if="open" ref="panel" class="combo-panel" :class="{ flipped: pos.above }" :style="panelStyle">
        <div class="combo-list" :style="{ maxHeight: pos.maxHeight + 'px' }">
          <template v-for="row in rows" :key="row.key">
            <div v-if="row.type === 'group'" class="combo-group">{{ row.label }}</div>
            <div v-else
              class="combo-option"
              :class="{
                active: highlight === row.index,
                selected: String(row.option.value) === String(modelValue),
                disabled: !!row.option.disabled
              }"
              @mouseenter="highlight = row.index" @mousedown.prevent="pick(row.option)">
              <span class="combo-label">{{ row.option.label }}<small v-if="row.option.sub"> {{ row.option.sub }}</small></span>
              <span v-if="row.option.tag" class="combo-tag">{{ row.option.tag }}</span>
            </div>
          </template>
          <div v-if="!rows.length" class="combo-empty">{{ emptyText }}</div>
        </div>
      </div>
    </Teleport>
  </div>
</template>
