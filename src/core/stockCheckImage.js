import { EXPORT_MONO as T, exportFont } from './exportTheme.js'
import {
  EXPORT_MONO_HEADER_H, EXPORT_FOOTER_H, drawExportMasthead,
  drawExportFooter, drawIndexBadge, roundedRectPath, packMetaLines
} from './exportCanvas.js'
import { pickScale, scaleFits, DESKTOP_CANVAS_LIMITS, MOBILE_CANVAS_LIMITS } from './dailyReportImage.js'

const W = 960
const PAD = 28
const GAP = 14
const BODY_W = W - PAD * 2
const MAX_H = 1380
const CARD_W = (BODY_W - GAP) / 2
const CARD_PAD_X = 12
const CARD_PAD_TOP = 12
const CARD_PAD_BOTTOM = 12
const SEQ_W = 28
const CONTENT_X = CARD_PAD_X + SEQ_W
const CARD_TEXT_W = CARD_W - CONTENT_X - CARD_PAD_X
const TITLE_H = 24
const ENTRY_H = 20
const ROW_GAP = 12
const ENTRY_SEP = '   '

// Must match drawExportMasthead's meta font (13.5 / 500) so pre-wrapped note lines fit exactly.
const FONT_NOTE = exportFont(13.5, 500)
const FONT_PRODUCT = exportFont(15, 600)
const FONT_ENTRY = exportFont(12.5, 450)

function textWidth (meas, text, font) {
  meas.font = font
  return meas.measureText(String(text ?? '')).width
}

function fitText (meas, text, font, maxW) {
  const s = String(text ?? '')
  if (textWidth(meas, s, font) <= maxW) return s
  const ell = '…'
  const ellW = textWidth(meas, ell, font)
  let out = ''
  for (const ch of s) {
    if (textWidth(meas, out + ch, font) + ellW > maxW) break
    out += ch
  }
  return out + ell
}

function breakToken (meas, tk, maxW) {
  if (textWidth(meas, tk.text, FONT_ENTRY) <= maxW) return [tk]
  const pieces = []
  let cur = ''
  for (const ch of tk.text) {
    if (cur && textWidth(meas, cur + ch, FONT_ENTRY) > maxW) {
      pieces.push({ ...tk, text: cur })
      cur = ch
    } else cur += ch
  }
  if (cur) pieces.push({ ...tk, text: cur })
  return pieces
}

function buildCards (model, meas) {
  const kw = textWidth(meas, '其中：', FONT_ENTRY)
  const sepW = textWidth(meas, ENTRY_SEP, FONT_ENTRY)
  const availW = CARD_TEXT_W - kw
  return model.products.map((p, pi) => {
    const lines = []
    let firstOfProduct = true
    for (const g of p.locGroups) {
      const raw = g.items.map(it => ({
        text: `${g.locName}-${it.poolLabel} ${it.qtyText}`,
        neg: it.qtyI < 0
      }))
      const tokens = []
      raw.forEach(tk => {
        const parts = breakToken(meas, tk, availW)
        parts.forEach((part, idx) => tokens.push({ ...part, tightBefore: idx > 0 }))
      })
      const visual = []
      let cur = []
      let curW = 0
      for (const tk of tokens) {
        const tw = textWidth(meas, tk.text, FONT_ENTRY)
        const addSep = cur.length && !tk.tightBefore ? sepW : 0
        if (cur.length && curW + addSep + tw > availW) {
          visual.push(cur)
          cur = [tk]
          curW = tw
        } else {
          curW += addSep + tw
          cur.push(tk)
        }
      }
      if (cur.length) visual.push(cur)
      visual.forEach((lineTokens, li) => {
        lines.push({
          prefix: firstOfProduct && li === 0 ? '其中：' : '',
          tokens: lineTokens
        })
      })
      firstOfProduct = false
    }
    const h = CARD_PAD_TOP + TITLE_H + 2 + lines.length * ENTRY_H + CARD_PAD_BOTTOM
    return { seq: pi + 1, title: p.title, lines, h }
  })
}

function buildPages (cards, contentTop) {
  const cap = MAX_H - contentTop - 24 - EXPORT_FOOTER_H
  const rows = []
  for (let i = 0; i < cards.length; i += 2) {
    const pair = cards[i + 1] ? [cards[i], cards[i + 1]] : [cards[i]]
    rows.push({ cards: pair, h: Math.max(...pair.map(c => c.h)) })
  }
  const pages = []
  let cur = []
  let used = 0
  for (const row of rows) {
    const mt = cur.length ? ROW_GAP : 0
    if (used > 0 && used + mt + row.h > cap) {
      pages.push({ rows: cur, used })
      cur = []
      used = 0
    }
    const gap = cur.length ? ROW_GAP : 0
    cur.push({ ...row, mt: gap })
    used += gap + row.h
  }
  if (cur.length || !pages.length) pages.push({ rows: cur, used })
  return pages
}

function drawCard (ctx, meas, card, x, y, layout) {
  // 黑白打印卡片：纯白底 + 中性灰细描边，无阴影、无色块。
  roundedRectPath(ctx, x, y, CARD_W, card.h, 12)
  ctx.fillStyle = T.surface
  ctx.fill()
  ctx.strokeStyle = T.line
  ctx.lineWidth = 1
  ctx.stroke()

  ctx.save()
  roundedRectPath(ctx, x, y, CARD_W, card.h, 12)
  ctx.clip()
  const top = y + CARD_PAD_TOP
  ctx.textAlign = 'left'
  drawIndexBadge(ctx, x + CARD_PAD_X, top, 22, card.seq)
  ctx.font = FONT_PRODUCT
  ctx.fillStyle = T.text
  ctx.fillText(fitText(meas, card.title, FONT_PRODUCT, CARD_TEXT_W), x + CONTENT_X, top + 15.5)

  let ly = top + TITLE_H + 3
  ctx.font = FONT_ENTRY
  for (const line of card.lines) {
    const baseline = ly + 14
    if (line.prefix) {
      ctx.fillStyle = T.muted
      ctx.fillText(line.prefix, x + CONTENT_X, baseline)
    }
    let tx = x + CONTENT_X + layout.kw
    line.tokens.forEach((tk, i) => {
      if (i && !tk.tightBefore) tx += layout.sepW
      ctx.fillStyle = tk.neg ? T.red : T.text
      ctx.fillText(tk.text, tx, baseline)
      tx += textWidth(meas, tk.text, FONT_ENTRY)
    })
    ly += ENTRY_H
  }
  ctx.restore()
}

function pageHeight (page, contentTop) {
  return Math.max(340, contentTop + page.used + 24 + EXPORT_FOOTER_H)
}

// 画布限值：窄屏（手机浏览器直接打开桌面页）按 iOS Safari 的严格上限；都禁止降到 1x 以下——再糊就没法对照盘点。
function canvasLimits () {
  const narrow = typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 820px)').matches
  return narrow ? { ...MOBILE_CANVAS_LIMITS, min: 1, step: 0.5 } : DESKTOP_CANVAS_LIMITS
}

function renderCanvas ({ page, ci, totalPages, scale, noteLines, contentTop, layout, meas }) {
  const h = pageHeight(page, contentTop)
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(W * scale)
  canvas.height = Math.round(h * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('当前浏览器无法绘制导出图片')
  ctx.scale(scale, scale)
  // 黑白模式：纯白背景 + 紧凑黑字刊头，无渐变、无装饰、无顶部品牌。
  ctx.fillStyle = T.bg
  ctx.fillRect(0, 0, W, h)
  drawExportMasthead(ctx, { width: W, pad: PAD, title: '盘点核对表', metaLines: noteLines, titleSize: 24, mono: true })

  let y = contentTop
  for (const row of page.rows) {
    y += row.mt
    row.cards.forEach((card, col) => {
      drawCard(ctx, meas, card, PAD + col * (CARD_W + GAP), y, layout)
    })
    y += row.h
  }
  drawExportFooter(ctx, { width: W, height: h, pad: PAD, mono: true })
  return canvas
}

function canvasToPngBytes (canvas) {
  if (!canvas || !(canvas.width > 0) || !(canvas.height > 0)) throw new Error('图片生成失败：画布尺寸无效')
  if (typeof canvas.toDataURL !== 'function') throw new Error('当前浏览器无法导出图片')
  let dataUrl = ''
  try {
    dataUrl = canvas.toDataURL('image/png')
  } catch {
    throw new Error('图片生成失败：画布超出浏览器限制，请减少所选库位 / 库存池后重试')
  }
  // 超限的 Safari / 部分 WebView 不会抛错，而是静默返回 "data:,"；不校验就会产出 0 字节 PNG。
  if (!/^data:image\/png;base64,/.test(dataUrl)) {
    throw new Error('图片生成失败：浏览器未返回有效图片数据（画布可能超出尺寸上限）')
  }
  const encoded = dataUrl.slice(dataUrl.indexOf(',') + 1)
  if (!encoded) throw new Error('图片生成失败：导出内容为空')
  let bin = ''
  try {
    bin = atob(encoded)
  } catch {
    throw new Error('图片生成失败：导出数据损坏')
  }
  if (!bin.length) throw new Error('图片生成失败：导出内容为空')
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** 盘点核对表 · 图片导出：每个商品一张带序号的卡片，两列排版，多页自动分张。 */
export function renderStockCheckImagePages ({ model, noteText = '' }) {
  const meas = document.createElement('canvas').getContext('2d')
  if (!meas) throw new Error('当前浏览器无法绘制导出图片')
  const cards = buildCards(model, meas)
  const layout = {
    kw: textWidth(meas, '其中：', FONT_ENTRY),
    sepW: textWidth(meas, ENTRY_SEP, FONT_ENTRY),
    headerH: EXPORT_MONO_HEADER_H
  }
  const noteLines = packMetaLines(meas, String(noteText || '').split(/\s*[·｜]\s*/), FONT_NOTE, BODY_W, 3)
  layout.headerH = EXPORT_MONO_HEADER_H + Math.max(0, noteLines.length - 1) * 18
  const contentTop = layout.headerH + 14
  const pages = buildPages(cards, contentTop)
  const totalPages = pages.length

  // 所有页共用同一个倍率：用「最高一页」参与限值判断，任何一页都不会超出画布上限。
  const limits = canvasLimits()
  const box = { width: W, height: Math.max(...pages.map(p => pageHeight(p, contentTop))) }
  const base = pickScale(box, 2, limits)
  if (!scaleFits(box, base, limits)) {
    throw new Error('盘点核对表内容过多，超出浏览器画布上限，请减少所选库位 / 库存池后分批导出')
  }

  const render = (page, ci, scale) => renderCanvas({ page, ci, totalPages, scale, noteLines, contentTop, layout, meas })
  let scale = base
  let firstCanvas = render(pages[0], 0, scale)
  let firstBytes = canvasToPngBytes(firstCanvas)
  // 首张体积小则尝试升到 3x（仅当 3x 仍在画布限值内）
  if (firstBytes.length < 250 * 1024) {
    const hi = pickScale(box, 3, limits)
    if (hi > scale) {
      scale = hi
      firstCanvas = render(pages[0], 0, scale)
      firstBytes = canvasToPngBytes(firstCanvas)
    }
  }
  const out = []
  for (let ci = 0; ci < totalPages; ci++) {
    const canvas = ci === 0 ? firstCanvas : render(pages[ci], ci, scale)
    const bytes = ci === 0 ? firstBytes : canvasToPngBytes(canvas)
    if (!bytes.length) throw new Error('图片生成失败：导出内容为空')
    out.push({ bytes, width: canvas.width, height: canvas.height })
  }
  return { pages: out, scale, width: W }
}
