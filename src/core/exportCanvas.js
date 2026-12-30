// ==========================================================================
// Shared Canvas primitives for every exported PNG.
// Pure vector drawing: no images, no CORS, no new runtime dependencies.
// ==========================================================================
import {
  EXPORT_COLORS as C, EXPORT_MONO as M, SUNSET_STOPS, MASTHEAD_STOPS, exportFont
} from './exportTheme.js'

export const EXPORT_HEADER_H = 148
// 黑白导出的紧凑刊头高度：标题基线 42 + 信息行从 64 起，每多一行 +18，底部留 32。
export const EXPORT_MONO_HEADER_H = 96
export const EXPORT_STRIPE_H = 10
export const EXPORT_FOOTER_BAR_H = 58
export const EXPORT_FOOTER_H = EXPORT_STRIPE_H + EXPORT_FOOTER_BAR_H

/** Rounded rectangle path. r may be a number or [topLeft, topRight, bottomRight, bottomLeft]. */
export function roundedRectPath (ctx, x, y, w, h, r = 12) {
  const rr = Array.isArray(r) ? r : [r, r, r, r]
  const max = Math.max(0, Math.min(w / 2, h / 2))
  const [tl, tr, br, bl] = rr.map(v => Math.max(0, Math.min(Number(v) || 0, max)))
  ctx.beginPath()
  ctx.moveTo(x + tl, y)
  ctx.arcTo(x + w, y, x + w, y + tr, tr)
  ctx.arcTo(x + w, y + h, x + w - br, y + h, br)
  ctx.arcTo(x, y + h, x, y + h - bl, bl)
  ctx.arcTo(x, y, x + tl, y, tl)
  ctx.closePath()
}

export function fillRoundRect (ctx, x, y, w, h, r, fill) {
  roundedRectPath(ctx, x, y, w, h, r)
  ctx.fillStyle = fill
  ctx.fill()
}

export function strokeRoundRect (ctx, x, y, w, h, r, stroke, lineWidth = 1) {
  roundedRectPath(ctx, x, y, w, h, r)
  ctx.strokeStyle = stroke
  ctx.lineWidth = lineWidth
  ctx.stroke()
}

export function fitCanvasText (ctx, text, font, maxWidth) {
  const s = String(text ?? '')
  if (maxWidth <= 0) return ''
  ctx.font = font
  if (ctx.measureText(s).width <= maxWidth) return s
  const ell = '…'
  const ellW = ctx.measureText(ell).width
  let out = ''
  for (const ch of s) {
    if (ctx.measureText(out + ch).width + ellW > maxWidth) break
    out += ch
  }
  return out ? out + ell : ''
}

/** Pack meta parts into at most maxLines lines, separated by a middle dot. */
export function packMetaLines (ctx, parts, font, maxWidth, maxLines = 3, sep = ' · ') {
  ctx.font = font
  const pieces = (parts || []).map(v => String(v ?? '').trim()).filter(Boolean)
  const lines = []
  let cur = ''
  for (const raw of pieces) {
    const piece = ctx.measureText(raw).width > maxWidth ? fitCanvasText(ctx, raw, font, maxWidth) : raw
    const trial = cur ? cur + sep + piece : piece
    if (cur && ctx.measureText(trial).width > maxWidth) {
      lines.push(cur)
      cur = piece
    } else cur = trial
  }
  if (cur) lines.push(cur)
  // Greedy packing can leave a tiny orphan on the final line. When it already fits
  // in 2–3 lines, choose the break positions that minimise the widest line instead.
  if (lines.length >= 2 && lines.length <= Math.min(maxLines, 3) && pieces.length <= 24) {
    const sepW = ctx.measureText(sep).width
    const widths = pieces.map(p => ctx.measureText(p).width)
    const lineText = (a, b) => pieces.slice(a, b).join(sep)
    const lineWidth = (a, b) => widths.slice(a, b).reduce((s, w) => s + w, 0) + sepW * Math.max(0, b - a - 1)
    let bestMax = Infinity
    let best = null
    const search = (start, remaining, acc, widest) => {
      if (remaining === 1) {
        const w = lineWidth(start, pieces.length)
        if (w > maxWidth + 0.01) return
        const m = Math.max(widest, w)
        if (m < bestMax) { bestMax = m; best = [...acc, lineText(start, pieces.length)] }
        return
      }
      for (let end = start + 1; end <= pieces.length - remaining + 1; end++) {
        const w = lineWidth(start, end)
        if (w > maxWidth + 0.01) break
        search(end, remaining - 1, [...acc, lineText(start, end)], Math.max(widest, w))
      }
    }
    search(0, lines.length, [], 0)
    if (best) return best
  }
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines)
    kept[maxLines - 1] = fitCanvasText(ctx, kept[maxLines - 1] + ' …', font, maxWidth)
    return kept
  }
  return lines
}

export function drawSunsetStripe (ctx, x, y, w, h = EXPORT_STRIPE_H) {
  const g = ctx.createLinearGradient(x, 0, x + w, 0)
  for (const [at, color] of SUNSET_STOPS) g.addColorStop(at, color)
  ctx.fillStyle = g
  ctx.fillRect(x, y, w, h)
}

// 指定品牌插画标：沿用 Vite/浏览器的同一份 PNG；Node 纯逻辑单测无 Image 时用新品牌 V 形占位，不加载 DOM。
// 使用 new URL(...import.meta.url) 而不是静态 import，保证 check-print-exports 在 Node 可直接导入本模块。
const BRAND_LOGO_URL = new URL('../assets/logo-mark.png', import.meta.url).href
let brandLogoImage = null
let brandLogoState = 'idle'
function ensureBrandLogoLoading () {
  if (brandLogoState !== 'idle' || typeof Image === 'undefined') return
  brandLogoState = 'loading'
  brandLogoImage = new Image()
  brandLogoImage.onload = () => { brandLogoState = 'ready' }
  brandLogoImage.onerror = () => { brandLogoState = 'error' }
  brandLogoImage.src = BRAND_LOGO_URL
  if (brandLogoImage.complete && brandLogoImage.naturalWidth > 0) brandLogoState = 'ready'
}

/**
 * 绘制 VIRTUOSA_ 新品牌图标：正常导出为彩色原图；mono=true 用灰度滤镜供黑白打印。
 * 图像尚未就绪时绘制简洁的深蓝底白色 V_，不再画已退役的抽象音符，也不创建渐变。
 */
export function drawBrandMark (ctx, x, y, size = 28, mono = false) {
  ensureBrandLogoLoading()
  const s = Math.max(1, Number(size) || 28)
  ctx.save()
  ctx.translate(x, y)
  roundedRectPath(ctx, 0, 0, s, s, s * 0.22)
  ctx.clip()
  if (mono) {
    if (brandLogoState === 'ready' && brandLogoImage && typeof ctx.drawImage === 'function') {
      if ('filter' in ctx) ctx.filter = 'grayscale(1) contrast(1.04)'
      ctx.imageSmoothingEnabled = true
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(brandLogoImage, 0, 0, s, s)
    } else {
      // 黑白打印：白底 + 深色 V_ 字标占位；不创建渐变/大色块，供无图片的纯逻辑回归使用。
      ctx.fillStyle = M.bg
      ctx.fillRect(0, 0, s, s)
      ctx.fillStyle = M.ink
      ctx.strokeStyle = M.ink
      ctx.lineWidth = s * 0.095
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.beginPath()
      ctx.moveTo(s * 0.28, s * 0.30)
      ctx.lineTo(s * 0.50, s * 0.72)
      ctx.lineTo(s * 0.72, s * 0.30)
      ctx.stroke()
      ctx.strokeStyle = M.ink
      ctx.lineWidth = s * 0.085
      ctx.beginPath()
      ctx.moveTo(s * 0.65, s * 0.7425)
      ctx.lineTo(s * 0.80, s * 0.7425)
      ctx.stroke()
    }
    ctx.restore()
    return
  }
  if (brandLogoState === 'ready' && brandLogoImage && typeof ctx.drawImage === 'function') {
    ctx.imageSmoothingEnabled = true
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(brandLogoImage, 0, 0, s, s)
  } else {
    ctx.fillStyle = '#142b58'
    ctx.fillRect(0, 0, s, s)
    ctx.strokeStyle = '#93c5fd'
    ctx.lineWidth = s * 0.095
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(s * 0.28, s * 0.30)
    ctx.lineTo(s * 0.50, s * 0.72)
    ctx.lineTo(s * 0.72, s * 0.30)
    ctx.stroke()
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(s * 0.65, s * 0.70, s * 0.15, s * 0.085)
  }
  ctx.restore()
}

/** Brand mark + tracked uppercase wordmark. Returns the rendered width. mono=true → black & white only. */
export function drawBrandLockup (ctx, x, y, { size = 28, ink = C.ink, accent = C.accent, mono = false } = {}) {
  if (mono) { ink = M.ink; accent = M.ink }
  drawBrandMark(ctx, x, y, size, mono)
  const fontSize = Math.max(11, Math.round(size * 0.5))
  const spacing = Math.max(0.7, size * 0.036)
  const baseline = y + Math.round(size * 0.69)
  ctx.save()
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  ctx.font = exportFont(fontSize, 700)
  ctx.fillStyle = ink
  let cx = x + size + Math.max(8, Math.round(size * 0.34))
  for (const ch of 'VIRTUOSA') {
    ctx.fillText(ch, cx, baseline)
    cx += ctx.measureText(ch).width + spacing
  }
  ctx.fillStyle = accent
  ctx.fillText('_', cx - 0.2, baseline)
  cx += ctx.measureText('_').width
  ctx.restore()
  return cx - x
}

/**
 * Warm paper backdrop + compact sunset masthead. The same header is used on
 * reports, stock sheets, count lists and pick lists so exports read as one family.
 */
export function paintExportBackdrop (ctx, { width, height, headerH = EXPORT_HEADER_H, decor = true }) {
  ctx.save()
  ctx.fillStyle = C.bg
  ctx.fillRect(0, 0, width, height)
  const g = ctx.createLinearGradient(0, 0, width, headerH * 0.6)
  for (const [at, color] of MASTHEAD_STOPS) g.addColorStop(at, color)
  ctx.fillStyle = g
  ctx.fillRect(0, 0, width, headerH)

  if (decor) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, width, headerH)
    ctx.clip()
    // Soft cream light wash from the upper-left.
    const glow = ctx.createRadialGradient(width * 0.08, 0, 0, width * 0.08, 0, Math.max(260, width * 0.62))
    glow.addColorStop(0, 'rgba(255, 251, 232, .44)')
    glow.addColorStop(1, 'rgba(255, 251, 232, 0)')
    ctx.fillStyle = glow
    ctx.fillRect(0, 0, width, headerH)

    // Atmospheric sun: cream disc + faint concentric halo.
    const sunX = width - 72
    const sunY = Math.min(74, headerH - 24)
    const sunR = Math.min(28, headerH * 0.2)
    ctx.beginPath()
    ctx.arc(sunX, sunY, sunR + 13, 0, Math.PI * 2)
    ctx.strokeStyle = 'rgba(255, 248, 224, .22)'
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(sunX, sunY, sunR, 0, Math.PI * 2)
    ctx.fillStyle = 'rgba(255, 248, 224, .56)'
    ctx.fill()

    // Layered warm ridgelines in the lower-right corner.
    const reach = Math.min(width * 0.30, 360)
    const start = width - reach
    const base = headerH + 1
    ctx.fillStyle = 'rgba(250, 82, 15, .14)'
    ctx.beginPath()
    ctx.moveTo(start, base)
    ctx.lineTo(start + reach * 0.14, base - 14)
    ctx.lineTo(start + reach * 0.30, base - 38)
    ctx.lineTo(start + reach * 0.42, base - 26)
    ctx.lineTo(start + reach * 0.58, base - 68)
    ctx.lineTo(start + reach * 0.74, base - 34)
    ctx.lineTo(start + reach * 0.88, base - 48)
    ctx.lineTo(width + 4, base - 6)
    ctx.lineTo(width + 4, base)
    ctx.closePath()
    ctx.fill()
    ctx.fillStyle = 'rgba(31, 31, 31, .09)'
    ctx.beginPath()
    ctx.moveTo(start + reach * 0.18, base)
    ctx.lineTo(start + reach * 0.42, base - 18)
    ctx.lineTo(start + reach * 0.56, base - 30)
    ctx.lineTo(start + reach * 0.72, base - 14)
    ctx.lineTo(start + reach * 0.91, base - 32)
    ctx.lineTo(width + 4, base)
    ctx.closePath()
    ctx.fill()
    ctx.restore()
  }
  ctx.fillStyle = 'rgba(204, 58, 5, .14)'
  ctx.fillRect(0, headerH - 1, width, 1)
  ctx.restore()
}

/** Brand lockup, right-aligned kicker/aside, editorial title, optional italic ghost, meta lines. */
export function drawExportMasthead (ctx, {
  width, title, ghost = '', kicker = '', aside = '', metaLines = [], pad = 32, titleSize = 40, showBrand = true, mono = false
}) {
  // 黑白模式：与合并拣货单一致的紧凑页头——白底、黑体标题在左上（基线42），
  // 右侧只保留必要的 aside（如导出时间），日期/范围等信息行从基线64起；
  // 不画顶部品牌/Logo、不画装饰性英文 ghost/kicker、不创建任何渐变或彩色填充。
  if (mono) {
    ctx.save()
    ctx.textBaseline = 'alphabetic'
    ctx.textAlign = 'left'
    ctx.fillStyle = M.ink
    ctx.font = exportFont(titleSize, 600, 'display')
    ctx.fillText(title, pad, 42)
    if (aside) {
      ctx.font = exportFont(12.5, 500)
      ctx.fillStyle = M.muted
      ctx.textAlign = 'right'
      ctx.fillText(aside, width - pad, 42)
      ctx.textAlign = 'left'
    }
    if (metaLines.length) {
      ctx.font = exportFont(13.5, 500)
      ctx.fillStyle = M.muted
      metaLines.forEach((line, i) => ctx.fillText(line, pad, 64 + i * 18))
    }
    ctx.restore()
    return
  }
  const small = [kicker, aside].filter(Boolean).join(' · ')
  if (showBrand) drawBrandLockup(ctx, pad, 22, { size: 28 })
  ctx.save()
  ctx.textBaseline = 'alphabetic'
  ctx.textAlign = 'left'
  if (small) {
    ctx.font = exportFont(10.5, 600)
    ctx.fillStyle = '#563519'
    ctx.textAlign = 'right'
    ctx.fillText(small, width - pad, 39)
    ctx.textAlign = 'left'
  }
  ctx.font = exportFont(titleSize, 400, 'display')
  ctx.fillStyle = C.ink
  ctx.fillText(title, pad, 100)
  const titleW = ctx.measureText(title).width
  if (ghost && width >= 760) {
    ctx.font = exportFont(Math.round(titleSize * 0.88), 400, 'displayItalic')
    ctx.fillStyle = 'rgba(31, 31, 31, .30)'
    ctx.fillText(ghost, pad + titleW + 18, 100)
  }
  if (metaLines.length) {
    ctx.font = exportFont(13.5, 500)
    ctx.fillStyle = '#4c3320'
    metaLines.forEach((line, i) => ctx.fillText(line, pad, 130 + i * 18))
  }
  ctx.restore()
}

/** Signature sunset stripe sitting directly above a cream footer bar. mono=true → 白底 + 黑色细线 + 灰度品牌，无渐变。 */
export function drawExportFooter (ctx, { width, height, pad = 32, label = '', mono = false }) {
  const top = height - EXPORT_FOOTER_H
  if (mono) {
    ctx.save()
    ctx.fillStyle = M.bg
    ctx.fillRect(0, top, width, EXPORT_FOOTER_H)
    ctx.strokeStyle = M.line
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, top + 0.5)
    ctx.lineTo(width, top + 0.5)
    ctx.stroke()
    drawBrandLockup(ctx, pad, top + 22, { size: 20, mono: true })
    if (label) {
      ctx.font = exportFont(11.5, 500)
      ctx.fillStyle = M.muted
      ctx.textAlign = 'right'
      ctx.textBaseline = 'alphabetic'
      ctx.fillText(label, width - pad, top + 38)
    }
    ctx.restore()
    return
  }
  drawSunsetStripe(ctx, 0, top, width, EXPORT_STRIPE_H)
  ctx.save()
  ctx.fillStyle = C.cream
  ctx.fillRect(0, top + EXPORT_STRIPE_H, width, EXPORT_FOOTER_BAR_H)
  drawBrandLockup(ctx, pad, top + EXPORT_STRIPE_H + 18, { size: 22 })
  if (label) {
    ctx.font = exportFont(11.5, 500)
    ctx.fillStyle = C.mutedWarm
    ctx.textAlign = 'right'
    ctx.textBaseline = 'alphabetic'
    ctx.fillText(label, width - pad, top + EXPORT_STRIPE_H + 35)
  }
  ctx.restore()
}

/** Small outline index tile used on count cards — black & white (white fill, black border / number). */
export function drawIndexBadge (ctx, x, y, size, number) {
  fillRoundRect(ctx, x, y, size, size, 6, M.bg)
  strokeRoundRect(ctx, x, y, size, size, 6, M.ink, 1)
  ctx.save()
  ctx.fillStyle = M.ink
  ctx.font = exportFont(Math.max(11, Math.round(size * 0.5)), 700)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(String(number), x + size / 2, y + size / 2 + 0.5)
  ctx.restore()
}
