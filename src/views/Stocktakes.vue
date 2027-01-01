<script setup>
import { reactive, ref, computed, watch } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import DocNoLink from '../components/DocNoLink.vue'
import { qtyClass, STATUS_CLASS } from '../core/format.js'
import { downloadBytes } from '../api/index.js'
import { workbookToBytes, buildStocktakeWorkbook, parseCountedPaste } from '../core/excel.js'
import InfoTip from '../components/InfoTip.vue'
import ComboSelect from '../components/ComboSelect.vue'

const counted = reactive({})
const pasteOpen = ref(false)
const pasteText = ref('')
const pasteMsg = ref('')
// 需求1：建单时默认跳过 0 库存商品
const skipZero = ref(true)
// 需求2：添加商品弹窗
const addOpen = ref(false)
const addSkuId = ref('')
const addMsg = ref('')

const selectedLocId = computed(() => state.stocktake_loc_id || state.locations[0]?.id || null)
const cards = computed(() => state.locations.map(loc => {
  const take = state.documents.find(d => d.doc_type === 'PDD' && d.loc_id === loc.id &&
    d.period_id === state.period?.id && ['draft', 'confirmed'].includes(d.status))
  const pending = state.documents.filter(d => d.status === 'draft' && d.doc_type !== 'PDD' &&
    d.period_id === state.period?.id &&
    (d.loc_id === loc.id || d.lines.some(l => l.loc_id === loc.id || l.to_loc_id === loc.id || l.line_loc_id === loc.id)))
  const pools = state.balance.filter(b => b.loc_id === loc.id && (b.po_i !== 0 || b.so_i !== 0))
  return { loc, take, pending, pools, frozen: state.frozen_loc_ids.includes(loc.id) }
}))
const selected = computed(() => cards.value.find(c => c.loc.id === selectedLocId.value) || cards.value[0])
const take = computed(() => selected.value?.take || null)
const confirmedCount = computed(() => cards.value.filter(c => c.take?.status === 'confirmed').length)
const blockCount = computed(() => selected.value ? selected.value.pending.length + selected.value.pools.length + (!state.period ? 1 : 0) : 0)

function skuOf (id) { return state.skus.find(s => s.id === id) || {} }
function initCounted () {
  Object.keys(counted).forEach(k => delete counted[k])
  for (const l of take.value?.lines || []) counted[l.id] = l.counted_qty ?? ''
}
watch(() => take.value?.id, initCounted, { immediate: true })

function diffOf (l) {
  const v = counted[l.id]
  if (v === '' || v == null) return null
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  return Number((n - (l.book_qty_i ?? 0) / 10000).toFixed(4))
}
const filledCount = computed(() => (take.value?.lines || []).filter(l => counted[l.id] !== '' && counted[l.id] != null).length)
const diffTotal = computed(() => (take.value?.lines || [])
  .reduce((s, l) => s + (diffOf(l) ?? 0), 0))
const changed = computed(() => (take.value?.lines || []).some(l => {
  const v = counted[l.id] === '' || counted[l.id] == null ? null : Number(counted[l.id])
  const saved = l.counted_qty_i == null ? null : l.counted_qty_i / 10000
  return v !== saved
}))

async function select (locId) {
  const id = Number(locId)
  if (id === Number(selectedLocId.value)) return
  if (changed.value) {
    const saveFirst = await actions.confirmDialog({
      title: '当前库位有未保存的实盘数',
      message: '切换库位前是否先保存当前盘点单的实盘数？',
      detail: ['「保存并切换」会先保存再切换库位', '「不保存」后还会再确认一次是否放弃修改'],
      confirmText: '保存并切换', cancelText: '不保存'
    })
    if (saveFirst) {
      const ok = await saveCounted()
      if (!ok) return
      state.stocktake_loc_id = id
      return
    }
    const discard = await actions.confirmDialog({
      title: '放弃未保存的实盘数并切换库位？', danger: true,
      message: '当前盘点单有尚未保存的修改，切换库位后这些修改将丢失。',
      confirmText: '放弃并切换', cancelText: '留在此处'
    })
    if (!discard) return
  }
  state.stocktake_loc_id = id
}
function readyToTake (c) { return !c.take && c.pending.length === 0 && c.pools.length === 0 && !!state.period }

async function createTake () {
  const c = selected.value
  if (!c) return
  const cb = { label: '不盘点库存为 0 的商品（默认勾选）', value: skipZero.value }
  const yes = await actions.confirmDialog({
    title: `为「${c.loc.name}」创建盘点单？`, danger: true,
    message: '创建瞬间会把该库位当前账面数固化为快照，并硬冻结该库位：直到这张盘点单删除或下一期间开启前，禁止任何新录单。',
    detail: ['该库位本期间所有单据必须已确认或悬置', '待入库数量 / 已分配数量必须为 0', '一张盘点单只盘一个库位，确认后不可反确认'],
    checkbox: cb,
    confirmText: '创建并冻结库位', cancelText: '取消'
  })
  if (!yes) return
  skipZero.value = !!cb.value // v-model 直接改的是这个对象，取消时也同步用户最后的勾选
  // 勾选了跳过 0 库存 → 二次告知，用户可取消终止建单
  if (skipZero.value) {
    const go = await actions.confirmDialog({
      title: '确认不盘点 0 库存商品？', danger: true,
      message: '你选择了不盘点库存为 0 的商品，这些商品都不会在盘点单上出现（但是仍可以手工录入）。',
      detail: ['账面为 0 但实物存在的商品，建单后可用「添加商品」补入', '取消则回到库位选择，不会创建盘点单'],
      confirmText: '确定（开始盘点）', cancelText: '取消'
    })
    if (!go) return
  }
  const ok = await actions.createStocktake({ loc_id: c.loc.id, skip_zero: skipZero.value })
  if (ok) initCounted()
}
async function saveCounted () {
  if (!take.value) return
  const missing = take.value.lines.filter(l => counted[l.id] === '' || counted[l.id] == null)
  if (missing.length) {
    const yes = await actions.confirmDialog({
      title: `还有 ${missing.length} 个商品未录实盘数`,
      message: '留空会被保存为「未录」，确认盘点时服务端会拒绝。可以继续保存，稍后再补。',
      confirmText: '仍然保存', cancelText: '返回补录'
    })
    if (!yes) return
  }
  const ok = await actions.saveStocktake(take.value.id, { expected_version: Number(take.value.version), counted: { ...counted } })
  if (ok) initCounted()
  return !!ok
}
async function confirmTake () {
  const t = take.value
  if (!t) return
  // 未保存修改优先提示：先保存再确认，不必弹确认框
  if (changed.value) {
    actions.notify('error', '实盘数有未保存的修改，请先点「保存实盘数」再确认盘点')
    return
  }
  const missing = t.lines.filter(l => counted[l.id] === '' && l.counted_qty_i == null).length
  const negHere = (state.balance || []).filter(b => Number(b.loc_id) === Number(t.loc_id) && b.oh_i < 0)
  if (missing) {
    // 有商品未录实盘数：服务端必拒。只给单按钮提示，强制回去检查，不摆一个点了也没用的「确认盘点」。
    await actions.confirmDialog({
      title: `还不能确认 ${t.doc_no}`, danger: true, singleButton: true, severity: 'warning',
      message: `还有 ${missing} 个商品未录实盘数，确认会被系统拒绝。请先补齐实盘数并保存，再点「确认盘点」。`,
      detail: [
        `差异合计 ${diffTotal.value}（按当前录入值估算）`,
        '账面为 0 但实物存在的商品，可用「添加商品」补入后再录',
        ...(negHere.length ? [`⚠ 该库位已有 ${negHere.length} 条可用库存为负，确认差额后仍保留`] : [])
      ],
      confirmText: '返回检查', cancelText: ''
    })
    return
  }
  const yes = await actions.confirmDialog({
    title: `确认盘点 ${t.doc_no}？`, danger: true,
    message: '盘点单一经确认不可反确认、不可修改。系统会自动生成盘点调整单记录账实差额，并作为下一期间的期初来源。',
    detail: [
      '全部商品已录实盘数',
      `差异合计 ${diffTotal.value}（按当前录入值估算）`,
      ...(negHere.length ? [`⚠ 该库位已有 ${negHere.length} 条可用库存为负，确认差额后仍保留，工作台会持续提示`] : [])
    ],
    confirmText: '确认盘点', cancelText: '再检查一下'
  })
  if (!yes) return
  await actions.confirmStocktake(t.id)
}

async function addSku () {
  const t = take.value
  if (!t || t.status !== 'draft') return
  const sid = Number(addSkuId.value)
  if (!sid) { addMsg.value = '请先选择一个商品'; return }
  // 前端先查重，给出即时反馈；后端还有一道校验
  if (t.lines.some(l => Number(l.sku_id) === sid)) { addMsg.value = '该商品已在本盘点单上，不能重复添加'; return }
  const ok = await actions.saveStocktake(t.id, { expected_version: Number(t.version), add_skus: [sid] })
  if (ok) {
    addMsg.value = ''
    addSkuId.value = ''
    addOpen.value = false
    initCounted()
  }
}
function openAdd () {
  // addSku 成功后会 initCounted() 从服务端重建 counted，未保存的实盘数会被冲掉。
  // 先挡一道，让用户保存后再添加，避免静默丢数据。
  if (changed.value) {
    actions.notify('error', '请先点「保存实盘数」再添加商品，否则未保存的实盘数会丢失')
    return
  }
  addMsg.value = ''; addSkuId.value = ''; addOpen.value = true
}
// 可添加 = 未软删 且 不在当前盘点单上。构造 ComboSelect 的联想选项：
// label 显示「编码 · 名称」，sub 显示规格，keywords 让编码/名称/规格都能搜到。
const addableSkus = computed(() => {
  const onList = new Set((take.value?.lines || []).map(l => Number(l.sku_id)))
  return state.skus
    .filter(s => !s.deleted_at && !onList.has(Number(s.id)))
    .map(s => ({
      value: s.id,
      label: `${s.code} · ${s.name}`,
      sub: s.spec || '无规格',
      keywords: `${s.code} ${s.name} ${s.spec || ''}`
    }))
})
async function deleteTake () {
  const t = take.value
  if (!t) return
  const yes = await actions.confirmDialog({
    title: `删除草稿盘点单 ${t.doc_no}？`, danger: true,
    message: '删除后该库位立即解冻，可以重新录单。只可删除未确认的草稿盘点单。',
    confirmText: '删除并解冻', cancelText: '取消'
  })
  if (yes) await actions.removeStocktake(t.id)
}
async function exportTake () {
  const t = take.value
  if (!t) return
  try {
    const wb = buildStocktakeWorkbook(t, { skus: state.skus, locations: state.locations })
    await downloadBytes(workbookToBytes(wb), `盘点实盘数-${t.doc_no}.xlsx`)
    actions.notify('ok', `已导出 ${t.doc_no}：可用于线下核对或存档`)
  } catch (e) {
    actions.notify('error', `导出失败：${e?.message || '未知错误'}`)
  }
}
function applyPaste () {
  const { matched, errors } = parseCountedPaste(pasteText.value, state.skus)
  let applied = 0
  for (const m of matched) {
    const line = (take.value?.lines || []).find(l => l.sku_id === m.sku_id)
    if (line) { counted[line.id] = m.qty; applied++ }
    else errors.push(`商品 ${m.sku_id} 不在这张盘点单的范围内`)
  }
  pasteMsg.value = `匹配 ${applied} 行${errors.length ? `；${errors.length} 处问题：${errors.slice(0, 4).join('；')}` : '，已填入右侧表格（记得点保存）'}`
}
function fillBookQty () {
  for (const l of take.value?.lines || []) counted[l.id] = l.book_qty ?? '0'
  actions.notify('ok', '已把账面快照填入实盘数（盘点无差异的场景可在现场核对后再改）')
}
</script>

<template>
  <div>
    <div class="page-head">
      <div><h2>盘点工作台 <InfoTip place="right" :width="400">一张盘点单只盘一个库位；每个启用库位本期都须有一张已确认盘点单。支持从 Excel 粘贴实盘数、导出 Excel 存档。创建盘点单须：①本库位本期单据均已确认或悬置；②待入库数量、已分配数量均为 0；③本库位尚无盘点单。创建即固化账面快照并硬冻结库位；冻结期间快照恒定有效，无需确认时二次核对。</InfoTip></h2></div>
      <div class="row">
        <span class="tag tag-blue">{{ confirmedCount }} / {{ cards.length }} 个库位已确认</span>
      </div>
    </div>

    <div class="card stk-anchor-card">
      <div class="card-head">
        <h3>关期锚定完整性 <InfoTip place="left" :width="420">每个启用库位须有一张已确认盘点单（实盘数可为 0），否则拒绝关期。绿色 = 已确认盘点单；黄色 = 尚无已确认盘点单（没有盘点单，或只有草稿尚未确认）。期间中途新增的库位也必须补一张已确认盘点单。</InfoTip></h3>
        <span class="sub">{{ confirmedCount === cards.length ? '全部库位已确认，可以进入「期间」页结账' : `已确认 ${confirmedCount} / ${cards.length}，尚缺 ${cards.length - confirmedCount} 张` }}</span>
      </div>
      <div class="card-body">
        <div v-if="cards.length" class="stk-anchor-list" role="list" aria-label="各库位盘点单状态">
          <span
            v-for="c in cards" :key="c.loc.id" role="listitem"
            class="tag stk-anchor-chip"
            :class="c.take?.status === 'confirmed' ? 'tag-green' : 'tag-amber'"
            :title="c.take?.status === 'confirmed' ? '已确认盘点单' : (c.take ? '已有盘点草稿，尚未确认' : '尚无盘点单')"
          >{{ c.take?.status === 'confirmed' ? '✓ ' : '' }}{{ c.loc.name }}<template v-if="c.take && c.take.status !== 'confirmed'">（草稿）</template></span>
        </div>
        <div v-else class="muted">暂无启用库位</div>
      </div>
    </div>

    <div class="workspace">
      <!-- 左：库位导航 -->
      <div class="loc-rail">
        <div class="rail-head">库位（{{ cards.length }}）</div>
        <div v-for="c in cards" :key="c.loc.id" :class="['loc-item', { active: c.loc.id === selectedLocId }]" @click="select(c.loc.id)">
          <div class="loc-name">{{ c.loc.name }}</div>
          <div class="loc-meta">
            <span class="muted">{{ c.loc.code }}</span>
            <span v-if="c.take?.status === 'confirmed'" class="tag tag-green">已确认</span>
            <span v-else-if="c.take" class="tag tag-amber">草稿</span>
            <span v-else-if="c.frozen" class="tag tag-amber">已冻结</span>
            <span v-else-if="readyToTake(c)" class="tag tag-blue">可盘点</span>
            <span v-else class="tag tag-gray">待处理</span>
          </div>
        </div>
      </div>

      <!-- 右：全宽操作区 -->
      <div class="take-main" v-if="selected">
        <template v-if="!take">
          <div class="card">
            <div class="card-head"><h3>{{ selected.loc.name }} · 尚未创建盘点单</h3><span class="sub">{{ selected.loc.code }}</span></div>
            <div class="card-body">
              <div v-if="readyToTake(selected)" class="notice info">该库位本期间单据已结清，待入库数量 / 已分配数量均为 0，可以创建盘点单。</div>
              <div v-else class="blocker-panel stocktake-blockers">
                <div class="blocker-lead">
                  <span class="blocker-mark" aria-hidden="true">!</span>
                  <div>
                    <strong>暂不能盘点「{{ selected.loc.name }}」：还有 {{ blockCount }} 项阻塞</strong>
                    <div class="muted">按原因归类，展开即可逐项处理；处理完刷新后即可建单。</div>
                  </div>
                </div>
                <div class="blocker-groups">
                  <details v-if="selected.pending.length" class="blocker-group" data-tone="warning" :open="selected.pending.length > 0">
                    <summary class="blocker-summary">
                      <span class="blocker-count">{{ selected.pending.length }}</span>
                      <span class="blocker-summary-label">未确认 / 未悬置单据</span>
                      <span class="blocker-desc">本库位本期单据须先结清</span>
                    </summary>
                    <div class="blocker-body">
                      <ul class="blocker-list">
                        <li v-for="d in selected.pending" :key="d.id">
                          <DocNoLink :no="d.doc_no" /><span>未确认 / 未悬置</span>
                        </li>
                      </ul>
                    </div>
                  </details>
                  <details v-if="selected.pools.length" class="blocker-group" data-tone="warning" :open="selected.pending.length === 0">
                    <summary class="blocker-summary">
                      <span class="blocker-count">{{ selected.pools.length }}</span>
                      <span class="blocker-summary-label">库存数量未清零</span>
                      <span class="blocker-desc">待入库数量、已分配数量都须为 0</span>
                    </summary>
                    <div class="blocker-body">
                      <table class="blocker-detail-table">
                        <thead><tr><th>商品</th><th>编码</th><th class="num">待入库数量</th><th class="num">已分配数量</th></tr></thead>
                        <tbody>
                          <tr v-for="(p, i) in selected.pools" :key="i">
                            <td>{{ p.sku_name }}</td><td class="muted">{{ p.sku_code || '—' }}</td>
                            <td class="num">{{ p.po }}</td><td class="num">{{ p.so }}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </details>
                  <details v-if="!state.period" class="blocker-group" data-tone="info" open>
                    <summary class="blocker-summary">
                      <span class="blocker-count">1</span>
                      <span class="blocker-summary-label">当前没有激活的期间</span>
                      <span class="blocker-desc">盘点单必须归属于一个激活期间</span>
                    </summary>
                    <div class="blocker-body"><ul class="blocker-list"><li><span>请先到「期间」确认当前期间状态。</span></li></ul></div>
                  </details>
                </div>
              </div>
              <div class="stocktake-cta-row">
                <button class="btn primary" :disabled="!isAdmin || !readyToTake(selected)" @click="createTake">创建该库位盘点单（并冻结库位）</button>
                <span class="stocktake-cta-hint" :class="{ 'is-blocked': !readyToTake(selected) }">{{ readyToTake(selected) ? '已满足创建条件；创建瞬间固化账面快照并冻结库位。' : `先处理上方的 ${blockCount} 项阻塞，才可创建盘点单。` }}</span>
                <InfoTip place="left" :width="380">创建时默认跳过账面为 0 的商品（可取消勾选）；漏盘的实物可用建单后的「添加商品」补入。账面数在创建瞬间固化为快照。</InfoTip>
              </div>
            </div>
          </div>
        </template>

        <template v-else>
          <div class="take-hero">
            <div>
              <h3>{{ selected.loc.name }} · <DocNoLink :no="take.doc_no" /></h3>
              <div class="row">
                <span :class="STATUS_CLASS[take.status]">{{ take.status_label }}</span>
                <span v-if="selected.frozen" class="tag tag-amber">该库位已硬冻结</span>
                <span class="muted">冻结于 {{ take.created_at_text }}</span>
              </div>
            </div>
            <div class="take-stats">
              <div class="item">商品行<b>{{ take.lines.length }}</b></div>
              <div class="item">已录实盘<b>{{ filledCount }}</b></div>
              <div class="item">差异合计<b :class="qtyClass(String(diffTotal))">{{ diffTotal }}</b></div>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <div class="toolbar" v-if="take.status === 'draft' && isAdmin">
                <button class="btn primary" :disabled="state.busy" @click="saveCounted">保存实盘数</button>
                <button class="btn" :disabled="state.busy" @click="confirmTake">确认盘点</button>
                <InfoTip place="right" :width="360">确认盘点不会直接覆盖余额，而是生成盘点调整单并写可追溯流水；调整后可用库存 = 实盘数，并作为下期期初。悬置单实物仍在现场，点数须计入。</InfoTip>
                <button class="btn" @click="fillBookQty">按账面数填充</button>
                <button class="btn" @click="pasteOpen = !pasteOpen">{{ pasteOpen ? '收起粘贴' : '从 Excel 粘贴' }}</button>
                <button class="btn" @click="exportTake">导出核对文件</button>
                <button class="btn danger" :disabled="state.busy" @click="deleteTake">删除草稿（解冻）</button>
                <button class="btn btn-add-sku" :disabled="state.busy" @click="openAdd">＋ 添加商品</button>
                <InfoTip place="right" :width="360">用于账面为 0 但实物存在的商品；新增行固化当前账面快照，实盘数留空待录，已在单上的商品不能重复添加。</InfoTip>
                <span v-if="changed" class="tag tag-amber">有未保存修改</span>
              </div>
              <div class="toolbar" v-else>
                <button class="btn" @click="exportTake">导出本单（Excel）</button>
                <span v-if="take.status !== 'confirmed'" class="muted">观察者只读</span>
              </div>
              <span class="sub"><InfoTip place="left">确认后不可反确认；盘点有误请新建盘点调整单红冲。账面快照固化于创建时刻。</InfoTip></span>
            </div>

            <div class="card-body" v-if="pasteOpen && take.status === 'draft' && isAdmin">
              <div class="notice info" style="margin-bottom:10px">从 Excel 复制两列：<b>商品编码（或名称） + 实盘数</b>，含表头也可以，直接粘贴到下面。支持 4 位小数；空白行跳过。</div>
              <div class="paste-area"><textarea v-model="pasteText" placeholder="商品编码&#9;实盘数&#10;SKU001&#9;100&#10;SKU002&#9;49.5"></textarea></div>
              <div class="row" style="margin-top:10px"><button class="btn small primary" @click="applyPaste">解析并填入表格</button><span class="muted">{{ pasteMsg }}</span></div>
            </div>

            <div class="card-body" v-if="addOpen && take.status === 'draft' && isAdmin">
              <div class="row" style="gap:10px; align-items:center">
                <ComboSelect v-model="addSkuId" :options="addableSkus" :search-options="addableSkus"
                  placeholder="输入商品编码或名称联想搜索"
                  empty-text="没有匹配的商品"
                  style="width:340px" />
                <InfoTip place="left" :width="340">输入编码 / 名称 / 规格的一部分即可联想；↑↓ 选择、回车确认。已在盘点单上的商品不会出现在候选中。</InfoTip>
                <button class="btn small primary" :disabled="state.busy || !addSkuId" @click="addSku">加入盘点单</button>
                <button class="btn small ghost" @click="addOpen = false">收起</button>
                <span class="muted">可添加 {{ addableSkus.length }} 个商品</span>
              </div>
              <p v-if="addMsg" class="hint" style="color:var(--danger,#b3541e)">{{ addMsg }}</p>
            </div>

            <div class="card-body tight scroll" style="max-height:620px">
              <table class="big-table">
                <thead><tr>
                  <th>商品编码</th><th>商品名称</th><th>规格</th><th>单位</th>
                  <th class="num">账面快照</th><th class="num" style="width:170px">实际盘点数</th><th class="num">差异</th><th>状态</th>
                </tr></thead>
                <tbody>
                  <tr v-for="l in take.lines" :key="l.id" :class="{ 'row-diff': diffOf(l) !== null && diffOf(l) !== 0 }">
                    <td><code>{{ skuOf(l.sku_id).code }}</code></td>
                    <td><strong>{{ skuOf(l.sku_id).name }}</strong></td>
                    <td class="muted">{{ skuOf(l.sku_id).spec }}</td>
                    <td class="muted">{{ skuOf(l.sku_id).unit }}</td>
                    <td class="num">{{ l.book_qty }}</td>
                    <td class="num">
                      <input v-if="take.status === 'draft' && isAdmin" v-model="counted[l.id]" :class="qtyClass(counted[l.id])" placeholder="留空 = 未录（不得为负）" />
                      <strong v-else :class="qtyClass(l.counted_qty)">{{ l.counted_qty ?? '未录' }}</strong>
                    </td>
                    <td :class="['num', qtyClass(String(diffOf(l) ?? (l.counted_qty_i == null ? 0 : (l.counted_qty_i - l.book_qty_i) / 10000)))]">
                      {{ diffOf(l) === null ? (l.counted_qty_i == null ? '—' : (l.counted_qty_i - l.book_qty_i) / 10000) : diffOf(l) }}
                    </td>
                    <td>
                      <span v-if="diffOf(l) === 0 || (diffOf(l) === null && l.counted_qty_i === l.book_qty_i)" class="tag tag-green">相符</span>
                      <span v-else-if="diffOf(l) !== null || l.counted_qty_i != null" class="tag tag-amber">有差异</span>
                      <span v-else class="tag tag-gray">未录</span>
                    </td>
                  </tr>
                  <tr v-if="!take.lines.length"><td colspan="8" class="empty">该库位没有启用商品</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </template>
      </div>
    </div>

  </div>
</template>
