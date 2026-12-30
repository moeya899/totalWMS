<script setup>
// 单据明细表：六种单据类型共用这一份表格。
//   RKD / CKD / DHD / PDTZD → 类别 · 商品 · 规格 · 数量
//   ZHD（转换单）            → 类别 · 方向 · 库位 · 商品 · 规格 · 数量
//   PDD（盘点单）            → 类别 · 商品 · 规格 · 账面快照 · 实际盘点数 · 差异
//
// v1.0.33 改版（需求方 2026-12-09）：
//   ① 新增「类别」列并置最左，商品按类别分组排序。类别顺序取 state.categories 的数组顺序
//      —— 后端 bootstrap 是 `ORDER BY sort_order, id` 下发的，与「基础资料 → 商品类别」
//      里看到的顺序完全一致。**绝不能改用 category.id 排序**，那等于按创建先后排，
//      用户辛苦调过的 sort_order 会失效。
//   ② 作业单元从「换行另起一行」改为跟在最小销售单元之后的同一行，如「160支（10提）」。
//   ③ 列宽改为按比例分配，取消「数量列吞掉全部剩余空间」的做法——那会让商品贴左墙、
//      数量贴右墙、中间空出一大片。详见 styles.css 里 .dd-table 的注释。
//
// 数量换算仍然刻意不显示「≈ 0.0833 箱」这种无意义数字：
// 只有数量正好是作业单元的整数倍时，才在括号里给出（如 160支（10提））。
import { computed } from 'vue'
import { state } from '../stores/useApp.js'
import { qtyClass, fmtNum, hasWorkUnit, packRatio } from '../core/format.js'

const props = defineProps({
  doc: { type: Object, required: true },
  // 盘点单草稿可编辑实盘数时，父组件传进来的响应式对象（key = 行 id）
  counted: { type: Object, default: null },
  editableCounted: { type: Boolean, default: false }
})

const isPdd = computed(() => props.doc.doc_type === 'PDD')
const isZhd = computed(() => props.doc.doc_type === 'ZHD')

// 一次性建索引：排序要对每一行反复取商品，逐次 find 在 200 行时是 O(n·m)。
const skuMap = computed(() => {
  const m = new Map()
  for (const s of state.skus) m.set(Number(s.id), s)
  return m
})
const catMap = computed(() => {
  const m = new Map()
  for (const c of state.categories) m.set(Number(c.id), c)
  return m
})
// 类别排序权重 = state.categories 的数组下标（后端已按 sort_order, id 排好）。
const catRank = computed(() => {
  const m = new Map()
  state.categories.forEach((c, i) => m.set(Number(c.id), i))
  return m
})

const skuOf = id => skuMap.value.get(Number(id))
const skuName = id => skuOf(id)?.name || `#${id}`
const skuSpec = id => skuOf(id)?.spec || ''
const skuUnit = id => skuOf(id)?.unit || ''
const catNameOf = id => (id == null ? '未分类' : (catMap.value.get(Number(id))?.name || '未分类'))
const skuCatName = id => catNameOf(skuOf(id)?.category_id)
const locName = id => state.locations.find(l => Number(l.id) === Number(id))?.name || (id ? `#${id}` : '—')

/**
 * 明细行按商品类别分组排序。
 * 同类内保持原始录入顺序（稳定排序：用原下标做第二排序键，不依赖 Array.sort 的实现）。
 * 没有类别的商品排在最后，避免「未分类」插在正经类别中间打断阅读。
 */
const sortedLines = computed(() => {
  const lines = props.doc.lines || []
  const rank = catRank.value
  const LAST = 99999
  return lines
    .map((l, i) => ({ l, i }))
    .sort((a, b) => {
      const ra = rank.get(Number(skuOf(a.l.sku_id)?.category_id)) ?? LAST
      const rb = rank.get(Number(skuOf(b.l.sku_id)?.category_id)) ?? LAST
      return (ra - rb) || (a.i - b.i)
    })
    .map(x => x.l)
})

/** 作业单元换算：只在「整数倍且 ≥ 1 个作业单元」时才显示，避免 0.0833 箱。
 *  v1.0.34：需求方明确「作业单元不是整数就不要显示」。
 *  宁可不显示，也不给一个 ≈ 小数——小数换算对点货没有任何帮助，只会干扰读数。
 *  所以判据是严格的：换算结果必须是正整数，否则返回空串。 */
function workText (qtyI, sku) {
  if (!hasWorkUnit(sku)) return ''
  const n = Number(qtyI) / 10000
  if (!Number.isInteger(n)) return ''
  const r = packRatio(sku)
  if (!r || r <= 0) return ''
  const abs = Math.abs(n)
  // 「1 个作业单元都不到」或「不是整数倍」→ 一律不显示
  if (abs < r || abs % r !== 0) return ''
  const units = abs / r
  if (!Number.isInteger(units)) return ''
  const sign = n < 0 ? '-' : ''
  return `${sign}${units}${sku.work_unit}`
}
/** PDD 差异：整数差再格式化，避免浮点尾巴 */
const diffOf = l => l.counted_qty_i == null ? '—' : fmtNum((l.counted_qty_i - l.book_qty_i) / 10000)
</script>

<template>
  <!-- 「商品明细」标题与「单据信息」同级：两处都用 .dd-section-title，字号/字重/颜色完全一致，
       需求方 2026-12-09 明确要求标明它是与信息区平级的一块，不是明细表的附带说明。
       标题放在共享组件里，抽屉和浮层自动都是同一份，不必两处各加一遍。 -->
  <div class="dd-lines">
  <h4 class="dd-section-title">商品明细</h4>

  <!-- 盘点单 -->
  <table v-if="isPdd" class="dd-table is-pdd">
    <colgroup>
      <col class="cg-cat" /><col class="cg-name" /><col class="cg-spec" />
      <col class="cg-book" /><col class="cg-count" /><col class="cg-diff" />
    </colgroup>
    <thead>
      <tr>
        <th class="dd-cat-col">类别</th>
        <th class="dd-name-col">商品</th>
        <th class="dd-spec-col">规格</th>
        <th class="num dd-book-col">账面快照</th>
        <th class="num dd-count-col">实际盘点数</th>
        <th class="num dd-diff-col">差异</th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="l in sortedLines" :key="l.id">
        <td class="dd-cat-col"><span class="dd-catname">{{ skuCatName(l.sku_id) }}</span></td>
        <td class="dd-name-col"><span class="dd-sku">{{ skuName(l.sku_id) }}</span></td>
        <td class="dd-spec-col muted">{{ skuSpec(l.sku_id) || '—' }}</td>
        <td class="num">{{ l.book_qty ?? '—' }}</td>
        <td class="num">
          <input v-if="editableCounted && counted" v-model="counted[l.id]" :class="qtyClass(counted[l.id])" style="width:104px" />
          <strong v-else :class="qtyClass(l.counted_qty)">{{ l.counted_qty ?? '未录' }}</strong>
        </td>
        <td class="num">
          <span :class="diffOf(l) === '—' || diffOf(l) === '0' ? 'muted' : diffOf(l).startsWith('-') ? 'dd-diff neg' : 'dd-diff pos'">{{ diffOf(l) }}</span>
        </td>
      </tr>
      <tr v-if="!sortedLines.length"><td colspan="6" class="empty">这张盘点单没有商品行</td></tr>
    </tbody>
  </table>

  <!-- 其余单据 -->
  <table v-else class="dd-table" :class="isZhd ? 'is-zhd' : 'is-plain'">
    <colgroup>
      <col class="cg-cat" />
      <template v-if="isZhd"><col class="cg-side" /><col class="cg-loc" /></template>
      <col class="cg-name" /><col class="cg-spec" /><col class="cg-qty" />
    </colgroup>
    <thead>
      <tr>
        <th class="dd-cat-col">类别</th>
        <th v-if="isZhd" class="dd-side-col">方向</th>
        <th v-if="isZhd" class="dd-loc-col">库位</th>
        <th class="dd-name-col">商品</th>
        <th class="dd-spec-col">规格</th>
        <th class="num dd-qty-col">数量</th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="l in sortedLines" :key="l.id">
        <td class="dd-cat-col"><span class="dd-catname">{{ skuCatName(l.sku_id) }}</span></td>
        <td v-if="isZhd" class="dd-side-col">
          <!-- 方向标签不用红绿：红绿在本系统里已被「数量正负 / 盘盈盘亏」占用，
               同一屏里再拿绿色表示「转入」，会让「绿色=少了还是多了」失去唯一含义。
               也不用 ↑↓ 字符——在微软雅黑下会渲染成细小的「!」，反而更难认。
               列头已写明「方向」，纯文字「转入 / 转出」加不同底色即可。
               注意：这里**只能有一个 td**。v1.0.34 曾在这里多套了一层 td
               （外层 td v-if + 内层 td），浏览器强行闭合外层导致「转入」下面
               凭空多出一条细线——非法嵌套不会报错，只会静默错位。 -->
          <span class="dd-side" :class="l.side === 'debit' ? 'in' : 'out'">
            {{ l.side === 'debit' ? '转入' : '转出' }}
          </span>
        </td>
        <td v-if="isZhd" class="dd-loc-col muted">{{ locName(l.line_loc_id) }}</td>
        <td class="dd-name-col"><span class="dd-sku">{{ skuName(l.sku_id) }}</span></td>
        <td class="dd-spec-col muted">{{ skuSpec(l.sku_id) || '—' }}</td>
        <td class="num dd-qty-col">
          <!-- 作业单元跟在最小销售单元之后同一行：160支（10提）。
               以前是 block 另起一行，视觉上把一格数据劈成两行，看着很散。
               换算不是整数时 workText 返回空串，这里就不会渲染括号。 -->
          <span :class="['dd-qty', qtyClass(l.qty)]">
            <strong>{{ l.qty }}</strong><em>{{ skuUnit(l.sku_id) }}</em>
            <span v-if="workText(l.qty_i, skuOf(l.sku_id))" class="dd-work">（{{ workText(l.qty_i, skuOf(l.sku_id)) }}）</span>
          </span>
        </td>
      </tr>
      <tr v-if="!sortedLines.length"><td :colspan="isZhd ? 6 : 4" class="empty">这张单据没有商品行</td></tr>
    </tbody>
  </table>
  </div>
</template>
