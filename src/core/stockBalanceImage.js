// ==========================================================================
// 库存余额 · PNG 导出（桌面 StockQuery 与手机 MobileStock 共用这一份）
// 黑白打印视觉：纯白纸面、黑字 / 深灰表头、中性灰细线圆角表格、无渐变页脚（同合并拣货单）。
// 调用方只负责把当前界面的列 / 行 / 负数口径换算成文本，绘制与分页都在这里。
// ==========================================================================
import { EXPORT_MONO as C, exportFont } from './exportTheme.js'
import {
  EXPORT_MONO_HEADER_H, EXPORT_FOOTER_H, drawExportMasthead,
  drawExportFooter, packMetaLines, fitCanvasText, roundedRectPath, strokeRoundRect
} from './exportCanvas.js'
import { pickScale } from './dailyReportImage.js'

const DEFAULT_LIMITS = Object.freeze({ maxH: 16384, maxArea: 32 * 1024 * 1024, min: 1, step: 1 })

const cellTextOf = v => String((v && typeof v === 'object' ? v.text : v) ?? '')
const isNegCell = v => !!(v && typeof v === 'object' && v.negative)

/**
 * @param {object} opts
 * @param {string} opts.title             主标题，如「库存余额」
 * @param {string} [opts.ghost]           刊头右侧的斜体英文点题
 * @param {string} [opts.kicker]          右上角英文眉题
 * @param {string[]} [opts.metaParts]     查询范围 / 导出时间 / 行数，自动折成至多 3 行
 * @param {{label:string,num?:boolean}[]} opts.columns
 * @param {(string|{text:string,negative?:boolean})[][]} opts.rows
 * @param {string} [opts.footerLabel]     页脚右侧说明
 * @param {boolean} [opts.compact]        手机紧凑密度
 */
export function renderStockBalanceImagePages ({
  title = '库存余额', ghost = 'Stock Balance', kicker = 'INVENTORY BALANCE',
  metaParts = [], columns = [], rows = [], footerLabel = '库存余额', compact = false,
  limits = {}, wantScale = 2, maxScale = 4, targetBytes = 400 * 1024, perImage = 100
}) {
  if (!rows.length) throw new Error('当前没有可导出的库存记录')
  if (!columns.length) throw new Error('没有可导出的显示列')

  const meas = document.createElement('canvas').getContext('2d')
  if (!meas) throw new Error('当前浏览器无法绘制导出图片')

  const pad = compact ? 14 : 32
  const cellPadX = compact ? 8 : 12
  const rowH = compact ? 30 : 32
  const headH = compact ? 38 : 42
  const tableTopGap = compact ? 10 : 12
  const bottomGap = 24
  const cellFont = exportFont(13, 450)
  const cellStrong = exportFont(13, 600)
  const headFont = exportFont(compact ? 12 : 12.5, 600)
  const metaFont = exportFont(13.5, 500)

  // Column widths from the actual displayed text, so desktop / mobile agree on what fits.
  const widths = columns.map((col, i) => {
    meas.font = headFont
    let w = meas.measureText(String(col.label ?? '')).width
    meas.font = cellFont
    for (const row of rows) w = Math.max(w, meas.measureText(cellTextOf(row?.[i])).width)
    return Math.max(compact ? 52 : 64, Math.min(compact ? 320 : 420, Math.ceil(w) + cellPadX * 2))
  })
  let width = Math.max(compact ? 360 : 600, widths.reduce((a, b) => a + b, 0) + pad * 2)
  // When the canvas is widened for the masthead, share the extra room between columns.
  let extraW = width - pad * 2 - widths.reduce((a, b) => a + b, 0)
  if (extraW > 0) widths.forEach((_, i) => { widths[i] += extraW / columns.length })
  const tableW = width - pad * 2

  const metaLines = packMetaLines(meas, metaParts, metaFont, tableW, 3)
  const headerH = EXPORT_MONO_HEADER_H + Math.max(0, metaLines.length - 1) * 18
  const tableTop = headerH + tableTopGap
  const chunks = Math.ceil(rows.length / perImage)
  const lim = { ...DEFAULT_LIMITS, ...limits }
  const minScale = lim.min
  const step = lim.step || 1
  const pageHeight = count => Math.ceil(tableTop + headH + count * rowH + bottomGap + EXPORT_FOOTER_H)
  const firstH = pageHeight(Math.min(perImage, rows.length))
  const box = { width, height: firstH }

  const maxFitFor = h => Math.min(maxScale, lim.maxH / width, lim.maxH / h, Math.sqrt(lim.maxArea / (width * h)))
  const firstMax = maxFitFor(firstH)
  if (!(firstMax >= minScale)) throw new Error('内容过多，超出浏览器画布上限，请减少显示列或筛选行后重试')

  function renderChunk (part, ci, scale) {
    const h = pageHeight(part.length)
    const pxW = Math.round(width * scale)
    const pxH = Math.round(h * scale)
    if (!(pxW > 0) || !(pxH > 0) || pxW > lim.maxH || pxH > lim.maxH || pxW * pxH > lim.maxArea) {
      throw new Error('导出图片尺寸过大，请减少显示列或筛选行后重试')
    }
    const canvas = document.createElement('canvas')
    canvas.width = pxW
    canvas.height = pxH
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('当前浏览器无法绘制导出图片')
    ctx.scale(scale, scale)

    // 黑白模式：纯白背景 + 紧凑黑字刊头，不画渐变 / 装饰 / 顶部品牌。
    ctx.fillStyle = C.bg
    ctx.fillRect(0, 0, width, h)
    drawExportMasthead(ctx, { width, pad, title, metaLines, titleSize: 24, mono: true })

    // 白底圆角表格 + 中性灰横线；表头加粗深色字，数据行白底，负数加粗黑字。
    ctx.save()
    roundedRectPath(ctx, pad, tableTop, tableW, headH + part.length * rowH, 12)
    ctx.clip()
    ctx.fillStyle = C.surface
    ctx.fillRect(pad, tableTop, tableW, headH + part.length * rowH)
    ctx.fillStyle = C.head
    ctx.fillRect(pad, tableTop, tableW, headH)
    ctx.textBaseline = 'alphabetic'
    ctx.font = headFont
    ctx.fillStyle = C.mutedWarm
    let x = pad
    columns.forEach((col, i) => {
      const cw = widths[i]
      ctx.save()
      ctx.beginPath()
      ctx.rect(x, tableTop, cw, headH)
      ctx.clip()
      ctx.textAlign = col.num ? 'right' : 'left'
      const label = fitCanvasText(meas, col.label, headFont, cw - cellPadX * 2)
      ctx.fillText(label, col.num ? x + cw - cellPadX : x + cellPadX, tableTop + headH / 2 + 4.3)
      ctx.restore()
      x += cw
    })
    ctx.fillStyle = C.grid
    ctx.fillRect(pad, tableTop + headH - 1, tableW, 1)

    part.forEach((row, ri) => {
      const y = tableTop + headH + ri * rowH
      if (ri % 2 === 1) {
        ctx.fillStyle = C.surfaceWarm
        ctx.fillRect(pad, y, tableW, rowH)
      }
      x = pad
      columns.forEach((col, i) => {
        const cw = widths[i]
        const raw = row?.[i]
        const neg = isNegCell(raw)
        const font = neg ? cellStrong : cellFont
        ctx.save()
        ctx.beginPath()
        ctx.rect(x, y, cw, rowH)
        ctx.clip()
        ctx.font = font
        ctx.fillStyle = neg ? C.red : C.text
        ctx.textAlign = col.num ? 'right' : 'left'
        const shown = fitCanvasText(meas, cellTextOf(raw), font, cw - cellPadX * 2)
        ctx.fillText(shown, col.num ? x + cw - cellPadX : x + cellPadX, y + rowH / 2 + 4.5)
        ctx.restore()
        x += cw
      })
      if (ri < part.length - 1) {
        ctx.fillStyle = C.lineSoft
        ctx.fillRect(pad, y + rowH - 1, tableW, 1)
      }
    })
    ctx.restore()
    strokeRoundRect(ctx, pad + 0.5, tableTop + 0.5, tableW - 1, headH + part.length * rowH - 1, 12, C.line, 1)

    drawExportFooter(ctx, { width, height: h, pad, mono: true })

    let dataUrl = ''
    try { dataUrl = canvas.toDataURL('image/png') } catch { throw new Error('浏览器生成 PNG 失败，请减少显示列或筛选行后重试') }
    if (!dataUrl.startsWith('data:image/png') || dataUrl.length <= dataUrl.indexOf(',') + 1) {
      throw new Error('浏览器生成了空图片，请减少显示列或筛选行后重试')
    }
    const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1))
    if (!bin.length) throw new Error('浏览器生成了空图片，请减少显示列或筛选行后重试')
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return { bytes, width: pxW, height: pxH }
  }

  let scale = pickScale(box, Math.min(wantScale, firstMax), lim)
  let first = renderChunk(rows.slice(0, perImage), 0, scale)
  for (const want of [2, 3, 4]) {
    if (want <= scale || first.bytes.length >= targetBytes || scale >= maxScale) continue
    const cap = Math.min(maxScale, firstMax)
    if (cap <= scale + 1e-6) break
    let next = Math.min(cap, want)
    // Snap upward to the configured step, never above the fitted cap.
    next = Math.floor((next - minScale) / step + 1e-9) * step + minScale
    next = Math.min(cap, next)
    if (next <= scale + 1e-6) continue
    const hi = renderChunk(rows.slice(0, perImage), 0, next)
    if (hi.bytes.length <= first.bytes.length) break
    scale = next
    first = hi
  }
  const pages = [first]
  for (let ci = 1; ci < chunks; ci++) {
    const part = rows.slice(ci * perImage, (ci + 1) * perImage)
    pages.push(renderChunk(part, ci, scale))
  }
  return { pages, scale, firstBytes: first.bytes, width: first.width, height: first.height }
}
