<script setup>
// 期间概览：只读查看当前期间、历史期间、本期期初的锚定依据。
// 「结账并开启新期间」和上一期间悬置单转期在独立路由「结账开期」（PeriodClose.vue）。
import { computed } from 'vue'
import { state } from '../stores/useApp.js'
import DocNoLink from '../components/DocNoLink.vue'
import InfoTip from '../components/InfoTip.vue'
import { STATUS_CLASS, qtyClass } from '../core/format.js'

const overview = computed(() => state.period_overview || {
  kind: 'none', current_period_id: null, current_seq: null,
  anchor_period_id: null, anchor_period_seq: null, stocktakes: [], adjustments: []
})
const anchors = computed(() => overview.value.stocktakes || [])
const adjustments = computed(() => overview.value.adjustments || [])
</script>

<template>
  <div class="period-page period-overview-page">
    <div class="page-head">
      <div>
        <h2>期间概览 <InfoTip place="right">每期从上次结账开新期起，到下次结账止；期初在开期时确定，期初冻结后不再改写。</InfoTip></h2>
        <p>查看当前期间、历史期间，以及本期期初锚定的上期期末盘点单和本期对上期期末数的调整。</p>
      </div>
      <span :class="STATUS_CLASS[state.period?.status || 'closed']">{{ state.period ? '激活期间' : '无激活期间' }}</span>
    </div>

    <div class="period-overview-stack">
      <section class="card period-overview-card" data-period-module="current">
        <div class="card-head">
          <h3>当前期间</h3>
          <span class="sub">{{ state.period ? `第 ${state.period.seq} 期` : '暂无激活期间' }}</span>
        </div>
        <div class="card-body">
          <dl v-if="state.period" class="kv period-info-grid">
            <dt>开始时间</dt><dd><strong>{{ state.period.start_at_text || '—' }}</strong></dd>
            <dt>实际开期时间</dt><dd>{{ state.period.opened_at_text || '—' }}</dd>
            <dt>结束时间</dt><dd>{{ state.period.end_at_text || '尚未结账' }}</dd>
            <dt>期初锚定</dt>
            <dd data-anchor-summary>
              <template v-if="overview.kind === 'anchored'">
                <strong>第 {{ overview.anchor_period_seq }} 期期末盘点单 · {{ anchors.length }} 张</strong>
                <span class="period-anchor-note">本期对上期期末数的盘点调整单 {{ adjustments.length }} 张，单独列示于「本期期初」。</span>
              </template>
              <template v-else-if="overview.kind === 'initial'">
                <strong>期初开账单</strong>
                <span class="period-anchor-note">首期特殊处理：期初来自导入的现有台账。</span>
              </template>
              <template v-else-if="overview.kind === 'missing'">
                <strong class="period-anchor-missing">未找到第 {{ overview.anchor_period_seq }} 期已确认的期末盘点单</strong>
              </template>
              <template v-else>—</template>
            </dd>
          </dl>
          <div v-else class="empty">当前没有激活期间，请到「结账开期」查看并处理。</div>
        </div>
      </section>

      <section class="card period-overview-card" data-period-module="history">
        <div class="card-head">
          <h3>历史期间</h3>
          <span class="sub"><InfoTip place="left">严格接续，无空洞无重叠。</InfoTip></span>
        </div>
        <div class="card-body tight scroll">
          <table class="period-history-table">
            <thead><tr><th>期次</th><th>状态</th><th>开始</th><th>结束</th><th>实际开期</th><th>备注</th></tr></thead>
            <tbody>
              <tr v-for="p in state.periods" :key="p.id">
                <td><strong>第 {{ p.seq }} 期</strong></td>
                <td><span :class="STATUS_CLASS[p.status]">{{ p.status === 'active' ? '激活' : '已关闭' }}</span></td>
                <td class="muted">{{ p.start_at_text }}</td>
                <td class="muted">{{ p.end_at_text }}</td>
                <td class="muted">{{ p.opened_at_text }}</td>
                <td class="muted">{{ p.note || '—' }}</td>
              </tr>
              <tr v-if="!state.periods.length"><td colspan="6" class="empty">暂无期间记录</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card period-overview-card period-opening-card" data-period-module="opening">
        <div class="card-head">
          <h3>本期期初 <InfoTip place="left" :width="390">本期期初以第 {{ overview.anchor_period_seq || Math.max(0, (state.period?.seq || 1) - 1) }} 期期末已确认盘点单为锚定依据。本期新开并绑定这些盘点单的手工盘点调整单，是对上期期末数的本期修改，单独列示，不并入期末盘点单，也不改写已冻结的期初快照。</InfoTip></h3>
          <span v-if="overview.kind === 'anchored'" class="sub">锚定依据与本期更正</span>
        </div>

        <div v-if="overview.kind === 'anchored'" class="card-body tight">
          <div class="period-opening-section period-anchor-section" data-opening-section="stocktakes">
            <div class="period-opening-head">
              <div>
                <h4>上期期末盘点单</h4>
                <span class="tag tag-blue">{{ anchors.length }} 张</span>
              </div>
              <p>第 {{ overview.anchor_period_seq }} 期结账时已确认的期末盘点单，按库位构成本期期初的锚定依据。</p>
            </div>
            <div class="scroll">
              <table class="period-doc-table">
                <thead>
                  <tr><th>盘点单号</th><th>库位</th><th>状态</th><th>确认时间</th><th class="num">已盘行数 / 明细行数</th></tr>
                </thead>
                <tbody>
                  <tr v-for="t in anchors" :key="t.id">
                    <td><DocNoLink :no="t.doc_no" /></td>
                    <td>{{ t.loc_name }} <span class="muted">{{ t.loc_code }}</span></td>
                    <td><span :class="STATUS_CLASS[t.status]">{{ t.status_label }}</span></td>
                    <td class="muted">{{ t.confirmed_at_text }}</td>
                    <td class="num">{{ t.counted_lines }} / {{ t.line_count }}</td>
                  </tr>
                  <tr v-if="!anchors.length"><td colspan="5" class="empty">未找到上期期末已确认盘点单</td></tr>
                </tbody>
              </table>
            </div>
          </div>

          <div class="period-opening-section period-adjust-section" data-opening-section="adjustments">
            <div class="period-opening-head">
              <div>
                <h4>本期盘点调整单</h4>
                <span class="tag tag-amber">{{ adjustments.length }} 张</span>
              </div>
              <p class="period-adjust-note"><strong>单独列示，不属于上期期末数：</strong>这些是本期对上期期末盘点结果的修改，只影响本期库存，不改写已冻结的期初快照；系统自动生成的盘点差额凭证不列入此处。</p>
            </div>
            <div v-if="adjustments.length" class="scroll">
              <table class="period-doc-table period-adjust-table">
                <thead>
                  <tr><th>调整单号</th><th>状态</th><th>对应盘点单</th><th>调整内容（本期增减）</th><th>备注</th></tr>
                </thead>
                <tbody>
                  <tr v-for="a in adjustments" :key="a.id">
                    <td><DocNoLink :no="a.doc_no" /></td>
                    <td><span :class="STATUS_CLASS[a.status] || 'tag tag-gray'">{{ a.status_label }}</span></td>
                    <td><DocNoLink :no="a.stocktake_no" /></td>
                    <td>
                      <span v-for="l in a.lines" :key="l.sku_id" class="period-adjust-line">
                        <span class="sku">{{ l.sku_name }}</span>
                        <strong :class="qtyClass(l.qty)">{{ l.qty_i > 0 ? '+' : '' }}{{ l.qty }}</strong>
                        <span class="unit">{{ l.unit }}</span>
                      </span>
                    </td>
                    <td class="muted period-adjust-note-cell">{{ a.note || '—' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-else class="period-adjust-empty">本期暂无对上期期末盘点结果的手工盘点调整单。</div>
          </div>
        </div>

        <div v-else-if="overview.kind === 'initial'" class="card-body">
          <div class="period-opening-empty">
            <strong>首期期初开账</strong>
            <p>首期没有上期期末盘点单，期初来自导入的现有台账。从第二期起，这里会列出上期期末盘点单，并将本期对上期期末数的盘点调整单单列。</p>
          </div>
        </div>

        <div v-else-if="overview.kind === 'missing'" class="card-body">
          <div class="period-opening-empty">
            <strong>暂时无法列出期初锚定依据</strong>
            <p>第 {{ overview.anchor_period_seq }} 期没有已确认的期末盘点单。请先确认上期盘点单；期初不会用首期开账单代替。</p>
          </div>
        </div>

        <div v-else class="card-body">
          <div class="period-opening-empty"><p>当前没有激活期间，无法展示本期期初。</p></div>
        </div>
      </section>
    </div>
  </div>
</template>
