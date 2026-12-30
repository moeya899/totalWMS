<script setup>
// InfoTip —— 把「规则说明」收进圆圈 i，鼠标悬停（或键盘聚焦）才展开。
// 气泡 Teleport 到 body 并使用固定定位：不受 .card 的 overflow:hidden 裁剪，
// 也不会被后续卡片内容盖住；按视口剩余空间自动选择左右/上下方向。
import { ref, computed, nextTick, onBeforeUnmount, useId } from 'vue'

const props = defineProps({
  // 气泡宽度，默认 300px；长说明可传 380
  width: { type: [Number, String], default: 300 },
  // 优先展开方向：right（默认）/ left / up。空间不足时自动翻转。
  place: { type: String, default: 'right' }
})

const trigger = ref(null)
const bubble = ref(null)
const visible = ref(false)
const bubbleId = `info-tip-${useId()}`
const pos = ref({ left: 0, top: 0 })
// 触屏没有悬停：点击可钉住 / 取消钉住；钉住后点空白处关闭。
// 鼠标设备上点击不钉住——否则点一下就锁住，鼠标移开也不消失。
const canHover = window.matchMedia('(hover: hover) and (pointer: fine)').matches
const pinned = ref(false)
function toggle () { if (canHover) return; pinned.value ? close(true) : open(true) }
function onDocDown (e) {
  if (!pinned.value) return
  if (trigger.value?.contains(e.target) || bubble.value?.contains(e.target)) return
  close(true)
}

const bubbleStyle = computed(() => ({
  width: typeof props.width === 'number' ? props.width + 'px' : String(props.width),
  left: pos.value.left + 'px',
  top: pos.value.top + 'px'
}))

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
  const pref = props.place

  // 水平：优先按 place，放不下就翻到另一侧，再不行就贴边夹住
  let left
  if (pref === 'left') left = r.left - w - gap
  else if (pref === 'right') left = r.right + gap
  else left = r.left + r.width / 2 - w / 2
  if (left < edge) left = r.right + gap
  if (left + w > vw - edge) left = r.left - w - gap
  left = Math.max(edge, Math.min(left, vw - w - edge))

  // 垂直：默认往下；place=up 或下方不够时往上，最后贴边夹住
  let top = pref === 'up' ? r.top - h - gap : r.bottom + gap
  if (top < edge) top = r.bottom + gap
  if (top + h > vh - edge) top = r.top - h - gap
  top = Math.max(edge, Math.min(top, vh - h - edge))

  pos.value = { left: Math.round(left), top: Math.round(top) }
}

async function open (pin = false) {
  if (pin) {
    pinned.value = true
    document.addEventListener('pointerdown', onDocDown, true)
  }
  if (visible.value) return
  visible.value = true
  await nextTick()
  await updatePos()
  window.addEventListener('scroll', updatePos, true)
  window.addEventListener('resize', updatePos)
}

function close (unpin = false) {
  if (unpin) pinned.value = false
  document.removeEventListener('pointerdown', onDocDown, true)
  if (!visible.value) return
  visible.value = false
  window.removeEventListener('scroll', updatePos, true)
  window.removeEventListener('resize', updatePos)
}

onBeforeUnmount(() => close(true))
</script>

<template>
  <span ref="trigger" class="info-tip" :class="{ 'is-pinned': pinned }" tabindex="0" role="button" aria-label="查看说明" :aria-expanded="visible" :aria-describedby="visible ? bubbleId : undefined"
        @mouseenter="open()" @mouseleave="!pinned && close()" @focus="open()" @blur="!pinned && close()" @click.stop="toggle" @keydown.enter.prevent="toggle" @keydown.space.prevent="toggle" @keydown.escape.stop="close(true)">
    <span class="info-i" aria-hidden="true">i</span>
  </span>
  <Teleport to="body">
    <span v-if="visible" :id="bubbleId" ref="bubble" class="info-bubble" role="tooltip" :style="bubbleStyle">
      <slot />
    </span>
  </Teleport>
</template>

<style scoped>
.info-tip {
  display: inline-flex;
  align-items: center;
  vertical-align: middle;
  margin-left: 5px;
  outline: none;
  line-height: 1;
}
.info-i {
  display: inline-flex;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 1px solid var(--gem-hairline-strong, #3c5d8c);
  color: var(--gem-ink-muted, #444746);
  background: var(--gem-surface-chip, #f2f0f0);
  font-size: 11px;
  font-weight: 540;
  font-family: var(--font-sans);
  font-style: normal;
  text-transform: none;
  letter-spacing: 0;
  align-items: center;
  justify-content: center;
  cursor: help;
  flex: 0 0 16px;
  transition: background .15s, color .15s;
}
.info-tip.is-pinned .info-i { background: var(--gem-primary, #9dd2ff); color: var(--gem-on-primary, #000); }
.info-tip.is-pinned { cursor: pointer; }
.info-tip:hover .info-i,
.info-tip:focus .info-i,
.info-tip:focus-within .info-i {
  background: var(--gem-primary, #9dd2ff);
  color: var(--gem-on-primary, #000);
}
/* 触屏没有悬停：保留小圆圈的视觉尺寸，实际可点区域扩大到约 30px。 */
@media (hover: none) and (pointer: coarse) {
  .info-tip { margin-left: 1px; padding: 7px 6px; touch-action: manipulation; }
}
.info-bubble {
  position: fixed;
  z-index: calc(var(--z-toast) + 50);
  display: block;
  padding: 12px 15px;
  background: var(--gem-surface, #14223b);
  color: var(--gem-ink, #f1f6ff);
  border: 1px solid var(--gem-hairline-strong, #3c5d8c);
  border-radius: 8px;
  box-shadow: 0 10px 26px -10px rgba(0, 0, 0, .55), 0 24px 56px -20px rgba(0, 0, 0, .62);
  font-size: 13px;
  font-weight: 400;
  line-height: 1.65;
  white-space: normal;
  text-align: left;
  pointer-events: auto;
  max-width: calc(100vw - 16px);
}
.info-bubble :deep(code) { background: var(--gem-surface-chip, #f2f0f0); color: var(--gem-ink-muted, #444746); padding: 1px 5px; border-radius: 4px; font-size: 11px; }
.info-bubble :deep(b) { color: var(--gem-ink-black, #000); font-weight: 540; }
.info-bubble :deep(p) { margin: 0 0 5px; }
.info-bubble :deep(p:last-child) { margin-bottom: 0; }
.info-bubble :deep(ul) { margin: 4px 0 0; padding-left: 18px; }
</style>
