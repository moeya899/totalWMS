// ============================================================
// 合并拣货单 · 图片导出（canvas 逐格绘制）
// 与页面预览同一套块结构：blocks = [{ categoryRow, headers, rows }]
// 导出图专供黑白打印：纯白底 + 黑/灰文字 + 中性灰细网格，无任何渐变、色块、彩色品牌标识。
// ============================================================
import { wrapHeaderName } from './pickDisplay.js'
import { EXPORT_FONT, EXPORT_MONO as M, exportFont } from './exportTheme.js'
import { EXPORT_FOOTER_H, drawExportFooter } from './exportCanvas.js'

/** 类别行里的空占位合并成 colspan（预览与图片共用，与 Excel 合并单元格一致） */
export function catSegments (row, headers = null) {
  if (!row || !row.length) return []
  // 类别行最后一格是否“尾占位”取决于表头：只有右侧还有合计/备注列时，最后一格才是空占位；
  // 隐藏合计且无备注时最后一格属于最后一个商品类别，多商品类别必须继续跨列。
  const hasTrailingPlaceholder = headers == null || ['合计', '备注'].includes(String(headers[headers.length - 1] ?? '').trim())
  const end = row.length - (hasTrailingPlaceholder ? 1 : 0)
  const segs = [{ label: row[0] || '类别', span: 1 }]
  for (let i = 1; i < end; i++) {
    if (row[i]) segs.push({ label: row[i], span: 1 })
    else if (segs.length) segs[segs.length - 1].span++
  }
  // 备注列上方的类别格是空占位（不是「合计」），留空即可
  if (hasTrailingPlaceholder) segs.push({ label: row[row.length - 1] || '', span: 1 })
  return segs
}

export const isTotalRow = (block, i) =>
  i === block.rows.length - 1 && block.rows.length > 1 && block.rows[i]?.[0] === '合计'

export const blockLabel = (i, total) =>
  total <= 1 ? '' : (i === 0 ? '上块 · 商品组合内' : '下块 · 其余商品')

/**
 * 画拣货单 PNG。
 * 返回 { ok: true, pages: [Uint8Array], scale, firstBytes } 或 { ok: false, message }。
 */
export function renderPickImagePages ({
  blocks = [], title = '合并拣货单', printTime = '', note = '',
  font = EXPORT_FONT,
  perImage = 120, targetBytes = 800 * 1024
}) {
  const bs = blocks
  // 展平成绘制项，块间保留两行空行；分页按项切，避免超大画布
  const items = []
  bs.forEach((b, bi) => {
    if (bi > 0) items.push({ type: 'gap', bi })
    if (bs.length > 1) items.push({ type: 'label', bi, text: blockLabel(bi, bs.length) })
    if (b.categoryRow) items.push({ type: 'category', bi, row: b.categoryRow })
    items.push({ type: 'header', bi, row: b.headers })
    if (b.units) items.push({ type: 'unit', bi, row: b.units })
    b.rows.forEach((row, i) => items.push({
      type: isTotalRow(b, i) ? 'total' : 'data', bi, ri: i, row, cells: b.cells || null
    }))
  })
  const meas = document.createElement('canvas').getContext('2d')
  const cellFont = exportFont(13, 450), headFont = exportFont(13, 600)
  // 标题比旧版小一号，基线下移到 42；副信息行同步下移到 64，整体更克制。
  const titleFont = exportFont(22, 600, 'display')
  const infoFont = exportFont(12.5, 500)
  // 字体测量偶尔会返回非法宽度；这里统一兜底，绝不让 NaN 流进画布尺寸。
  const textW = (v, f) => {
    if (!meas) return 0
    meas.font = f
    const w = meas.measureText(String(v ?? '')).width
    return Number.isFinite(w) && w > 0 ? w : 0
  }
  // 列宽完全由内容决定；表头商品名在语义断点处折行（见 pickDisplay.wrapHeaderName），
  // 折行目标 = 该列数据格已经占掉的宽度：单行放得下就不折。
  const LINE_H = 15, SUB_H = 13, SUB_GAP = 7, CELL_PAD = 5, MIN_COL = 24
  // 数量格把「最小销售单元/作业单元」拆两行，用高度换宽度。
  // 只按斜杠拆双口径：1600支/100提 → 1600支 / 100提；-121盒/-10箱-1盒 → -121盒 / -10箱-1盒。
  // 没有斜杠的文本（客户名、纯数字合计）保持单行，也不拆数字内部的 + -。
  const cellLines = v => {
    const str = String(v ?? '')
    const parts = str.split('/')
    if (parts.length === 2 && parts[0].trim() && parts[1].trim()) return parts
    return [str]
  }
  // 一格拆成若干「文本 + 字体 + 行高」。有结构化 cells 时：上行最小销售单元（正常字号）、
  // 下行作业单元（小一号）；没有就退回按「/」拆两行的旧文本。
  const subFont = f => f.replace(/(\d+)px/, (_, n) => `${Number(n) - 2}px`)
  const cellParts = (v, cell, f) => {
    if (cell && cell.main) {
      const parts = [{ text: cell.main, font: f, h: LINE_H }]
      if (cell.sub) parts.push({ text: cell.sub, font: subFont(f), h: SUB_H + SUB_GAP })
      return parts
    }
    return cellLines(v).map(text => ({ text, font: f, h: LINE_H }))
  }
  const partsW = parts => Math.max(0, ...parts.map(p => textW(p.text, p.font)))
  const partsH = parts => parts.reduce((s, p) => s + p.h, 0)
  const cellOf = (it, j) => it.cells?.[it.ri]?.[j] || null
  // 每块独立测列宽，不受另一块列数牵连；图片宽度取最宽那块，短块右侧自然留白
  const blockCols = []
  const blockHeadLines = []
  bs.forEach(b => {
    // 矩阵会被 aoa_to_sheet 补齐到最长行，尾部空字符串是「幽灵列」，先剥掉再测宽
    let n = b.headers.length
    while (n > 1 && !String(b.headers[n - 1] ?? '').trim()) n--
    const ws = Array.from({ length: n }, () => 0)
    const put = (j, w) => {
      if (j < ws.length && Number.isFinite(w)) ws[j] = Math.max(ws[j], Math.ceil(w))
    }
    // 1) 先量数据格：表头折行要拿它当目标宽度
    b.rows.forEach((row, ri) => row.forEach((v, j) => {
      const f = isTotalRow(b, ri) ? headFont : cellFont
      put(j, partsW(cellParts(v, b.cells?.[ri]?.[j], f)) + CELL_PAD * 2)
    }))
    // 1b) 单位栏文字也参与列宽
    if (b.units) b.units.forEach((v, j) => put(j, textW(v, cellFont) + CELL_PAD * 2))
    // 2) 再按目标宽度折表头，取折后最宽的一行定列宽
    const headLines = b.headers.map((v, j) => wrapHeaderName(v, x => textW(x, headFont), ws[j] || 0))
    headLines.forEach((lines, j) => put(j, Math.max(0, ...lines.map(x => textW(x, headFont))) + CELL_PAD * 2))
    // 3) 类别行是合并单元格：标签必须放得下，不足时把差额摊到该段各列
    if (b.categoryRow) {
      let ci = 0
      catSegments(b.categoryRow.slice(0, n), b.headers.slice(0, n)).forEach(seg => {
        const span = Math.max(1, Math.min(seg.span, n - ci))
        const need = textW(seg.label, headFont) + CELL_PAD * 2
        let have = 0
        for (let k = 0; k < span; k++) have += ws[ci + k]
        if (have < need) {
          const add = Math.ceil((need - have) / span)
          for (let k = 0; k < span; k++) ws[ci + k] += add
        }
        ci += span
      })
    }
    blockCols.push(ws.map(w => Math.max(MIN_COL, w)))
    blockHeadLines.push(headLines)
  })
  const rowH = 34, headH = 32, unitH = 27, catH = 28, labelH = 28, gapH = 16, titleH = 96
  const PAGE_PAD = 32
  let tableW = Math.max(1, ...blockCols.map(ws => ws.reduce((a, b) => a + b, 0)))
  const headW = textW(title, titleFont)
  // 打印时间与单据信息合成一行（v1.0.39 起），放在标题正下方
  const infoLine = [printTime, note].filter(Boolean).join('  ')
  const noteW = Math.max(headW, textW(infoLine, infoFont))
  const width = Math.max(560, Math.ceil(tableW + PAGE_PAD * 2), Math.ceil(noteW + PAGE_PAD * 2))
  const leftPad = PAGE_PAD
  // Expand columns proportionally to fill the printable width, so narrow pick lists
  // never sit in the left corner with a large unused margin on the right.
  const targetTableW = width - PAGE_PAD * 2
  if (tableW < targetTableW) {
    const factor = targetTableW / tableW
    blockCols.forEach(ws => ws.forEach((_, i) => { ws[i] *= factor }))
    tableW = targetTableW
  }
  // 行高随本行最高的一格自适应：表头按语义折行，数量格可能是「主行 + 小字副行」。
  const contentH = it => {
    if (it.type === 'header') {
      const lines = blockHeadLines[it.bi] || []
      return Math.max(1, ...((it.row || []).map((_, j) => (lines[j] || ['']).length))) * LINE_H
    }
    if (it.type === 'data' || it.type === 'total') {
      const f = it.type === 'total' ? headFont : cellFont
      return Math.max(LINE_H, ...((it.row || []).map((v, j) => partsH(cellParts(v, cellOf(it, j), f)))))
    }
    return 0
  }
  const itemH = it => {
    const base = ({ gap: gapH, label: labelH, category: catH, header: headH, unit: unitH, total: rowH, data: rowH }[it.type] || rowH)
    if (it.type === 'header') return Math.max(base, contentH(it) + 17)
    if (it.type === 'data' || it.type === 'total') return Math.max(base, contentH(it) + 12)
    return base
  }
  const chunks = Math.max(1, Math.ceil(items.length / perImage))

  function renderBytes (part, ci, scale) {
    const h = titleH + part.reduce((s, it) => s + itemH(it), 0) + PAGE_PAD + EXPORT_FOOTER_H
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(h * scale)
    const ctx = canvas.getContext('2d')
    ctx.scale(scale, scale)
    // 纯白纸面：不铺奶油底色、不画暖金渐变刊头、不画落日装饰。
    ctx.fillStyle = M.bg
    ctx.fillRect(0, 0, width, h)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = M.ink; ctx.font = titleFont
    ctx.fillText(title, leftPad, 42)
    // 右上角不再绘制 VIRTUOSA_ / logo；下方只留打印时间与单据信息。
    ctx.fillStyle = M.muted; ctx.font = infoFont
    ctx.fillText(infoLine, leftPad, 64)

    let y = titleH
    for (const it of part) {
      const ih = itemH(it)
      if (it.type === 'gap') { y += ih; continue }
      if (it.type === 'label') {
        ctx.fillStyle = M.ink; ctx.font = exportFont(12.5, 600)
        ctx.textAlign = 'left'
        ctx.fillText(it.text, leftPad, y + 19); y += ih; continue
      }
      const colW = blockCols[it.bi] || []
      if (it.type === 'category') {
        let x = leftPad
        const segs = catSegments(it.row.slice(0, colW.length), (bs[it.bi]?.headers || []).slice(0, colW.length))
        let ci2 = 0
        segs.forEach(seg => {
          let w = 0
          for (let k = 0; k < seg.span && ci2 + k < colW.length; k++) w += colW[ci2 + k]
          // 类别行：白底黑字加粗，不铺色块。
          ctx.fillStyle = M.bg
          ctx.fillRect(x, y, w, ih)
          ctx.fillStyle = M.ink; ctx.font = exportFont(13, 600); ctx.textAlign = 'center'
          ctx.fillText(seg.label, x + w / 2, y + 18); ctx.textAlign = 'left'
          ctx.strokeStyle = M.grid; ctx.lineWidth = 1; ctx.strokeRect(x, y, w, ih)
          x += w; ci2 += seg.span
        })
        y += ih; continue
      }
      // header / unit / data / total：表格内所有文字水平居中（客户名/数量/合计/表头一律居中）。
      // 打印版全部白底：表头 / 合计用加粗区分，单位与表头用深灰，数据与负数用黑色；无彩色、无灰度底纹。
      let x = leftPad
      ctx.fillStyle = M.bg
      ctx.fillRect(leftPad, y, colW.reduce((a, b) => a + b, 0), ih)
      const headLines = blockHeadLines[it.bi] || []
      for (let j = 0; j < colW.length; j++) {
        const cw = colW[j], v = (it.row || [])[j] ?? ''
        ctx.save(); ctx.beginPath(); ctx.rect(x, y, cw, ih); ctx.clip()
        const f = (it.type === 'header' || it.type === 'total') ? headFont : cellFont
        const parts = it.type === 'header'
          ? (headLines[j] || ['']).map(text => ({ text, font: f, h: LINE_H }))
          : it.type === 'unit'
            ? [{ text: String(v ?? ''), font: f, h: LINE_H }]
            : cellParts(v, cellOf(it, j), f)
        const mutedCell = it.type === 'header' || it.type === 'unit'
        ctx.fillStyle = mutedCell ? M.muted : M.text
        ctx.textAlign = 'center'
        const blockH = partsH(parts)
        let ty = y + (ih - blockH) / 2
        for (const p of parts) {
          ctx.font = p.font
          ty += p.h
          ctx.fillText(p.text, x + cw / 2, ty - (p.h === LINE_H ? 2 : 2))
        }
        ctx.restore()
        ctx.strokeStyle = M.grid; ctx.lineWidth = 1; ctx.strokeRect(x, y, cw, ih)
        x += cw
      }
      y += ih
    }
    // 黑白页脚：没有渐变带、没有右下角「合并拣货单」字样；仅保留左下角灰度品牌标识与一条细分隔线。
    drawExportFooter(ctx, { width, height: h, pad: PAGE_PAD, mono: true })
    // 画布尺寸非法时 toDataURL 会返回 "data:,"，这里显式拦下，不产出空文件。
    if (!canvas.width || !canvas.height || canvas.width > 16000 || canvas.height > 16000) return null
    const dataUrl = canvas.toDataURL('image/png')
    const comma = dataUrl.indexOf(',')
    if (comma < 0 || comma === dataUrl.length - 1) return null
    const bin = atob(dataUrl.slice(comma + 1))
    if (!bin.length) return null
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes
  }

  const firstPart = items.slice(0, perImage)
  const firstH = titleH + firstPart.reduce((s, it) => s + itemH(it), 0) + PAGE_PAD + EXPORT_FOOTER_H
  // 同时受宽度、高度、总像素三项限制；任何一项非法都不能让倍率变成 NaN。
  const rawMax = Math.min(5, Math.floor(16000 / width), Math.floor(16000 / firstH), Math.floor(Math.sqrt(120000000 / (width * firstH))))
  const maxScale = Number.isFinite(rawMax) ? Math.max(1, rawMax) : 1
  let scale = Math.max(1, Math.min(2, maxScale))
  let firstBytes = renderBytes(firstPart, 0, scale)
  while (!firstBytes && scale > 1) firstBytes = renderBytes(firstPart, 0, --scale)
  if (!firstBytes) return { ok: false, message: '图片生成失败，请缩小导出范围后重试' }
  while (firstBytes.length < targetBytes && scale < maxScale) {
    const next = scale + 1
    const bigger = renderBytes(firstPart, 0, next)
    if (!bigger || bigger.length <= firstBytes.length) break
    scale = next
    firstBytes = bigger
  }
  const pages = []
  for (let ci = 0; ci < chunks; ci++) {
    let bytes = ci === 0 ? firstBytes : null
    let tryScale = scale
    while (!bytes && tryScale > 1) bytes = renderBytes(items.slice(ci * perImage, (ci + 1) * perImage), ci, tryScale--)
    if (!bytes) bytes = renderBytes(items.slice(ci * perImage, (ci + 1) * perImage), ci, 1)
    if (!bytes) return { ok: false, message: `第 ${ci + 1} 张图片生成失败，已停止导出` }
    pages.push(bytes)
  }
  return { ok: true, pages, scale, firstBytes }
}
