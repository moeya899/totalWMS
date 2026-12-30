// 照片/商品图片客户端压缩
// ---------------------------------------------------------------------------
// 目标：把手机常见的 2–3MB（乃至 10MB+）照片压到约 100KB，同时尽量保住细节和文字可读性。
// 策略（纯浏览器、离线可用，不上传原图）：
//   1. 优先用 WebP 有损编码（通常比同画质 JPEG 小 25%–35%），浏览器不支持时回退 JPEG；
//   2. 读取时按 EXIF 方向摆正，Canvas 重新编码会丢掉 EXIF/定位等元数据，既省体积也保护隐私；
//   3. 长边先限制在 1600px，再用二分法找“不超过预算的最高质量”；
//   4. 如果质量降到可读性下限仍超预算，就缩小一档尺寸重来，而不是无限压低质量把文字糊掉。
// 所有判断都以实际编码后的 Blob 字节数为准，不靠估算。
export const PHOTO_TARGET_BYTES = 100 * 1024
export const PHOTO_MAX_BYTES = PHOTO_TARGET_BYTES
export const PRODUCT_PHOTO_MAX_BYTES = PHOTO_TARGET_BYTES
export const PHOTO_MAX_EDGE = 1600
const PHOTO_MIN_EDGE = 320
const QUALITY_HIGH = 0.92
// 质量低于这个值后文字/铭牌边缘会明显发糊，此时宁可略缩尺寸再试。
const QUALITY_FLOOR = 0.48
const QUALITY_SEARCH_STEPS = 7
const EDGE_STEP = 0.88

const canvasToBlob = (canvas, type, quality) => new Promise((resolve, reject) => {
  canvas.toBlob(blob => {
    if (blob) resolve(blob)
    else reject(new Error('照片压缩失败，请重试'))
  }, type, quality)
})

let encoderPromise = null
/** 探测浏览器实际支持的编码器；Chrome/Edge/Firefox 返回 image/webp，老浏览器回退 image/jpeg。 */
function pickEncoder () {
  if (encoderPromise) return encoderPromise
  encoderPromise = (async () => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 2
    const probe = await canvasToBlob(canvas, 'image/webp', 0.8)
    return probe.type === 'image/webp'
      ? { mime: 'image/webp', ext: 'webp' }
      : { mime: 'image/jpeg', ext: 'jpg' }
  })().catch(e => { encoderPromise = null; throw e })
  return encoderPromise
}

function loadImageElement (file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取这张图片，请换一张照片')) }
    img.src = url
  })
}

/**
 * 解码为可绘制的位图。createImageBitmap 的 imageOrientation:'from-image' 会应用 EXIF 旋转；
 * 非常老的浏览器没有该 API 时退回 <img>（现代浏览器同样按 EXIF 自动摆正）。
 */
async function decodePhoto (file) {
  if (typeof createImageBitmap === 'function') {
    for (const options of [{ imageOrientation: 'from-image' }, undefined]) {
      try {
        const bmp = options ? await createImageBitmap(file, options) : await createImageBitmap(file)
        if (bmp.width && bmp.height) {
          return { source: bmp, width: bmp.width, height: bmp.height, close: () => { try { bmp.close?.() } catch {} } }
        }
        try { bmp.close?.() } catch {}
      } catch {}
    }
  }
  try {
    const img = await loadImageElement(file)
    const width = img.naturalWidth || img.width
    const height = img.naturalHeight || img.height
    return { source: img, width, height, close: () => {} }
  } catch {
    throw new Error('无法读取这张图片，请换一张照片')
  }
}

function renderAtEdge (photo, edge) {
  const nw = photo.width
  const nh = photo.height
  if (!nw || !nh) throw new Error('图片尺寸无效')
  const scale = Math.min(1, edge / Math.max(nw, nh))
  const width = Math.max(1, Math.round(nw * scale))
  const height = Math.max(1, Math.round(nh * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('当前浏览器无法压缩照片')
  // 透明 PNG 转有损格式时铺白底，避免透明区域编码成黑色。
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, width, height)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(photo.source, 0, 0, width, height)
  return { canvas, width, height }
}

async function encodeAtEdge (photo, edge, maxBytes, encoder) {
  const { canvas, width, height } = renderAtEdge(photo, edge)
  const top = await canvasToBlob(canvas, encoder.mime, QUALITY_HIGH)
  if (top.size <= maxBytes) return { blob: top, width, height, quality: QUALITY_HIGH, fits: true }

  // 最高质量超预算：在 [可读性下限, 最高质量] 内二分出能放下的最高质量。
  const floor = await canvasToBlob(canvas, encoder.mime, QUALITY_FLOOR)
  if (floor.size > maxBytes) return { blob: floor, width, height, quality: QUALITY_FLOOR, fits: false }
  let lo = QUALITY_FLOOR
  let hi = QUALITY_HIGH
  let best = floor
  let bestQuality = QUALITY_FLOOR
  for (let i = 0; i < QUALITY_SEARCH_STEPS; i++) {
    const mid = (lo + hi) / 2
    const blob = await canvasToBlob(canvas, encoder.mime, mid)
    if (blob.size <= maxBytes) { best = blob; bestQuality = mid; lo = mid }
    else hi = mid
  }
  return { blob: best, width, height, quality: bestQuality, fits: true }
}

/**
 * 压缩一张照片。返回：
 *   { blob, width, height, name, mime, quality, originalBytes, compressedBytes }
 * blob 的实际字节数保证不超过 maxBytes（默认 100KB）。
 */
export async function compressAssetPhoto (file, fallbackName = '资产照片', maxBytes = PHOTO_MAX_BYTES) {
  if (!file) throw new Error('未选择照片')
  if (file.type && !/^image\//i.test(file.type)) throw new Error('请选择图片文件')
  const limit = Math.max(1, Number(maxBytes) || PHOTO_MAX_BYTES)
  const encoder = await pickEncoder()
  const photo = await decodePhoto(file)
  try {
    let edge = Math.min(PHOTO_MAX_EDGE, Math.max(PHOTO_MIN_EDGE, Math.max(photo.width, photo.height)))
    while (edge >= PHOTO_MIN_EDGE) {
      const out = await encodeAtEdge(photo, edge, limit, encoder)
      if (out.fits) {
        return {
          blob: out.blob, width: out.width, height: out.height,
          name: photoName(file.name, fallbackName, encoder.ext), mime: encoder.mime, quality: out.quality,
          originalBytes: Number(file.size || 0), compressedBytes: out.blob.size
        }
      }
      if (edge === PHOTO_MIN_EDGE) break
      edge = Math.max(PHOTO_MIN_EDGE, Math.round(edge * EDGE_STEP))
    }
    throw new Error(`照片压缩后仍超过 ${formatKb(limit)}，请换一张或裁剪后重试`)
  } finally {
    photo.close()
  }
}

export function photoName (raw, fallback = '资产照片', ext = 'jpg') {
  const fb = String(fallback || '资产照片')
  const base = String(raw || fb).replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\r\n]/g, ' ').trim().slice(0, 100) || fb
  return base + (ext === 'webp' ? '.webp' : '.jpg')
}

export function formatKb (bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB'
  return Math.round(n / 1024) + ' KB'
}
