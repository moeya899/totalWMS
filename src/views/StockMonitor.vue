<script setup>
// ============================================================
// 库存监控（v0.15）：为「商品 × 库位」设最低库存量，可支配量不高于阈值即在首页提示。
// 告警口径（v1.0.31 需求方 2026-12-08）：可支配量 = 可用库存 + 待入库数量。
// 已分配数量对应已录入未确认的出库单，货物已有归属、且已从可用库存中扣减，不再重复计入。
// 出库单录入时已从可用库存扣减，已分配数量只表示「实物仍在现场、账面已扣」。
// 本模块是纯配置：只写 stock_monitor 一张表，绝不触碰库存 / 流水 / 单据。
// ============================================================
import { reactive, ref, computed } from 'vue'
import ComboSelect from '../components/ComboSelect.vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import { businessDateTime } from '../core/time.js'
import InfoTip from '../components/InfoTip.vue'

const form = reactive({ sku_id: '', loc_id: '', min_qty: '' })
const editId = ref('')
const editQty = ref('')
const formRef = ref(null)

const liveSkus = computed(() => state.skus.filter(s => !s.deleted_at))
const skuOptions = computed(() => [
  { value: '', label: '请选择商品' },
  ...liveSkus.value.map(s => ({
    value: s.id,
    label: `${s.code} ${s.name}${s.spec ? ' ' + s.spec : ''}`,
    sub: `${s.unit || '—'} · ${s.active ? '在售' : '停用'}`,
    keywords: `${s.code} ${s.name} ${s.spec}`
  }))
])
const locOptions = computed(() => [
  { value: '', label: '请选择库位' },
  ...state.locations.map(l => ({ value: l.id, label: l.name, sub: l.code, keywords: `${l.code} ${l.name}` }))
])

const rows = computed(() => state.monitor_rows || [])
const alertRows = computed(() => rows.value.filter(r => r.alert))
const normalRows = computed(() => rows.value.filter(r => !r.alert))
const monitoredKeys = computed(() => new Set(rows.value.map(r => `${r.sku_id}|${r.loc_id}`)))

const keyOf = r => `${r.sku_id}|${r.loc_id}`
function exists (skuId, locId) { return monitoredKeys.value.has(`${skuId}|${locId}`) }

async function addMonitor () {
  const skuId = Number(form.sku_id || 0)
  const locId = Number(form.loc_id || 0)
  if (!skuId) return actions.notify('error', '请选择商品')
  if (!locId) return actions.notify('error', '请选择库位')
  if (String(form.min_qty).trim() === '') return actions.notify('error', '请填写最低库存量')
  if (!/^\d+(\.\d{1,4})?$/.test(String(form.min_qty).trim())) return actions.notify('error', '最低库存量须为非负数，最多 4 位小数')
  if (exists(skuId, locId)) return actions.notify('error', '该商品在此库位已设监控，请直接在列表中修改')
  const ok = await actions.setMonitor({ sku_id: skuId, loc_id: locId, min_qty: String(form.min_qty).trim() })
  if (ok) { form.sku_id = ''; form.min_qty = ''; form.loc_id = '' }
}

function startEdit (r) { editId.value = keyOf(r); editQty.value = r.min }
function cancelEdit () { editId.value = ''; editQty.value = '' }
async function saveEdit (r) {
  const v = String(editQty.value).trim()
  if (!/^\d+(\.\d{1,4})?$/.test(v)) return actions.notify('error', '最低库存量须为非负数，最多 4 位小数')
  const ok = await actions.setMonitor({ sku_id: r.sku_id, loc_id: r.loc_id, min_qty: v })
  if (ok) cancelEdit()
}

async function remove (r) {
  const yes = await actions.confirmDialog({
    title: '取消库存监控',
    message: `确定取消「${r.sku_name}」在 ${r.loc_name} 的最低库存量监控吗？`,
    detail: ['只删除这条监控配置；库存、流水、历史单据一律不动。'],
    confirmText: '取消监控', danger: true
  })
  if (yes) await actions.removeMonitor({ sku_id: r.sku_id, loc_id: r.loc_id })
}

function goDashboard () { actions.go('dashboard') }
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2>库存监控 <InfoTip place="right" :width="380">为商品在指定库位设置最低库存量。可支配量 = 可用库存 + 待入库数量（已录入未确认的入库单，含在途货）；已分配数量货已有归属，不计入。可支配量 ≤ 最低库存量即提示不足。</InfoTip></h2>
      </div>
      <div class="row">
        <span class="tag tag-amber" v-if="alertRows.length">{{ alertRows.length }} 项低于阈值</span>
        <span class="tag tag-green" v-else>全部正常</span>
        <button class="btn" @click="goDashboard">返回工作台</button>
      </div>
    </div>

    <div class="card" v-if="isAdmin" ref="formRef" style="margin-bottom:14px">
      <div class="card-head"><h3>新增监控</h3><span class="sub"><InfoTip place="left">按「商品 × 库位」设置；请先选择库位。</InfoTip></span></div>
      <div class="card-body">
        <div class="filter-bar">
          <div class="field"><label>商品</label><ComboSelect v-model="form.sku_id" :options="skuOptions" placeholder="选择商品（可输入编码/名称联想）" /></div>
          <div class="field"><label>库位</label><ComboSelect v-model="form.loc_id" :options="locOptions" :searchable="false" /></div>
          <div class="field"><label>最低库存量（最小销售单元，最多 4 位小数）</label><input v-model="form.min_qty" inputmode="decimal" placeholder="例如 20 或 0.5" @keyup.enter="addMonitor" /></div>
          <button class="btn primary" @click="addMonitor">添加监控</button>
        </div>
      </div>
    </div>
    <div class="notice info" v-else>观察者为只读账号，无法新增或修改监控配置。</div>

    <div class="card">
      <div class="card-head">
        <h3>监控清单 <InfoTip place="left">监控阈值是配置，不是库存：不写流水、不参与守恒、不进盘点。取消监控只删除这一条配置，历史单据与库存余额不变。</InfoTip></h3>
        <span class="sub">{{ rows.length }} 项</span>
      </div>
      <div class="card-body tight scroll" style="max-height:620px">
        <table class="sticky-table sticky-last">
          <thead>
            <tr>
              <th>状态</th><th>库位</th><th>商品</th><th class="col-low">规格</th><th class="col-low">单位</th>
              <th class="num">可用库存</th><th class="num">已分配数量</th><th class="num">待入库数量</th><th class="num">可支配量</th>
              <th class="num">最低库存量</th><th class="num">缺口</th><th class="col-low">设置时间</th><th v-if="isAdmin">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="keyOf(r)" :class="r.alert ? 'row-alert' : ''">
              <td>
                <span v-if="r.alert" class="tag tag-amber">不足</span>
                <span v-else class="tag tag-green">正常</span>
              </td>
              <td>{{ r.loc_name }}</td>
              <td><strong>{{ r.sku_name }}</strong> <span class="muted">{{ r.sku_code }}</span></td>
              <td class="muted col-low">{{ r.spec }}</td>
              <td class="muted col-low">{{ r.unit }}</td>
              <td class="num">{{ r.oh }}</td>
              <td class="num">{{ r.so }}</td>
              <td class="num">{{ r.po }}</td>
              <td class="num"><strong :class="r.alert ? 'neg' : ''">{{ r.avail }}</strong></td>
              <td class="num">
                <template v-if="editId === keyOf(r)">
                  <input v-model="editQty" inputmode="decimal" style="width:96px" @keyup.enter="saveEdit(r)" />
                </template>
                <template v-else><strong>{{ r.min }}</strong></template>
              </td>
              <td class="num" :class="r.alert ? 'neg' : ''">{{ r.alert ? r.gap : '—' }}</td>
              <td class="muted col-low">{{ businessDateTime(r.updated_at) || '—' }}</td>
              <td v-if="isAdmin">
                <template v-if="editId === keyOf(r)">
                  <button class="btn small primary" @click="saveEdit(r)">保存</button>
                  <button class="btn small" @click="cancelEdit">取消</button>
                </template>
                <template v-else>
                  <button class="btn small" @click="startEdit(r)">改阈值</button>
                  <button class="btn small danger" @click="remove(r)">取消监控</button>
                </template>
              </td>
            </tr>
            <tr v-if="!rows.length"><td colspan="12" class="empty">还没有监控项。用上方表单给指定商品和库位设置最低库存量。</td></tr>
          </tbody>
        </table>
      </div>
    </div>

  </div>
</template>
