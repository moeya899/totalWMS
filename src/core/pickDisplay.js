// ============================================================
// 合并拣货单 · 展示口径（页面预览 + 导出图片 + 导出 Excel 共用）
// 单位由「单位栏」统一列示，数量格不再逐格重复写单位。
// ============================================================
const SCALE = 10000
const fmt = x => String(Math.round(x * SCALE) / SCALE)

const unitInfo = sku => {
  const unit = String(sku?.unit || '').trim()
  const workUnit = String(sku?.work_unit || '').trim()
  const ratio = Number(sku?.pack_ratio)
  const hasWork = !!workUnit && Number.isInteger(ratio) && ratio > 1
  return { unit, workUnit, ratio, hasWork }
}

/** 单位栏：该商品列适用的单位（「出货时拣」优化命中时用作业单元，其余用最小销售单元） */
export function pickDisplayUnit (sku, shipPickIds) {
  const { unit, workUnit, hasWork } = unitInfo(sku)
  if (hasWork && shipPickIds?.has?.(Number(sku?.id))) return workUnit
  return unit
}

/**
 * 拣货数量格的结构化显示：{ main, sub }。
 *   main = 上行（正常字号），sub = 下行（小一号字号），空串表示这一行不显示。
 * 单位不重复写在数字后面，由单位栏列示；仅混合单位（如 1箱+1盒）保留单位文字。
 *
 * 规则：
 *   · 「出货时拣」命中且商品配了作业单元 → 按作业单元显示：4；有零头时 4箱+1盒；
 *     不足 1 作业单元时退回最小销售单元（如 8盒）
 *   · 其余商品一律显示最小销售单元：12、24 等整数作业单元只显示最小销售单元；
 *     数量大于 1 个作业单元且不是整数倍（有散货）时，下方另列 1箱+1盒
 *   · 最小销售单元小于 1 个作业单元 → 只显示最小销售单元
 *   · 未配作业单元 → 只显示最小销售单元
 *   · 0 → 返回 null（单元格留空）
 */
export function pickDisplayCell (baseQty, sku, shipPickIds) {
  const n = Number(baseQty) || 0
  if (n === 0) return null
  const { unit, workUnit, ratio, hasWork } = unitInfo(sku)
  if (!hasWork) return { main: fmt(n), sub: '' }

  if (shipPickIds?.has?.(Number(sku?.id))) {
    if (n < 0) return { main: fmt(n / ratio), sub: '' }
    const work = n / ratio
    if (work < 1) return { main: `${fmt(n)}${unit}`, sub: '' }
    const full = Math.floor(work + 1e-9)
    const rem = Math.round((n - full * ratio) * SCALE) / SCALE
    if (rem === 0) return { main: fmt(full), sub: '' }
    return { main: `${full}${workUnit}+${fmt(rem)}${unit}`, sub: '' }
  }

  if (n > ratio) {
    const full = Math.floor(n / ratio + 1e-9)
    const rem = Math.round((n - full * ratio) * SCALE) / SCALE
    if (rem > 0) return { main: fmt(n), sub: `${full}${workUnit}+${fmt(rem)}${unit}` }
  }
  return { main: fmt(n), sub: '' }
}

/** 纯文本口径（Excel 汇总格用）：有下行时用斜杠连接 */
export function pickDisplayText (baseQty, sku, shipPickIds) {
  const cell = pickDisplayCell(baseQty, sku, shipPickIds)
  if (!cell) return ''
  return cell.sub ? `${cell.main}/${cell.sub}` : cell.main
}

// ============================================================
// 表头商品名换行：在语义断点处折行，把列宽压到最窄
// ============================================================
const TOKEN_RE = /[0-9A-Za-z]+(?:[.%][0-9A-Za-z]+)*|\s+|[^\s0-9A-Za-z]/gu
const SEP = new Set(['-', '—', '–', '/', '、', '·', ',', '，', ';', '；', ':', '：', '+'])
const OPEN = new Set(['（', '(', '【', '[', '「', '『'])
const CLOSE = new Set(['）', ')', '】', ']', '」', '』'])

// 每多折一行相当于多花 30px 列宽：只有当折行确实能省下这么多宽度时才加行
const LINE_COST = 30
const MAX_LINES = 3
const ORPHAN_COST = 20  // 只剩一个字的那一行要罚

function tokenize (str) {
  const out = []
  for (const m of str.matchAll(TOKEN_RE)) {
    const t = m[0]
    let type = 'char'
    if (/^[0-9A-Za-z]/.test(t)) type = 'num'      // 数字/字母串整体不可拆（10ml、25016）
    else if (/^\s+$/.test(t)) type = 'space'
    else if (SEP.has(t)) type = 'sep'
    else if (OPEN.has(t)) type = 'open'
    else if (CLOSE.has(t)) type = 'close'
    out.push({ t, type })
  }
  return out
}

/** 在 a 之后、b 之前断行的代价；null = 不允许这么断 */
function breakCost (a, b) {
  if (!a || !b) return null
  if (a.type === 'open') return null      // 行尾不留前括号
  if (b.type === 'close') return null     // 行首不留后括号
  if (b.type === 'space') return null     // 行首不留空格
  if (a.type === 'space') return 0        // 空格后断行最自然
  if (a.type === 'sep') return 0          // 分隔符后断行：10ml茶油- / 组装
  if (b.type === 'sep') return 30         // 分隔符尽量不放行首
  if (a.type === 'char' && b.type === 'char') return 24  // 汉字之间（会拆词）最不优先
  if (a.type === 'num' || b.type === 'num') return 8     // 规格与品名交界：能不断就不断
  return 0                                // 括号前后
}

/**
 * 表头文本折行。
 * measure(text) → 像素宽度；target = 该列数据格已经占掉的宽度：
 * 单行放得下就不折，放不下才在语义断点处折成 2~3 行，取「最宽一行 + 断点惩罚」最小的切法。
 */
export function wrapHeaderName (text, measure, target = 0) {
  const str = String(text ?? '').trim()
  if (!str) return ['']
  if (measure(str) <= target) return [str]
  const tokens = tokenize(str)
  const n = tokens.length
  if (n < 2) return [str]
  const join = list => list.map(x => x.t).join('').trim()
  let best = null
  const consider = cuts => {
    const lines = []
    let start = 0
    for (const c of cuts) { lines.push(join(tokens.slice(start, c))); start = c }
    lines.push(join(tokens.slice(start)))
    if (lines.some(l => !l)) return
    let penalty = 0
    for (const c of cuts) {
      const bc = breakCost(tokens[c - 1], tokens[c])
      if (bc == null) return
      penalty += bc
    }
    const widths = lines.map(measure)
    penalty += lines.filter(l => [...l].length < 2).length * ORPHAN_COST
    const cost = Math.max(...widths) + penalty + (lines.length - 1) * LINE_COST
    // 代价打平时选断点更「干净」的那种：分隔符后 > 规格与品名交界 > 汉字之间
    if (!best || cost < best.cost - 0.01 || (Math.abs(cost - best.cost) <= 0.01 && penalty < best.penalty)) {
      best = { cost, penalty, lines }
    }
  }
  for (let i = 1; i < n; i++) consider([i])
  if (MAX_LINES > 2) for (let i = 1; i < n; i++) for (let j = i + 1; j < n; j++) consider([i, j])
  return best ? best.lines : [str]
}
