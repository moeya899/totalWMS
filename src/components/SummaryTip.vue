<script setup>
// 单据列表「悬停查看」明细气泡：Teleport 到 body + 固定定位，
// 不受 .card / .scroll 的 overflow:hidden 裁剪，按视口空间自动翻转。
import { ref, computed, nextTick, onBeforeUnmount } from 'vue'

defineProps({
  lines: { type: Array, default: () => [] }
})

const trigger = ref(null)
const bubble = ref(null)
const visible = ref(false)
const pos = ref({ left: 0, top: 0 })
// 悬停为主；触屏设备点一下钉住，点空白处关闭。
// 鼠标设备上点击不钉住——否则点一下就锁住，鼠标移开也不消失。
const canHover = window.matchMedia('(hover: hover) and (pointer: fine)').matches
const locked = ref(false)
function toggle () {
  if (canHover) return
  if (locked.value) { locked.value = false; close(true) } else open(true)
}
function onDocDown (e) {
  if (!locked.value) return
  if (trigger.value?.contains(e.target) || bubble.value?.contains(e.target)) return
  locked.value = false
  close(true)
}

const bubbleStyle = computed(() => ({
  left: pos.value.left + 'px',
  top: pos.value.top + 'px'
}))

// 把一行文本按负数切开：-160支 / -16提 / PDD 的「账面 -10」都单独成段标红。
// 关键：**只有前面是空白 / 括号 / 行首的「-数字」才算负数**。
// 商品名里的 250-7陈皮 是「250 杠 7」，不是负数——历史实现用无边界正则匹配，
// 把 "-7陈皮" 整段染成了红色。
const NEG_TOKEN = /(-\d+(?:\.\d+)?[^\s\u3000]*)/g
const NEG_BOUNDARY = /[\s\u3000(（[【:：=,]/

function pieces (line) {
  const s = String(line ?? '')
  const out = []
  NEG_TOKEN.lastIndex = 0
  let last = 0
  let m
  while ((m = NEG_TOKEN.exec(s))) {
    const start = m.index
    const prev = start > 0 ? s[start - 1] : ''
    // 前面紧贴数字或文字 → 这个名字/编码的一部分，不切、不标红
    if (prev && !NEG_BOUNDARY.test(prev)) continue
    if (start > last) out.push(s.slice(last, start))
    out.push(m[1])
    last = start + m[1].length
  }
  if (last < s.length) out.push(s.slice(last))
  return out.filter(x => x !== '')
}
const isNegPart = s => /^-\d/.test(s)

async function updatePos () {
  if (!visible.value || !trigger.value || !bubble.value) return
  const r = trigger.value.getBoundingClientRect()
  const el = bubble.value
  const w = el.offsetWidth
  const h = el.offsetHeight
  const gap = 8
  const edge = 8
  const vw = window.innerWidth
  const vh = window.innerHeight

  // 优先弹在左侧（表格右侧还有操作列），放不下则右侧
  let left = r.left - w - gap
  if (left < edge) left = r.right + gap
  if (left + w > vw - edge) left = r.left - w - gap
  left = Math.max(edge, Math.min(left, vw - w - edge))

  let top = r.top - 8
  if (top + h > vh - edge) top = vh - h - edge
  top = Math.max(edge, Math.min(top, vh - h - edge))

  pos.value = { left: Math.round(left), top: Math.round(top) }
}

async function open (lock = false) {
  if (lock) {
    locked.value = true
    document.addEventListener('pointerdown', onDocDown, true)
  }
  if (visible.value) return
  visible.value = true
  await nextTick()
  await updatePos()
  window.addEventListener('scroll', updatePos, true)
  window.addEventListener('resize', updatePos)
}
function close (force = false) {
  if (locked.value && !force) return
  document.removeEventListener('pointerdown', onDocDown, true)
  if (!visible.value) return
  visible.value = false
  window.removeEventListener('scroll', updatePos, true)
  window.removeEventListener('resize', updatePos)
}
onBeforeUnmount(() => { locked.value = false; document.removeEventListener('pointerdown', onDocDown, true); close(true) })
</script>

<template>
  <span ref="trigger" class="sum-tip" tabindex="0" role="button" @mouseenter="open()" @mouseleave="close()" @focus="open()" @blur="close()" @click.stop="toggle" @keydown.enter.prevent="toggle" @keydown.space.prevent="toggle">查看明细</span>
  <Teleport to="body">
    <span v-if="visible" ref="bubble" class="sum-bubble" :style="bubbleStyle">
      <span v-for="(line, i) in lines" :key="i" class="sum-line"><span v-for="(p, j) in pieces(line)" :key="j" :class="{ neg: isNegPart(p) }">{{ p }}</span></span>
      <span v-if="!lines.length" class="sum-line muted">无明细</span>
    </span>
  </Teleport>
</template>

<style scoped>
.sum-tip { color: var(--gem-link, #0b57d0); cursor: help; white-space: nowrap; outline: none; }
.sum-tip:hover, .sum-tip:focus { text-decoration: underline; }
.sum-bubble {
  position: fixed;
  z-index: calc(var(--z-toast) + 50);
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-width: 420px;
  max-height: 60vh;
  overflow: auto;
  padding: 12px 15px;
  background: var(--gem-surface, #fff);
  color: var(--gem-ink, #1f1f1f);
  border: 1px solid var(--gem-hairline-strong, #3c5d8c);
  border-radius: 8px;
  box-shadow: 0 10px 26px -10px rgba(0, 0, 0, .55), 0 24px 56px -20px rgba(0, 0, 0, .62);
  font-size: 13px;
  line-height: 1.6;
  white-space: nowrap;
  pointer-events: auto;
}
.sum-line { display: block; }
.sum-line .neg { color: var(--gem-red, #b3261e); font-weight: 600; }
</style>
