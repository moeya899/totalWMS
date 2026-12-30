<script setup>
// 结账开期：本页只保留「结账并开启新期间」一个模块；上一期间悬置单的转期入口收在同一模块内。
import { ref, computed } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import DocNoLink from '../components/DocNoLink.vue'
import InfoTip from '../components/InfoTip.vue'
import { STATUS_CLASS, localInputToIso, localInputValue } from '../core/format.js'
import { businessNowIso } from '../core/time.js'
import { groupClosingBlockers } from '../core/closeBlockers.js'

const endAtLocal = ref('')
const note = ref('')
// 业务日期框按上海墙上时间显示；上界取服务端对齐、单调推进的当前时刻，后端仍是最终裁判。
const maxEndLocal = computed(() => {
  void state.server_time // 每次服务端快照更新后重新读取当前时刻
  return localInputValue(businessNowIso())
})
const prevSuspended = computed(() => state.documents.filter(d => d.status === 'suspended' && d.period_id !== state.period?.id))
const blockerGroups = computed(() => groupClosingBlockers(state.closing_blockers))

function goStocktake (locName) {
  const loc = state.locations.find(l => l.name === locName)
  if (loc) state.stocktake_loc_id = loc.id
  actions.go('stocktakes')
}

async function checkout () {
  if (state.busy) return
  const payload = { note: note.value || '' }
  if (endAtLocal.value) {
    const iso = localInputToIso(endAtLocal.value)
    if (iso) payload.end_at = iso
  }
  const periodId = state.period?.id
  const confirmedTakes = state.documents.filter(d =>
    d.doc_type === 'PDD' && d.status === 'confirmed' && d.period_id === periodId).length
  const endText = payload.end_at
    ? `${String(endAtLocal.value).replace('T', ' ')}（上海时间）`
    : '点击确认时的当前时刻'
  const yes = await actions.confirmDialog({
    title: '确认结账并开启下一期间？', danger: true,
    message: '结账会关闭当前期间并冻结期初；开启新期间后不可撤销、不能补录。',
    detail: [
      `当前期间：第 ${state.period?.seq ?? '—'} 期`,
      `已确认盘点单：${confirmedTakes} 张（共 ${state.locations.length} 个库位）`,
      `期间结束时刻：${endText}`,
      `新期间备注：${note.value.trim() || '（无）'}`,
      '一个事务内完成：关期 → 冻结期初 → 建新期 → 锚定盘点单 → 解冻各库位'
    ],
    confirmText: '确认结账', cancelText: '再看看'
  })
  if (!yes) return
  const ok = await actions.openPeriod(payload)
  if (ok) { endAtLocal.value = ''; note.value = '' }
}

async function transfer (d) {
  if (state.busy) return
  const fromSeq = state.periods.find(p => Number(p.id) === Number(d.period_id))?.seq ?? '—'
  const yes = await actions.confirmDialog({
    title: `转期 ${d.doc_no} 到当前期间？`, danger: true,
    message: '转期会改单据所属期间并重新施加录入时的库存影响，请确认不会重复计数。',
    detail: [
      `单号：${d.doc_no}（${d.type_label}）`,
      `第 ${fromSeq} 期 → 第 ${state.period?.seq ?? '—'} 期`,
      '将写入 transfer_reapply 流水重新施加原库存影响，原流水不删除',
      '实物已在上一期实盘中计入期初；转期只把单据迁入本期并重施影响'
    ],
    confirmText: '确认转期', cancelText: '取消'
  })
  if (!yes) return
  await actions.transfer(d.id)
}
</script>

<template>
  <div class="period-page period-close-page">
    <div class="page-head">
      <div>
        <h2>结账开期 <InfoTip place="right">每期从上次结账开新期起，到下次结账止；期初在开期时确定，之后不再改动。</InfoTip></h2>
        <p>集中处理期末阻塞检查、结账并开启下一期间；历史与期初锚定依据请到「期间概览」查看。</p>
      </div>
      <span :class="STATUS_CLASS[state.period?.status || 'closed']">{{ state.period ? '激活期间' : '无激活期间' }}</span>
    </div>

    <section class="card period-close-card" data-period-module="close">
      <div class="card-head">
        <h3>结账并开启新期间</h3>
        <span class="sub"><InfoTip place="left" :width="380">显式触发，非自动关闭。一次完成关期、冻结期初、开新期、锚定盘点单和解冻；不会出现旧期已关、新期未建的空档。</InfoTip></span>
      </div>
      <div class="card-body">
        <div v-if="blockerGroups.length" class="blocker-panel">
          <div class="blocker-lead">
            <span class="blocker-mark" aria-hidden="true">!</span>
            <div>
              <strong>暂不能结账：还有 {{ state.closing_blockers.length }} 项阻塞</strong>
              <div class="muted">已按原因分组；展开查看明细并逐项处理。</div>
            </div>
          </div>
          <div class="blocker-groups">
            <details v-for="(g, gi) in blockerGroups" :key="g.key" class="blocker-group" :data-tone="g.tone" :open="gi === 0">
              <summary class="blocker-summary">
                <span class="blocker-count">{{ g.items.length }}</span>
                <span class="blocker-summary-label">{{ g.title }}</span>
                <span class="blocker-desc">{{ g.desc }}</span>
              </summary>
              <div class="blocker-body">
                <table v-if="g.kind === 'pools'" class="blocker-detail-table">
                  <thead><tr><th>商品</th><th>编码</th><th>库位</th></tr></thead>
                  <tbody>
                    <tr v-for="(it, ii) in g.items" :key="ii">
                      <td>{{ it.name }}</td><td class="muted">{{ it.code }}</td><td class="muted">{{ it.loc }}</td>
                    </tr>
                  </tbody>
                </table>
                <ul v-else class="blocker-list">
                  <li v-for="(it, ii) in g.items" :key="ii">
                    <DocNoLink v-if="it.docNo" :no="it.docNo" />
                    <span>{{ it.text }}</span>
                    <button v-if="it.locName" type="button" class="btn-link blocker-item-action" @click="goStocktake(it.locName)">去盘点工作台 →</button>
                  </li>
                </ul>
              </div>
              <div v-if="g.action === 'query'" class="blocker-actions">
                <button type="button" class="btn small" @click="actions.go('query')">到库存查询核对 →</button>
              </div>
            </details>
          </div>
        </div>
        <div v-else class="notice info blocker-empty-ok">✓ 兜底检查通过：各库位均有已确认盘点单、本期单据均已确认或悬置、冻结后无业务流水、盘点单未被改动。</div>

        <div class="field"><label>期间结束时刻 <InfoTip place="left">可修改；留空表示取点击结账按钮时的当前时刻。按上海墙上时间填写；不得早于最后一条库存流水时刻或本期间开始时刻，也不得晚于当前服务端时间。</InfoTip></label>
          <input type="datetime-local" step="1" v-model="endAtLocal" :max="maxEndLocal" />
        </div>
        <div class="field"><label>新期间备注</label><input v-model="note" placeholder="选填，例如「12 月账期」" /></div>

        <div class="period-close-foot">
          <button class="btn primary" :disabled="!isAdmin || state.busy || state.closing_blockers.length || !state.period" @click="checkout">结账并开启下一期间</button>
          <span v-if="!state.period" class="period-close-hint is-blocked">当前没有激活期间，无法结账</span>
          <span v-else-if="state.closing_blockers.length" class="period-close-hint is-blocked">仍有 {{ state.closing_blockers.length }} 项阻塞，处理完上方分组后方可结账</span>
          <span v-else class="period-close-hint">检查通过；提交前还会再次确认。</span>
        </div>

        <div v-if="prevSuspended.length" class="period-transfer-block">
          <div class="period-transfer-head">
            <h4>上一期间悬置单据 · 待转期</h4>
            <span>转期由管理员逐单操作。转期保留单号，重新施加原单据的库存影响且不删除原流水；实物已计入上期期初，不会重复计数。</span>
          </div>
          <div class="scroll">
            <table class="period-transfer-table">
              <thead><tr><th>单号</th><th>类型</th><th>明细</th><th>操作</th></tr></thead>
              <tbody>
                <tr v-for="d in prevSuspended" :key="d.id">
                  <td><DocNoLink :no="d.doc_no" /></td><td>{{ d.type_label }}</td>
                  <td class="muted">{{ d.lines.map(l => `${l.qty}`).join('、') }}</td>
                  <td><button class="btn small primary" :disabled="!isAdmin || state.busy" @click="transfer(d)">转期到当前期间</button></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
