<script setup>
// ============================================================
// 每日报告生成窗口（v1.0.27）：左侧编辑、右侧实时预览，导出为一张 PNG。
// 四段口径：
//   ① 今日出货详情 = 所选日期（上海时间）内已确认的出库单客户，按司机分组，
//      默认同客户合并（同一家当天多张单只列一次）。
//      v1.0.30 去掉了「先选司机」这一步：客户可从客户资料联想添加，也可直接手输名称，
//      加进来先归「未指定司机」，再用行内下拉改派。
//      司机与客户没有稳定映射，所以每次出报告临时分配，不写回客户资料。
//   ② 待发货 = 已录入但未确认的出库单（2026-12-08 新增）：可手工调序、可按客户合并。
//   ③ 库存不足 = 工作台「库存不足提示」同一份数据（state.monitor_rows 的告警行），只读。
//   ④ 成品仓库存 = 复用库存查询的余额接口，按「商品模式 × 库位」过滤，含库存为 0 的商品。
// 全程只读：不写库、不产生流水，观察者也能导出（导出算查询）。
// 名单规则、日期切换、范围定位、数据装配都在 composables/useDailyReport.js，与手机端共用一份；
// 这里只有桌面版的操作方式（联想下拉、鼠标拖拽）与交付方式（下载文件）。
// ============================================================
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import ComboSelect from './ComboSelect.vue'
import InfoTip from './InfoTip.vue'
import { actions } from '../stores/useApp.js'
import { downloadBlob } from '../api/index.js'
import { useDailyReport } from '../composables/useDailyReport.js'
import { useDragSort } from '../composables/useDragSort.js'

const emit = defineEmits(['close'])

const {
  today, date, phase,
  customers, groups, unassignedCount,
  customName,
  comboId, locId, hideZero, previewSection,
  previewUrl, previewError, downloading,
  isDirty, takenMap, customerOptions, driverOptions, comboOptions, locOptions, report,
  onPickCustomer, addCustom, removeCustomer, moveCustomer, reorderCustomerByKey,
  setCustomerDriver,
  pendingRows, pendingMerge, pendingDirty, movePending, reorderPendingByKey, resetPendingOrder, togglePendingMerge,
  pendingHidden, hidePending, resetPendingAuto,
  rerecognizeCustomers,
  load, exportPng
} = useDailyReport({
  // 「重新识别客户」完成后给一句反馈：需求方要看得到到底拉回来几张
  onRerecognize: ({ added, total, date }) => {
    actions.notify('ok', added > 0
      ? `已按 ${date} 重新识别：新增 ${added} 家，名单共 ${total} 家`
      : `已按 ${date} 重新识别：没有新的出货单，名单共 ${total} 家`)
  }
})

// 行首拖动手柄：客户只在同一司机组内拖；待发货在整张列表内拖。↑↓ 按钮保留用于微调。
const custDragBox = ref(null)
const pendDragBox = ref(null)
const { dragState: custDrag, onHandleDown: onCustHandleDown } = useDragSort({
  container: custDragBox, immediate: true, sameGroup: true, touchHoldMs: 360, onMove: reorderCustomerByKey
})
const { dragState: pendDrag, onHandleDown: onPendHandleDown } = useDragSort({
  container: pendDragBox, immediate: true, touchHoldMs: 360, onMove: reorderPendingByKey
})

// 「重新识别客户」入口：需求方 2026-12-08 明确要求**任何时候都能点**，
// 哪怕名单里的客户被全部打叉删光（旧实现此时按钮是灰的，正好卡住最需要它的场景）。
async function onRerecognize () {
  await rerecognizeCustomers()
}

const doneText = ref('')
// 导出按钮组：需求方 2026-12-06 要求去掉单选弹窗，直接把三个动作摆成按钮
const busy = ref('')

const totalCustomers = computed(() => customers.value.length)
// 还没排车的客户数：决定导出前要不要提示一句。
// 命名带 Unassigned，避免和「待发货」的 report.pendingCount（待发货行数）混淆。
const unassignedText = computed(() => unassignedCount.value)

// 导出失败统一出口：not-ready 是还没加载完，本来就不该点，静默返回
function fail (out) {
  if (out.error === 'not-ready') return
  doneText.value = '导出失败：' + out.error
  actions.notify('error', doneText.value)
}

// 三个出口：
//   all  —— 整份每日报告（一张图）
//   ship —— 仅今日出货详情（一张图，单独发司机群）
//   both —— 整份 + 今日出货详情，生成两张图依次下载
async function doExport (choice) {
  if (busy.value) return
  busy.value = choice
  doneText.value = ''
  try {
    if (choice === 'both') {
      const one = await exportPng({ scale: 2, section: 'all' })
      if (!one.ok) { fail(one); return }
      await downloadBlob(new Blob([one.blob], { type: 'image/png' }), `每日报告-${report.value.dateKey}.png`)
      const two = await exportPng({ scale: 2, section: 'ship' })
      if (!two.ok) { fail(two); return }
      await downloadBlob(new Blob([two.blob], { type: 'image/png' }), `今日出货详情-${report.value.dateKey}.png`)
      doneText.value = `已导出 2 张：每日报告 ${one.width} × ${one.height}、今日出货详情 ${two.width} × ${two.height}`
      actions.notify('ok', doneText.value)
      return
    }
    const out = await exportPng({ scale: 2, section: choice })
    if (!out.ok) { fail(out); return }
    const isShip = choice === 'ship'
    await downloadBlob(new Blob([out.blob], { type: 'image/png' }), `${isShip ? '今日出货详情' : '每日报告'}-${report.value.dateKey}.png`)
    doneText.value = `已导出${isShip ? '今日出货详情' : '每日报告'} ${out.width} × ${out.height}（${out.scale}x 清晰度）`
    actions.notify('ok', doneText.value)
  } catch (e) {
    doneText.value = '导出失败：' + (e?.message || '未知错误')
    actions.notify('error', doneText.value)
  } finally {
    busy.value = ''
  }
}

function onKey (e) {
  if (e.key !== 'Escape' || e.defaultPrevented) return
  e.preventDefault()
  e.stopPropagation()
  emit('close')
}
onMounted(() => { window.addEventListener('keydown', onKey) })
onBeforeUnmount(() => { window.removeEventListener('keydown', onKey) })
</script>

<template>
  <Teleport to="body">
    <!-- 遮罩点击不关闭：名单是手工编辑结果，误点一下就丢太可惜；用 × / 关闭 / Esc -->
    <div class="mask report-mask"></div>
    <div class="report-box" role="dialog" aria-modal="true" aria-label="每日报告">
      <div class="report-head">
        <div class="report-title">
          <h3>每日报告 <InfoTip place="right" :width="300">整份报告导出为一张图片；全程只读，不改任何数据。</InfoTip></h3>
        </div>
        <div class="row">
          <label class="date-field">报告日期
            <input type="date" v-model="date" :max="today" />
          </label>
          <button class="x" aria-label="关闭" @click="emit('close')">×</button>
        </div>
      </div>

      <div class="report-body">
        <aside class="report-edit">
          <!-- ① 今日出货详情：按司机分组 -->
          <section class="blk">
            <div class="blk-title"><span class="no">一</span>今日出货详情<InfoTip place="right" :width="480">取所选日期内已确认的出库单客户；默认同客户合并（同一家当天多张单只列一次），按司机分组，编号每组从 1 开始。客户可从资料联想添加，也可直接手输名称，添加后用行内下拉改派司机。</InfoTip> <span class="tag tag-blue">{{ totalCustomers }} 家</span>
              <span v-if="unassignedText" class="tag tag-amber">{{ unassignedText }} 家未排车</span>
              <span v-if="isDirty" class="tag tag-gray">已调整</span>
            </div>

            <!-- 加客户：两条路，从客户资料联想 / 直接手输名称（v1.0.30 去掉「先选司机」这一步） -->
            <div class="field">
              <div style="display:flex;align-items:center"><label>从客户资料添加</label><InfoTip place="right" :width="300">已在名单中的客户不会重复出现在候选中。</InfoTip></div>
              <ComboSelect :model-value="''" :options="customerOptions" placeholder="输入名称 / 编码联想，回车添加" empty-text="没有匹配的客户" @change="onPickCustomer" />
            </div>
            <div class="field">
              <label>或直接输入名称</label>
              <div class="row" style="flex-wrap:nowrap">
                <input v-model="customName" placeholder="不在客户资料里的名称" @keyup.enter="addCustom" />
                <button class="btn" @click="addCustom">添加</button>
              </div>
            </div>
            <!-- 分组列表：每组一张卡，卡头是司机，下面是客户 -->
            <div ref="custDragBox" class="group-list">
              <div v-for="g in groups" :key="g.key" class="ship-group">
                <div class="ship-head" :class="{ unassigned: !g.driver }">
                  <span class="ship-bar"></span>
                  <b class="ship-name">{{ g.driver ? g.driver.name : '未指定司机' }}</b>
                  <span v-if="g.driver && g.driver.plate_no" class="ship-plate">{{ g.driver.plate_no }}</span>
                  <span v-if="g.driver && g.driver.phone" class="ship-phone">{{ g.driver.phone }}</span>
                  <span class="ship-count">{{ g.customers.length }} 家</span>
                </div>
                <div class="cust-list">
                  <div v-for="(c, gi) in g.customers" :key="c.key" class="cust-row"
                    :data-sort-key="c.key" :data-sort-group="String(g.key)"
                    :class="{ 'drag-row-active': custDrag.active && custDrag.key === c.key }">
                    <button type="button" class="drag-handle" :disabled="g.customers.length < 2"
                      :class="{ arming: custDrag.arming && custDrag.key === c.key }"
                      title="按住拖动，可在同一司机组内调整顺序" aria-label="按住拖动排序"
                      @mousedown="onCustHandleDown($event, c.key)" @touchstart="onCustHandleDown($event, c.key)" @contextmenu.prevent>
                      <svg viewBox="0 0 12 16" width="10" height="14" aria-hidden="true" focusable="false"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/><circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/></svg>
                    </button>
                    <span class="idx">{{ gi + 1 }}</span>
                    <span class="name" :title="c.name">{{ c.name }}</span>
                    <span class="src" :class="{ auto: c.auto }">{{ c.auto ? `自动 · ${c.doc_count} 单` : '手工' }}</span>
                    <select class="assign" :value="c.driver_id == null ? '' : c.driver_id" title="改派给其他司机"
                      @change="setCustomerDriver(c.flatIndex, $event.target.value)">
                      <option value="">未指定司机</option>
                      <option v-for="d in driverOptions" :key="d.value" :value="d.value">{{ d.label }}{{ d.sub ? ' · ' + d.sub : '' }}</option>
                    </select>
                    <button class="btn small ghost danger" title="从名单移除（不影响单据）" @click="removeCustomer(c.flatIndex)">×</button>
                  </div>
                </div>
              </div>
              <div v-if="!groups.length" class="empty-blk">
                {{ date === today ? '今天' : '当天' }}没有已确认的出库单，暂无自动识别的出货名单；可在上方手工添加。
              </div>
            </div>
            <div class="row" style="margin-top:8px">
              <button class="btn small" title="重新拉取报告日期当天已确认的出货单" @click="onRerecognize">重新识别客户</button>
            </div>
          </section>

          <!-- ② 待发货（2026-12-08）：未确认出库单，可调序 / 可同客户合并 -->
          <section class="blk">
            <div class="blk-title"><span class="no">二</span>待发货<InfoTip place="right" :width="500">自动取已录入但未确认的出库单，跨天未确认的也会列出；默认按开单时间从早到晚排序，积压最久的在最前。可调顺序、可按同客户合并，日期旁的胶囊写的是距今天数。顺序、合并与 ✕ 隐藏只影响本报告，不改任何单据<template v-if="pendingMerge">；合并后日期取该客户最早的单据</template>。</InfoTip>
              <span class="tag tag-purple">{{ report.pendingMerged ? report.pendingCount + ' 家' : report.pendingDocCount + ' 单' }}</span>
              <span v-if="pendingMerge && report.pendingDocCount > report.pendingCount" class="tag tag-gray">合并了 {{ report.pendingDocCount - report.pendingCount }} 张</span>
              <span v-if="report.pendingHiddenCount" class="tag tag-gray">已隐藏 {{ report.pendingHiddenCount }} 单</span>
              <span v-if="pendingDirty" class="tag tag-gray">已调整</span>
            </div>
            <div class="row" style="margin-bottom:8px">
              <button class="btn small" :class="{ primary: pendingMerge }" :disabled="!report.pendingDocCount" @click="togglePendingMerge">
                {{ pendingMerge ? '已按同客户合并' : '同客户合并' }}
              </button>
              <button class="btn small" :disabled="!pendingDirty" @click="resetPendingOrder">恢复默认顺序</button>
              <button class="btn small" :disabled="!pendingDirty" title="重新拉取全部已录入未确认的出库单，并清空调序 / 合并 / 隐藏" @click="resetPendingAuto">
                恢复自动识别
              </button>
            </div>

            <div ref="pendDragBox" class="pend-list">
              <div v-for="(r, i) in pendingRows" :key="r.key" class="pend-row"
                :data-sort-key="String(r.key)"
                :class="{ 'drag-row-active': pendDrag.active && pendDrag.key === String(r.key) }">
                <button type="button" class="drag-handle" :disabled="pendingRows.length < 2"
                  :class="{ arming: pendDrag.arming && pendDrag.key === String(r.key) }"
                  title="按住拖动排序" aria-label="按住拖动排序"
                  @mousedown="onPendHandleDown($event, String(r.key))" @touchstart="onPendHandleDown($event, String(r.key))" @contextmenu.prevent>
                  <svg viewBox="0 0 12 16" width="10" height="14" aria-hidden="true" focusable="false"><circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/><circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/><circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/></svg>
                </button>
                <span class="idx">{{ i + 1 }}</span>
                <span class="name" :title="r.name">{{ r.name }}<span v-if="r.count > 1" class="pend-more">+{{ r.count - 1 }} 单</span></span>
                <span class="pend-date">{{ r.dateLabel }}</span>
                <span class="pend-chip" :class="r.tone">{{ r.daysLabel }}</span>
                <button class="btn small ghost pend-hide" title="不在日报中显示该单" @click="hidePending(i)">✕</button>
              </div>
              <div v-if="!pendingRows.length" class="empty-blk">
                {{ report.pendingHiddenCount ? '已把全部待发货单据剔出本报告，可点「恢复自动识别」找回。' : '没有已录入未确认的出库单。' }}
              </div>
            </div>
          </section>

          <!-- ③ 库存不足 -->
          <section class="blk">
            <div class="blk-title"><span class="no">三</span>库存不足<InfoTip place="right" :width="480">与工作台「库存不足提示」及「库存监控」同口径：可支配量（可用库存＋待入库数量）≤ 最低库存量时列入；只列商品名称与数量，不可编辑。</InfoTip> <span class="tag tag-amber">{{ report.shortages.length }} 项</span></div>
            <div class="mini-list">
              <div v-for="s in report.shortages" :key="s.key" class="mini-row">
                <span class="name" :title="s.name">{{ s.name }}</span>
                <span class="qty neg">{{ s.avail.base }}<small v-if="s.avail.sub">{{ s.avail.sub }}</small></span>
              </div>
              <div v-if="!report.shortages.length" class="empty-blk">没有库存不足的商品。</div>
            </div>
          </section>

          <!-- ④ 成品仓库存 -->
          <section class="blk">
            <div class="blk-title"><span class="no">四</span>{{ report.scope.locName }}库存 · {{ report.scope.comboName }}<InfoTip place="right" :width="460">库存取「成品仓 × 商品模式」当前余额；与库存查询同口径，列可用库存 / 已分配数量 / 总库存。库存为 0 的商品默认列出，便于日常点数。</InfoTip>
              <span class="tag tag-blue">{{ report.stock.length }} 项</span>
            </div>
            <div class="notice warn" style="margin-bottom:10px" v-if="phase === 'ready' && (!report.scope.comboFound || !report.scope.locFound)">
              没有自动找到{{ report.scope.comboFound ? '' : '商品模式「日常点数」' }}{{ !report.scope.comboFound && !report.scope.locFound ? '与' : '' }}{{ report.scope.locFound ? '' : '库位「成品仓」' }}，请在下方选择。
            </div>
            <div class="two">
              <div class="field">
                <div style="display:flex;align-items:center"><label>商品模式</label><InfoTip place="right" :width="300">还没有商品模式时，请到库存查询页维护。</InfoTip></div>
                <ComboSelect v-model="comboId" :options="comboOptions" placeholder="选择商品模式" empty-text="还没有商品模式" />
              </div>
              <div class="field"><label>库位</label>
                <ComboSelect v-model="locId" :options="locOptions" placeholder="选择库位" />
              </div>
            </div>
            <label class="check"><input type="checkbox" v-model="hideZero" /> 隐藏库存为 0 的商品</label>
            <p class="hint" v-if="phase === 'ready' && report.zeroCount">
              共 {{ report.stock.length + report.hiddenCount }} 项，其中 {{ report.zeroCount }} 项库存为 0{{ hideZero ? '（已隐藏）' : '' }}。
            </p>
          </section>
        </aside>

        <section class="report-preview">
          <div class="preview-tabs">
            <button class="ptab" :class="{ active: previewSection === 'all' }" @click="previewSection = 'all'">整份日报</button>
            <button class="ptab" :class="{ active: previewSection === 'ship' }" @click="previewSection = 'ship'">仅今日出货详情</button>
            <InfoTip place="right" :width="360"><template v-if="previewSection === 'ship'">仅含「今日出货详情」，适合单独发到司机群。</template><template v-else>预览为缩略图，导出的图片为高清版（默认 2 倍清晰度）。</template></InfoTip>
          </div>
          <div v-if="phase === 'loading'" class="preview-state"><div class="spinner"></div><p>正在读取最新库存…</p></div>
          <div v-else-if="phase === 'error'" class="preview-state">
            <p class="neg">库存余额读取失败，无法生成报告。</p>
            <button class="btn" @click="load">重试</button>
          </div>
          <template v-else>
            <p v-if="previewError" class="notice error">{{ previewError }}</p>
            <img v-if="previewUrl" :src="previewUrl" alt="每日报告预览" class="preview-img" />
          </template>
        </section>
      </div>

      <div class="report-foot">
        <span class="foot-note" :class="{ neg: doneText.startsWith('导出失败') }">{{ doneText }}</span>
        <div class="row">
          <button class="btn" @click="emit('close')">关闭</button>
          <button class="btn" :disabled="phase !== 'ready' || !!busy" @click="doExport('ship')">
            {{ busy === 'ship' ? '生成中…' : '仅导出今日出货详情' }}
          </button>
          <button class="btn" :disabled="phase !== 'ready' || !!busy" @click="doExport('both')">
            {{ busy === 'both' ? '生成中…' : '导出整份 + 今日出货详情' }}
          </button>
          <button class="btn primary" :disabled="phase !== 'ready' || !!busy" @click="doExport('all')">
            {{ busy === 'all' ? '生成中…' : '导出整份每日报告' }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.report-mask { z-index: var(--z-modal-mask); backdrop-filter: blur(6px); }
.report-box { position: fixed; z-index: calc(var(--z-modal-mask) + 1); left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(1240px, 96vw); height: min(900px, 92vh); background: var(--gem-surface, #14223b); border: 1px solid var(--gem-hairline-strong, #3c5d8c); border-radius: 12px; box-shadow: 0 36px 92px -20px rgba(0, 0, 0, .86); display: flex; flex-direction: column; overflow: hidden; }

.report-head { padding: 22px 28px 14px; border-bottom: 0; background: transparent; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.report-title { min-width: 0; }
.report-title h3 { margin: 0; color: var(--gem-ink, #f1f6ff); font-size: 22px; font-weight: 600; line-height: 28px; display: flex; align-items: center; gap: 6px; }
.report-title .sub { font-size: 13px; color: var(--gem-ink-muted, #444746); }
.date-field { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); font-weight: 600; white-space: nowrap; }
.date-field input { width: 160px; }
.x { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; border: 0; border-radius: 50%; background: var(--gem-surface-chip, #f2f0f0); font-size: 22px; color: var(--gem-ink-muted, #444746); cursor: pointer; line-height: 1; padding: 0; }
.x:hover { background: var(--gem-surface-chip-hover, #eae8e8); color: var(--gem-ink-black, #000); }

.report-body { flex: 1; min-height: 0; display: flex; }
.report-edit { width: 480px; flex: 0 0 480px; border-right: 1px solid var(--gem-hairline-soft, #1d3150); overflow: auto; padding: 10px 24px 22px; }
.report-preview { flex: 1; min-width: 0; overflow: auto; padding: 18px 24px 24px; background: var(--gem-canvas, #faf9f9); }
.preview-img { display: block; width: 100%; border: 1px solid var(--gem-hairline-strong, #3c5d8c); border-radius: 6px; box-shadow: 0 24px 56px -18px rgba(0, 0, 0, .8); background: #fff; }
.preview-state { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; height: 100%; color: var(--muted); font-size: 13px; }
.preview-tabs { display: flex; gap: 6px; margin-bottom: 12px; }
.ptab { padding: 7px 15px; border: 0; border-radius: 4px; background: transparent; color: var(--gem-ink-muted, #444746); font-size: 13px; font-weight: 400; cursor: pointer; }
.ptab:hover { background: var(--gem-surface-chip, #f2f0f0); color: var(--gem-ink-black, #000); }
.ptab.active { background: var(--gem-primary, #9dd2ff); border-color: transparent; color: var(--gem-on-primary, #000); font-weight: 500; }

.blk { padding: 14px 0 16px; border-bottom: 1px solid var(--gem-hairline-soft, #1d3150); }
.blk:last-child { border-bottom: none; }
.blk-title { display: flex; align-items: center; gap: 8px; color: var(--gem-ink, #1f1f1f); font-size: 14px; font-weight: 540; margin-bottom: 12px; flex-wrap: wrap; }
.blk-title .no { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 4px; background: var(--gem-primary, #9dd2ff); color: var(--gem-on-primary, #000); font-size: 12px; font-weight: 500; }
.blk .field { margin-bottom: 12px; }
.two { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.check { display: flex; align-items: center; gap: 7px; font-size: 12.5px; cursor: pointer; color: var(--text); }
.check input { width: 14px; height: 14px; padding: 0; accent-color: var(--accent); }

.group-list { display: flex; flex-direction: column; gap: 10px; }
.ship-group { border: 0; border-radius: 6px; overflow: hidden; background: var(--gem-canvas, #faf9f9); }
.ship-head { display: flex; align-items: center; gap: 8px; padding: 9px 12px 9px 0; background: var(--gem-surface-chip, #f2f0f0); color: var(--gem-ink, #1f1f1f); font-size: 13px; }
.ship-head.unassigned { background: var(--gem-amber-soft, #fef7e0); }
.ship-bar { flex: 0 0 4px; align-self: stretch; background: var(--gem-primary, #9dd2ff); }
.ship-head.unassigned .ship-bar { background: #e3a018; }
.ship-name { font-weight: 540; }
.ship-plate { font-size: 12px; color: var(--gem-ink-muted, #444746); border: 0; border-radius: 4px; padding: 2px 9px; background: var(--gem-surface, #fff); }
.ship-phone { font-size: 12px; color: var(--muted); }
.ship-count { margin-left: auto; font-size: 12px; color: var(--muted); }

.cust-list { padding: 8px; display: flex; flex-direction: column; gap: 6px; }
.cust-row { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border: 0; border-radius: 4px; background: var(--gem-surface, #fff); font-size: 13px; }
.cust-row:hover { border-color: transparent; background: var(--gem-surface-chip-hover, #28436d); }
.idx { flex: 0 0 22px; height: 22px; border-radius: 50%; background: var(--gem-blue-wash, #e8f3fd); color: var(--gem-link, #0b57d0); font-size: 11.5px; font-weight: 540; display: inline-flex; align-items: center; justify-content: center; }
.name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.src { font-size: 11px; color: var(--muted); white-space: nowrap; }
.src.auto { color: var(--gem-link, #0b57d0); }
.cust-row .btn.ghost { padding: 2px 6px; font-size: 12px; }
.cust-row .btn.ghost.danger { color: var(--red); }
/* 行首拖动手柄：仅按在手柄上才启动拖拽；↑↓ 仍可微调 */
.drag-handle { flex: 0 0 20px; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 26px; padding: 0; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--wms-text-3, #8fa5c1); cursor: grab; touch-action: none; -ms-touch-action: none; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
.drag-handle svg { display: block; fill: currentColor; pointer-events: none; }
.drag-handle:hover:not(:disabled) { color: var(--wms-text, #edf3fc); background: var(--wms-surface-2, #16243a); border-color: var(--wms-border, #293f60); }
.drag-handle:active:not(:disabled), .drag-handle.arming { cursor: grabbing; color: var(--wms-accent, #7ab8ff); background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); border-color: var(--wms-accent, #7ab8ff); }
.drag-handle:disabled { opacity: .3; cursor: not-allowed; }
.cust-row.drag-row-active, .pend-row.drag-row-active { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)) !important; box-shadow: inset 3px 0 0 var(--wms-accent, #7ab8ff); }
.assign { max-width: 128px; padding: 5px 10px; font-size: 12px; border: 0; border-radius: 4px; background: var(--gem-surface-chip, #f2f0f0); color: var(--gem-ink, #1f1f1f); }
.rename { flex: 1; min-width: 0; padding: 5px 12px; border-radius: 4px; }
.empty-blk { padding: 14px 10px; text-align: center; color: var(--muted); font-size: 12.5px; }

.mini-list { border: 0; border-radius: 6px; max-height: 150px; overflow: auto; margin-bottom: 8px; background: var(--gem-canvas, #faf9f9); }
.mini-row { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-bottom: 1px solid var(--gem-hairline-soft, #1d3150); font-size: 12.5px; background: var(--gem-surface, #14223b); }
.mini-row:last-child { border-bottom: none; }
.mini-row .name { font-weight: 500; }
.qty { color: var(--gem-red, #b3261e); font-weight: 540; white-space: nowrap; }
.qty small { color: var(--muted); font-weight: 400; margin-left: 4px; }

/* 待发货：名称 + 开单日期 + 距今天数胶囊（与图片第二段同一套信息，不额外加列） */
.pend-list { border: 0; border-radius: 6px; max-height: 232px; overflow: auto; background: var(--gem-canvas, #faf9f9); }
.pend-row { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--gem-hairline-soft, #1d3150); font-size: 13px; background: var(--gem-surface, #14223b); }
.pend-row:last-child { border-bottom: none; }
.pend-row:hover { background: var(--gem-surface-chip-hover, #28436d); }
.pend-row .btn.ghost { padding: 1px 5px; font-size: 11.5px; }
.pend-more { margin-left: 6px; font-size: 11px; font-weight: 400; color: var(--muted); }
.pend-date { flex: 0 0 auto; font-size: 12.5px; color: var(--text); white-space: nowrap; font-variant-numeric: tabular-nums; }
/* 距今天数胶囊：今天绿 / 前两天琥珀 / 三天以上赭红，比小字更快看出积压程度 */
.pend-chip { flex: 0 0 auto; padding: 2px 9px; border-radius: 4px; font-size: 11.5px; font-weight: 540; white-space: nowrap; }
.pend-chip.today { background: var(--green-soft); color: var(--green); }
.pend-chip.warn { background: var(--amber-soft); color: var(--amber); }
.pend-chip.late { background: var(--red-soft); color: var(--red); }
/* v1.0.29 ✕ 隐藏：排在 ↑↓ 之后，平时低调，hover 才转红——避免误点把单剔掉 */
.pend-row .btn.ghost.pend-hide { margin-left: 2px; color: var(--muted); }
.pend-row .btn.ghost.pend-hide:hover { color: var(--red); border-color: var(--red); }

.report-foot { padding: 16px 28px 24px; border-top: 0; background: transparent; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.foot-note { font-size: 12px; color: var(--muted); }
.foot-note.neg { color: var(--red); }
/* 三个导出按钮并排：页脚窄时自动换行，不挤成一团（需求方 2026-12-06 去掉单选弹窗）。
   说明文字让位给按钮——按钮多了一个，窄窗口下先把 note 截断，别把按钮逼到两行。 */
.report-foot .row { flex-wrap: wrap; flex: 0 0 auto; }
.report-foot .btn { white-space: nowrap; }
.report-foot .foot-note { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

@media (max-width: 980px) {
  .report-box { width: 98vw; height: 94vh; border-radius: 12px; }
  .report-body { flex-direction: column; overflow: auto; }
  .report-edit { width: auto; flex: none; border-right: none; border-bottom: 1px solid var(--gem-hairline-soft, #1d3150); overflow: visible; }
  .report-preview { overflow: visible; }
}

/* Teleported surface: align with the restrained WMS system tokens. */
.report-mask { background: var(--wms-mask, rgba(2, 7, 16, .72)); backdrop-filter: none; }
.report-box {
  width: min(1240px, calc(100vw - 32px)); height: min(860px, 92dvh);
  background: var(--wms-surface, #111c30); border: 1px solid var(--wms-border-strong, #3a557c);
  border-radius: 12px; box-shadow: var(--wms-shadow-overlay, 0 18px 50px -18px rgba(0, 0, 0, .72)); color: var(--wms-text, #edf3fc);
}
.report-head { padding: 12px 18px; border-bottom: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.report-title h3 { color: var(--wms-text, #edf3fc); font-size: 17px; font-weight: 600; line-height: 24px; }
.report-title .sub { color: var(--wms-text-3, #8fa5c1); font-size: 12px; }
.date-field { color: var(--wms-text-2, #b1c2d9); font-weight: 500; }
.report-box .x { width: 30px; height: 30px; border: 1px solid var(--wms-border, #293f60); border-radius: 50%; background: var(--wms-surface-2, #16243a); color: var(--wms-text-2, #b1c2d9); font-size: 20px; }
.report-box .x:hover { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.report-edit { width: 450px; flex-basis: 450px; border-right: 1px solid var(--wms-border, #293f60); padding: 8px 18px 16px; }
.report-preview { background: var(--wms-surface-2, #16243a); padding: 14px 18px 18px; }
.preview-img { border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; box-shadow: none; }
.ptab { padding: 5px 10px; border-radius: 4px; color: var(--wms-text-2, #b1c2d9); }
.ptab:hover { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.ptab.active { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); color: var(--wms-accent, #7ab8ff); font-weight: 600; box-shadow: inset 0 0 0 1px var(--wms-accent, #7ab8ff); }
.blk { padding: 11px 0 13px; border-bottom-color: var(--wms-border-soft, #213451); }
.blk-title { color: var(--wms-text, #edf3fc); font-size: 14px; font-weight: 600; margin-bottom: 9px; }
.blk-title .no { width: 22px; height: 22px; border-radius: 4px; background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); color: var(--wms-accent, #7ab8ff); font-weight: 600; }
.ship-group, .mini-list, .pend-list { border: 1px solid var(--wms-border-soft, #213451); border-radius: 6px; background: var(--wms-surface-2, #16243a); }
.ship-head { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.ship-head.unassigned { background: var(--wms-warning-soft, rgba(251, 191, 36, .12)); color: var(--wms-text, #edf3fc); }
.ship-plate, .pend-chip { border-radius: 4px; }
.ship-plate { background: var(--wms-surface, #111c30); color: var(--wms-text-2, #b1c2d9); }
.cust-row { border-radius: 4px; background: var(--wms-surface, #111c30); color: var(--wms-text, #edf3fc); }
.cust-row:hover, .pend-row:hover { background: var(--wms-surface-3, #1c2d48); }
.assign, .rename { border-radius: 4px; }
.assign { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.mini-row, .pend-row { background: var(--wms-surface, #111c30); border-bottom-color: var(--wms-border-soft, #213451); color: var(--wms-text, #edf3fc); }
.report-foot { padding: 10px 18px 12px; border-top: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.report-box .btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 34px; padding: 6px 12px;
  border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc);
  font-family: var(--font-sans); font-size: 12.5px; font-weight: 500; white-space: nowrap; box-shadow: none; filter: none;
}
.report-box .btn:hover:not(:disabled) { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.report-box .btn.primary { background: var(--wms-accent, #7ab8ff); border-color: var(--wms-accent, #7ab8ff); color: var(--wms-on-accent, #071426); font-weight: 600; }
.report-box .btn.primary:hover:not(:disabled) { background: var(--wms-accent-strong, #a9d4ff); border-color: var(--wms-accent-strong, #a9d4ff); color: var(--wms-on-accent, #071426); }
.report-box .btn:disabled { background: var(--wms-surface-2, #16243a); border-color: var(--wms-border-soft, #213451); color: var(--wms-text-3, #8fa5c1); opacity: 1; }
.report-box .btn.ghost { background: transparent; border-color: var(--wms-border, #293f60); color: var(--wms-text-2, #b1c2d9); }
.report-box .btn.ghost:hover:not(:disabled) { background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); }
.report-box .btn.ghost.danger, .report-box .btn.danger { color: var(--wms-danger, #ff8b98); background: transparent; border-color: rgba(255, 139, 152, .4); }
.report-box input[type="text"], .report-box input[type="date"], .report-box input[type="number"], .report-box input:not([type]) {
  min-height: 34px; padding: 6px 9px; border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-input-bg, #0c1729); color: var(--wms-text, #edf3fc); font-size: 13px; box-shadow: none;
}
.report-box input:focus { border-color: var(--wms-accent, #7ab8ff); box-shadow: 0 0 0 3px var(--wms-focus-ring, rgba(122, 184, 255, .24)); outline: none; }
.report-box input[type="checkbox"] {
  appearance: none; -webkit-appearance: none; width: 16px; height: 16px; min-width: 16px; min-height: 16px; box-sizing: border-box; flex: 0 0 16px; margin: 0; padding: 0;
  border: 1.5px solid var(--wms-border-strong, #3a557c); border-radius: 3px; background: var(--wms-input-bg, #0c1729); box-shadow: none; display: inline-grid; place-content: center;
}
.report-box input[type="checkbox"]::after { content: ""; width: 8px; height: 4px; border-left: 2px solid var(--wms-on-accent, #071426); border-bottom: 2px solid var(--wms-on-accent, #071426); transform: rotate(-45deg) translate(1px, -1px); display: none; }
.report-box input[type="checkbox"]:checked { background: var(--wms-accent, #7ab8ff); border-color: var(--wms-accent, #7ab8ff); }
.report-box input[type="checkbox"]:checked::after { display: block; }
/* 该弹窗 Teleport 到 body，不在 .shell 内，悬停反馈单独声明，且已选中态始终优先。 */
.report-box input[type="checkbox"]:hover:not(:disabled):not(:checked) { border-color: var(--wms-accent, #7ab8ff); background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); }
.report-box input[type="checkbox"]:checked:hover:not(:disabled) { background: var(--wms-accent-strong, #a9d4ff); border-color: var(--wms-accent-strong, #a9d4ff); }
@media (max-width: 980px) {
  .report-box { width: calc(100vw - 20px); height: 94dvh; border-radius: 12px; }
  .report-edit { width: auto; border-bottom-color: var(--wms-border, #293f60); }
}
</style>
