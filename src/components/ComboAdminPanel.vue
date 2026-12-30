<script setup>
// 商品组合模式管理面板（v0.23）：唯一的新建 / 改动入口，只放在「基础资料 → 商品组合模式」。
// 模式存在后端 product_combo 表：admin 可增删改，observer 只读。
// 只存商品 sku_id，不存名称快照——商品停用或调整后模式自动跟随主表。
import { computed, ref } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import InfoTip from './InfoTip.vue'

const editing = ref(false)
const isNew = ref(true)
const editId = ref(null)
const nameInput = ref('')
const picked = ref([])

const isActive = x => x.active === undefined || x.active === true || Number(x.active) === 1
const grouped = computed(() => {
  const map = new Map()
  for (const s of state.skus.filter(x => !x.deleted_at && isActive(x))) {
    const key = s.category_id == null ? '未分类' : (state.categories.find(c => Number(c.id) === Number(s.category_id))?.name || '未分类')
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(s)
  }
  return [...map.entries()].map(([name, skus]) => ({ name, skus }))
})
// 商品多时按名称 / 编码 / 规格过滤，避免在一长串里翻找
const searchText = ref('')
const filteredGrouped = computed(() => {
  const kw = searchText.value.trim().toLowerCase()
  if (!kw) return grouped.value
  return grouped.value
    .map(g => ({ ...g, skus: g.skus.filter(s => `${s.name} ${s.code} ${s.spec || ''}`.toLowerCase().includes(kw)) }))
    .filter(g => g.skus.length)
})
function setGroup (g, on) {
  const ids = new Set(g.skus.map(s => Number(s.id)))
  if (on) {
    for (const id of ids) if (!picked.value.some(x => Number(x) === id)) picked.value.push(id)
  } else {
    picked.value = picked.value.filter(x => !ids.has(Number(x)))
  }
}
const catName = id => state.categories.find(c => Number(c.id) === Number(id))?.name || '未分类'
const modeName = id => state.combos.find(c => Number(c.id) === Number(id))?.name || `#${id}`
// 列表页按类别分行展示模式里的商品，避免一长串文本挤在一起
const comboGroups = c => {
  const map = new Map()
  for (const raw of c.sku_ids) {
    const s = state.skus.find(x => Number(x.id) === Number(raw))
    const key = s?.category_id == null ? '未分类' : catName(s.category_id)
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(s?.name || `#${raw}`)
  }
  return [...map.entries()].map(([cat, names]) => ({ cat, names }))
}
function toggleSku (id) {
  const i = picked.value.findIndex(x => Number(x) === Number(id))
  if (i >= 0) picked.value.splice(i, 1)
  else picked.value.push(Number(id))
}

function openNew () {
  editing.value = true; isNew.value = true; editId.value = null
  nameInput.value = ''; picked.value = []
}
function openEdit (c) {
  editing.value = true; isNew.value = false; editId.value = c.id
  nameInput.value = c.name
  picked.value = [...c.sku_ids]
}
async function save () {
  const name = nameInput.value.trim()
  if (!name) return actions.notify('error', '请给模式起个名字')
  if (!picked.value.length) return actions.notify('error', '请至少选择一个商品')
  const ok = isNew.value
    ? await actions.createCombo({ name, sku_ids: picked.value })
    : await actions.updateCombo(editId.value, { name, sku_ids: picked.value })
  if (ok) editing.value = false
}
async function remove (c) {
  const yes = await actions.confirmDialog({
    title: `删除模式「${c.name}」？`, danger: true,
    message: '只删除这个模式本身，商品资料与库存数据不受影响；已用它导出的历史 Excel 不受影响。',
    confirmText: '删除模式', cancelText: '取消'
  })
  if (!yes) return
  await actions.deleteCombo(c.id)
}
</script>

<template>
  <div class="card" style="margin-top:14px">
    <div class="card-head">
      <h3>商品组合模式<InfoTip place="left" :width="460">合并拣货单 / 库存查询共用的导出范围；仅管理员可维护，观察者只读。模式只决定导出 / 查询哪些商品列，不改动任何单据、库存或基础资料。可建多个模式，跨类别自由组合；商品列按主表的类别顺序与类内顺序排列。商品停用后模式自动跟随，不需要重建。</InfoTip></h3>
    </div>
    <div class="card-body tight">
      <table>
        <thead><tr><th>模式名称</th><th>商品</th><th>包含类别 / 商品</th><th>操作</th></tr></thead>
        <tbody>
          <tr v-for="c in state.combos" :key="c.id">
            <td><strong>{{ c.name }}</strong></td>
            <td class="muted">{{ c.sku_ids.length }} 个</td>
            <td class="mode-skus">
              <div v-for="g in comboGroups(c)" :key="g.cat" class="mode-group">
                <span class="mode-cat">{{ g.cat }}</span>
                <span class="mode-names">{{ g.names.join('、') }}</span>
              </div>
            </td>
            <td>
              <button class="btn small ghost" :disabled="!isAdmin" @click="openEdit(c)">编辑</button>
              <button class="btn small ghost" :disabled="!isAdmin" @click="remove(c)">删除</button>
            </td>
          </tr>
          <tr v-if="!state.combos.length"><td colspan="4" class="empty">还没有模式。点「新建模式」把常一起导出的商品存成一组，例如「常备奶品」「门店常用面条」。</td></tr>
        </tbody>
      </table>
    </div>
    <div class="card-body" style="border-top:1px solid var(--line)">
      <button class="btn primary" :disabled="!isAdmin" @click="openNew">＋ 新建模式</button>
    </div>

    <div v-if="editing" class="combo-overlay">
      <div class="combo-box">
        <div class="card-head">
          <h3>{{ isNew ? '新建商品组合模式' : '编辑模式「' + modeName(editId) + '」' }}</h3>
          <button class="x" @click="editing = false">×</button>
        </div>
        <div class="card-body">
          <div class="field"><label>模式名称</label><input v-model="nameInput" placeholder="例如：常备奶品 / 门店常用面条" /></div>
          <div class="combo-toolbar">
            <input v-model="searchText" class="combo-search" placeholder="搜索商品名称 / 编码 / 规格，快速定位" />
            <span class="picked-count">已选 <b>{{ picked.length }}</b> 个商品</span>
          </div>
          <div class="combo-list">
            <div v-for="g in filteredGrouped" :key="g.name" class="combo-group">
              <div class="group-head">
                <b>{{ g.name }}</b><span class="muted">{{ g.skus.length }} 个</span>
                <span class="grow"></span>
                <button class="btn small ghost" @click="setGroup(g, true)">全选本类</button>
                <button class="btn small ghost" @click="setGroup(g, false)">清空本类</button>
              </div>
              <div class="sku-grid">
                <label v-for="s in g.skus" :key="s.id" class="combo-item"
                       :class="{ picked: picked.some(x => Number(x) === Number(s.id)) }"
                       :title="`${s.name} ${s.code}${s.spec ? ' ' + s.spec : ''}`">
                  <input type="checkbox" class="sku-check" :checked="picked.some(x => Number(x) === Number(s.id))" @change="toggleSku(s.id)" />
                  <span class="sku-text">
                    <span class="sku-name">{{ s.name }}</span>
                    <span class="sku-code">{{ s.code }}</span>
                  </span>
                </label>
              </div>
            </div>
            <div v-if="!filteredGrouped.length" class="empty" style="padding:24px">没有匹配的商品，换个关键词试试</div>
          </div>
        </div>
        <div class="cd-foot">
          <button class="btn" @click="editing = false">取消</button>
          <button class="btn primary" :disabled="state.busy" @click="save">保存模式</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.combo-overlay { position: fixed; inset: 0; background: var(--wms-mask, rgba(2, 7, 16, .72)); z-index: calc(var(--z-modal-mask) + 8); display: flex; align-items: center; justify-content: center; padding: 20px; }
.combo-box { background: var(--wms-surface, #111c30); border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 12px; color: var(--wms-text, #edf3fc); width: min(960px, 96vw); max-height: 90dvh; display: flex; flex-direction: column; overflow: hidden; box-shadow: var(--wms-shadow-overlay, 0 18px 50px -18px rgba(0,0,0,.72)); }
.combo-toolbar { display: flex; align-items: center; gap: 12px; margin: 14px 0 8px; }
.combo-search { flex: 1 1 320px; }
.picked-count { font-size: 13px; color: var(--wms-text-3, #8fa5c1); white-space: nowrap; }
/* 各类别是滚动容器里的独立卡片，随内容一起滚动；不用 sticky，避免滚动时标题盖住上一类卡片 */
.combo-list { max-height: 52vh; overflow-y: auto; overscroll-behavior: contain; border: 1px solid var(--wms-border, #293f60); border-radius: 6px; padding: 6px; background: var(--wms-surface-2, #16243a); }
.combo-group { background: var(--wms-surface, #111c30); border: 1px solid var(--wms-border-soft, #213451); border-radius: 6px; padding: 10px 12px 12px; margin-bottom: 8px; }
.combo-group:last-child { margin-bottom: 0; }
.group-head { display: flex; align-items: center; gap: 8px; padding: 0 0 8px; margin-bottom: 9px; border-bottom: 1px solid var(--wms-border-soft, #213451); }
.group-head > b { font-size: 13.5px; }
.group-head .grow { flex: 1; }
.sku-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 8px; }
.combo-item { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 8px 10px; border: 1px solid var(--wms-border, #293f60); border-radius: 4px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); cursor: pointer; transition: background .14s ease, border-color .14s ease; }
.combo-item:hover { background: var(--wms-surface-3, #1c2d48); border-color: var(--wms-border-strong, #3a557c); box-shadow: none; }
.combo-item.picked { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); border-color: var(--wms-accent, #7ab8ff); box-shadow: inset 2px 0 0 var(--wms-accent, #7ab8ff); }
.sku-check { flex: 0 0 auto; }
.sku-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sku-name { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sku-code { font-size: 11px; color: var(--wms-text-3, #8fa5c1); }
.mode-skus { max-width: 460px; font-size: 12.5px; color: var(--wms-text-3, #8fa5c1); }
.mode-group { display: flex; gap: 8px; align-items: baseline; margin: 3px 0; }
.mode-cat { flex: 0 0 auto; font-weight: 540; color: var(--wms-accent, #7ab8ff); }
.mode-names { min-width: 0; }
</style>
