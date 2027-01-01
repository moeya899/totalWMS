<script setup>
import { computed, ref, defineAsyncComponent, onMounted, onBeforeUnmount } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import DocNoLink from '../components/DocNoLink.vue'
import InfoTip from '../components/InfoTip.vue'
import NavIcon from '../components/NavIcon.vue'
import { STATUS_CLASS } from '../core/format.js'
import { groupClosingBlockers } from '../core/closeBlockers.js'
import { businessDateTime } from '../core/time.js'

// 每日报告窗口按需加载：只有点开时才下载 Canvas 渲染代码，不拖慢工作台首屏
const DailyReportDialog = defineAsyncComponent(() => import('../components/DailyReportDialog.vue'))
const reportOpen = ref(false)

const poolRows = computed(() => state.balance.filter(b => b.po_i || b.oh_i || b.so_i))
const poolIssue = computed(() => poolRows.value.filter(b => b.po_i !== 0 || b.so_i !== 0).length)
// v0.18：负库存口径统一为「只看可用库存」。待入库 / 已分配 为负数属正常冲销，不重复报。
const negRows = computed(() => state.balance.filter(b => b.oh_i < 0).length)
const negativeRows = computed(() => state.negative_rows || [])
// v0.15 库存监控，v1.0.31 改口径（需求方 2026-12-08）：
// 判据 = 可支配量 = 可用库存 + 待入库数量（已分配数量货已有归属，不计入），<= 阈值即在首页提示。
// 为什么不直接用「可用库存」：新定义里可用库存不含在途货，在途多的商品会天天误报。
const alertRows = computed(() => (state.monitor_rows || []).filter(m => m.alert))
const blockerGroups = computed(() => groupClosingBlockers(state.closing_blockers))
// OSS 异地备份：工作台展示每日备份日报（无改动跳过也展示，需管理员点确认才消失）+ 恢复演练提醒。
const ossStatus = ref(null)
const ossAcking = ref({})
let ossTimer = null
const pendingOssDaily = computed(() => ossStatus.value?.daily?.pending || [])
const drillNotice = computed(() => ossStatus.value?.drill?.notice || null)
async function loadOssStatus () {
  const out = await actions.ossBackupStatus()
  if (out && out.ok) ossStatus.value = out
}
async function ackOssDaily (date) {
  if (!isAdmin.value || ossAcking.value[date]) return
  ossAcking.value = { ...ossAcking.value, [date]: true }
  try {
    const out = await actions.ackOssDaily(date)
    if (out) await loadOssStatus()
  } finally {
    ossAcking.value = { ...ossAcking.value, [date]: false }
  }
}
onMounted(() => {
  loadOssStatus()
  ossTimer = setInterval(loadOssStatus, 60000)
})
onBeforeUnmount(() => { if (ossTimer) clearInterval(ossTimer) })
function fmtOssTime (s) { return s ? (businessDateTime(s) || String(s)) : '—' }
const OSS_STAGE_LABEL = { gate: '变更核对', dump: '数据库备份', upload: '加密上传 OSS', backup: '备份', exec: '执行脚本', cleanup: '清理临时明文' }
function ossDailyClass (r) {
  if (r.status === 'error') return 'error'
  if (r.status === 'partial') return 'warn'
  if (r.status === 'ok') return 'success'
  return 'info'
}
function ossDailyText (r) {
  const e = r.lastError || {}
  const why = e.message ? `${OSS_STAGE_LABEL[e.stage] || e.stage || '备份'}：${e.message}` : ''
  if (r.status === 'error') {
    return `今日 OSS 备份失败 ${r.errorCount} 次${r.backupCount ? `（此前成功 ${r.backupCount} 次）` : ''}${e.at ? `；最近一次 ${fmtOssTime(e.at)}` : ''}。原因：${why || '未知错误'}`
  }
  if (r.status === 'partial') {
    return `今日部分 OSS 备份失败：成功 ${r.backupCount} 次、失败 ${r.errorCount} 次${r.lastSuccessAt ? `；最近成功 ${fmtOssTime(r.lastSuccessAt)}` : ''}${e.at ? `；最近错误 ${fmtOssTime(e.at)}` : ''}。最近错误原因：${why || '未知错误'}`
  }
  if (r.status === 'ok') {
    return `今日有改动，已成功备份到 OSS ${r.backupCount} 次${r.skipCount ? `，无改动跳过 ${r.skipCount} 次` : ''}；最近成功 ${fmtOssTime(r.lastSuccessAt)}${r.latestBackupName ? `，备份 ${r.latestBackupName}` : ''}`
  }
  if (r.status === 'skipped') {
    return `今日数据库无写入变化，未生成新的 OSS 备份（已检查并跳过 ${r.skipCount} 次，最近检查 ${fmtOssTime(r.lastAttemptAt)}）${r.lastSkip?.message ? `。${r.lastSkip.message}` : ''}`
  }
  return `今日尚无 OSS 备份记录（最近更新 ${fmtOssTime(r.updatedAt)}）。`
}
function scrollToSection (id) {
  if (typeof document === 'undefined') return
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}
function goStocktake (locName) {
  const loc = state.locations.find(l => l.name === locName)
  if (loc) state.stocktake_loc_id = loc.id
  actions.go('stocktakes')
}
</script>

<template>
  <div class="workbench">
    <!-- 工作台只做两件事：把需要处理的事放在最前，再给中性的运营指标。品牌表达留在登录页。 -->
    <section class="wb-head" aria-label="工作台头部">
      <div class="wb-title">
        <h1>工作台</h1>
        <p class="wb-context">
          <span v-if="state.period">第 {{ state.period.seq }} 期正在运行</span>
          <span class="wb-meta">共 {{ poolRows.length }} 条库存记录<InfoTip place="right" :width="360">库存余额来自「流水 + 余额同事务双写」。不同商品单位不换算，因此这里只统计条目数，不把箱与提相加。</InfoTip></span>
        </p>
      </div>
      <div class="wb-tools">
        <button v-if="alertRows.length" class="btn primary" @click="scrollToSection('wb-stock-alerts')">查看库存不足（{{ alertRows.length }}）</button>
        <button v-else-if="negRows > 0" class="btn primary" @click="scrollToSection('wb-negative-alerts')">查看负库存（{{ negRows }}）</button>
        <button class="btn wb-report" @click="reportOpen = true">生成每日报告<InfoTip place="left" :width="400">每日报告把四样内容合成一张图片：① 今日出货详情（按司机分组）；② 待发货；③ 库存不足商品；④ 成品仓库存。只读查询，不改任何数据。</InfoTip></button>
        <button class="btn" @click="actions.go('query')">查看库存</button>
      </div>
    </section>

    <DailyReportDialog v-if="reportOpen" @close="reportOpen = false" />

    <div v-if="state.db_recovery_notice" class="notice" :class="state.db_recovery_notice.level === 'ok' ? 'info' : 'warn'" style="margin-bottom:16px">
      {{ state.db_recovery_notice.text }}
    </div>
    <div v-if="state.clock_warning" class="notice warn" style="margin-bottom:16px">
      {{ state.clock_warning.text }}
    </div>

    <div v-if="drillNotice" class="notice" :class="drillNotice.level === 'error' ? 'error' : 'warn'" style="margin-bottom:16px">
      <strong>{{ drillNotice.title }}</strong>：{{ drillNotice.message }}
    </div>

    <div v-if="pendingOssDaily.length" class="card" id="wb-oss-daily">
      <div class="card-head">
        <h3><NavIcon inline name="warning" /> OSS 异地备份日报 <InfoTip place="left" :width="430">每天汇总 OSS 备份通道：有改动才备份，无改动跳过也会显示；管理员点「确认」后该日日报才消失。当天若出现更严重的备份错误，会重新出现。</InfoTip></h3>
        <span class="sub">{{ pendingOssDaily.length }} 天待确认</span>
      </div>
      <div class="card-body">
        <div v-for="r in pendingOssDaily" :key="r.date" class="notice" :class="ossDailyClass(r)" style="margin-bottom:10px; display:flex; gap:12px; align-items:flex-start; justify-content:space-between">
          <div style="min-width:0; white-space:pre-wrap; word-break:break-word; line-height:1.7">
            <strong>OSS 备份日报 · {{ r.date }}</strong><br>
            <span>{{ ossDailyText(r) }}</span>
          </div>
          <button v-if="isAdmin" class="btn small" :disabled="!!ossAcking[r.date]" @click="ackOssDaily(r.date)">{{ ossAcking[r.date] ? '确认中…' : '确认' }}</button>
          <span v-else class="sub" style="white-space:nowrap">仅管理员可确认</span>
        </div>
      </div>
    </div>

    <div class="card wb-alert-card is-warning" id="wb-stock-alerts" v-if="alertRows.length">
      <div class="card-head">
        <h3><NavIcon inline name="warning" /> 库存不足提示 <InfoTip place="left">可支配量 = 可用库存 + 待入库数量（含在途货）；已分配数量已有归属，不重复计入。可支配量 ≤ 最低库存量即提示不足。</InfoTip></h3>
        <span class="sub">{{ alertRows.length }} 项可支配量已不高于最低库存量</span>
      </div>
      <div class="card-body tight scroll" style="max-height:300px">
        <table>
          <thead><tr><th>库位</th><th>商品</th><th class="num">可支配量</th><th class="num">最低库存量</th><th class="num">缺口</th></tr></thead>
          <tbody>
            <tr v-for="r in alertRows" :key="`${r.sku_id}|${r.loc_id}`" class="row-alert">
              <td>{{ r.loc_name }}</td>
              <td><strong>{{ r.sku_name }}</strong> <span class="muted">{{ r.sku_code }}</span></td>
              <td class="num neg"><strong>{{ r.avail }}</strong></td>
              <td class="num">{{ r.min }}</td>
              <td class="num neg">{{ r.gap }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card wb-alert-card is-danger" id="wb-negative-alerts" v-if="negativeRows.length">
      <div class="card-head">
        <h3><NavIcon inline name="warning" /> 负库存提示（可用库存 &lt; 0） <InfoTip place="left">只看可用库存是否为负；待入库数量 / 已分配数量为负属正常冲销，不重复提示。负库存源于货未到先开单或盘亏，补货入库确认后自动转正。</InfoTip></h3>
        <span class="sub">{{ negativeRows.length }} 条 <InfoTip place="left">允许「货未到先开单」，但后续出库要留意。</InfoTip></span>
      </div>
      <div class="card-body tight scroll" style="max-height:300px">
        <table>
          <thead><tr><th>库位</th><th>商品</th><th class="num">可用库存</th><th class="num">待入库数量</th><th class="num">已分配数量</th></tr></thead>
          <tbody>
            <tr v-for="r in negativeRows" :key="`${r.sku_id}|${r.loc_id}`" class="row-alert">
              <td>{{ r.loc_name }}</td>
              <td><strong>{{ r.sku_name }}</strong> <span class="muted">{{ r.spec }} · {{ r.unit }}</span></td>
              <td class="num neg"><strong>{{ r.oh }}</strong></td>
              <td class="num">{{ r.po }}</td>
              <td class="num">{{ r.so }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="grid stats wb-kpis">
      <div class="stat"><div class="label">激活期间 <InfoTip>同一时间只有一个激活期间。</InfoTip></div><div class="value">第 {{ state.period?.seq || '—' }} 期</div></div>
      <div class="stat"><div class="label">库存条目 商品×库位 <InfoTip>含待入库数量 / 可用库存 / 已分配数量 任一非零。</InfoTip></div><div class="value">{{ poolRows.length }}</div></div>
      <div class="stat" :class="{ 'is-warning': poolIssue > 0 }"><div class="label">未清条目 <InfoTip>待入库数量 / 已分配数量 不为 0 的条目，盘点前必须清零。</InfoTip></div><div class="value">{{ poolIssue }}</div></div>
      <div class="stat" :class="{ 'is-warning': state.frozen_loc_ids.length > 0 }"><div class="label">冻结库位 <InfoTip>盘点单生成后禁止新录单。</InfoTip></div><div class="value">{{ state.frozen_loc_ids.length }}</div></div>
      <div class="stat" :class="{ 'is-danger': state.suspended_count > 0 }"><div class="label">悬置单据 <InfoTip>实物在现场、系统内视作不存在。</InfoTip></div><div class="value">{{ state.suspended_count }}</div></div>
      <div class="stat" :class="{ 'is-danger': negRows > 0 }"><div class="label">负库存条目 <InfoTip>可用库存小于 0：货未到先开单或盘亏。</InfoTip></div><div class="value">{{ negRows }}</div></div>
    </div>

    <div class="card">
        <div class="card-head">
          <h3>关期兜底检查 <InfoTip place="left">结账前自动复核：各库位须有已确认盘点单、本期单据均已确认或悬置、冻结点后无业务流水。</InfoTip></h3>
          <button type="button" class="btn small" @click="actions.go('period-close')">到结账开期处理 →</button>
        </div>
        <div class="card-body">
          <div v-if="!blockerGroups.length" class="notice info" style="margin-bottom:0">✓ 无阻塞项：各库位均有已确认盘点单、本期单据均已确认或悬置、冻结点后无业务流水。</div>
          <div v-else class="blocker-panel">
            <div class="blocker-lead">
              <span class="blocker-mark" aria-hidden="true">!</span>
              <div><strong>还有 {{ state.closing_blockers.length }} 项待处理</strong><div class="muted">已按原因分组；展开可看明细或直达处理入口。</div></div>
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
                    <tbody><tr v-for="(it, ii) in g.items" :key="ii"><td>{{ it.name }}</td><td class="muted">{{ it.code }}</td><td class="muted">{{ it.loc }}</td></tr></tbody>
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
        </div>
    </div>

    <div class="card" v-if="state.documents.filter(d => d.status === 'suspended').length">
      <div class="card-head"><h3>悬置单据待办 <InfoTip place="left">展示上一期间 / 本期间被悬置的单据；悬置单实物在现场、系统账面视作不存在。</InfoTip></h3></div>
      <div class="card-body tight">
        <table>
          <thead><tr><th>单号</th><th>类型</th><th>归属期间</th><th>状态</th><th>说明</th><th></th></tr></thead>
          <tbody>
            <tr v-for="d in state.documents.filter(x => x.status === 'suspended')" :key="d.id">
              <td><DocNoLink :no="d.doc_no" /></td><td>{{ d.type_label }}</td>
              <td>第 {{ state.periods.find(p => p.id === d.period_id)?.seq }} 期</td>
              <td><span :class="STATUS_CLASS[d.status]">{{ d.status_label }}</span></td>
              <td class="muted">{{ d.period_id !== state.period?.id ? '待转期到当前期间' : '本期待下一期间开启后转期' }}</td>
              <td><button class="btn small" @click="actions.go('documents')">处理</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
