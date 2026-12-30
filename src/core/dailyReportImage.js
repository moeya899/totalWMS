// ============================================================
// 每日报告图片渲染：Canvas 现画现导，不新增依赖（同库存查询的图片导出）。
// 分两步，便于测试与复用：
//   recordDailyReport → 只计算版式，得到「绘制指令列表」（文字 / 矩形 / 线段）；
//   paintDailyReport  → 把指令回放到画布，按倍率放大后导出 PNG。
// 视觉统一为黑白打印模式：纯白纸面、黑色正文 / 灰色次要信息、中性灰细线，
// 无渐变、无色块、无顶部品牌；电脑预览、电脑导出、手机导出共用同一张图。
// 版式只有这一份：电脑、手机导出的是同一张图，倍率上限按端取值（见 MOBILE_CANVAS_LIMITS）。
// ============================================================
import { EXPORT_FONT, EXPORT_MONO as T, exportFont, ensureExportFonts } from './exportTheme.js'
import {
  EXPORT_MONO_HEADER_H, EXPORT_FOOTER_H, drawExportMasthead,
  drawExportFooter, roundedRectPath
} from './exportCanvas.js'

const FONT = EXPORT_FONT
const WIDTH = 1080
const PAD = 44
// v1.0.31 库存术语（需求方 2026-12-08）。本文件是零依赖的纯渲染模块，
// 不 import format.js，所以在这里就地写死；与 format.js 的 POOL_TERM 保持一致。
// 图片上不出现任何英文缩写（OH / SO / PO）。
const TERM = { pendingIn: '待入库数量', allocated: '已分配数量', available: '可用库存', total: '总库存' }
const INNER = WIDTH - PAD * 2
// 单张画布上限保护（桌面）：超过则降倍率，保证任何数据量都只出一张图。
// 桌面 Chrome / Edge / Firefox 单边上限 32767，取 30000 留余量：行高固定两行后，300 商品的报告约 1.66 万逻辑高。
const MAX_CANVAS_H = 30000
const MAX_CANVAS_AREA = 110_000_000
export const DESKTOP_CANVAS_LIMITS = Object.freeze({ maxH: MAX_CANVAS_H, maxArea: MAX_CANVAS_AREA, min: 1, step: 1 })

export const REPORT_COLORS = Object.freeze({
  text: T.text, muted: T.muted, line: T.line, lineSoft: T.lineSoft,
  head: T.head, soft: T.soft, accent: T.accent, accentDeep: T.accentDeep, red: T.red, zero: T.zero,
  // 待发货「距今天数」胶囊：黑白模式统一白底 + 细描边 + 黑字，靠文字本身（今天 / 昨天 / 三天前）区分。
  chipTodayBg: '#ffffff', chipTodayFg: T.ink,
  chipWarnBg: '#ffffff', chipWarnFg: T.ink,
  chipLateBg: '#ffffff', chipLateFg: T.ink
})
const C = REPORT_COLORS
/**
 * 拼 canvas 字体串。
 * weight 允许两种写法：字符串（'bold' / '600'）和布尔（行定义里的 bold: true）。
 * 布尔必须在这里转成 'bold'：直接拼会得到 `true 15px …` 这种非法字体串，
 * canvas 会静默忽略 ctx.font，文字就沿用上一段的字号 —— 商品名称「有的字大有的字小」就是这么来的。
 */
const font = (size, weight = '', family = 'sans') => exportFont(size, weight || 400, family)
const LINE_RATIO = 1.35

/**
 * 司机抬头：`李师傅 · 粤A12345 · 138…`。
 * 车牌 / 电话可能没有（还没上牌、没留电话），缺失的那段连同分隔点一起省掉，
 * 不写「—」占位——抬头是标题，空占位会让它看着比实际信息多。
 */
function driverHeading (g) {
  if (!g || !g.driver) return '未指定司机'
  const parts = [g.driver.name, g.driver.plate_no, g.driver.phone].filter(v => String(v || '').trim())
  return parts.join(' · ')
}

let measCtx = null
/** 文字测宽：浏览器用 canvas；Node 下（单测）按字符数粗估，保证版式代码可脱离浏览器跑通 */
function defaultMeasure (text, f) {
  if (typeof document === 'undefined') return [...String(text)].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 15 : 8), 0)
  if (!measCtx) measCtx = document.createElement('canvas').getContext('2d')
  measCtx.font = f
  return measCtx.measureText(text).width
}

/**
 * 计算版式。返回 { width, height, ops }，ops 为绘制指令（逻辑坐标，原点左上）。
 * report 由 core/dailyReport.js 的 buildDailyReport 生成。
 *
 * options.section（v1.0.27）：
 *   'all'   —— 整份日报（默认），四段：今日出货详情 / 待发货 / 库存不足 / 成品仓库存
 *   'ship'  —— 只画第一段「今日出货详情」，其余段不画；标题改为「今日出货详情」
 * 两种模式共用同一套版式代码，所以「仅导出出货详情」那张图和整份日报的第一段长得完全一致。
 */
export function recordDailyReport (report, measureText = defaultMeasure, options = {}) {
  const onlyShip = options.section === 'ship'
  const ops = []
  let y = 0
  const textW = (s, f) => measureText(String(s), f)
  const rect = (x, yy, w, h, o = {}) => ops.push({ t: 'rect', x, y: yy, w, h, ...o })
  const frame = (x, yy, w, h, o = {}) => ops.push({ t: 'frame', x, y: yy, w, h, ...o })
  const text = (x, yy, s, o = {}) => ops.push({ t: 'text', x, y: yy, text: String(s), font: o.font || font(15), fill: o.fill || C.text, align: o.align || 'left' })
  const hline = (yy, stroke = C.line, x2 = WIDTH - PAD) => ops.push({ t: 'line', x1: PAD, y1: yy, x2, y2: yy, stroke, lw: 1 })
  // 超宽截断加省略号（客户名 / 商品名极端长时）
  const fit = (s, f, maxW) => {
    let out = String(s)
    if (textW(out, f) <= maxW) return out
    while (out.length > 1 && textW(out + '…', f) > maxW) out = out.slice(0, -1)
    return out + '…'
  }

  // ---- 版心宽度：三个子项共用同一个宽度（需求方 2026-12-05：出货详情 / 库存不足 / 成品仓库存要一样宽） ----
  // 取「出货详情表格按内容紧排」与「成品仓表格按内容紧排」所需宽度的较大者，不超过整行。
  // 这样三段左右边界齐平，不再有某一段右侧空一大片。
  const QTY_SIZE = 15, SUB_SIZE = 12
  // 商品名称：两张表共用同一个字号 / 字重，任何一行都不做「按内容缩放」，
  // 名字再长也只截断（见 table 里的 fit），保证一列里大小一致、行高不变。
  const NAME_SIZE = 15
  const nameFont = font(NAME_SIZE, 600)
  const nameLine = r => [{ text: r.name, size: NAME_SIZE, bold: 600 }]
  const qtyLines = (q, qtyI, strong) => {
    if (!qtyI) return [{ text: '0', size: QTY_SIZE, fill: C.zero }]
    const out = [{ text: q.base, size: QTY_SIZE, bold: strong, fill: qtyI < 0 ? C.red : C.text }]
    if (q.sub) out.push({ text: q.sub, size: SUB_SIZE, fill: C.muted })
    return out
  }
  const shortageColumns = [
    { key: 'name', label: '商品名称', flex: true, lines: nameLine },
    { key: 'avail', label: '可用数', align: 'right', lines: r => [
      { text: r.avail.base, size: 15, bold: true, fill: C.red },
      ...(r.avail.sub ? [{ text: r.avail.sub, size: 12, fill: C.muted }] : [])
    ] }
  ]
  // 成品仓库存三列（v1.0.31 口径，需求方 2026-12-08）：
  // 可用库存 / 已分配数量 / 总库存。不再出现 OH、SO 这类英文缩写，
  // 所以 sub（副表头）一律留空 —— table() 见无 sub 会把表头高度从 58 收到 38。
  const stockColumns = [
    { key: 'name', label: '商品名称', flex: true, lines: nameLine },
    { key: 'spec', label: '规格', lines: r => [{ text: r.spec || '—', size: 13, fill: r.spec ? C.muted : C.zero }] },
    { key: 'available', label: TERM.available, align: 'right', lines: r => qtyLines(r.oh, r.oh_i) },
    { key: 'allocated', label: TERM.allocated, align: 'right', lines: r => qtyLines(r.so, r.so_i) },
    { key: 'total', label: TERM.total, align: 'right', lines: r => qtyLines(r.total, r.total_i, true) }
  ]
  const measureColumns = (columns, rows, padX) => columns.map(col => {
    let w = textW(col.label, font(12.5, 600))
    if (col.sub) w = Math.max(w, textW(col.sub, font(11)))
    for (const r of rows) for (const ln of col.lines(r)) w = Math.max(w, textW(ln.text, font(ln.size, ln.bold)))
    return Math.ceil(w) + padX * 2
  })
  const TIGHT_PAD = 12, TIGHT_GAP = 12
  const shipmentGroups = report.shipmentGroups || []
  const shortages = report.shortages || []
  const stock = report.stock || []
  // 待发货（2026-12-08）：一张单一行（或合并后一家客户一行），列只有「名称 + 开单日期(+天数胶囊)」
  const pending = report.pending || []
  const pendingDocs = pending.reduce((n, r) => n + (r.count || 1), 0)
  const stockNatural = measureColumns(stockColumns, stock, TIGHT_PAD)
  const stockW = stockNatural.reduce((a, b) => a + b, 0) + TIGHT_GAP * (stockColumns.length - 1)
  // 出货详情按司机分组测宽：客户列最长的名字、司机抬头最长的一行，都不许被挤到换行
  const SHIP_COL_PAD = 14, SHIP_COL_GAP = 18
  const shipCustomerW = (() => {
    let w = textW('客户名称', font(12.5, 600))
    for (const g of shipmentGroups) {
      ;(g.customers || []).forEach((c, i) => { w = Math.max(w, textW(`${i + 1}. ${c.name}`, font(15))) })
    }
    return Math.ceil(w) + SHIP_COL_PAD * 2
  })()
  const shipDriverW = (() => {
    let w = textW('司机', font(12.5, 600))
    for (const g of shipmentGroups) w = Math.max(w, textW(driverHeading(g), font(15, 600)))
    return Math.ceil(w) + SHIP_COL_PAD * 2
  })()
  const shipMinW = Math.max(shipCustomerW, shipDriverW) * 2 + SHIP_COL_GAP
  // 待发货表按内容测宽：名称列 + 开单日期列 + 天数胶囊列（胶囊是实心色块，宽度要单独量）
  const PEND_PAD = 14, PEND_GAP = 14
  const chipTextOf = r => (r.count > 1 ? `${r.daysLabel} · ${r.count}单` : r.daysLabel)
  const pendingW = (() => {
    let nameW = textW('名称', font(12.5, 600))
    pending.forEach((r, i) => { nameW = Math.max(nameW, textW(`${i + 1}. ${r.name}`, font(15))) })
    let dateW = textW('开单日期', font(12.5, 600))
    pending.forEach(r => { dateW = Math.max(dateW, textW(r.dateLabel, font(14))) })
    let chipW = 0
    pending.forEach(r => { chipW = Math.max(chipW, textW(chipTextOf(r), font(12, 600)) + 24) })
    return Math.ceil(nameW) + Math.ceil(dateW) + Math.ceil(chipW || 60) + PEND_PAD * 6 + PEND_GAP * 2
  })()
  // 仅导出出货详情时版心只按这一段算：其余段不画，没必要被成品仓表格撑宽，
  // 右边留一大片空白。「整份日报」仍取各段的最大值，保证各段左右边界齐平。
  const CONTENT_W = Math.max(360, Math.min(INNER, onlyShip ? shipMinW : Math.max(stockW, shipMinW, pendingW)))

  // ---- 紧凑黑白刊头：白底黑字，标题 / 日期 / 导出时间，无品牌无装饰 ----
  // 只导出「今日出货详情」时标题直接写「今日出货详情」，且不显示导出时间（保留原口径）。
  const headTitle = onlyShip ? '今日出货详情' : '每日报告'
  const headerH = EXPORT_MONO_HEADER_H
  const layoutWidth = PAD * 2 + CONTENT_W
  const BOTTOM_PAD = 24
  const chrome = {
    headerH,
    footerLabel: onlyShip ? '今日出货详情' : '每日报告',
    masthead: {
      title: headTitle,
      ghost: onlyShip ? 'Shipment Details' : 'Daily Report',
      kicker: onlyShip ? 'SHIPMENT DETAILS' : '',
      aside: onlyShip ? '' : `导出时间 ${report.generatedLabel}`,
      metaLines: [report.dateLabel]
    }
  }
  y = headerH

  // ---- 段落标题 ----
  const section = (title, note) => {
    y += 30
    rect(PAD, y + 1, 5, 22, { fill: C.accent, r: 2.5 })
    const f = font(23, 600, 'display')
    text(PAD + 16, y + 20, title, { font: f, fill: C.text })
    if (note) text(PAD + 16 + textW(title, f) + 14, y + 20, note, { font: font(13, 500), fill: C.muted })
    y += 38
  }

  // ---- ① 今日出货详情：按司机分组（v1.0.27；标题 2026-12-08 加「今日」） ----
  // 每组一个司机抬头块，下面 2 列铺满的客户格；编号每组各自从 1 开始。
  // 需求方 2026-12-05 定的「逐行排、2 列封顶、铺满版心」原样保留，只是现在按组重复。
  const shipCount = report.shipmentCount ?? shipmentGroups.reduce((n, g) => n + (g.customers || []).length, 0)
  // 仅导出出货详情时标题已经在页头了，这里只用一个小标题行写「共 N 家」，
  // 但走和整份日报一致的 28px 段前距，避免这段贴着分隔线（需求方 2026-12-06：上方留白太多、排版散）。
  if (onlyShip) {
    y += 26
    text(PAD, y + 4, '共 ' + shipCount + ' 家', { font: font(14, 600), fill: C.muted })
    y += 24
  } else {
    section('一、今日出货详情', shipCount ? `共 ${shipCount} 家` : '')
  }
  if (!shipmentGroups.length) {
    text(PAD, y + 26, `${report.isToday ? '今日' : '当日'}暂无已确认的出库单`, { font: font(15), fill: C.muted })
    y += 34
  } else {
    const custF = font(15)
    const numF = font(13, 700)
    const MAX_COLS = 2, cellH = 38, cellGap = 8, colGap = 10
    const headF = font(15, 600)
    const headSubF = font(13)
    shipmentGroups.forEach((g, gi) => {
      // 司机抬头：左侧色条 + 姓名（加粗）+ 车牌 · 电话（小字灰），右侧「N 家」
      y += gi === 0 ? 0 : 14
      const plateText = g.driver ? [g.driver.plate_no, g.driver.phone].filter(v => String(v || '').trim()).join(' · ') : ''
      rect(PAD, y + 3, 4, 20, { fill: g.driver ? C.accent : C.zero, r: 2 })
      text(PAD + 14, y + 19, g.driver ? g.driver.name : '未指定司机', { font: headF, fill: g.driver ? C.text : C.muted })
      // 车牌 / 电话另起一小段，跟在姓名后面（不换行，超宽就截断，避免撑破版心）
      if (g.driver && plateText) {
        const nameW = textW(g.driver.name, headF)
        text(PAD + 14 + nameW + 10, y + 18, fit(plateText, headSubF, CONTENT_W - nameW - 120), { font: headSubF, fill: C.muted })
      }
      text(PAD + CONTENT_W, y + 18, `${(g.customers || []).length} 家`, { font: font(13), fill: C.muted, align: 'right' })
      y += 28

      const rows = g.customers || []
      // 列数恒定 2 列，不随本组客户数量退化（需求方 2026-12-05：客户栏铺满版心、不要通栏长条）。
      // 只有 1 家客户时若按 rows.length 收成 1 列，那一格会横贯整行，看着像分隔条而不是客户；
      // 留半格空白反而能看出「这一组只有一家」。版心宽度本来也按 2 列留的（shipMinW）。
      const cols = MAX_COLS
      const colW = (CONTENT_W - (cols - 1) * colGap) / cols
      const lineCount = Math.ceil(rows.length / cols)
      rows.forEach((c, i) => {
        const col = i % cols
        const row = Math.floor(i / cols)
        const x = PAD + col * (colW + colGap)
        const yy = y + row * (cellH + cellGap)
        rect(x, yy, colW, cellH, { fill: C.soft, stroke: C.line, r: 10 })
        text(x + 14, yy + 25, `${i + 1}.`, { font: numF, fill: C.accentDeep })
        const numW = textW(`${rows.length}. `, numF)
        text(x + 14 + numW, yy + 25, fit(c.name, custF, colW - numW - 28), { font: custF })
      })
      y += lineCount * (cellH + cellGap) - cellGap
    })
    if (!report.hasDrivers && shipCount) {
      // 有客户但一个司机都没选：提示一下，别让人以为系统漏了分组
      text(PAD, y + 20, '提示：还没有选择司机，全部客户显示在「未指定司机」下', { font: font(13), fill: C.muted })
      y += 26
    }
    y += 8
  }

  // 「仅导出今日出货详情」到此为止：其余段不画，页脚也不留说明（需求方要的是干净的一页送货明细）。
  // 底部留白必须和页头顶部一致，否则最后一行贴着画布下边缘（需求方 2026-12-06 指出过）。
  if (onlyShip) return {
    width: layoutWidth,
    height: Math.ceil(y + BOTTOM_PAD + EXPORT_FOOTER_H),
    ops,
    chrome
  }

  // ---- 通用表格 ----
  // 表格宽度统一 = 版心宽度 CONTENT_W（三段齐平）。
  // 列宽 = 各列按内容所需的宽度 + 平分剩余宽度；tight（成品仓表）只用很小的内边距与列间距。
  // 副表头（列定义 sub）：表头加高，主标题下写一行小字。v1.0.31 起库存列不再用副表头（不出现 OH/SO 缩写），
  // 这个机制保留给将来需要「主标题 + 英文/说明小字」的列。
  const table = (columns, rows, emptyText, { rowLines = 0, tight = false } = {}) => {
    const hasSub = columns.some(c => c.sub)
    const headH = hasSub ? 58 : 38
    const padX = tight ? TIGHT_PAD : 16   // 每列左右内边距
    const gapX = tight ? TIGHT_GAP : 0    // 列间距
    const lineH = ln => Math.round(ln.size * LINE_RATIO)
    const natural = measureColumns(columns, rows, padX)
    const widths = natural.slice()
    const tableW = CONTENT_W
    // 可分配宽度 = 版心宽 - 列间距；先补名称列到 NAME_MIN，再把剩余平分给各列。
    let extra = tableW - gapX * (columns.length - 1) - natural.reduce((a, b) => a + b, 0)
    const NAME_MIN = 220
    const nameIdx = columns.findIndex(c => c.flex)
    if (extra > 0 && nameIdx >= 0) {
      const bump = Math.min(extra, Math.max(0, NAME_MIN - natural[nameIdx]))
      widths[nameIdx] += bump
      extra -= bump
    }
    if (extra > 0) {
      const share = extra / columns.length
      widths.forEach((w, i) => { widths[i] = w + share })
    } else if (extra < 0) {
      // 自然列宽之和超出版心：先压 flex 列（名称），仍不够再所有列等比收缩；
      // 列内文字统一由 fit 截断，保证 Σwidths + gaps === tableW，最后一列不越出表框/画布。
      let deficit = -extra
      if (nameIdx >= 0) {
        const avail = tableW - gapX * (columns.length - 1)
        const floor = Math.min(natural[nameIdx], Math.max(120, avail * 0.22))
        const cut = Math.min(deficit, Math.max(0, widths[nameIdx] - floor))
        widths[nameIdx] -= cut
        deficit -= cut
      }
      if (deficit > 0) {
        const sumNow = widths.reduce((a, b) => a + b, 0)
        const target = Math.max(1, sumNow - deficit)
        const factor = target / sumNow
        widths.forEach((w, i) => { widths[i] = w * factor })
      }
      const sumFinal = widths.reduce((a, b) => a + b, 0)
      const avail = tableW - gapX * (columns.length - 1)
      widths[widths.length - 1] += avail - sumFinal
    } else {
      const avail = tableW - gapX * (columns.length - 1)
      const sumNow = widths.reduce((a, b) => a + b, 0)
      widths[widths.length - 1] += avail - sumNow
    }

    const top = y
    rect(PAD, y, tableW, headH, { fill: C.head, radii: [12, 12, 0, 0] })
    let x = PAD
    columns.forEach((col, i) => {
      const right = col.align === 'right'
      const tx = right ? x + widths[i] - padX : x + padX
      text(tx, y + 24, col.label, { font: font(12.5, 600), fill: C.mutedWarm, align: right ? 'right' : 'left' })
      if (col.sub) text(tx, y + 45, col.sub, { font: font(11, 500), fill: C.zero, align: right ? 'right' : 'left' })
      x += widths[i] + gapX
    })
    y += headH
    hline(y, C.line, PAD + tableW)
    if (!rows.length) {
      text(PAD + padX, y + 36, emptyText, { font: font(14), fill: C.muted })
      y += 50
    }
    // rowLines > 0：行高固定为「rowLines 行字」的高度，不随内容多少变矮；只有一行的行垂直居中。
    // 每行字号取 qtyLines 的约定：第 1 行 QTY_SIZE，第 2 行起 SUB_SIZE。
    const fixedH = Array.from({ length: rowLines }, (_, k) => Math.round((k ? SUB_SIZE : QTY_SIZE) * LINE_RATIO)).reduce((a, b) => a + b, 0) + 16
    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri]
      const lineSets = columns.map(col => col.lines(r))
      const rowH = fixedH || Math.max(...lineSets.map(ls => ls.reduce((a, ln) => a + lineH(ln), 0))) + 16
      x = PAD
      columns.forEach((col, i) => {
        const ls = lineSets[i]
        const total = ls.reduce((a, ln) => a + lineH(ln), 0)
        let ly = y + (rowH - total) / 2
        const right = col.align === 'right'
        for (const ln of ls) {
          const tx = right ? x + widths[i] - padX : x + padX
          const lf = font(ln.size, ln.bold)
          // 版心被压窄时（商品特别多、名字特别长）只截断不缩字号：
          // 同一列的字号必须始终一致，行高也就不用跟着变（需求方 2026-12-05）。
          const shown = fit(ln.text, lf, widths[i] - padX * 2)
          text(tx, ly + ln.size + 1, shown, { font: lf, fill: ln.fill || C.text, align: right ? 'right' : 'left' })
          ly += lineH(ln)
        }
        x += widths[i] + gapX
      })
      y += rowH
      // 只在两行之间画浅灰分隔线；最后一行底部不能再叠一条直线，
      // 否则直线会从圆角外框的左下 / 右下弧线外伸出去，像多出两个「线头」。
      if (ri < rows.length - 1) hline(y, C.lineSoft, PAD + tableW)
    }
    frame(PAD, top, tableW, y - top, { stroke: C.line, r: 12 })
    y += 6
  }

  // ---- ② 待发货（需求方 2026-12-08） ----
  // 已录入但未确认的出库单：一张单一行（勾了「同客户合并」则一家客户一行）。
  // 只画两样东西 —— 名称、开单日期（x月x日）；日期右边跟一个实心胶囊写「昨天 / 前天 / 三天前」，
  // 让人一眼看出这批货压了多久。段标题下不再写说明小字，直接接表格。
  {
    const pendNote = pending.length
      ? (report.pendingMerged ? `共 ${pending.length} 家 · ${pendingDocs} 单` : `共 ${pendingDocs} 单`)
      : ''
    section('二、待发货', pendNote)

    const padX = PEND_PAD
    const rowH = 40, headH = 38
    const dateW = (() => {
      let w = textW('开单日期', font(12.5, 600))
      pending.forEach(r => { w = Math.max(w, textW(r.dateLabel, font(14))) })
      return Math.ceil(w) + padX * 2
    })()
    // 胶囊列：按最长的胶囊文案测宽（合并模式文案会带「· 2单」）
    const chipColW = (() => {
      let w = 0
      pending.forEach(r => { w = Math.max(w, textW(chipTextOf(r), font(12, 600)) + 24) })
      return Math.max(64, Math.ceil(w)) + padX
    })()
    const nameW = Math.max(140, CONTENT_W - dateW - chipColW)
    const numF = font(13, 700)
    const top = y
    rect(PAD, y, CONTENT_W, headH, { fill: C.head, radii: [12, 12, 0, 0] })
    text(PAD + padX, y + 24, '名称', { font: font(12.5, 600), fill: C.mutedWarm })
    text(PAD + nameW + padX, y + 24, '开单日期', { font: font(12.5, 600), fill: C.mutedWarm })
    y += headH
    hline(y, C.line, PAD + CONTENT_W)
    if (!pending.length) {
      text(PAD + padX, y + 36, '暂无已录入未确认的出库单', { font: font(14), fill: C.muted })
      y += 50
    }
    pending.forEach((r, i) => {
      // 名称：编号 + 客户名（超宽截断，不缩字号）
      text(PAD + padX, y + 26, `${i + 1}.`, { font: numF, fill: C.accentDeep })
      const numW = textW(`${pending.length}. `, numF)
      text(PAD + padX + numW, y + 26, fit(r.name, font(15), nameW - padX * 2 - numW), { font: font(15) })
      // 开单日期
      const dx = PAD + nameW + padX
      text(dx, y + 26, r.dateLabel, { font: font(14), fill: C.text })
      // 距今天数胶囊（右对齐）
      const chipText = chipTextOf(r)
      const cw = textW(chipText, font(12, 600)) + 24
      const cx = PAD + CONTENT_W - padX - cw
      const late = r.tone === 'late', warn = r.tone === 'warn'
      rect(cx, y + 8, cw, 24, { fill: late ? C.chipLateBg : warn ? C.chipWarnBg : C.chipTodayBg, stroke: C.line, r: 12 })
      text(cx + cw / 2, y + 25, chipText, {
        font: font(12, 600), align: 'center',
        fill: late ? C.chipLateFg : warn ? C.chipWarnFg : C.chipTodayFg
      })
      y += rowH
      // 同上：末行底部由圆角外框收口，不再叠画直线，避免圆角左右下角出现突出线段。
      if (i < pending.length - 1) hline(y, C.lineSoft, PAD + CONTENT_W)
    })
    frame(PAD, top, CONTENT_W, y - top, { stroke: C.line, r: 12 })
    y += 6
  }

  // ---- ③ 库存不足：只列商品名称与可用数 ----
  section('三、库存不足提示', shortages.length ? `共 ${shortages.length} 项` : '')
  table(shortageColumns, shortages, '无库存不足商品', { rowLines: 2 })

  // ---- ④ 成品仓库存：可用库存 / 已分配数量 / 总库存 ----
  const scope = report.scope || {}
  let stockNote = stock.length ? `共 ${stock.length} 项` : ''
  if (report.zeroCount) stockNote += ` · 含 ${report.zeroCount} 项库存为 0`
  if (report.hiddenCount) stockNote += ` · 已隐藏 ${report.hiddenCount} 项全 0 商品`
  section(`四、${scope.locName || '成品仓'}库存 · ${scope.comboName || '日常点数'}`, stockNote)
  table(stockColumns, stock, !scope.comboFound || !scope.locFound
    ? `未找到${!scope.comboFound ? `商品模式「${scope.comboName}」` : ''}${!scope.comboFound && !scope.locFound ? '与' : ''}${!scope.locFound ? `库位「${scope.locName}」` : ''}，请在生成窗口里重新选择`
    : '该范围内没有商品', { rowLines: 2, tight: true })

  // 页脚不写口径说明（需求方 2026-12-05：最下面那段说明不需要）。规则留在生成窗口里讲。
  y += BOTTOM_PAD
  // 画布宽度跟着版心自适应：右边不再空出一大片（需求方 2026-12-05：背景自适应）。
  // 左右各留 PAD，最大不超过原 WIDTH（版心封顶 INNER）。
  return { width: layoutWidth, height: Math.ceil(y + EXPORT_FOOTER_H), ops, chrome }
}

/** 把版式指令回放到画布。scale > 1 时画布放大、逻辑坐标不变，导出的 PNG 更清晰 */
export function paintDailyReport (layout, scale = 2) {
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(layout.width * scale)
  canvas.height = Math.round(layout.height * scale)
  const ctx = canvas.getContext('2d')
  ctx.scale(scale, scale)
  const chrome = layout.chrome || {}
  // 纯白纸面：不铺奶油底色、不画暖金渐变刊头或任何装饰。
  ctx.fillStyle = T.bg
  ctx.fillRect(0, 0, layout.width, layout.height)
  if (chrome.masthead) {
    drawExportMasthead(ctx, { width: layout.width, pad: PAD, titleSize: 24, mono: true, ...chrome.masthead })
  }
  ctx.textBaseline = 'alphabetic'
  for (const op of layout.ops) {
    if (op.t === 'rect') {
      roundedRectPath(ctx, op.x, op.y, op.w, op.h, op.radii || op.r || 0)
      if (op.fill) { ctx.fillStyle = op.fill; ctx.fill() }
      if (op.stroke) { ctx.strokeStyle = op.stroke; ctx.lineWidth = 1; ctx.stroke() }
    } else if (op.t === 'frame') {
      if (op.r) roundedRectPath(ctx, op.x + 0.5, op.y + 0.5, op.w - 1, op.h - 1, op.r)
      else { ctx.beginPath(); ctx.rect(op.x + 0.5, op.y + 0.5, op.w - 1, op.h - 1) }
      ctx.strokeStyle = op.stroke || C.line
      ctx.lineWidth = 1
      ctx.stroke()
    } else if (op.t === 'line') {
      ctx.strokeStyle = op.stroke || C.line
      ctx.lineWidth = op.lw || 1
      ctx.beginPath()
      ctx.moveTo(op.x1, op.y1 + 0.5)
      ctx.lineTo(op.x2, op.y2 + 0.5)
      ctx.stroke()
    } else if (op.t === 'text') {
      ctx.font = op.font
      ctx.fillStyle = op.fill
      ctx.textAlign = op.align || 'left'
      ctx.fillText(op.text, op.x, op.y)
    }
  }
  drawExportFooter(ctx, {
    width: layout.width, height: layout.height, pad: PAD,
    mono: true
  })
  return canvas
}

/**
 * 选择导出倍率：默认 2x；数据量大时逐级降到 min，保证始终只出一张图。
 * limits 可按端覆盖（缺省 = 桌面口径：整档降、最低 1x）：
 *   maxH / maxArea 画布高度与面积上限；min 最低倍率；step 每次降多少。
 */
export const scaleFits = (layout, scale, limits = {}) => {
  const { maxH = MAX_CANVAS_H, maxArea = MAX_CANVAS_AREA } = limits
  return layout.height * scale <= maxH && layout.width * scale <= maxH && layout.width * scale * layout.height * scale <= maxArea
}

export function pickScale (layout, want = 2, limits = {}) {
  const { min = 1, step = 1 } = limits
  const tooBig = s => !scaleFits(layout, s, limits)
  let scale = Math.max(min, want)
  while (scale > min && tooBig(scale)) scale = Math.max(min, Math.round((scale - step) * 100) / 100)
  return scale
}

/**
 * 手机浏览器画布限值：比桌面低得多，超限不会报错、只会悄悄出一张空白或被裁掉的图。
 * iOS Safari 安全区是单边 ≤ 4096、总面积 ≤ 16,777,216 像素，按最保守的旧机型取。
 * 实在太高（商品特别多）时允许一路降下去，宁可略糊也要保证整张完整、不被裁掉：
 * 行高固定两行后，300 商品的报告约 1.66 万逻辑高，要 0.125x 才压得进 4096（这种极端情况图已经没法看字，至少是完整的一张）。
 */
export const MOBILE_CANVAS_LIMITS = Object.freeze({ maxH: 4096, maxArea: 16_777_216, min: 0.125, step: 0.25 })

/**
 * 内部：排版 → 选倍率 → 回放画布 → 编码 PNG Blob
 * opts.section 透传给 recordDailyReport（'all' 整份 / 'ship' 仅出货详情）
 */
async function renderBlob (report, { scale: want = 2, limits = null, section = 'all' } = {}) {
  await ensureExportFonts()
  const layout = recordDailyReport(report, defaultMeasure, { section })
  const lim = limits || {}
  const scale = pickScale(layout, want, lim)
  if (!scaleFits(layout, scale, lim)) throw new Error('商品过多，请筛选或分批导出')
  const canvas = paintDailyReport(layout, scale)
  if (!(canvas.width > 0) || !(canvas.height > 0)) throw new Error('图片生成失败：画布尺寸无效')
  const blob = await new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('图片生成失败'))), 'image/png'))
  if (!blob || blob.size <= 0) throw new Error('图片生成失败：导出内容为空')
  return { blob, scale, width: canvas.width, height: canvas.height }
}

/** 导出 PNG 字节（单张） */
export async function dailyReportPng (report, opts = {}) {
  const { blob, ...rest } = await renderBlob(report, opts)
  return { bytes: new Uint8Array(await blob.arrayBuffer()), ...rest }
}

/** 导出 PNG Blob（单张）：手机端长按保存 / 系统分享要用 Blob 或 data URL，不要字节数组 */
export async function dailyReportBlob (report, opts = {}) {
  return renderBlob(report, opts)
}

/** 界面预览用 data URL（低倍率，轻量）。传 limits 时按限值自动降倍率 */
export function dailyReportDataUrl (report, scale = 1, limits = null, section = 'all') {
  const layout = recordDailyReport(report, defaultMeasure, { section })
  const lim = limits || {}
  const useScale = limits ? pickScale(layout, scale, lim) : scale
  if (!scaleFits(layout, useScale, lim)) throw new Error('商品过多，请筛选或分批导出')
  const url = paintDailyReport(layout, useScale).toDataURL('image/png')
  if (!/^data:image\//.test(url) || url.length <= url.indexOf(',') + 1) throw new Error('图片生成失败：导出内容为空')
  return url
}
