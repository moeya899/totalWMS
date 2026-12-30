// ============================================================
// 可复用的拖拽排序（桌面 + 手机 + Win7 兼容）
//   · 只用 mousedown/mousemove/mouseup 与 touchstart/touchmove/touchend，
//     不依赖 HTML5 Drag and Drop、PointerEvent、ResizeObserver 等新 API；
//     旧版 Chrome / Edge / 国产 Chromium 内核（Win7 常见环境）同样可用。
//   · 防误触：只有按住行首专用手柄才进入拖拽；触屏还必须长按 touchHoldMs（默认 360ms），
//     手指提前滑动会当作页面滚动并取消；鼠标按住手柄拖动即开始（可设 mouseHoldMs 延迟）。
//   · immediate=true：拖过别的行时立即重排（适用于本地内存列表）；
//     immediate=false：拖动时只显示插入位置，松手后回调 onDrop 一次（适用于要调服务端的列表）。
//   · sameGroup=true 时只允许在同一 data-sort-group 的行之间移动（如同司机客户 / 同类别商品）。
// ============================================================
import { reactive, onBeforeUnmount } from 'vue'

let passiveSupport = null
const raf = (fn) => (typeof window !== 'undefined' && window.requestAnimationFrame) ? window.requestAnimationFrame(fn) : setTimeout(fn, 16)
const caf = (id) => (typeof window !== 'undefined' && window.cancelAnimationFrame) ? window.cancelAnimationFrame(id) : clearTimeout(id)
function supportsPassive () {
  if (passiveSupport != null) return passiveSupport
  passiveSupport = false
  try {
    const opts = Object.defineProperty({}, 'passive', { get () { passiveSupport = true; return true } })
    const noop = () => {}
    window.addEventListener('__drag_sort_passive_test__', noop, opts)
    window.removeEventListener('__drag_sort_passive_test__', noop, opts)
  } catch (e) { passiveSupport = false }
  return passiveSupport
}

export function useDragSort (options = {}) {
  const opts = {
    rowSelector: '[data-sort-key]',
    immediate: true,
    sameGroup: false,
    mouseHoldMs: 0,
    touchHoldMs: 360,
    moveThreshold: 8,
    onStart: null,
    onMove: null,
    onDrop: null,
    onEnd: null,
    ...options
  }
  // active=拖拽已激活；arming=触屏已按住、等待长按计时；key=当前拖拽行；
  // overKey/overPos=非即时模式下指针所在目标行及插入位置（before/after）。
  const dragState = reactive({ active: false, arming: false, key: null, overKey: null, overPos: '' })
  let gesture = null
  let suppressMouseUntil = 0
  let bodyLocked = false

  function getContainer () {
    const c = typeof opts.container === 'function' ? opts.container() : opts.container
    const el = c && c.value !== undefined ? c.value : c
    return el && el.$el ? el.$el : el
  }
  function getRows () {
    const c = getContainer()
    if (!c || !c.querySelectorAll) return []
    const list = c.querySelectorAll(opts.rowSelector)
    const out = []
    for (let i = 0; i < list.length; i++) out.push(list[i])
    return out
  }
  function findRow (rows, key) {
    for (let i = 0; i < rows.length; i++) if (rows[i].getAttribute('data-sort-key') === key) return rows[i]
    return null
  }
  function addBodyLock () {
    if (bodyLocked || typeof document === 'undefined') return
    document.body.classList.add('drag-sorting')
    bodyLocked = true
  }
  function removeBodyLock () {
    if (!bodyLocked || typeof document === 'undefined') return
    document.body.classList.remove('drag-sorting')
    bodyLocked = false
  }
  function clearListeners (g) {
    if (!g) return
    if (g.timer) { clearTimeout(g.timer); g.timer = null }
    if (g.raf) { caf(g.raf); g.raf = null }
    if (g.type === 'touch') {
      document.removeEventListener('touchmove', g.onMove, false)
      document.removeEventListener('touchend', g.onEnd, false)
      document.removeEventListener('touchcancel', g.onCancel, false)
    } else {
      document.removeEventListener('mousemove', g.onMove, false)
      document.removeEventListener('mouseup', g.onEnd, false)
    }
    document.removeEventListener('keydown', g.onKey, false)
    window.removeEventListener('blur', g.onBlur, false)
  }

  function activateGesture () {
    if (!gesture) return
    const rows = getRows()
    const src = findRow(rows, gesture.key)
    if (!src) { cancelGesture(); return }
    gesture.active = true
    dragState.active = true
    dragState.arming = false
    dragState.key = gesture.key
    dragState.overKey = gesture.key
    dragState.overPos = ''
    addBodyLock()
    gesture.raf = raf(autoScrollTick)
    if (typeof opts.onStart === 'function') {
      try { opts.onStart(gesture.key) } catch (e) { console.error(e) }
    }
    if (gesture.type === 'touch') {
      try { if (navigator.vibrate) navigator.vibrate(8) } catch (e) {}
    }
  }

  function startGesture (type, key, x, y) {
    if (gesture) finishGesture(true)
    gesture = {
      type, key, startX: x, startY: y, active: false, timer: null,
      lastTargetKey: '', lastPos: '', lastMoveSig: ''
    }
    const g = gesture
    dragState.key = key
    dragState.overKey = null
    dragState.overPos = ''
    const delay = type === 'touch' ? Number(opts.touchHoldMs) || 0 : Number(opts.mouseHoldMs) || 0
    if (delay > 0) {
      dragState.arming = true
      g.timer = setTimeout(() => {
        if (!gesture || gesture !== g) return
        g.timer = null
        dragState.arming = false
        activateGesture()
      }, delay)
    } else {
      activateGesture()
    }
    if (!gesture) return
    g.onMove = type === 'touch' ? onTouchMove : onMouseMove
    g.onEnd = type === 'touch' ? onTouchEnd : onMouseUp
    g.onCancel = onTouchCancel
    g.onKey = onKeyDown
    g.onBlur = onWindowBlur
    if (type === 'touch') {
      const moveOpts = supportsPassive() ? { passive: false } : false
      document.addEventListener('touchmove', g.onMove, moveOpts)
      document.addEventListener('touchend', g.onEnd, false)
      document.addEventListener('touchcancel', g.onCancel, false)
    } else {
      document.addEventListener('mousemove', g.onMove, false)
      document.addEventListener('mouseup', g.onEnd, false)
    }
    document.addEventListener('keydown', g.onKey, false)
    window.addEventListener('blur', g.onBlur, false)
  }

  function pointOf (e) {
    if (e.touches && e.touches.length) return { x: e.touches[0].clientX, y: e.touches[0].clientY }
    if (e.changedTouches && e.changedTouches.length) return { x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY }
    return { x: e.clientX, y: e.clientY }
  }

  function processMove (y) {
    if (!gesture || !gesture.active) return
    gesture.lastY = y
    const rows = getRows()
    if (rows.length < 2) return
    const src = findRow(rows, gesture.key)
    if (!src) return
    const sourceIndex = rows.indexOf(src)
    if (sourceIndex < 0) return
    let targetEl = null
    let targetIndex = -1
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i].getBoundingClientRect()
      if (y >= r.top && y <= r.bottom) { targetEl = rows[i]; targetIndex = i; break }
    }
    if (!targetEl) {
      // 指针落在首行上方 / 末行下方：按中点距离取最近的一行
      let best = Infinity
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i].getBoundingClientRect()
        const mid = (r.top + r.bottom) / 2
        const d = Math.abs(y - mid)
        if (d < best) { best = d; targetEl = rows[i]; targetIndex = i }
      }
    }
    if (!targetEl) return
    const targetKey = targetEl.getAttribute('data-sort-key')
    if (opts.sameGroup) {
      const sg = src.getAttribute('data-sort-group') || ''
      const tg = targetEl.getAttribute('data-sort-group') || ''
      if (sg !== tg) {
        if (dragState.overKey !== null) { dragState.overKey = null; dragState.overPos = '' }
        return
      }
    }
    if (opts.immediate) {
      if (targetIndex === sourceIndex) return
      const sig = gesture.key + '|' + targetKey
      if (gesture.lastMoveSig === sig) return
      gesture.lastMoveSig = sig
      if (typeof opts.onMove === 'function') {
        try { opts.onMove(gesture.key, targetKey) } catch (e) { console.error(e) }
      }
      // 等 Vue 把新顺序刷进 DOM 后再允许下一次移动，避免同一帧重复触发。
      Promise.resolve().then(() => { if (gesture) gesture.lastMoveSig = '' })
    } else {
      if (targetKey === gesture.key) {
        if (dragState.overKey !== null) { dragState.overKey = null; dragState.overPos = '' }
        return
      }
      const r = targetEl.getBoundingClientRect()
      const pos = y < r.top + r.height / 2 ? 'before' : 'after'
      gesture.lastTargetKey = targetKey
      gesture.lastPos = pos
      if (dragState.overKey !== targetKey || dragState.overPos !== pos) {
        dragState.overKey = targetKey
        dragState.overPos = pos
      }
    }
  }

  function onMouseMove (e) {
    if (!gesture || gesture.type !== 'mouse' || !gesture.active) return
    e.preventDefault()
    processMove(e.clientY)
  }
  function onMouseUp (e) {
    if (!gesture || gesture.type !== 'mouse') return
    if (gesture.active) processMove(e.clientY)
    finishGesture(false)
  }
  function onTouchMove (e) {
    if (!gesture || gesture.type !== 'touch') return
    const p = pointOf(e)
    if (!gesture.active) {
      const dx = p.x - gesture.startX
      const dy = p.y - gesture.startY
      if (Math.sqrt(dx * dx + dy * dy) > (Number(opts.moveThreshold) || 8)) cancelGesture()
      return
    }
    if (e.cancelable) e.preventDefault()
    processMove(p.y)
  }
  function onTouchEnd (e) {
    if (!gesture || gesture.type !== 'touch') return
    suppressMouseUntil = Date.now() + 600
    if (!gesture.active) { cancelGesture(); return }
    const p = pointOf(e)
    processMove(p.y)
    finishGesture(false)
  }
  function onTouchCancel () {
    if (!gesture || gesture.type !== 'touch') return
    suppressMouseUntil = Date.now() + 600
    finishGesture(true)
  }
  function onKeyDown (e) {
    if (!gesture) return
    if (e.key === 'Escape' || e.keyCode === 27) {
      e.preventDefault()
      finishGesture(true)
    }
  }
  function onWindowBlur () { finishGesture(true) }

  // 拖到滚动容器（待发货列表 / 长表 / 手机整页）上下边缘时自动滚动，
  // 这样从底部拖到最上面不需要先手动滚到顶；滚动后立即重新计算落点。
  function scrollableAncestor (el) {
    if (!el || !el.parentNode) return null
    let n = el.parentNode
    while (n && n.nodeType === 1) {
      if (n.scrollHeight > n.clientHeight + 1 && n.clientHeight > 0) {
        let ov = ''
        try { ov = window.getComputedStyle(n).overflowY || '' } catch (e) {}
        if (ov === 'auto' || ov === 'scroll' || ov === 'overlay') return n
      }
      if (n === document.body || n === document.documentElement) break
      n = n.parentNode
    }
    return null
  }
  function autoScrollTick () {
    if (!gesture || !gesture.active) return
    gesture.raf = raf(autoScrollTick)
    const rows = getRows()
    const src = findRow(rows, gesture.key)
    if (!src) return
    const y = gesture.lastY
    if (typeof y !== 'number') return
    const scroller = scrollableAncestor(src)
    if (scroller) {
      const r = scroller.getBoundingClientRect()
      const edge = Math.min(64, Math.max(36, r.height * 0.22))
      let dy = 0
      if (y < r.top + edge && scroller.scrollTop > 0) {
        dy = -Math.min(18, 4 + ((r.top + edge - y) / edge) * 14)
      } else if (y > r.bottom - edge && scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1) {
        dy = Math.min(18, 4 + ((y - (r.bottom - edge)) / edge) * 14)
      }
      if (dy) {
        const before = scroller.scrollTop
        scroller.scrollTop = before + dy
        if (scroller.scrollTop !== before) processMove(y)
      }
      return
    }
    // 没有局部滚动容器时，按整页滚动处理（手机报告全屏页常见）
    const doc = document.scrollingElement || document.documentElement
    const vh = window.innerHeight || document.documentElement.clientHeight || 0
    if (!doc || !vh) return
    const edge = Math.min(72, vh * 0.16)
    let dy = 0
    const top = window.pageYOffset || doc.scrollTop || 0
    if (y < edge && top > 0) dy = -Math.min(16, 4 + ((edge - y) / edge) * 12)
    else if (y > vh - edge && top + vh < doc.scrollHeight - 1) dy = Math.min(16, 4 + ((y - (vh - edge)) / edge) * 12)
    if (dy) {
      window.scrollBy(0, dy)
      processMove(y)
    }
  }

  function finishGesture (cancelled) {
    if (!gesture) return
    const g = gesture
    gesture = null
    clearListeners(g)
    const wasActive = g.active
    dragState.active = false
    dragState.arming = false
    dragState.key = null
    dragState.overKey = null
    dragState.overPos = ''
    removeBodyLock()
    if (wasActive) {
      if (!cancelled && !opts.immediate && g.lastTargetKey && g.lastTargetKey !== g.key && typeof opts.onDrop === 'function') {
        try {
          const ret = opts.onDrop(g.key, g.lastTargetKey, g.lastPos || 'before')
          if (ret && typeof ret.catch === 'function') ret.catch(e => console.error(e))
        } catch (e) { console.error(e) }
      }
      if (typeof opts.onEnd === 'function') {
        try { opts.onEnd(g.key, { cancelled: !!cancelled }) } catch (e) { console.error(e) }
      }
    }
  }
  function cancelGesture () { finishGesture(true) }

  function onHandleDown (event, key) {
    if (!event) return
    const isTouch = event.type === 'touchstart'
    if (!isTouch) {
      if (event.button !== 0 && event.button !== undefined) return
      if (Date.now() < suppressMouseUntil) return
    } else if (event.touches && event.touches.length !== 1) return
    const target = event.currentTarget || event.target
    if (target && target.disabled) return
    if (gesture) return
    const p = pointOf(event)
    if (!isTouch) {
      event.preventDefault()
      startGesture('mouse', String(key), p.x, p.y)
    } else {
      startGesture('touch', String(key), p.x, p.y)
    }
  }

  onBeforeUnmount(() => finishGesture(true))

  return { dragState, onHandleDown }
}
