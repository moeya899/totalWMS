<script setup>
// ============================================================
// 快速选货面板（共用 UI 组件）：用「类别 → 商品 → 数量」的点击流水线
// 代替逐件打字。纯 UI —— 只产出 cart，不读写数据库、不自己保存。
//
// 父组件传入活跃类别 / 商品（已按权限与停用过滤），监听 commit 拿到明细：
//   cart = [{ sku, qty(账面基准/最小销售单元), workQty, catName }, ...]
// 两个调用方：快速录单页（commit 后直接建单）、单据新建抽屉（commit 后灌入明细行）。
//
// 上部=选择区 + 数量栏：选择区只有一个内容舞台，初始整区显示全部一级类别；
// 点一级类别后同一区域整体切换为该类别下的二级类别，可通过返回回到一级列表。
// 右侧数量栏固定底部添加按钮。
// 下部=暂存清单；「添加」累积保留，最后统一 commit。
// 迁 uni-app 时本组件整体可搬，只需把滚轮/焦点换成小程序等价 API。
// ============================================================
import { ref, reactive, computed, nextTick } from 'vue'
import { hasWorkUnit, toBaseQty, toWorkQty, qtyClass } from '../core/format.js'
import InfoTip from './InfoTip.vue'

const props = defineProps({
  categories: { type: Array, default: () => [] },   // [{ id, name, code, count }]
  skus: { type: Array, default: () => [] },         // 真实 sku 行，含 unit/work_unit/pack_ratio/category_id
  commitText: { type: String, default: '添加并保存' },
  hint: { type: String, default: '' },
  embedded: { type: Boolean, default: false }        // 嵌在单据抽屉里时遮罩层级低一些
})
const emit = defineEmits(['close', 'commit'])

const activeCat = ref(null)
const activeSku = ref(null)
const baseInput = ref('')
const workInput = ref('')
const cart = ref([])
const activePane = ref('')            // 当前悬停激活的栏（高亮 + 滚轮只作用于它）
const catsEl = ref(null), skusEl = ref(null), cartEl = ref(null)
const baseEl = ref(null)
const inputFieldsEl = ref(null)
const paneEls = { cats: catsEl, skus: skusEl, cart: cartEl }
let savedCatScroll = 0

const catSkus = computed(() => activeCat.value
  ? props.skus.filter(s => Number(s.category_id) === Number(activeCat.value.id))
  : [])
// 数量不得为 0（空白也算 0）；负数冲销允许，按通用规则标红（qtyClass）
const canAdd = computed(() => !!activeSku.value && /^-?\d+(\.\d{1,4})?$/.test(baseInput.value.trim()) && Number(baseInput.value) !== 0)
const sumText = computed(() => `${cart.value.length} 项商品`)

function pickCat (c) {
  if (!activeCat.value && catsEl.value) savedCatScroll = catsEl.value.scrollTop
  activeCat.value = c
  activeSku.value = null
  baseInput.value = ''
  workInput.value = ''
  activePane.value = 'skus'
  nextTick(() => { if (skusEl.value) skusEl.value.scrollTop = 0 })
}
function backToCats () {
  activeCat.value = null
  activeSku.value = null
  baseInput.value = ''
  workInput.value = ''
  activePane.value = 'cats'
  nextTick(() => { if (catsEl.value) catsEl.value.scrollTop = savedCatScroll })
}
function pickSku (s) {
  activeSku.value = s
  baseInput.value = ''
  workInput.value = ''
  nextTick(() => {
    if (inputFieldsEl.value) inputFieldsEl.value.scrollTop = 0
    baseEl.value?.focus()
  })
}
function onBase (e) {
  baseInput.value = e.target.value
  workInput.value = hasWorkUnit(activeSku.value) ? toWorkQty(baseInput.value, 'base', activeSku.value) : ''
}
function onWork (e) {
  workInput.value = e.target.value
  baseInput.value = toBaseQty(workInput.value, 'work', activeSku.value)
}
function onWheel (e, key) {
  const el = paneEls[key]?.value
  if (!el) return
  e.preventDefault()
  el.scrollTop += e.deltaY
}

function addToCart () {
  if (!canAdd.value) return false
  const s = activeSku.value
  cart.value.push({
    key: `${s.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    sku: s, qty: baseInput.value.trim(), workQty: workInput.value.trim(),
    catName: props.categories.find(c => Number(c.id) === Number(s.category_id))?.name || '未分类'
  })
  baseInput.value = ''
  workInput.value = ''
  nextTick(() => {
    if (inputFieldsEl.value) inputFieldsEl.value.scrollTop = 0
    baseEl.value?.focus()
  })   // 添加后焦点留在数量框，可连续录
  return true
}
function removeRow (key) { cart.value = cart.value.filter(r => r.key !== key) }

function commit () {
  if (!cart.value.length && !canAdd.value) return
  if (canAdd.value) addToCart()            // 当前正在输入的也一并提交
  emit('commit', cart.value.map(r => ({ ...r })))
}
</script>

<template>
  <div>
    <div class="qp-mask" :class="{ embedded }" @click="emit('close')"></div>
    <div class="qp-modal" :class="{ embedded }">
      <div class="qp-head">
        <h3>快速选货 · 点击选货</h3>
        <button class="x" @click="emit('close')">×</button>
      </div>

      <div class="qp-body">
        <div class="qp-upper">
          <!-- 单一选择舞台：未点击时整区只显示一级类别；点击后同一区域整体刷新为对应二级类别 -->
          <div class="qp-pane qp-picker" :class="{ active: activePane === 'cats' || activePane === 'skus' }"
               @mouseenter="activePane = activeCat ? 'skus' : 'cats'" @mouseleave="activePane = ''">
            <div class="pane-title qp-picker-title" v-if="!activeCat">
              <span>① 一级类别</span>
              <span class="qp-flow">点击任一类别<span aria-hidden="true">→</span>查看其下全部二级类别</span>
              <span class="muted qp-cat-total">{{ categories.length }} 个类别</span>
            </div>
            <div class="pane-title qp-picker-title qp-picker-crumb" v-else>
              <button type="button" class="picker-back" @click="backToCats"><span aria-hidden="true">←</span> 全部一级类别</button>
              <span class="picker-divider" aria-hidden="true">/</span>
              <span class="picker-crumb-title">② 二级类别</span>
              <span class="picker-crumb-cat">· {{ activeCat.name }}</span>
              <span class="muted qp-cat-total">{{ catSkus.length }} 项</span>
            </div>

            <div v-if="!activeCat" class="pane-list picker-list picker-stage" ref="catsEl" @wheel="onWheel($event, 'cats')">
              <button v-for="c in categories" :key="c.id" type="button" class="pick-item cat-pick" @click="pickCat(c)">
                <span class="pick-name">{{ c.name }}</span>
                <span class="pick-count">{{ c.count }} 项</span>
              </button>
              <div v-if="!categories.length" class="pane-empty">没有可用类别，请先在基础资料建立</div>
            </div>
            <div v-else class="pane-list picker-list picker-stage" ref="skusEl" @wheel="onWheel($event, 'skus')">
              <button v-for="s in catSkus" :key="s.id" type="button" class="pick-item sku-item"
                      :class="{ picked: activeSku?.id === s.id }" @click="pickSku(s)">
                <span class="pick-name">{{ s.name }}</span>
                <span class="pick-sub" :title="`${s.code} · ${s.spec || s.unit}`">{{ s.code }} · {{ s.spec || s.unit }}</span>
              </button>
              <div v-if="!catSkus.length" class="pane-empty">该类暂无活跃商品，请返回选择其他一级类别</div>
            </div>
          </div>

          <!-- 右侧：数量输入。字段区可独立滚动，添加按钮固定在栏底始终完整可见 -->
          <div class="qp-pane input-pane" :class="{ active: activePane === 'input' }"
               @mouseenter="activePane = 'input'" @mouseleave="activePane = ''">
            <div class="pane-title">③ 数量<InfoTip place="right" :width="300">输入后按回车也可添加，继续点下一件。数量不可为 0；允许负数冲销，负数一律标红。</InfoTip></div>
            <div class="input-body">
              <template v-if="activeSku">
                <div class="input-fields" ref="inputFieldsEl">
                  <div class="sku-chip">
                    <strong>{{ activeSku.name }}</strong>
                    <span class="muted">{{ activeSku.code }} · {{ activeSku.spec }}</span>
                  </div>
                  <div class="field">
                    <label>最小销售单元（{{ activeSku.unit }}）</label>
                    <input ref="baseEl" :value="baseInput" inputmode="decimal" placeholder="输入数量（负数冲销，0 不允许）"
                           :class="qtyClass(baseInput)" @input="onBase" @keyup.enter="addToCart" />
                  </div>
                  <div class="field" v-if="hasWorkUnit(activeSku)">
                    <label>作业单元（{{ activeSku.work_unit }}）</label>
                    <input :value="workInput" inputmode="decimal" placeholder="自动换算，也可直接输入"
                           :class="qtyClass(workInput)" @input="onWork" @keyup.enter="addToCart" />
                    <span class="hint">1 {{ activeSku.work_unit }} = {{ activeSku.pack_ratio }} {{ activeSku.unit }}</span>
                  </div>
                </div>
                <button class="btn primary wide input-add" :disabled="!canAdd" @click="addToCart">＋ 添加到下方</button>
              </template>
              <div v-else class="pane-empty">← 点击二级类别后出现输入框</div>
            </div>
          </div>
        </div>

        <!-- 下部分：暂存清单 -->
        <div class="qp-lower" :class="{ active: activePane === 'cart' }"
             @mouseenter="activePane = 'cart'" @mouseleave="activePane = ''"
             @wheel="onWheel($event, 'cart')">
          <div class="lower-head">
            <strong>④ 已选明细<InfoTip place="right" :width="260">不同单位不合计数量。</InfoTip></strong>
            <span class="muted">{{ sumText }} · 鼠标悬停此处滚轮可滚动</span>
          </div>
          <div class="cart-list" ref="cartEl">
            <table v-if="cart.length">
              <thead><tr><th>#</th><th>类别</th><th>商品</th><th>规格</th><th class="num">最小销售单元</th><th class="num">作业单元</th><th></th></tr></thead>
              <tbody>
                <tr v-for="(r, i) in cart" :key="r.key">
                  <td>{{ i + 1 }}</td><td class="muted">{{ r.catName }}</td>
                  <td><strong>{{ r.sku.name }}</strong> <span class="muted">{{ r.sku.code }}</span></td>
                  <td class="muted">{{ r.sku.spec }}</td>
                  <td :class="qtyClass(r.qty)"><strong>{{ r.qty }}</strong> {{ r.sku.unit }}</td>
                  <td :class="qtyClass(r.workQty)">{{ r.workQty ? r.workQty + ' ' + r.sku.work_unit : '—' }}</td>
                  <td><button class="btn small danger" @click="removeRow(r.key)">×</button></td>
                </tr>
              </tbody>
            </table>
            <div v-else class="cart-empty">还没有添加商品。按上面 ① 选一级类别 → 二级类别，在 ③ 填数量，点「添加到下方」后会出现在这里。</div>
          </div>
        </div>

        <div class="qp-foot">
          <span class="muted">{{ hint || '所有明细最后统一提交，提交前可逐行删除' }}</span>
          <button class="btn" @click="emit('close')">取消</button>
          <button class="btn primary" :disabled="!cart.length && !canAdd" @click="commit">{{ commitText }}（{{ cart.length + (canAdd ? 1 : 0) }} 项）</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.qp-mask { position: fixed; inset: 0; background: var(--wms-mask, rgba(2, 7, 16, .72)); backdrop-filter: none; z-index: calc(var(--z-modal-mask) + 6); }
.qp-mask.embedded { z-index: calc(var(--z-modal-mask) + 6); }
.qp-modal {
  position: fixed; left: 50%; top: 50%; transform: translate(-50%,-50%);
  width: min(1200px, calc(100vw - 24px)); height: min(900px, calc(100dvh - 24px));
  background: var(--wms-surface, #111c30); color: var(--wms-text, #edf3fc);
  border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 12px;
  box-shadow: var(--wms-shadow-overlay, 0 18px 50px -18px rgba(0, 0, 0, .72));
  z-index: calc(var(--z-modal-mask) + 7); display: flex; flex-direction: column; overflow: hidden;
}
.qp-modal.embedded { z-index: calc(var(--z-modal-mask) + 7); }
.qp-head { display: flex; align-items: center; gap: 12px; padding: 12px 18px; border-bottom: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.qp-head h3 { margin: 0; color: var(--wms-text, #edf3fc); font-family: var(--font-sans); font-size: 17px; font-weight: 600; line-height: 24px; }
.qp-head .x { margin-left: auto; display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; padding: 0; border: 1px solid var(--wms-border, #293f60); border-radius: 50%; background: var(--wms-surface-2, #16243a); color: var(--wms-text-2, #b1c2d9); font-size: 20px; line-height: 1; cursor: pointer; }
.qp-head .x:hover { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.qp-body { flex: 1; display: flex; flex-direction: column; min-height: 0; }
.qp-upper { flex: 1 1 auto; display: grid; grid-template-columns: minmax(0, 1fr) 336px; gap: 10px; padding: 12px 18px; background: transparent; min-height: 0; }
.qp-pane { background: var(--wms-surface-2, #16243a); border: 1px solid var(--wms-border, #293f60); border-radius: 6px; overflow: hidden; display: flex; flex-direction: column; min-height: 0; transition: border-color .14s; }
.qp-pane.active { border-color: var(--wms-accent, #7ab8ff); box-shadow: none; }
.pane-title { display: flex; align-items: center; gap: 5px; min-height: 38px; padding: 8px 12px; font-size: 12.5px; font-weight: 600; color: var(--wms-text-2, #b1c2d9); border-bottom: 1px solid var(--wms-border-soft, #213451); background: var(--wms-header-bg, #13223a); }
.pane-title .muted { color: var(--wms-text-3, #8fa5c1); font-weight: 400; }
.qp-picker-title { gap: 9px; }
.qp-picker-title > span:first-child:not(.qp-cat-total) { color: var(--wms-text, #edf3fc); white-space: nowrap; }
.qp-flow { display: inline-flex; align-items: center; gap: 5px; color: var(--wms-text-3, #8fa5c1); font-size: 11.5px; font-weight: 400; white-space: nowrap; }
.qp-flow span { color: var(--wms-accent, #7ab8ff); }
.qp-cat-total { margin-left: auto; font-size: 11.5px; white-space: nowrap; }
.picker-back { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 4px; min-height: 26px; padding: 2px 8px; border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 4px; background: var(--wms-surface-2, #16243a); color: var(--wms-accent, #7ab8ff); font-family: var(--font-sans); font-size: 12px; font-weight: 500; line-height: 18px; white-space: nowrap; cursor: pointer; }
.picker-back:hover { border-color: var(--wms-accent, #7ab8ff); background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); }
.picker-back:focus-visible { outline: 2px solid var(--wms-accent, #7ab8ff); outline-offset: 1px; }
.picker-divider { color: var(--wms-text-3, #8fa5c1); font-weight: 400; }
.picker-crumb-title { color: var(--wms-text, #edf3fc); font-weight: 600; white-space: nowrap; }
.picker-crumb-cat { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--wms-accent, #7ab8ff); font-weight: 600; }
.pane-list { flex: 1; overflow-y: auto; padding: 5px; scroll-behavior: auto; }
.picker-list { min-height: 0; padding: 8px; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); align-content: start; gap: 6px; }
.pick-item { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; width: 100%; text-align: left; border: 1px solid transparent; background: transparent; border-radius: 4px; padding: 6px 9px; cursor: pointer; color: var(--wms-text, #edf3fc); }
.pick-item:hover { background: var(--wms-surface-3, #1c2d48); }
.pick-item.picked { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); border-color: var(--wms-accent, #7ab8ff); box-shadow: inset 2px 0 0 var(--wms-accent, #7ab8ff); color: var(--wms-text, #edf3fc); }
.pick-name { font-size: 13px; font-weight: 500; line-height: 19px; }
.pick-sub { font-size: 11.5px; line-height: 17px; color: var(--wms-text-3, #8fa5c1); }
.cat-pick { flex-direction: row; align-items: center; justify-content: space-between; gap: 10px; min-height: 34px; padding: 5px 10px; }
.cat-pick .pick-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pick-count { flex: 0 0 auto; color: var(--wms-text-3, #8fa5c1); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.sku-item { flex-direction: column; align-items: flex-start; justify-content: center; gap: 1px; min-height: 48px; padding: 6px 10px; }
.sku-item .pick-name { display: block; max-width: 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sku-item .pick-sub { display: block; flex: none; max-width: 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
.picker-stage .pick-item { min-width: 0; background: var(--wms-surface, #111c30); border-color: var(--wms-border-soft, #213451); }
.picker-stage .pick-item:hover { background: var(--wms-surface-3, #1c2d48); border-color: var(--wms-border-strong, #3a557c); }
.picker-stage .pick-item.picked { background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); border-color: var(--wms-accent, #7ab8ff); box-shadow: inset 2px 0 0 var(--wms-accent, #7ab8ff); color: var(--wms-text, #edf3fc); }
.picker-stage .pane-empty { grid-column: 1 / -1; }
.pane-empty { padding: 24px 14px; text-align: center; color: var(--wms-text-3, #8fa5c1); font-size: 12.5px; line-height: 1.6; }
.input-pane .input-body { flex: 1; min-height: 0; padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 8px; overflow: hidden; }
.input-fields { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 8px; padding-right: 2px; overflow-y: auto; overscroll-behavior: contain; }
.input-pane .input-add { flex: 0 0 auto; min-height: 40px; margin-top: 0; }
.input-body > .pane-empty { flex: 1; display: flex; align-items: center; justify-content: center; }
.sku-chip { display: flex; flex-direction: column; gap: 1px; padding: 8px 10px; background: var(--wms-accent-soft, rgba(122, 184, 255, .14)); border: 1px solid var(--wms-border, #293f60); border-radius: 4px; color: var(--wms-text, #edf3fc); }
.sku-chip strong { font-size: 13.5px; line-height: 19px; }
.sku-chip .muted { color: var(--wms-text-3, #8fa5c1); font-size: 12px; }
.qp-modal .field { display: flex; flex-direction: column; gap: 4px; margin: 0; }
.qp-modal .field label { color: var(--wms-text-2, #b1c2d9); font-size: 12px; font-weight: 500; line-height: 18px; }
.qp-modal input[type="text"], .qp-modal input:not([type]) { width: 100%; min-height: 36px; padding: 6px 10px; border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-input-bg, #0c1729); color: var(--wms-text, #edf3fc); font-family: var(--font-sans); font-size: 13px; line-height: 20px; box-shadow: none; outline: none; }
.qp-modal input:focus { border-color: var(--wms-accent, #7ab8ff); box-shadow: 0 0 0 3px var(--wms-focus-ring, rgba(122, 184, 255, .24)); }
.qp-modal .hint { color: var(--wms-text-3, #8fa5c1); font-size: 11.5px; line-height: 17px; }
.qp-modal .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 36px; padding: 7px 14px; border: 1px solid var(--wms-border-strong, #3a557c); border-radius: 6px; background: var(--wms-surface-2, #16243a); color: var(--wms-text, #edf3fc); font-family: var(--font-sans); font-size: 13px; font-weight: 500; line-height: 1.35; box-shadow: none; filter: none; cursor: pointer; }
.qp-modal .btn:hover:not(:disabled) { background: var(--wms-surface-3, #1c2d48); color: var(--wms-text, #edf3fc); }
.qp-modal .btn.primary { background: var(--wms-accent, #7ab8ff); border-color: var(--wms-accent, #7ab8ff); color: var(--wms-on-accent, #071426); font-weight: 600; }
.qp-modal .btn.primary:hover:not(:disabled) { background: var(--wms-accent-strong, #a9d4ff); border-color: var(--wms-accent-strong, #a9d4ff); color: var(--wms-on-accent, #071426); }
.qp-modal .btn:disabled { background: var(--wms-surface-2, #16243a); border-color: var(--wms-border-soft, #213451); color: var(--wms-text-3, #8fa5c1); opacity: 1; }
.qp-modal .btn.small { min-height: 28px; padding: 3px 8px; font-size: 12px; border-radius: 5px; }
.qp-modal .btn.danger { background: transparent; border-color: rgba(255, 139, 152, .4); color: var(--wms-danger, #ff8b98); }
.qp-modal .btn.wide { width: 100%; min-height: 40px; }
.qp-lower { flex: 0 0 clamp(170px, 28%, 220px); display: flex; flex-direction: column; min-height: 0; margin: 0 18px 12px; border: 1px solid var(--wms-border, #293f60); border-radius: 6px; overflow: hidden; background: var(--wms-surface-2, #16243a); }
.qp-lower.active { border-color: var(--wms-accent, #7ab8ff); box-shadow: none; }
.lower-head { display: flex; align-items: center; gap: 10px; min-height: 38px; padding: 8px 12px; border-bottom: 1px solid var(--wms-border-soft, #213451); background: var(--wms-header-bg, #13223a); color: var(--wms-text, #edf3fc); font-size: 12.5px; font-weight: 600; }
.lower-head .muted { color: var(--wms-text-3, #8fa5c1); font-weight: 400; font-size: 12px; }
.cart-list { flex: 1; overflow-y: auto; padding: 0 10px 4px; }
.cart-list table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.cart-list th { position: sticky; top: 0; z-index: 1; background: var(--wms-surface-2, #16243a); text-align: left; padding: 7px 6px; color: var(--wms-text-2, #b1c2d9); font-size: 12px; font-weight: 600; border-bottom: 1px solid var(--wms-border, #293f60); }
.cart-list td { padding: 7px 6px; color: var(--wms-text, #edf3fc); border-bottom: 1px solid var(--wms-border-soft, #213451); }
.cart-list td.muted, .cart-list .muted { color: var(--wms-text-2, #b1c2d9); }
.cart-list .num { text-align: right; }
.cart-empty { padding: 24px 14px; text-align: center; color: var(--wms-text-3, #8fa5c1); font-size: 12.5px; }
.qp-foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 10px 18px 12px; border-top: 1px solid var(--wms-border, #293f60); background: var(--wms-header-bg, #13223a); }
.qp-foot > .muted { margin-right: auto; color: var(--wms-text-3, #8fa5c1); font-size: 12px; }
.wide { width: 100%; }
</style>
