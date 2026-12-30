<script setup>
// 单据详情抬头：单号 + 复制、类型标签、往来单位、状态、紧凑元信息、关联单据、备注。
// 桌面抽屉（Documents.vue）、全局浮层（DocDetailPanel.vue）共用这一份，
// 避免两处各写一遍再慢慢漂移。
import { computed, ref } from 'vue'
import { state, actions } from '../stores/useApp.js'
import DocNoLink from './DocNoLink.vue'
import InfoTip from './InfoTip.vue'

const props = defineProps({
  doc: { type: Object, required: true }
})

const periodSeq = id => state.periods.find(p => p.id === id)?.seq || '—'
const locName = id => state.locations.find(l => Number(l.id) === Number(id))?.name || (id ? `#${id}` : '—')

// 往来单位：入库是供应商、出库是客户，这个区分不能丢，但也不必重复写「客户」两个大字的标签
const partnerKindLabel = computed(() => {
  const k = props.doc.partner_kind
  return k === 'supplier' ? '供应商' : k === 'customer' ? '客户' : ''
})

// 只有入库/出库必须有往来单位；盘点单、盘点调整单、转换单、调货单本来就没有，
// 给它们渲染一行大字「未填往来单位」纯属噪音，直接整块不出现。
const PARTNER_REQUIRED = new Set(['RKD', 'CKD'])
const showPartner = computed(() => {
  if (props.doc.partner_name) return true
  return PARTNER_REQUIRED.has(props.doc.doc_type)
})

// 关联单据：本单链接谁、谁链接了本单、绑定的盘点单。都没有就整块不渲染。
//
// v1.0.35 修复：v1.0.32 把这块从「DocNoLink 组件」改成纯文本字符串拼装，
// 单号因此丢失点击能力（以前点单号能跳转详情，改成 span 后就是死字）。
// 现在拆成结构化片段：文字段直接渲染，单号段交给 DocNoLink。
// 片段形状：{ t: 'text', v: '本单链接 ' } | { t: 'doc', v: 'RKD2026...' } | { t: 'sep' }
// 反向关联要同时识别两种真实关系：
//   1) 通用链接：d.link_doc_id 指向本单；
//   2) 盘点调整单绑定：PDTZD.stocktake_id 指向本盘点单（新建调整单的必填项）。
// 旧版只看 link_doc_id，而表单把「绑定盘点单」存在 stocktake_id，导致盘点单看不到被哪些调整单关联。
// 同一张单据即使两个字段都指向本单也只列一次。
const linkedToMe = computed(() => {
  const id = Number(props.doc.id)
  return state.documents.filter(d => {
    if (Number(d.id) === id) return false
    const byLink = d.link_doc_id != null && Number(d.link_doc_id) === id
    const byStocktake = d.doc_type === 'PDTZD' && d.stocktake_id != null && Number(d.stocktake_id) === id
    return byLink || byStocktake
  })
})
const stocktakeNo = computed(() => {
  const id = props.doc.stocktake_id
  if (!id) return null
  return state.documents.find(d => d.id === id)?.doc_no || String(id)
})

// 关联关系片段列表；每一项要么是说明文字，要么是可点击单号。
// 用数组而不是拼好的 HTML，避免 v-html 注入风险。
const relSegments = computed(() => {
  const out = []
  const pushText = v => { if (v) out.push({ t: 'text', v }) }
  const pushDoc = v => { if (v) out.push({ t: 'doc', v }) }
  const pushSep = () => { if (out.length) out.push({ t: 'sep' }) }

  if (props.doc.link_doc_no) {
    pushText('本单链接 ')
    pushDoc(props.doc.link_doc_no)
  }
  if (linkedToMe.value.length) {
    pushSep()
    pushText('被 ')
    linkedToMe.value.forEach((x, i) => {
      pushDoc(x.doc_no)
      if (i < linkedToMe.value.length - 1) pushText('、')
    })
    pushText(' 链接')
  }
  if (stocktakeNo.value) {
    pushSep()
    pushText('绑定盘点单 ')
    pushDoc(stocktakeNo.value)
  }
  return out
})

// 库位：调货单是双库位；转换单没有整单库位（每行各自指定），不能显示 #null。
const locText = computed(() => {
  const d = props.doc
  if (d.doc_type === 'ZHD') return '按行指定'
  if (d.doc_type === 'DHD' && d.to_loc_id) return `${locName(d.loc_id)} → ${locName(d.to_loc_id)}`
  return locName(d.loc_id)
})

import { businessDateKey, currentBusinessDateKey } from '../core/time.js'
// 完整时间用于「单据信息」区（参考版式那里显示到秒）
const fullTime = t => (t || '').trim()

/**
 * 相对日期胶囊（今天 / 昨天 / 前天 / N天前）——参考版式里的时间徽标。
 * 「今天」以服务端 server_time 为准（服务器与本机时钟可能不同步），缺失才退回本机。
 * 只比年月日，不比时分秒，且统一折算到上海时区，避免 UTC 与本地错位导致差一天。
 */
function dayDiff (t) {
  if (!t) return null
  const dayKey = businessDateKey(t)
  const todayKey = currentBusinessDateKey(state.server_time || undefined)
  if (!dayKey || !todayKey) return null
  // 两个业务日都是 Shanghai 自然日的纯日期；按 UTC 日历日求差只为避开浏览器时区。
  return Math.round((Date.parse(`${todayKey}T00:00:00Z`) - Date.parse(`${dayKey}T00:00:00Z`)) / 86400000)
}
function relDay (t) {
  const n = dayDiff(t)
  if (n == null) return ''
  if (n === 0) return '今天'
  if (n === 1) return '昨天'
  if (n === 2) return '前天'
  if (n < 0) return ''
  return `${n}天前`
}
// 胶囊配色：今天绿色、昨天琥珀、前天及更早赭红（与每日报告的胶囊同一套语义）
const relClass = t => {
  const n = dayDiff(t)
  if (n == null || n < 0) return ''
  return n === 0 ? 'rel-today' : n === 1 ? 'rel-yest' : n === 2 ? 'rel-2ago' : 'rel-old'
}
// 关联单据合并成一句：都没有就显示「无」，与参考版式的「链接关系：无」一致
// （片段拼装见上方 relSegments，单号要保留点击跳转能力）

// 复制单号：线上是 HTTP 裸 IP，navigator.clipboard 在非安全上下文直接 undefined，
// 必须准备 execCommand 兜底，否则点了毫无反应。
const copied = ref(false)
let copyTimer = null
async function copyNo () {
  const text = props.doc.doc_no || ''
  let ok = false
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      ok = true
    }
  } catch { ok = false }
  if (!ok) {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.top = '-1000px'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      ok = document.execCommand('copy')
      document.body.removeChild(ta)
    } catch { ok = false }
  }
  if (ok) {
    copied.value = true
    clearTimeout(copyTimer)
    copyTimer = setTimeout(() => { copied.value = false }, 1600)
  } else {
    actions.notify('error', `复制失败，请手动选中单号：${text}`)
  }
}
</script>

<template>
  <div class="dd-head">
    <!-- ① 抬头：类型名（黑色大字，不做彩色胶囊——它是标题不是标签）+ 单号 + 复制 -->
    <div class="dd-titlebar">
      <div class="dd-title-left">
        <h2 class="dd-title">{{ doc.type_label }}</h2>
        <span v-if="doc.auto_generated" class="tag tag-blue">系统生成</span>
      </div>
      <span class="dd-head-actions"><slot name="actions" /></span>
    </div>
    <div class="dd-idrow">
      <DocNoLink :no="doc.doc_no" />
      <button class="dd-copy" :class="{ done: copied }" type="button"
              :title="copied ? '已复制' : '复制单号'" @click.stop="copyNo">
        <svg viewBox="0 0 10 10" width="9" height="9" aria-hidden="true">
          <rect x="3.2" y="0.9" width="5.9" height="5.9" rx="1" fill="none" stroke="currentColor" stroke-width="1.2" />
          <path d="M6.8 8.2v.4a1 1 0 0 1-1 1H1.9a1 1 0 0 1-1-1V4.7a1 1 0 0 1 1-1h.4"
                fill="none" stroke="currentColor" stroke-width="1.2" />
        </svg>
        <span>{{ copied ? '已复制' : '复制单号' }}</span>
      </button>
    </div>

    <!-- ② 概览卡：往来单位 / 库位 / 状态，三栏浅灰底（参考版式的顶部概览） -->
    <hr class="dd-rule" />
    <div class="dd-overview">
      <div class="ov-item">
        <div class="ov-label">{{ showPartner ? (partnerKindLabel || '往来单位') : '类型' }}</div>
        <div class="ov-value">
          <template v-if="showPartner">
            <span class="ov-main" :class="{ empty: !doc.partner_name }">{{ doc.partner_name || '未填往来单位' }}</span>
          </template>
          <template v-else>
            <span class="ov-main muted">{{ doc.type_label }}明细</span>
          </template>
        </div>
      </div>
      <div class="ov-item">
        <div class="ov-label">库位</div>
        <div class="ov-value"><span class="ov-main">{{ locText }}</span></div>
      </div>
      <div class="ov-item">
        <div class="ov-label">单据状态</div>
        <div class="ov-value">
          <span :class="[doc.status === 'confirmed' ? 'dd-status ok' : doc.status === 'draft' ? 'dd-status wait' : doc.status === 'suspended' ? 'dd-status hold' : 'dd-status off']">
            <i class="ov-dot"></i>{{ doc.status_label }}
          </span>
          <InfoTip v-if="doc.status === 'confirmed'" place="left" :width="330">
            已确认单据不可修改、不可删除。如需更正：另开一张单据并链接本单，用负数行冲销；
            盘点错误则新建绑定上期盘点单的盘点调整单。
          </InfoTip>
          <InfoTip v-else-if="doc.status === 'suspended'" place="left" :width="330">
            已悬置：实物在现场、系统内视作不存在，录入时的库存影响已被反向流水冲回。
            悬置不可取消，只能转期到当前激活期间后重新施加。
          </InfoTip>
          <InfoTip v-else-if="doc.status === 'draft'" place="left" :width="330">
            草稿已影响库存（录入即生效）。确认后即锁定，不可再改删；
            悬置可整体撤回，删除则作废留痕。
          </InfoTip>
        </div>
      </div>
    </div>

    <!-- ③ 单据信息：带边框的圆角块，两列网格 + 分隔线（参考版式） -->
    <div class="dd-section">
      <h4 class="dd-section-title">单据信息</h4>
      <div class="dd-info">
        <div class="dd-info-grid">
          <div class="dd-info-cell">
            <div class="dd-info-label">
              归属期间
              <InfoTip place="left" :width="300">期间按单据归属划分，与单号里的时间戳无关。确认后才进入该期间的账。</InfoTip>
            </div>
            <div class="dd-info-value">第 {{ periodSeq(doc.period_id) }} 期</div>
          </div>
          <div class="dd-info-cell">
            <div class="dd-info-label">链接关系</div>
            <div class="dd-info-value">
              <template v-if="relSegments.length">
                <span class="rel-line">
                  <template v-for="(s, i) in relSegments" :key="i">
                    <DocNoLink v-if="s.t === 'doc'" :no="s.v" />
                    <span v-else-if="s.t === 'sep'" class="rel-sep">；</span>
                    <template v-else>{{ s.v }}</template>
                  </template>
                </span>
              </template>
              <span v-else class="muted">无</span>
            </div>
          </div>
        </div>
        <!-- 创建时间 / 确认时间合成一行横向排列（需求方 2026-12-09「稍微紧凑一点」）：
             原本各占一格、上下两行，白吃了整行高度；横向排既省高度又不丢信息。 -->
        <div class="dd-info-grid">
          <div class="dd-info-cell span2">
            <div class="dd-info-label">时间</div>
            <div class="dd-info-times">
              <span class="dd-tseg">
                <span class="dd-tseg-k">创建</span>
                <span class="dd-tseg-v">{{ fullTime(doc.created_at_text) || '—' }}</span>
                <span v-if="relDay(doc.created_at)" class="dd-rel-day" :class="relClass(doc.created_at)">{{ relDay(doc.created_at) }}</span>
              </span>
              <span class="dd-tseg">
                <span class="dd-tseg-k">确认</span>
                <template v-if="doc.confirmed_at_text && doc.confirmed_at_text !== '—'">
                  <span class="dd-tseg-v">{{ fullTime(doc.confirmed_at_text) }}</span>
                  <span v-if="relDay(doc.confirmed_at)" class="dd-rel-day" :class="relClass(doc.confirmed_at)">{{ relDay(doc.confirmed_at) }}</span>
                </template>
                <span v-else class="dd-tseg-v muted">未确认</span>
              </span>
            </div>
          </div>
        </div>
        <div v-if="doc.note" class="dd-info-note">
          <div class="dd-info-label">备注</div>
          <div class="dd-note-text">{{ doc.note }}</div>
        </div>
      </div>
    </div>
  </div>
</template>
