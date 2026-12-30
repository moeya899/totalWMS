<script setup>
// ============================================================
// 手机端每日报告（全屏页面，不是弹窗）。口径与分组规则和电脑端共用同一份
//（composables/useDailyReport.js），交互按触屏重做，不从电脑版照搬：
//   · 客户（v1.0.30 起没有「先选司机」这一步）：一个输入框，边输边联想客户资料里的
//     在用客户，点一条即加入；不点就直接按输入的名称添加（手工客户），
//     ⋯ 呼出底部动作单改派 / 移除；名单默认已按同客户合并；
//   · 分组列表：每个司机一张卡，卡头写姓名 · 车牌 · 电话，编号每组从 1 开始；
//   · 待发货（2026-12-08）：一排高 48px 的行，右侧 ↑↓ 直接点，合并开关是一条胶囊；
//   · 图片：全屏查看器里长按保存或发给微信好友；导出前先选「整份 / 仅今日出货详情」；
//   · 画布限值按手机浏览器收紧（MOBILE_CANVAS_LIMITS），超高的报告降倍率也只出一张。
// 全程只读：不写库、不产生流水，观察者也能用。
// ============================================================
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { state, actions } from '../stores/useApp'
import { useDailyReport } from '../composables/useDailyReport.js'
import { MOBILE_CANVAS_LIMITS } from '../core/dailyReportImage.js'
import { addBusinessDays, currentBusinessDateKey } from '../core/time.js'
import { downloadBlob } from '../api/index.js'
import InfoTip from '../components/InfoTip.vue'
import { useDragSort } from '../composables/useDragSort.js'

const emit = defineEmits(['close'])

const {
  date, phase,
  customers, groups, unassignedCount,
  comboId, locId, hideZero,
  previewUrl, previewError, downloading,
  isDirty, driverOptions, comboOptions, locOptions, report,
  pickText, pickFocus, customerMatches, commitPick,
  rerecognizeCustomers, removeCustomer, moveCustomer, reorderCustomerByKey, setCustomerDriver,
  pendingRows, pendingMerge, pendingDirty, movePending, reorderPendingByKey, resetPendingOrder, togglePendingMerge,
  pendingHidden, hidePending, resetPendingAuto,
  load, exportPng
} = useDailyReport({
  preview: { scale: 1, limits: MOBILE_CANVAS_LIMITS },
  onDateChange: ({ hadManual }) => {
    if (hadManual) actions.notify('ok', `已按 ${dateText(date.value)} 重新识别出货名单，原手工调整与司机分配已重置`)
  },
  onRerecognize: ({ added, total, date }) => {
    actions.notify('ok', added > 0
      ? `已按 ${date} 重新识别：新增 ${added} 家，名单共 ${total} 家`
      : `已按 ${date} 重新识别：没有新的出货单，名单共 ${total} 家`)
  }
})

// 触屏长按行首手柄约 0.36 秒后才进入拖拽；提前滑动按页面滚动处理，避免误触。
// 同一套 useDragSort 也用于桌面端；这里仅多传了触屏长按时长。
const custDragBox = ref(null)
const pendDragBox = ref(null)
const { dragState: custDrag, onHandleDown: onCustHandleDown } = useDragSort({
  container: custDragBox, immediate: true, sameGroup: true, touchHoldMs: 360, onMove: reorderCustomerByKey
})
const { dragState: pendDrag, onHandleDown: onPendHandleDown } = useDragSort({
  container: pendDragBox, immediate: true, touchHoldMs: 360, onMove: reorderPendingByKey
})

// 「重新识别客户」：任何时候都能点（名单空了也要能拉回来）
async function onRerecognize () {
  await rerecognizeCustomers()
}

// ---- 日期：前一天 / 后一天步进 + 原生日期选择器（手机上弹系统日历） ----
// 「今天」取共享 ServerClock；读取 server_time 让 store 每次同步时钟后立即重算。
// ServerClock 本身随真实时间推进，再用低频 tick 让长驻的报告页跨上海零点后自动更新上限按钮。
const clockTick = ref(0)
let clockTimer = null
const today = computed(() => {
  void state.server_time
  void clockTick.value
  return currentBusinessDateKey(state.server_time || undefined)
})
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const dateText = d => String(d || '').slice(5).replace('-', '/') // '2026-12-04' → '12/04'
const canPrev = computed(() => ISO_DAY.test(date.value))
const canNext = computed(() => ISO_DAY.test(date.value) && date.value < today.value)
function shiftDate (delta) {
  const todayKey = today.value
  if (!ISO_DAY.test(date.value)) { date.value = todayKey; return }
  const next = addBusinessDays(date.value, delta)
  if (!next || next > todayKey || next === date.value) return
  date.value = next
}
// 原生日期控件被清空时回到今天，不让报告带着一个空日期
watch(date, v => { if (!ISO_DAY.test(v)) date.value = today.value })

// ---- ① 今日出货详情：输入联想直接加客户（v1.0.30 去掉「先选司机」这一步）----
// 需求方 2026-12-05：手机端不要「点开一个个选」的原生下拉，要输入联想。
// 联想列表直接排在输入框下面（跟着文档流走），不浮层：手机上浮层会被软键盘顶跑，也不用操心层级。
let blurTimer = null
function onFocusPick () {
  // 刚失焦又立刻点回来（比如点完「添加」接着输下一家）：上一次的延时收起必须作废，
  // 否则会在重新聚焦后把联想列表关掉（端到端测试抓到过）。
  clearTimeout(blurTimer)
  pickFocus.value = true
}
function onBlurPick () {
  clearTimeout(blurTimer)
  blurTimer = setTimeout(() => { blurTimer = null; pickFocus.value = false }, 120)
}

// ---- ⋯ 底部动作单：改派 / 移出名单（改名已取消：用户可直接手输名称添加）----
const sheetIndex = ref(-1)
const sheetTarget = computed(() => customers.value[sheetIndex.value] || null)
function openSheet (i) { sheetIndex.value = i }
function closeSheet () { sheetIndex.value = -1 }
function sheetAssign (driverId) {
  const i = sheetIndex.value
  sheetIndex.value = -1
  if (i >= 0) setCustomerDriver(i, driverId)
}
async function removeAt (i) {
  sheetIndex.value = -1
  const c = customers.value[i]
  if (!c) return
  // 自动识别的行随时能「恢复自动识别」找回来，直接移除；手工添加的行删了就要重打，先确认
  if (!c.auto) {
    const yes = await actions.confirmDialog({
      title: '移出今日出货详情名单',
      message: `把「${c.name}」移出名单？`,
      detail: ['只是不出现在这张报告里，不影响任何单据。', '手工添加的客户移除后无法自动找回。'],
      confirmText: '移除', cancelText: '保留', danger: true
    })
    if (!yes) return
    const at = customers.value.indexOf(c)
    if (at < 0) return
    removeCustomer(at)
    return
  }
  const at = customers.value.indexOf(c)
  if (at >= 0) removeCustomer(at)
}

// ---- ② 待发货：手机上不摆两排小按钮，用「点行选中 → 底部 ↑↓」会多一步，
      // 直接在行右侧给一对 44px 触控区（需求方要求手机端按手机布局重做，不照搬电脑的中键小箭头）----
// ---- ③ 库存不足：默认只露前几项，免得把后面的段挤到很下面 ----
const SHORTAGE_PREVIEW = 6
const shortageOpen = ref(false)
const shownShortages = computed(() => (shortageOpen.value ? report.value.shortages : report.value.shortages.slice(0, SHORTAGE_PREVIEW)))

// ---- 图片查看器：整图 / 放大 / 更大三档，长按保存；系统分享可用时多给一个分享按钮 ----
const ZOOMS = [
  { label: '整图', width: '100%' },
  { label: '放大', width: '300%' },
  { label: '更大', width: '460%' }
]
// 查看器可能装多张图（「两份一起」时 = 2 张），用 viewerIndex 切换；
// 单张时 viewerList 长度 1，切换条不出现。
const viewerList = ref([])
const viewerIndex = ref(0)
let viewerEpoch = 0
const viewer = computed(() => viewerList.value[viewerIndex.value] || null)
const viewerZoom = ref(0)
const viewerText = ref('')
const generating = ref(false)
const savingImage = ref(false)
const vscroll = ref(null)
let disposed = false
// 导出范围：手机上点底部的「生成图片」先弹一个极简选择条
const exportOpen = ref(false)
const exportChoice = ref('all')

// 打开查看器：list 为若干张图，idx 为起始张
async function openViewerWith (list, idx = 0) {
  viewerEpoch++
  viewerList.value = list
  viewerIndex.value = idx
  viewerZoom.value = 0
  await nextTick()
  if (vscroll.value) vscroll.value.scrollTo(0, 0)
}
function showViewer (i) {
  if (i === viewerIndex.value || !viewerList.value[i]) return
  viewerIndex.value = i
  viewerZoom.value = 0
  viewerText.value = ''
  nextTick(() => { if (vscroll.value) vscroll.value.scrollTo(0, 0) })
}

function fileOf (v) {
  if (!v.file) v.file = new File([v.blob], v.name, { type: 'image/png' })
  return v.file
}
const canShare = computed(() => {
  const v = viewer.value
  if (!v || typeof navigator.canShare !== 'function') return false
  try { return !!navigator.canShare({ files: [fileOf(v)] }) } catch { return false }
})
function blobToDataUrl (blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result)
    r.onerror = () => reject(new Error('读取图片失败'))
    r.readAsDataURL(blob)
  })
}
// 点「生成图片」→ 先问导哪一份，再生成
function askExport () {
  if (generating.value || downloading.value || phase.value !== 'ready') return
  exportChoice.value = 'all'
  exportOpen.value = true
}
// 生成一张图并塞进查看器。section='all' 或 'ship'。
async function buildOne (section) {
  const out = await exportPng({ scale: 2, limits: MOBILE_CANVAS_LIMITS, section })
  if (disposed || !out.ok) return out
  const url = await blobToDataUrl(out.blob)
  if (disposed) return { ok: false, error: 'disposed' }
  return {
    ok: true,
    one: {
      blob: out.blob, url, width: out.width, height: out.height, scale: out.scale,
      name: section === 'ship' ? `今日出货详情-${report.value.dateKey}.png` : `每日报告-${report.value.dateKey}.png`,
      isShip: section === 'ship'
    }
  }
}
// 需求方 2026-12-06：与电脑端一致，手机端也有「两份一起」
// 手机端查看器一次看一张，所以「两份」存成数组，用顶部的 1/2 切换，而不是一次弹两层。
async function openViewer (section) {
  exportOpen.value = false
  if (generating.value || downloading.value || phase.value !== 'ready') return
  generating.value = true
  viewerText.value = ''
  // 查看器自带内联提示；把还挂着的提示条清掉，免得压在操作栏上
  state.toast = null
  try {
    // 先让「正在生成…」画出来再干重活：画布回放 + PNG 编码会占住主线程一小会儿
    await new Promise(r => setTimeout(r, 30))
    const first = await buildOne(section === 'both' ? 'all' : section)
    if (!first.ok) {
      if (first.error !== 'not-ready' && first.error !== 'disposed') actions.notify('error', '图片生成失败：' + first.error)
      return
    }
    await openViewerWith([first.one], 0)
    if (section === 'both') {
      const epoch = viewerEpoch
      // 第二张在查看器已经打开后再补进去：先让人看到第一张，不必等两张都编码完
      const second = await buildOne('ship')
      if (disposed) return
      if (!second.ok) {
        if (second.error !== 'not-ready' && second.error !== 'disposed') actions.notify('error', '第二张图片生成失败：' + second.error)
        return
      }
      // 用户中途关掉了查看器：不再自动弹出，只提示第二张已生成
      if (epoch !== viewerEpoch || !viewerList.value.length) {
        actions.notify('ok', '第二张「今日出货详情」已生成，需要时请重新点「生成图片」')
        return
      }
      viewerList.value = [first.one, second.one]
    }
  } catch (e) {
    if (!disposed) actions.notify('error', '图片生成失败：' + (e?.message || '未知错误'))
  } finally {
    generating.value = false
  }
}
function closeViewer () { viewerEpoch++; viewerList.value = []; viewerIndex.value = 0; viewerText.value = '' }
function setZoom (i) {
  viewerZoom.value = i
  if (vscroll.value) vscroll.value.scrollTo(0, 0)
}
async function shareImage () {
  const v = viewer.value
  if (!v) return
  viewerText.value = ''
  try {
    await navigator.share({ files: [fileOf(v)], title: v.isShip ? '今日出货详情' : '每日报告' })
  } catch (e) {
    if (e?.name === 'AbortError') return // 用户自己取消的，不算错
    viewerText.value = '分享没成功，请长按图片保存，或点「下载图片」。'
  }
}
async function downloadImage () {
  const v = viewer.value
  if (!v || savingImage.value) return
  viewerText.value = ''
  const epoch = viewerEpoch
  const native = typeof window !== 'undefined' ? window.WmsAndroid : null
  const stillViewing = () => !disposed && epoch === viewerEpoch && viewer.value === v
  try {
    // 新版 Android 壳：下载辅助直接使用有回执的 saveBase64Async，等原生在专用线程真正落盘后才算成功。
    // 旧版 void saveBase64 无法回传结果，新页面只按最终落盘回执判定成功。
    if (native && typeof native.saveBase64Async === 'function') {
      savingImage.value = true
      viewerText.value = '正在保存到手机，请稍候…'
      try {
        const receipt = await downloadBlob(v.blob, v.name)
        const msg = receipt?.message || `已保存：${receipt?.name || v.name}`
        if (stillViewing()) viewerText.value = msg
        else if (!disposed) actions.notify('ok', msg)
        return
      } finally {
        savingImage.value = false
      }
    }
    // 普通手机浏览器能用系统分享就优先走分享——分享面板里可以直接「存储图像」到相册。
    if (canShare.value) {
      await navigator.share({ files: [fileOf(v)], title: v.isShip ? '今日出货详情' : '每日报告' })
      return
    }
    // 旧版 App / 普通浏览器没有可等待的落盘回执：只触发一次下载，不显示“已保存/导出成功”。
    const a = document.createElement('a')
    a.href = v.url
    a.download = v.name
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
    viewerText.value = '已交给浏览器下载。如果没有反应，请长按图片选择「保存图片」。'
  } catch (e) {
    if (e?.name === 'AbortError') return // 用户自己取消分享，不算错
    const msg = '保存失败：' + (e?.message || '未知错误') + '。请长按图片保存，或重试。'
    if (stillViewing()) viewerText.value = msg
    else actions.notify('error', msg)
  }
}

// ---- 返回：先收查看器 / 选择条，再收动作单，最后才离开页面 ----
function back () {
  if (viewer.value) { closeViewer(); return }
  if (exportOpen.value) { exportOpen.value = false; return }
  if (sheetIndex.value >= 0) { closeSheet(); return }
  emit('close')
}
function onKey (e) { if (e.key === 'Escape') back() }

// 安卓返回键 / 浏览器手势返回：不处理会直接退出整个网站，刚排好的名单就没了。
// 进入时压一条历史记录，返回键先弹这条；离开页面时再把这条记录弹掉，历史保持干净。
let pushed = false
function onPop () {
  if (viewer.value) {
    closeViewer()
    history.pushState({ mDailyReport: 1 }, '') // 查看器收了，页面还在：补一条，下一次返回才离开页面
    return
  }
  if (exportOpen.value) {
    exportOpen.value = false
    history.pushState({ mDailyReport: 1 }, '')
    return
  }
  if (sheetIndex.value >= 0) {
    closeSheet()
    history.pushState({ mDailyReport: 1 }, '')
    return
  }
  emit('close')
}
onMounted(() => {
  window.addEventListener('keydown', onKey)
  window.addEventListener('popstate', onPop)
  history.pushState({ mDailyReport: 1 }, '')
  pushed = true
  clockTimer = setInterval(() => { clockTick.value++ }, 30000)
})
onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('popstate', onPop)
  if (clockTimer) { clearInterval(clockTimer); clockTimer = null }
  clearTimeout(blurTimer)
  if (pushed && history.state && history.state.mDailyReport) history.back()
})
</script>

<template>
  <section class="m-dr-page" role="dialog" aria-modal="true" aria-label="每日报告">
    <header class="m-dr-head">
      <button class="m-dr-back" aria-label="返回" @click="back">‹ 返回</button>
      <h2>每日报告</h2>
    </header>

    <div class="m-dr-body">
      <!-- 报告日期 -->
      <div class="m-dr-date">
        <button class="m-btn small" :disabled="!canPrev" @click="shiftDate(-1)">‹ 前一天</button>
        <input type="date" v-model="date" :max="today" aria-label="报告日期" />
        <button class="m-btn small" :disabled="!canNext" @click="shiftDate(1)">后一天 ›</button>
      </div>

      <div v-if="phase === 'loading'" class="m-card m-dr-loading">
        <div class="spinner"></div>
        <p>正在读取最新库存…</p>
      </div>
      <div v-else-if="phase === 'error'" class="m-card">
        <div class="m-dr-empty" style="padding-bottom:12px">库存余额读取失败，无法生成报告。</div>
        <button class="m-btn wide" @click="load">重试</button>
      </div>

      <template v-else>
        <!-- ① 今日出货详情（按司机分组） -->
        <div class="m-card">
          <div class="m-dr-title">
            <span class="m-dr-no">一</span>今日出货详情
            <InfoTip :width="300" style="margin-left:0">默认同客户合并：同一家当天有多张出库单只列一次。</InfoTip>
            <span class="m-tag gray">{{ customers.length }} 家</span>
            <span v-if="unassignedCount" class="m-tag amber">{{ unassignedCount }} 未排车</span>
            <span v-if="isDirty" class="m-tag amber">已调整</span>
          </div>

          <!-- 加客户：输入框直接联想客户资料，或按输入的名称添加（v1.0.30 去掉「先选司机」） -->
          <div class="m-dr-pick">
            <div class="m-dr-addrow">
              <input v-model="pickText" type="text" placeholder="输入客户名称，或编码联想" enterkeyhint="done" autocomplete="off" aria-label="添加客户"
                @focus="onFocusPick" @blur="onBlurPick" @keyup.enter="commitPick()" />
              <button class="m-btn" @click="commitPick()">添加</button>
            </div>
            <!-- 联想列表：只列客户资料里在用的客户；已在名单里的灰掉并标明分给了谁 -->
            <div v-if="pickFocus && pickText.trim()" class="m-dr-suggest">
              <button v-for="o in customerMatches" :key="o.value" class="m-dr-sug" :class="{ off: o.disabled }" :disabled="o.disabled" @pointerdown.prevent @click="commitPick(o)">
                <span class="nm">{{ o.label }}</span>
                <small v-if="o.sub">{{ o.sub }}</small>
                <span v-if="o.tag" class="m-tag gray">{{ o.tag }}</span>
              </button>
              <div v-if="!customerMatches.length" class="m-dr-sug-empty">没有匹配的在用客户，点「添加」按输入的名称加入</div>
            </div>
          </div>
          <!-- 分组列表 -->
          <div v-if="groups.length" ref="custDragBox" class="m-dr-groups">
            <div v-for="g in groups" :key="g.key" class="m-dr-group">
              <div class="m-dr-ghead" :class="{ unassigned: !g.driver }">
                <b>{{ g.driver ? g.driver.name : '未指定司机' }}</b>
                <span v-if="g.driver && g.driver.plate_no" class="plate">{{ g.driver.plate_no }}</span>
                <span v-if="g.driver && g.driver.phone" class="phone">{{ g.driver.phone }}</span>
                <span class="cnt">{{ g.customers.length }} 家</span>
              </div>
              <div v-for="(c, gi) in g.customers" :key="c.key" class="m-dr-row"
                :data-sort-key="c.key" :data-sort-group="String(g.key)"
                :class="{ 'drag-row-active': custDrag.active && custDrag.key === c.key }">
                <button type="button" class="m-dr-handle" :disabled="g.customers.length < 2"
                  :class="{ arming: custDrag.arming && custDrag.key === c.key }"
                  title="长按拖动，可在同一司机组内调整顺序" aria-label="长按拖动排序"
                  @mousedown="onCustHandleDown($event, c.key)" @touchstart="onCustHandleDown($event, c.key)" @contextmenu.prevent>
                  <svg viewBox="0 0 12 16" width="11" height="15" aria-hidden="true" focusable="false"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/><circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/></svg>
                </button>
                <span class="m-dr-idx">{{ gi + 1 }}</span>
                <div class="m-dr-name">
                  <span class="nm">{{ c.name }}</span>
                  <span class="src" :class="{ auto: c.auto }">{{ c.auto ? `自动 · ${c.doc_count} 单` : '手工' }}</span>
                </div>
                <button class="m-dr-act more" aria-label="更多操作" @click="openSheet(c.flatIndex)">⋯</button>
              </div>
            </div>
          </div>
          <div v-else class="m-dr-empty">{{ date === today ? '今天' : '当天' }}没有已确认的出库单，可在上方手工添加。</div>

          <div class="m-dr-rowbtns">
            <button class="m-btn ghost small" @click="onRerecognize">重新识别客户</button>
          </div>
        </div>

        <!-- ② 待发货（2026-12-08）：未确认出库单，可调序 / 可同客户合并 -->
        <div class="m-card">
          <div class="m-dr-title">
            <span class="m-dr-no">二</span>待发货
            <InfoTip :width="380" style="margin-left:0">待发货自动取已录入未确认的出库单，跨天未确认的也会列出。默认按开单时间从早到晚；顺序、合并与 ✕ 隐藏只影响本报告，不改任何单据。合并后日期取该客户最早的那张单。</InfoTip>
            <span class="m-tag purple">{{ report.pendingMerged ? report.pendingCount + ' 家' : report.pendingDocCount + ' 单' }}</span>
            <span v-if="report.pendingHiddenCount" class="m-tag gray">隐藏 {{ report.pendingHiddenCount }}</span>
            <span v-if="pendingDirty" class="m-tag gray">已调整</span>
          </div>
          <!-- 合并开关 + 恢复默认顺序 + 恢复自动识别：三个胶囊，按得着、不占地方 -->
          <div class="m-dr-pending-tools">
            <button class="m-pill" :class="{ active: pendingMerge }" :aria-pressed="pendingMerge ? 'true' : 'false'"
              :disabled="!report.pendingDocCount" @click="togglePendingMerge">
              {{ pendingMerge ? '已按同客户合并' : '同客户合并' }}
            </button>
            <button class="m-pill" :disabled="!pendingDirty" @click="resetPendingOrder">恢复默认顺序</button>
            <button class="m-pill" :disabled="!pendingDirty" @click="resetPendingAuto">恢复自动识别</button>
          </div>

          <div v-if="pendingRows.length" ref="pendDragBox" class="m-dr-pending">
            <div v-for="(r, i) in pendingRows" :key="r.key" class="m-dr-pendrow"
              :data-sort-key="String(r.key)"
              :class="{ 'drag-row-active': pendDrag.active && pendDrag.key === String(r.key) }">
              <button type="button" class="m-dr-handle" :disabled="pendingRows.length < 2"
                :class="{ arming: pendDrag.arming && pendDrag.key === String(r.key) }"
                title="长按拖动排序" aria-label="长按拖动排序"
                @mousedown="onPendHandleDown($event, String(r.key))" @touchstart="onPendHandleDown($event, String(r.key))" @contextmenu.prevent>
                <svg viewBox="0 0 12 16" width="11" height="15" aria-hidden="true" focusable="false"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/><circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/></svg>
              </button>
              <span class="m-dr-idx">{{ i + 1 }}</span>
              <div class="nm-line">
                <span class="nm">{{ r.name }}</span>
                <span v-if="r.count > 1" class="more">+{{ r.count - 1 }} 单</span>
              </div>
              <div class="dt-line">
                <span class="dt">{{ r.dateLabel }}</span>
                <span class="chip" :class="r.tone">{{ r.daysLabel }}</span>
              </div>
              <div class="mv">
                <button class="m-dr-act m-dr-hide" aria-label="不在日报中显示该单" @click="hidePending(i)">✕</button>
              </div>
            </div>
          </div>
          <div v-else class="m-dr-empty">
            {{ report.pendingHiddenCount ? '已全部剔出本报告，可点「恢复自动识别」找回。' : '没有已录入未确认的出库单。' }}
          </div>
        </div>

        <!-- ③ 库存不足 -->
        <div class="m-card">
          <div class="m-dr-title">
            <span class="m-dr-no">三</span>库存不足
            <InfoTip :width="340" style="margin-left:0">同库存监控口径：可支配量（可用库存＋待入库数量）≤ 最低库存量；此处只读，仅列名称与数量。</InfoTip>
            <span class="m-tag amber">{{ report.shortages.length }} 项</span>
          </div>
          <div v-if="report.shortages.length" class="m-dr-list">
            <div v-for="s in shownShortages" :key="s.key" class="m-dr-srow">
              <span class="nm">{{ s.name }}</span>
              <span class="qty">{{ s.avail.base }}<small v-if="s.avail.sub">{{ s.avail.sub }}</small></span>
            </div>
          </div>
          <div v-else class="m-dr-empty">没有库存不足的商品。</div>
          <button v-if="report.shortages.length > SHORTAGE_PREVIEW" class="m-dr-more" @click="shortageOpen = !shortageOpen">
            {{ shortageOpen ? '收起 ▴' : `展开全部 ${report.shortages.length} 项 ▾` }}
          </button>
        </div>

        <!-- ④ 成品仓库存 -->
        <div class="m-card">
          <div class="m-dr-title">
            <span class="m-dr-no">四</span><span class="ell">{{ report.scope.locName }}库存 · {{ report.scope.comboName }}</span>
            <InfoTip :width="340" style="flex:0 0 auto;margin-left:0">与库存查询同口径：列出可用库存 / 已分配数量 / 总库存。库存为 0 的商品默认列出，便于日常点数。</InfoTip>
            <span class="m-tag gray">{{ report.stock.length }} 项</span>
          </div>
          <div v-if="!report.scope.comboFound || !report.scope.locFound" class="m-dr-notice">
            没有自动找到{{ report.scope.comboFound ? '' : `商品模式「${report.scope.comboName}」` }}{{ !report.scope.comboFound && !report.scope.locFound ? '与' : '' }}{{ report.scope.locFound ? '' : `库位「${report.scope.locName}」` }}，请在下方选择。
          </div>
          <div class="m-field">
            <label>商品模式</label>
            <select v-model="comboId" class="m-select" aria-label="商品模式">
              <option value="" disabled>请选择商品模式</option>
              <option v-for="o in comboOptions" :key="o.value" :value="o.value">{{ o.label }}（{{ o.sub }}）</option>
            </select>
          </div>
          <div class="m-field">
            <label>库位</label>
            <select v-model="locId" class="m-select" aria-label="库位">
              <option value="" disabled>请选择库位</option>
              <option v-for="o in locOptions" :key="o.value" :value="o.value">{{ o.label }}{{ o.sub ? `（${o.sub}）` : '' }}</option>
            </select>
          </div>
          <button class="m-pill m-dr-zero" :class="{ active: hideZero }" :aria-pressed="hideZero ? 'true' : 'false'" @click="hideZero = !hideZero">隐藏库存为 0 的商品</button>
          <p v-if="report.zeroCount" class="m-hint">
            共 {{ report.stock.length + report.hiddenCount }} 项，其中 {{ report.zeroCount }} 项库存为 0{{ hideZero ? '（已隐藏）' : '' }}。
          </p>
        </div>

        <!-- 预览 -->
        <div class="m-card">
          <div class="m-dr-title">报告预览</div>
          <p v-if="previewError" class="m-dr-notice bad">{{ previewError }}</p>
          <img v-if="previewUrl" class="m-dr-thumb" :src="previewUrl" alt="每日报告预览" @click="askExport" />
        </div>
      </template>
    </div>

    <footer class="m-dr-foot">
      <button class="m-btn primary wide" :disabled="phase !== 'ready' || generating || downloading" @click="askExport">
        {{ generating ? '正在生成图片…' : '生成图片' }}
      </button>
    </footer>
  </section>

  <!-- 动作单与查看器传送到 body：整页 .m-dr-page 自身是一个层叠上下文（z 40），
       写在它里面的话 z 写多大都压不过外面的提示条（z 60），错误提示会把底部按钮挡住 9 秒 -->
  <Teleport to="body">
  <!-- 导出范围选择（底部小条） -->
  <template v-if="exportOpen">
    <div class="m-dr-sheet-mask" @click="exportOpen = false"></div>
    <div class="m-dr-sheet" role="dialog" aria-modal="true" aria-label="选择导出范围">
      <div class="m-dr-sheet-title">导出哪一份？</div>
      <button class="m-dr-sheet-btn" @click="openViewer('all')">整份每日报告<small>今日出货详情 + 待发货 + 库存不足 + 成品仓库存</small></button>
      <button class="m-dr-sheet-btn" @click="openViewer('ship')">仅今日出货详情<small>只含按司机分组的送货名单</small></button>
      <button class="m-dr-sheet-btn" @click="openViewer('both')">整份 + 今日出货详情<small>生成两张图，在查看器里左右切换</small></button>
      <button class="m-dr-sheet-cancel" @click="exportOpen = false">取消</button>
    </div>
  </template>

  <!-- ⋯ 动作单：改派司机 / 移出名单（改名已取消） -->
  <template v-if="sheetTarget">
    <div class="m-dr-sheet-mask" @click="closeSheet"></div>
    <div class="m-dr-sheet" role="dialog" aria-modal="true" :aria-label="`操作：${sheetTarget.name}`">
      <div class="m-dr-sheet-title">{{ sheetTarget.name }}</div>
      <button class="m-dr-sheet-btn" @click="sheetAssign(null)">改派到「未指定司机」</button>
      <button v-for="d in driverOptions" :key="d.value" class="m-dr-sheet-btn"
        :disabled="Number(sheetTarget.driver_id) === Number(d.value)"
        @click="sheetAssign(d.value)">改派到 {{ d.label }}<small v-if="d.sub">{{ d.sub }}</small></button>
      <button class="m-dr-sheet-btn danger" @click="removeAt(sheetIndex)">移出名单</button>
      <button class="m-dr-sheet-cancel" @click="closeSheet">取消</button>
    </div>
  </template>

  <!-- 全屏查看器 -->
  <div v-if="viewer" class="m-dr-viewer" role="dialog" aria-modal="true" :aria-label="viewer.isShip ? '今日出货详情图片' : '每日报告图片'">
    <div class="m-dr-vtop">
      <button class="m-dr-vback" @click="closeViewer">‹ 返回编辑</button>
      <span class="m-dr-vinfo">{{ viewer.width }} × {{ viewer.height }} · {{ viewer.scale }}x</span>
    </div>
    <!-- 两份一起导出时会有两张图：顶部一条切换，单张时不出现 -->
    <div v-if="viewerList.length > 1" class="m-dr-vpick" role="group" aria-label="切换图片">
      <button v-for="(v, i) in viewerList" :key="v.name" :class="{ active: viewerIndex === i }" @click="showViewer(i)">
        {{ v.isShip ? '今日出货详情' : '整份日报' }}
      </button>
    </div>
    <div ref="vscroll" class="m-dr-vscroll" :class="`z${viewerZoom}`">
      <img :src="viewer.url" :alt="viewer.isShip ? '今日出货详情' : '每日报告'" />
    </div>
    <div class="m-dr-vbar">
      <div class="m-dr-seg" role="group" aria-label="缩放">
        <button v-for="(z, i) in ZOOMS" :key="z.label" :class="{ active: viewerZoom === i }" @click="setZoom(i)">{{ z.label }}</button>
      </div>
      <p class="m-dr-vhint">长按图片 → 保存到手机，或发送给微信好友</p>
      <div class="m-dr-vactions">
        <button v-if="canShare" class="m-btn primary" @click="shareImage">保存 / 分享</button>
        <button class="m-btn" :class="{ primary: !canShare }" :disabled="savingImage" @click="downloadImage">{{ savingImage ? '正在保存…' : '下载图片' }}</button>
      </div>
      <p v-if="viewerText" class="m-dr-vtext">{{ viewerText }}</p>
    </div>
  </div>
  </Teleport>
</template>
