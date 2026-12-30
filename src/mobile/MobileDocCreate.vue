<script setup>
import { ref, computed } from 'vue'
import { state, actions } from '../stores/useApp'
import { previewNegativeOH, previewConfirmNegativeOH, negativeTable, qtyToI } from '../core/negative.js'
import { hasWorkUnit, toBaseQty, toWorkQty } from '../core/format.js'
import { snapshotView, formView, diffDocument } from '../core/diff.js'

const props = defineProps({ doc: { type: Object, default: null } })
const emit = defineEmits(['close', 'created'])

const isActive = x => x.active === undefined || x.active === true || Number(x.active) === 1
const editing = computed(() => !!props.doc)

// 手机端只开两种单：入库单（供应商）/ 出库单（客户）。其余类型仍走桌面。
const docType = ref(props.doc?.doc_type === 'CKD' ? 'CKD' : 'RKD')
const locId = ref(props.doc?.loc_id ?? '')
const partnerId = ref(props.doc?.partner_id ?? '')
const locText = ref(props.doc ? (state.locations.find(l => Number(l.id) === Number(props.doc.loc_id))?.name || '') : '')
const partnerText = ref(props.doc ? (state.partners.find(p => Number(p.id) === Number(props.doc.partner_id))?.name || '') : '')
const note = ref(props.doc?.note || '')
// 手机编辑不支持改链接；原样带回已有链接，避免 updateDraft 把 null 当成「清空链接」。
const originalLinkDocId = props.doc?.link_doc_id ?? null
const lines = ref(props.doc
  ? props.doc.lines.map(l => {
      const s = state.skus.find(x => Number(x.id) === Number(l.sku_id))
      return {
        sku_id: l.sku_id,
        text: s?.name || `商品 ${l.sku_id}`,
        qty: String(l.qty ?? ''),
        qty_work: s && hasWorkUnit(s) ? toWorkQty(l.qty, 'base', s) : ''
      }
    })
  : [blankLine()])
if (!lines.value.length) lines.value = [blankLine()]
const openIdx = ref(-1)
let blurTimer = null
const locOpen = ref(false)
const partnerOpen = ref(false)
let locBlurTimer = null
let partnerBlurTimer = null

function blankLine () {
  return { sku_id: '', text: '', qty: '', qty_work: '' }
}

const isRkd = computed(() => docType.value === 'RKD')
const partnerKind = computed(() => isRkd.value ? 'supplier' : 'customer')
const partnerLabel = computed(() => isRkd.value ? '供应商' : '客户')

function setType (t) {
  if (editing.value) return
  if (docType.value === t) return
  docType.value = t
  partnerId.value = ''
  partnerText.value = ''
}

const activeCatIds = computed(() => new Set(state.categories.filter(isActive).map(c => Number(c.id))))
// 与桌面开单同口径：停用商品 / 停用类别下的商品不参与开单
const activeSkus = computed(() => state.skus.filter(s =>
  !s.deleted_at && isActive(s) && (s.category_id == null || activeCatIds.value.has(Number(s.category_id)))))
const activeLocs = computed(() => state.locations.filter(isActive))
// 编辑草稿时原单可能引用已停用的库位 / 往来单位，需把它们补回候选，保证能原样保存
const locOptions = computed(() => {
  const list = activeLocs.value.slice()
  if (locId.value && !list.some(l => Number(l.id) === Number(locId.value))) {
    const cur = state.locations.find(l => Number(l.id) === Number(locId.value))
    if (cur) list.unshift(cur)
  }
  return list
})
const partnerOptions = computed(() => {
  const list = state.partners.filter(p => p.kind === partnerKind.value && isActive(p))
  if (partnerId.value && !list.some(p => Number(p.id) === Number(partnerId.value))) {
    const cur = state.partners.find(p => Number(p.id) === Number(partnerId.value))
    if (cur) list.unshift(cur)
  }
  return list
})

const skuOf = l => state.skus.find(s => Number(s.id) === Number(l.sku_id)) || null
const unitOf = l => skuOf(l)?.unit || ''
const workUnitOf = l => {
  const s = skuOf(l)
  return s && hasWorkUnit(s) ? String(s.work_unit).trim() : ''
}

const frozenSet = computed(() => new Set((state.frozen_loc_ids || []).map(Number)))
const isFrozenLoc = id => frozenSet.value.has(Number(id))
const frozenHint = computed(() => !!locId.value && isFrozenLoc(locId.value))

// 库位 / 往来单位联想：按名称或编码命中；输入为空时列出全部候选
const locHits = computed(() => {
  const kw = locText.value.trim().toLowerCase()
  return locOptions.value.filter(l => !kw ||
    String(l.name || '').toLowerCase().includes(kw) || String(l.code || '').toLowerCase().includes(kw))
})
const partnerHits = computed(() => {
  const kw = partnerText.value.trim().toLowerCase()
  return partnerOptions.value.filter(p => !kw ||
    String(p.name || '').toLowerCase().includes(kw) || String(p.code || '').toLowerCase().includes(kw))
})

function openLoc () {
  if (editing.value) return
  locOpen.value = true; partnerOpen.value = false; openIdx.value = -1
}
function closeLocSoon () {
  clearTimeout(locBlurTimer)
  locBlurTimer = setTimeout(() => { locOpen.value = false }, 160)
}
function onLocInput () {
  if (editing.value) return
  locId.value = ''; locOpen.value = true
}
function pickLoc (l) {
  if (editing.value) return
  locId.value = l.id; locText.value = l.name; locOpen.value = false
}

function openPartner () { partnerOpen.value = true; locOpen.value = false; openIdx.value = -1 }
function closePartnerSoon () {
  clearTimeout(partnerBlurTimer)
  partnerBlurTimer = setTimeout(() => { partnerOpen.value = false }, 160)
}
function onPartnerInput () { partnerId.value = ''; partnerOpen.value = true }
function pickPartner (p) { partnerId.value = p.id; partnerText.value = p.name; partnerOpen.value = false }

// 商品联想：与余额/流水页一致——只按商品名称匹配，不搜编码和规格
function hitsOf (l) {
  const kw = String(l.text || '').trim().toLowerCase()
  if (!kw) return []
  return activeSkus.value.filter(s => String(s.name || '').toLowerCase().includes(kw)).slice(0, 20)
}

function openSku (i) {
  if (blurTimer) { clearTimeout(blurTimer); blurTimer = null }
  locOpen.value = false
  partnerOpen.value = false
  openIdx.value = i
}
// 点击下拉项时会先触发 blur，延迟关闭让点击落得下去
function closeSkuSoon () {
  if (blurTimer) clearTimeout(blurTimer)
  blurTimer = setTimeout(() => { openIdx.value = -1 }, 160)
}
function onSkuInput (i, v) {
  const l = lines.value[i]
  l.text = v
  l.sku_id = ''
  openIdx.value = i
}
function pickSku (i, s) {
  const l = lines.value[i]
  l.sku_id = s.id
  l.text = s.name
  if (hasWorkUnit(s) && l.qty) l.qty_work = toWorkQty(l.qty, 'base', s)
  openIdx.value = -1
}

function onBaseInput (i, v) {
  const l = lines.value[i]
  l.qty = v
  const s = skuOf(l)
  if (s && hasWorkUnit(s)) l.qty_work = toWorkQty(v, 'base', s)
}
function onWorkInput (i, v) {
  const l = lines.value[i]
  l.qty_work = v
  l.qty = toBaseQty(v, 'work', skuOf(l))
}

function addLine () { lines.value.push(blankLine()) }
function removeLine (i) { lines.value.splice(i, 1) }

// 改动判定用初始快照：编辑一张没动过的草稿，返回时不该弹「放弃修改」
const snapshot = () => JSON.stringify({
  docType: docType.value,
  locId: locId.value, locText: locText.value,
  partnerId: partnerId.value, partnerText: partnerText.value,
  note: note.value,
  lines: lines.value.map(l => ({ sku_id: l.sku_id, qty: l.qty, qty_work: l.qty_work }))
})
const baseline = ref(snapshot())
const dirty = computed(() => snapshot() !== baseline.value)

async function requestClose () {
  if (dirty.value) {
    const yes = await actions.confirmDialog({
      title: '放弃这张单据？', danger: true,
      message: '已填写的内容不会保存。',
      confirmText: '放弃', cancelText: '继续填写'
    })
    if (!yes) return
  }
  emit('close')
}

const viewCtx = () => ({ skus: state.skus, partners: state.partners, locations: state.locations, documents: state.documents })
const locNameOf = id => state.locations.find(l => Number(l.id) === Number(id))?.name || ''

// 可用库存预检：
// - 出库草稿保存即扣可用库存，直接按出库口径预检；
// - 入库草稿只影响「待入库」，确认时才把整单每行（正数入库、负数冲销）的净额转入可用库存；
//   因此按确认口径合计整单有符号数量，再看当前可用库存加净增量是否仍为负。
function negativeRows (payload, oldPayload) {
  if (payload.doc_type !== 'RKD') return previewNegativeOH(payload, state.balance, oldPayload)
  // 入库草稿只影响待入库数量，确认时才把整单各行（含正负冲销）的净额转入可用库存。
  // 必须与确认口径一致：先按商品×库位合计整单有符号数量，再判断 当前OH + 净增量 是否仍为负。
  // 原草稿尚未确认、从未影响过可用库存，因此无需冲回 oldPayload。
  return previewConfirmNegativeOH(payload, state.balance)
}

// 编辑保存前把「本次 vs 上一次」的改动摆给用户核对；没有改动就不进保存。
async function confirmDiff (payload) {
  const diff = diffDocument(snapshotView(props.doc, viewCtx()), formView(payload, viewCtx(), props.doc.doc_no))
  const oldLoc = locNameOf(props.doc.loc_id)
  const newLoc = locNameOf(payload.loc_id)
  if (oldLoc !== newLoc) diff.fields.unshift({ key: 'loc', label: '库位', before: oldLoc || '—', after: newLoc || '—' })
  if (!diff.changed) { actions.notify('info', '没有任何改动，无需保存'); return false }
  const rows = diff.lines.map(l => [
    { text: l.sku_name || l.label },
    { text: l.type === 'added' ? '0' : l.before },
    { text: l.type === 'removed' ? '0' : l.after }
  ])
  return actions.confirmDialog({
    title: `确认修改 ${props.doc.doc_no}？`,
    message: '请核对本次改动，确认后保存。',
    detail: diff.fields.map(f => `${f.label}：${f.before} → ${f.after}`),
    table: rows.length ? { headers: ['商品名称', '修改前数量', '修改后数量'], numFrom: 1, rows } : null,
    confirmText: '保存修改', cancelText: '返回检查'
  })
}

async function submit () {
  if (state.busy) return
  // 完全空白的行直接丢掉；只填了半截的行留到下面报错
  const kept = lines.value.filter(l => l.sku_id || String(l.qty || '').trim() || String(l.qty_work || '').trim() || String(l.text || '').trim())
  if (!kept.length) { actions.notify('error', '请先添加商品明细'); return }
  const problems = []
  if (!locId.value) problems.push(locText.value.trim() ? '库位需从联想列表中选择' : '未选择库位')
  else if (isFrozenLoc(locId.value)) problems.push('库位已冻结（存在草稿盘点单），请换库位')
  if (!partnerId.value) problems.push(partnerText.value.trim() ? `${partnerLabel.value}需从联想列表中选择` : `未选择${partnerLabel.value}`)
  kept.forEach((l, i) => {
    if (!l.sku_id) problems.push(`第 ${i + 1} 行未选择商品`)
    else if (qtyToI(l.qty) === 0) problems.push(`第 ${i + 1} 行数量未填或为 0`)
  })
  if (problems.length) {
    actions.notify('error', `还有 ${problems.length} 处需要修改`, problems)
    return
  }

  const payload = {
    ...(editing.value ? { expected_version: Number(props.doc.version) } : {}),
    // 编辑态类型与库位锁定；即使控件状态被意外改写，也只提交原单头的值。
    doc_type: editing.value ? props.doc.doc_type : docType.value,
    loc_id: editing.value ? Number(props.doc.loc_id) : Number(locId.value),
    to_loc_id: null,
    partner_id: Number(partnerId.value),
    link_doc_id: editing.value ? originalLinkDocId : null,
    stocktake_id: null,
    note: note.value.trim(),
    lines: kept.map(l => ({ sku_id: Number(l.sku_id), qty: String(l.qty).trim() }))
  }
  const oldPayload = editing.value
    ? { doc_type: props.doc.doc_type, loc_id: props.doc.loc_id, to_loc_id: props.doc.to_loc_id, lines: props.doc.lines }
    : null
  if (editing.value) {
    const ok = await confirmDiff(payload)
    if (!ok) return
  }
  const negatives = negativeRows(payload, oldPayload)
  if (negatives.length) {
    const isRkd = payload.doc_type === 'RKD'
    const yes = await actions.confirmDialog({
      title: isRkd
        ? `确认后仍有 ${negatives.length} 条负库存`
        : `本次${editing.value ? '修改' : '录入'}会产生 ${negatives.length} 条负库存`,
      message: isRkd
        ? '这张入库单确认后，以下商品 × 库位的可用库存仍会是负数（已按整单各行正负数量合计）。系统只提示、不禁止保存，工作台会持续提示。'
        : '已放开「货未到先开单」：这些商品 × 库位的可用库存会变成负数。系统只提示、不禁止保存，工作台会持续提示，后续出库要留意可用库存。',
      table: negativeTable(negatives, { skus: state.skus, locations: state.locations }),
      confirmText: '仍然保存', cancelText: '返回修改', danger: true
    })
    if (!yes) return
  }
  const out = editing.value
    ? await actions.updateDoc(props.doc.id, payload)
    : await actions.createDoc(payload)
  if (out) emit('created', editing.value ? { ...out, id: props.doc.id } : out)
}
</script>

<template>
  <div class="m-dc">
    <div class="m-list-head">
      <button class="m-btn ghost small" @click="requestClose">← 返回</button>
      <span class="m-spacer"></span>
      <span v-if="editing" class="m-hint" style="margin:0">{{ doc.doc_no }}</span>
    </div>

    <div class="m-subtabs">
      <button :class="{ active: docType === 'RKD' }" :disabled="editing" @click="setType('RKD')">入库单</button>
      <button :class="{ active: docType === 'CKD' }" :disabled="editing" @click="setType('CKD')">出库单</button>
    </div>
    <p v-if="editing" class="m-hint" style="margin:-4px 0 10px">编辑草稿时不可修改单据类型和库位；如需更换，请返回后重新开单。</p>

    <div class="m-card">
      <div class="m-field">
        <label>库位 <em class="req">*</em></label>
        <div class="m-suggest-wrap">
          <input v-model="locText" class="m-dc-input" type="text" placeholder="搜库位名称 / 编码"
                 :disabled="editing"
                 @focus="openLoc" @input="onLocInput" @blur="closeLocSoon" />
          <div v-if="locOpen && locHits.length" class="m-suggest">
            <button v-for="l in locHits" :key="l.id" class="m-suggest-item"
                    :disabled="isFrozenLoc(l.id)" @click="pickLoc(l)">
              {{ l.name }}<span class="m-dc-spec">{{ [l.code, isActive(l) ? '' : '停用', isFrozenLoc(l.id) ? '已冻结' : ''].filter(Boolean).join(' · ') }}</span>
            </button>
          </div>
        </div>
        <p v-if="frozenHint" class="m-hint">该库位已生成盘点单并冻结，此单会被服务端拒绝，请换库位。</p>
      </div>
      <div class="m-field">
        <label>{{ partnerLabel }} <em class="req">*</em></label>
        <div class="m-suggest-wrap">
          <input v-model="partnerText" class="m-dc-input" type="text" :placeholder="`搜${partnerLabel}名称 / 编码`"
                 @focus="openPartner" @input="onPartnerInput" @blur="closePartnerSoon" />
          <div v-if="partnerOpen && partnerHits.length" class="m-suggest">
            <button v-for="p in partnerHits" :key="p.id" class="m-suggest-item" @click="pickPartner(p)">
              {{ p.name }}<span class="m-dc-spec">{{ [p.code, isActive(p) ? '' : '停用'].filter(Boolean).join(' · ') }}</span>
            </button>
          </div>
        </div>
      </div>
      <div class="m-field" style="margin-bottom:0">
        <label>备注</label>
        <input v-model="note" class="m-dc-input" type="text" placeholder="选填" />
      </div>
    </div>

    <div class="m-sec-title">明细 <small>{{ lines.length }} 行</small></div>
    <div class="m-card m-dc-lines">
      <div v-for="(l, i) in lines" :key="i" class="m-dc-line">
        <div class="m-dc-line-head">
          <span>第 {{ i + 1 }} 行</span>
          <button v-if="lines.length > 1" class="m-dc-del" @click="removeLine(i)">删除</button>
        </div>
        <div class="m-suggest-wrap">
          <input :value="l.text" class="m-dc-input" type="text" placeholder="搜商品名称"
                 @focus="openSku(i)" @input="onSkuInput(i, $event.target.value)" @blur="closeSkuSoon" />
          <div v-if="openIdx === i && hitsOf(l).length" class="m-suggest">
            <button v-for="s in hitsOf(l)" :key="s.id" class="m-suggest-item" @click="pickSku(i, s)">
              {{ s.name }}<span v-if="s.spec" class="m-dc-spec">{{ s.spec }}</span>
            </button>
          </div>
        </div>
        <div class="m-dc-qrow">
          <label class="m-dc-qbox">
            <input :value="l.qty" class="m-dc-input" type="text" inputmode="decimal" placeholder="数量"
                   @input="onBaseInput(i, $event.target.value)" />
            <em v-if="unitOf(l)">{{ unitOf(l) }}</em>
          </label>
          <label v-if="workUnitOf(l)" class="m-dc-qbox">
            <input :value="l.qty_work" class="m-dc-input" type="text" inputmode="decimal" placeholder="换算"
                   @input="onWorkInput(i, $event.target.value)" />
            <em>{{ workUnitOf(l) }}</em>
          </label>
        </div>
      </div>
      <button class="m-btn wide" style="margin-top:10px" @click="addLine">＋ 添加一行</button>
    </div>

    <p class="m-dc-rule"><strong>保存后：</strong>{{ editing ? '仍需确认过账；系统会先冲回原单的库存影响，再重新施加。' : '草稿为待确认状态，需管理员确认后才会过账。' }}</p>
    <div class="m-dc-savebar">
      <button class="m-btn primary wide" :disabled="state.busy" @click="submit">{{ editing ? '保存修改' : '保存草稿' }}</button>
    </div>
  </div>
</template>
