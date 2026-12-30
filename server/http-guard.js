import path from 'node:path'

export const SESSION_COOKIE = 'wms_session'

const PROTECTED_EXACT = new Set(['/portal.html', '/showcase.html', '/hoshi.html', '/j10.html', '/photo.html'])
// /showcase/ 是展示页配图，/downloads/ 是安卓安装包：都必须先登录（会话 Cookie）才能取。
// 这两个前缀在 nginx 侧必须显式反代给 Node（见 deploy/nginx.conf），
// 否则 nginx 直接托管 dist 时会把文件发出去，登录门禁形同虚设。
const PROTECTED_PREFIXES = ['/showcase/', '/downloads/']
// 需要「能进 WMS」的组别才能取的前缀：tier2 只进中转页，碰不到安卓安装包。
const WMS_ONLY_PREFIXES = ['/downloads/']

/**
 * 静态请求路径规范化与门禁判定。
 * 必须在解码、规范化之后判断受保护路径，并拒绝编码斜杠/反斜杠与反斜杠，
 * 否则 /%70ortal.html、/portal%2Ehtml、//portal.html、/PORTAL.HTML 都能绕过门禁。
 */
export function resolveStaticPath (rawPath) {
  const raw = String(rawPath ?? '/') || '/'
  if (/\\/.test(raw) || /%2f|%5c/i.test(raw)) return { ok: false, status: 400 }
  let decoded
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return { ok: false, status: 400 }
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return { ok: false, status: 400 }
  if (!decoded.startsWith('/')) return { ok: false, status: 400 }
  let normalized = path.posix.normalize(decoded)
  normalized = normalized.replace(/^\/+/, '/')
  if (!normalized.startsWith('/') || normalized.includes('\0')) return { ok: false, status: 400 }
  const lower = normalized.toLowerCase()
  const isProtected = PROTECTED_EXACT.has(lower) || PROTECTED_PREFIXES.some(p => lower.startsWith(p))
  return {
    ok: true,
    path: normalized,
    rel: normalized === '/' ? '/index.html' : normalized,
    protected: isProtected,
    wmsOnly: WMS_ONLY_PREFIXES.some(p => lower.startsWith(p))
  }
}

export function cookieToken (req) {
  const raw = String(req?.headers?.cookie || '')
  const m = raw.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`))
  if (!m) return ''
  try { return decodeURIComponent(m[1]) } catch { return '' }
}

export function bearerToken (headers) {
  const raw = String(headers?.authorization || '')
  return raw.startsWith('Bearer ') ? raw.slice(7) : ''
}

function secureFlag (req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
  return proto === 'https' ? '; Secure' : ''
}

/** 登录与 session-status 重发共用：按剩余 TTL 设置 Max-Age，避免浏览器重启丢 Cookie。 */
export function buildSessionCookie (req, token, maxAgeSec) {
  // null/undefined = 浏览器会话 Cookie（关闭浏览器即丢）；只有“记住登录”才显式 Max-Age。
  const maxAge = maxAgeSec == null ? '' : `; Max-Age=${Math.max(0, Math.floor(Number(maxAgeSec) || 0))}`
  return `${SESSION_COOKIE}=${encodeURIComponent(String(token || ''))}; Path=/; HttpOnly; SameSite=Lax${maxAge}${secureFlag(req)}`
}

export function buildClearSessionCookie (req) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag(req)}`
}
