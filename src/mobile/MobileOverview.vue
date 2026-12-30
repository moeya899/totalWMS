<script setup>
import { computed, inject } from 'vue'
import { state } from '../stores/useApp'
import InfoTip from '../components/InfoTip.vue'
import { useMobilePicking } from './useMobilePicking.js'

const { nav } = inject('mobileNav', { nav: () => {} })
const picking = useMobilePicking()

const alertRows = computed(() => (state.monitor_rows || []).filter(m => m.alert))
const negativeRows = computed(() => state.negative_rows || [])
const suspendedRows = computed(() => (state.documents || []).filter(d => d.status === 'suspended'))
const frozenCount = computed(() => (state.frozen_loc_ids || []).length)
// 首屏待办：只提醒“未确认（draft）的出库单 CKD 且本机这一轮尚未全部拣完”。
// 进度来自当前 服务器+恢复代际+账号 命名空间；未开始、拣了一部分都算未完成，全部完成后自动消失。
const unfinishedOutbound = computed(() => {
  const picked = picking.pickedDocs({
    documents: state.documents || [],
    skus: state.skus || [],
    locations: state.locations || [],
    categories: state.categories || [],
    combos: state.combos || []
  })
  return (state.documents || []).filter(d =>
    d.doc_type === 'CKD' && d.status === 'draft' && picked.get(Number(d.id))?.allDone !== true)
})
const locName = id => state.locations.find(l => l.id === id)?.name || `库位 ${id}`

function goStock (row) {
  nav('stock', { skuId: row.sku_id, locId: row.loc_id, keyword: row.sku_name })
}
function goDoc (doc) {
  nav('docs', { docNo: doc.doc_no })
}
function goUnfinishedOutbound () {
  // 不再携带单号强制只看一张：跳单据页并自动选中 待确认 + 未拣货 + 出库单，列出全部匹配单据。
  if (unfinishedOutbound.value.length) nav('docs', { pendingOutbound: true })
}
</script>

<template>
  <div>
    <button
      v-if="unfinishedOutbound.length"
      type="button"
      class="mp-overview-todo"
      data-pending-outbound
      aria-label="还有未拣货完成的出库单"
      @click="goUnfinishedOutbound"
    >
      <span class="mp-overview-todo-icon" aria-hidden="true">!</span>
      <span class="mp-overview-todo-copy">
        <b>还有未拣货完成的出库单。</b>
        <small>{{ unfinishedOutbound.length }} 张待确认出库单尚未全部拣完 · 点击查看</small>
      </span>
      <span class="mp-overview-todo-go" aria-hidden="true">›</span>
    </button>
    <div class="m-sec-title">当前概况<InfoTip :width="300" style="align-self:center;margin-left:0">点数字卡片可跳到对应明细。可支配量 = 可用库存 + 待入库数量。</InfoTip></div>
    <div class="m-stats">
      <div class="m-stat" :class="{ warn: alertRows.length > 0, 'is-clickable': alertRows.length > 0 }" @click="alertRows.length && goStock(alertRows[0])">
        <div class="lbl">库存不足</div><div class="num">{{ alertRows.length }}</div>
      </div>
      <div class="m-stat" :class="{ bad: negativeRows.length > 0, 'is-clickable': negativeRows.length > 0 }" @click="negativeRows.length && goStock(negativeRows[0])">
        <div class="lbl">负库存</div><div class="num">{{ negativeRows.length }}</div>
      </div>
      <div class="m-stat" :class="{ 'is-clickable': suspendedRows.length > 0 }" @click="suspendedRows.length && goDoc(suspendedRows[0])">
        <div class="lbl">悬置单据</div><div class="num">{{ suspendedRows.length }}</div>
      </div>
      <div class="m-stat" :class="{ 'is-clickable': frozenCount > 0 }" @click="frozenCount && nav('stock', {})">
        <div class="lbl">冻结库位</div><div class="num">{{ frozenCount }}</div>
      </div>
    </div>
    <template v-if="alertRows.length">
      <div class="m-sec-title">库存不足 <small>{{ alertRows.length }} 项</small></div>
      <div v-for="m in alertRows" :key="`${m.sku_id}-${m.loc_id}`" class="m-card tap" @click="goStock(m)">
        <h3>{{ m.sku_name }}</h3>
        <div class="sub">{{ m.loc_name }} · {{ m.sku_code }}<span v-if="m.spec"> · {{ m.spec }}</span></div>
        <div class="m-row" style="margin-top:10px">
          <span class="m-tag amber">可支配量 {{ m.avail }}</span>
          <span class="m-hint" style="margin:0">下限 {{ m.min }} · 缺口 {{ m.gap }}</span>
          <span class="m-spacer"></span><span class="m-hint" style="margin:0">查看 →</span>
        </div>
      </div>
    </template>

    <template v-if="negativeRows.length">
      <div class="m-sec-title">负库存 <small>{{ negativeRows.length }} 条</small><InfoTip :width="320" style="align-self:center;margin-left:0">系统允许货未到先开单；这里只是提醒，不影响开单与确认。</InfoTip></div>
      <div v-for="(b, i) in negativeRows" :key="`${b.sku_id}-${b.loc_id}-${i}`" class="m-card tap" @click="goStock(b)">
        <h3>{{ b.sku_name }}</h3>
        <div class="sub">{{ b.loc_name }}<span v-if="b.spec"> · {{ b.spec }}</span></div>
        <div class="m-row" style="margin-top:10px">
          <span class="m-tag red">可用库存 {{ b.oh }}</span>
          <span class="m-hint" style="margin:0">待入库数量 {{ b.po }} · 已分配数量 {{ b.so }}</span>
        </div>
      </div>
    </template>

    <template v-if="suspendedRows.length">
      <div class="m-sec-title">悬置单据 <small>{{ suspendedRows.length }} 张</small></div>
      <div v-for="d in suspendedRows" :key="d.id" class="m-card tap" @click="goDoc(d)">
        <h3>{{ d.doc_no }}</h3>
        <div class="m-row" style="margin-top:6px">
          <span class="m-tag purple">{{ d.type_label }}</span>
          <span class="m-tag gray">{{ d.status_label }}</span>
          <span class="m-hint" style="margin:0">{{ d.partner_name || '—' }}</span>
        </div>
        <div class="sub" style="margin-top:6px">创建 {{ d.created_at_text }}</div>
      </div>
    </template>

    <div v-if="!alertRows.length && !negativeRows.length && !suspendedRows.length && !frozenCount && !unfinishedOutbound.length" class="m-card">
      <div class="m-empty">当前没有告警，一切正常。</div>
    </div>

    <!-- 每日报告是辅助工具：放在告警与待办之后，降低为普通次级入口。 -->
    <button class="m-dr-entry" @click="nav('report')">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h5"/><path d="m13.5 17 2-2 2.5 2.5"/><circle cx="9.5" cy="16.5" r="1.2"/></svg>
      <span class="txt"><b>生成每日报告</b><small>出货详情 · 待发货 · 库存不足 · 成品仓库存</small></span>
      <span class="go" aria-hidden="true">›</span>
    </button>
  </div>
</template>
