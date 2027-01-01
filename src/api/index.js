// ============================================================
// 传输适配层 —— 全项目唯一依赖浏览器 API 的模块。
// 迁到 uni-app / 安卓 / 微信小程序时，只需把本文件替换为：
//   request  -> uni.request({ url: BASE + path, ... })
//   storage  -> uni.setStorageSync / getStorageSync
//   download -> uni.downloadFile + uni.saveFile（或云端备份接口）
//   files    -> uni.chooseMessageFile / uni.getFileSystemManager
// 其余 src/core、src/stores、server/ 全部原样复用。
// ============================================================
import { businessDateKey, businessFileStamp } from '../core/time.js'
const BASE = '/api'
const REQUEST_TIMEOUT_MS = 30000
const UPLOAD_TIMEOUT_MS = 120000
// 备份/恢复是独立的运维长操作：与前端口 30s 普通请求分开，服务端子进程也有各自更长上限。
const BACKUP_TIMEOUT_MS = 30 * 60 * 1000
const MAX_NATIVE_SAVE_BYTES = 24 * 1024 * 1024
const NATIVE_SAVE_TIMEOUT_MS = 120000
const mem = new Map()

const storage = {
  get (k) {
    try { return globalThis.localStorage?.getItem(k) ?? mem.get(k) ?? null } catch { return mem.get(k) ?? null }
  },
  set (k, v) {
    try { globalThis.localStorage?.setItem(k, v) } catch {}
    mem.set(k, v)
  },
  del (k) {
    try { globalThis.localStorage?.removeItem(k) } catch {}
    mem.delete(k)
  }
}

// 浏览器不再把 bearer 写入 localStorage：登录响应 token 只放内存，刷新/新标签靠 HttpOnly Cookie 恢复。
// 清掉旧版遗留值，避免长期凭据继续暴露给同源任意脚本。
let TOKEN = ''
try { globalThis.localStorage?.removeItem('wms_token') } catch {}

// 会话丢失钩子：由 store 注入。返回 true 表示用户已重新登录，原请求可以重放。
// 传输层不认识业务状态，只负责「挂起 → 等续登 → 重放」这段机制。
let sessionHook = null
export function setSessionHook (fn) { sessionHook = fn }

export function setToken (t) {
  TOKEN = t || ''
  mem.set('wms_token', TOKEN)
  try { globalThis.localStorage?.removeItem('wms_token') } catch {}
}
export const getToken = () => TOKEN

// 记住上次登录的账号名：登录页默认值不再写死 admin（改名后写死会把用户带进坑里）
export function getLastUser () { return storage.get('wms_last_user') || '' }
export function setLastUser (name) {
  const v = String(name || '').trim()
  v ? storage.set('wms_last_user', v) : storage.del('wms_last_user')
}

// 「记住登录（30 天免登录）」勾选偏好：仅记住是否勾选，token 本身仍由后端会话决定
export function getRememberPref () { return storage.get('wms_remember_login') === '1' }
export function setRememberPref (on) { storage.set('wms_remember_login', on ? '1' : '0') }

function classifySessionError (err, data) {
  // 后端 401 分两种会话错：SESSION_EXPIRED（真·30 分钟超时）与
  // SESSION_MISSING（进程重启/token 残留）。旧文案兜底，兼容未带 code 的 bundle。
  const code = data?.code || ''
  err.sessionExpired = code === 'SESSION_EXPIRED' || (!code && /会话已超时/.test(err.message))
  err.sessionMissing = code === 'SESSION_MISSING' || (!code && /未登录|会话已失效/.test(err.message))
}

// 统一带超时与外部取消信号的 fetch：超时/取消抛出带 code 的明确错误，便于调用方区分重试与静默
async function timedFetch (url, opts = {}, { timeoutMs = REQUEST_TIMEOUT_MS, signal = null } = {}) {
  const ctrl = new AbortController()
  let timedOut = false
  const timer = timeoutMs > 0
    ? setTimeout(() => { timedOut = true; ctrl.abort() }, timeoutMs)
    : null
  const onAbort = () => ctrl.abort()
  if (signal) {
    if (signal.aborted) ctrl.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    return await fetch(url, { ...opts, credentials: 'same-origin', signal: ctrl.signal })
  } catch (e) {
    if (timedOut) {
      const err = new Error('请求超时，请稍后重试')
      err.code = 'TIMEOUT'
      err.timeout = true
      throw err
    }
    if (signal?.aborted || e?.name === 'AbortError') {
      const err = new Error('请求已取消')
      err.code = 'ABORTED'
      err.aborted = true
      throw err
    }
    throw e
  } finally {
    if (timer) clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

export async function request (method, path, body, retried = false, opts = {}) {
  const usedToken = TOKEN
  const res = await timedFetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(usedToken ? { Authorization: `Bearer ${usedToken}` } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  }, opts)
  let data = {}
  try { data = await res.json() } catch {}
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    err.payload = data
    // 只有这次请求实际用的 token 仍是当前 token 时才作废它：锁屏续登 / 重新登录之后，
    // 早先那个请求晚到的 401 不能把新会话的 token 抹掉、更不能再弹一张锁屏。
    const stale = TOKEN !== usedToken
    if (res.status === 401) {
      if (!stale) setToken('')
      classifySessionError(err, data)
    }
    // 会话在填单/提交那一刻过期：先挂起，等锁屏里重新登录成功后原样重放一次。
    // 这样表单不用重填，用户也不会看到「操作被拒绝」后被迫返工。
    // retried 守卫防止极端情况下无限重放。
    if (!retried && !stale && (err.sessionExpired || err.sessionMissing) && sessionHook) {
      let relogged = false
      try { relogged = await sessionHook(err) } catch (e) { console.error('[session hook failed]', e) }
      if (relogged) return request(method, path, body, true, opts)
    }
    throw err
  }
  return data
}

/**
 * 会话状态探针：只读剩余时间，不续期。
 * 故意不走 request()——否则它自己的 401 会再次触发 sessionHook，造成重入。
 */
export async function sessionStatus (opts = {}) {
  const usedToken = TOKEN
  const res = await timedFetch(BASE + '/auth/session-status', {
    headers: usedToken ? { Authorization: `Bearer ${usedToken}` } : {},
    credentials: 'same-origin'
  }, opts)
  let data = {}
  try { data = await res.json() } catch {}
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`)
    err.status = res.status
    err.payload = data
    if (res.status === 401) {
      if (TOKEN === usedToken) setToken('')
      classifySessionError(err, data)
    }
    throw err
  }
  return data
}

/** 管理员导出业务数据 JSON 快照（非完整数据库备份；文件名日期按业务时区） */
export async function downloadBackup (dateKey = '') {
  const res = await timedFetch(BASE + '/backup/export', {
    method: 'POST',
    headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}
  }, { timeoutMs: BACKUP_TIMEOUT_MS })
  if (!res.ok) {
    let data = {}
    try { data = await res.json() } catch {}
    const err = new Error(data.error || '快照导出失败')
    err.status = res.status
    err.payload = data
    throw err
  }
  const sha256 = res.headers.get('X-Checksum-SHA256') || ''
  const blob = await res.blob()
  const generatedAt = res.headers.get('X-Generated-At') || ''
  const day = dateKey || businessDateKey(generatedAt) || businessDateKey()
  // 等实际交付（App 内为原生最终落盘回执）后再把校验值交给调用方提示“已下载”。
  await downloadBlob(blob, `warehouse-snapshot-${day}.json`)
  return sha256
}

// ---- 文件 IO：DOM 相关，全部集中在本层 ----------------------------------
// 原生导出回执契约（新版 Android 壳）：
//   bridge.saveBase64Async(name, mime, base64, callbackId) -> boolean（是否入队）
//   原生在专用线程完成解码/校验/落盘后，在主线程调用
//   window.__wmsNativeSaveResult(callbackId, { ok, name, location, message, bytes } | { ok:false, code, message })
//   只有 ok === true 才算最终落盘成功；同步返回 false、超时或 ok !== true 一律 reject。
// 旧版壳只有 void saveBase64，拿不到回执：新 Web 不再依赖它判定成功。
const nativeSaveWaiters = new Map()
let nativeSaveSeq = 0
let nativeExportListener = null

function nativeSaveFailure (result, fallbackMessage) {
  const err = new Error(String(result?.message || fallbackMessage || '保存失败'))
  err.code = result?.code || 'NATIVE_SAVE_FAILED'
  err.nativeResult = result && typeof result === 'object' ? result : null
  return err
}

function nativeSaveReceiver (id, result) {
  const key = String(id == null ? '' : id)
  const waiter = nativeSaveWaiters.get(key)
  if (waiter) {
    nativeSaveWaiters.delete(key)
    clearTimeout(waiter.timer)
    if (result && result.ok === true) waiter.resolve(result)
    else waiter.reject(nativeSaveFailure(result))
    return
  }
  // 普通 <a download> 钩子发起的保存没有 Promise 等待者：交给钩子自己注册的处理器上报。
  const win = typeof window !== 'undefined' ? window : null
  const handlers = win && win.__wmsHookSaveHandlers
  const fn = handlers && handlers[key]
  if (typeof fn === 'function') {
    try { delete handlers[key] } catch {}
    try { fn(result && typeof result === 'object' ? result : { ok: false, message: '保存失败' }) } catch {}
  }
}
nativeSaveReceiver.__wmsHandlesHook = true

function ensureNativeSaveReceiver (win) {
  if (!win) return false
  if (win.__wmsNativeSaveResult !== nativeSaveReceiver) win.__wmsNativeSaveResult = nativeSaveReceiver
  return true
}

/** 供 useApp 注册：钩子/旧页面没有 Promise 承接时，由原生回执触发一次全局提示（成功或失败）。 */
export function setNativeExportListener (fn) {
  nativeExportListener = typeof fn === 'function' ? fn : null
  const win = typeof window !== 'undefined' ? window : null
  if (!win) return
  if (nativeExportListener) {
    win.__wmsNativeExportNotice = detail => {
      const d = detail && typeof detail === 'object' ? detail : { ok: false, message: '保存失败' }
      try { nativeExportListener(d) } catch {}
    }
  } else {
    try { delete win.__wmsNativeExportNotice } catch { win.__wmsNativeExportNotice = undefined }
  }
}

function readBlobAsDataUrl (blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result || ''))
    fr.onerror = () => reject(new Error('读取导出文件失败'))
    fr.onabort = () => reject(new Error('读取导出文件已取消'))
    fr.readAsDataURL(blob)
  })
}

function saveNativeBase64 (name, mime, base64) {
  const win = typeof window !== 'undefined' ? window : null
  const bridge = win && win.WmsAndroid
  if (!bridge || typeof bridge.saveBase64Async !== 'function') {
    const err = new Error('当前 App 版本过旧，无法确认保存结果，请更新 App 后重试')
    err.code = 'NATIVE_BRIDGE_OUTDATED'
    return Promise.reject(err)
  }
  if (typeof base64 !== 'string' || base64.length === 0) {
    const err = new Error('导出文件为空')
    err.code = 'EMPTY_FILE'
    return Promise.reject(err)
  }
  ensureNativeSaveReceiver(win)
  const id = `wms-save-${(++nativeSaveSeq).toString(36)}-${Date.now().toString(36)}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!nativeSaveWaiters.has(id)) return
      nativeSaveWaiters.delete(id)
      const err = new Error('保存超时：未收到系统保存结果，请到相册/下载目录确认后再重试')
      err.code = 'NATIVE_SAVE_TIMEOUT'
      reject(err)
    }, NATIVE_SAVE_TIMEOUT_MS)
    nativeSaveWaiters.set(id, { resolve, reject, timer })
    let accepted = false
    try {
      accepted = bridge.saveBase64Async(String(name || 'download'), String(mime || 'application/octet-stream'), base64, id) === true
    } catch {
      accepted = false
    }
    if (!accepted) {
      nativeSaveWaiters.delete(id)
      clearTimeout(timer)
      const err = new Error('保存请求未被 App 接受：文件过大、类型不支持或页面来源不受信任')
      err.code = 'NATIVE_SAVE_REJECTED'
      reject(err)
    }
  })
}

/**
 * 保存 Blob 并等待交付回执：
 *  - 新版 Android 壳：仅在原生最终落盘成功后 resolve（confirmed=true, channel='native'）；
 *  - 普通浏览器：触发 <a download> 后 resolve（channel='browser', handedOff=true；浏览器无法回传磁盘确认）；
 *  - 旧版 Android 壳只有 void 桥，无法确认结果：直接 reject，不伪造“导出成功”。
 */
export async function downloadBlob (blob, filename) {
  if (!blob) {
    const err = new Error('导出失败：没有可保存的文件')
    err.code = 'EMPTY_FILE'
    throw err
  }
  const name = String(filename || 'download')
  const win = typeof window !== 'undefined' ? window : null
  const bridge = win && win.WmsAndroid
  if (bridge) {
    if (typeof bridge.saveBase64Async !== 'function') {
      const err = new Error('当前 App 版本过旧，无法确认保存结果，请更新 App 后重试')
      err.code = 'NATIVE_BRIDGE_OUTDATED'
      throw err
    }
    const size = typeof blob.size === 'number' ? blob.size : null
    if (size === 0) {
      const err = new Error('导出文件为空，保存已取消')
      err.code = 'EMPTY_FILE'
      throw err
    }
    if (size != null && size > MAX_NATIVE_SAVE_BYTES) {
      const err = new Error('文件超过 24 MB 上限，无法在 App 内保存，请使用电脑浏览器导出')
      err.code = 'FILE_TOO_LARGE'
      throw err
    }
    let dataUrl = ''
    try {
      dataUrl = await readBlobAsDataUrl(blob)
    } catch (e) {
      const err = new Error('读取导出文件失败：' + (e?.message || '未知错误'))
      err.code = 'READ_BLOB_FAILED'
      throw err
    }
    const comma = dataUrl.indexOf(',')
    if (comma < 0) {
      const err = new Error('读取导出文件失败')
      err.code = 'READ_BLOB_FAILED'
      throw err
    }
    const meta = dataUrl.slice(5, comma)
    const mime = blob.type || meta.split(';')[0] || 'application/octet-stream'
    const result = await saveNativeBase64(name, mime, dataUrl.slice(comma + 1))
    return {
      ok: true,
      saved: true,
      confirmed: true,
      channel: 'native',
      name: result.name || name,
      location: result.location || '',
      message: result.message || '保存成功',
      bytes: result.bytes
    }
  }
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    const err = new Error('当前环境不支持浏览器下载')
    err.code = 'BROWSER_DOWNLOAD_UNAVAILABLE'
    throw err
  }
  let url = ''
  try {
    url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
  } catch (e) {
    if (url) { try { URL.revokeObjectURL(url) } catch {} }
    const err = new Error('触发浏览器下载失败：' + (e?.message || '未知错误'))
    err.code = 'BROWSER_DOWNLOAD_FAILED'
    throw err
  }
  setTimeout(() => { try { URL.revokeObjectURL(url) } catch {} }, 3000)
  return { ok: true, saved: false, handedOff: true, confirmed: false, channel: 'browser', name }
}

/** 触发浏览器下载 Excel（bytes 为 Uint8Array，来自 src/core/excel.js）；返回交付回执 Promise */
export async function downloadBytes (bytes, filename) {
  return await downloadBlob(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), filename)
}

/** 读取用户选中的 .xlsx/.xls/.csv 文件为 ArrayBuffer */
export async function readFileBytes (file) {
  return file.arrayBuffer
    ? file.arrayBuffer()
    : new Promise((resolve, reject) => {
      const fr = new FileReader()
      fr.onload = () => resolve(fr.result)
      fr.onerror = () => reject(new Error('文件读取失败'))
      fr.readAsArrayBuffer(file)
    })
}

/** 读取管理员导出的备份文件为 Blob（不自动下载，供用户自选保存位置） */
async function fetchBackupBlob (name) {
  const res = await timedFetch(`${BASE}/backup/download`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {})
    },
    body: JSON.stringify({ name })
  }, { timeoutMs: BACKUP_TIMEOUT_MS })
  if (!res.ok) {
    let data = {}
    try { data = await res.json() } catch {}
    const err = new Error(data.error || `下载失败 HTTP ${res.status}`)
    err.status = res.status
    err.payload = data
    throw err
  }
  return await res.blob()
}

/** 从 Content-Disposition 里抠出后端给的默认文件名（没有就用兜底名） */
export function filenameFromDisposition (cd, fallback) {
  const m = /filename="?([^";]+)"?/i.exec(String(cd || ''))
  return m ? m[1] : fallback
}

/** 取资产照片原图字节：<img> 带不了 Bearer，先用带鉴权的 fetch 拿 Blob 再转对象 URL */
async function fetchAssetPhotoBlob (id) {
  const res = await timedFetch(`${BASE}/assets/photos/${Number(id)}`, {
    headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}
  })
  if (!res.ok) {
    let data = {}
    try { data = await res.json() } catch {}
    const err = new Error(data.error || `照片加载失败 HTTP ${res.status}`)
    err.status = res.status
    err.payload = data
    throw err
  }
  return await res.blob()
}

/** 取商品图片原图字节（同资产照片：Bearer 鉴权 + Blob 对象 URL） */
async function fetchSkuPhotoBlob (id) {
  const res = await timedFetch(`${BASE}/skus/photos/${Number(id)}`, {
    headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}
  })
  if (!res.ok) {
    let data = {}
    try { data = await res.json() } catch {}
    const err = new Error(data.error || `图片加载失败 HTTP ${res.status}`)
    err.status = res.status
    err.payload = data
    throw err
  }
  return await res.blob()
}

/** 取资产名称图片原图字节：Bearer 鉴权 + Blob 对象 URL（与商品图片同口径） */
async function fetchAssetItemPhotoBlob (id) {
  const res = await timedFetch(`${BASE}/assets/item-photos/${Number(id)}`, {
    headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}
  })
  if (!res.ok) {
    let data = {}
    try { data = await res.json() } catch {}
    const err = new Error(data.error || `图片加载失败 HTTP ${res.status}`)
    err.status = res.status
    err.payload = data
    throw err
  }
  return await res.blob()
}

/** 取一份「只到本机」的备份字节：服务端 pg_dump 直接回字节，不落服务器盘 */
async function fetchLocalDumpBlob () {
  const res = await timedFetch(BASE + '/backup/local', {
    method: 'POST',
    headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}
  }, { timeoutMs: BACKUP_TIMEOUT_MS })
  if (!res.ok) {
    let data = {}
    try { data = await res.json() } catch {}
    const err = new Error(data.error || `生成本地备份失败 HTTP ${res.status}`)
    err.status = res.status
    err.payload = data
    throw err
  }
  const blob = await res.blob()
  const fallback = `wms-${businessFileStamp(new Date(), { milliseconds: true })}-local.dump`
  return { blob, filename: filenameFromDisposition(res.headers.get('Content-Disposition'), fallback) }
}

/** Chrome / Edge 支持原生「另存为」对话框；需 HTTPS 或 localhost 安全上下文 */
const canChooseSavePath = () => typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function'

/**
 * 弹出系统保存对话框，返回文件句柄。必须在用户点击手势中调用：
 * 浏览器只给短暂的用户激活窗口，先做耗时导出再弹窗会被拒绝。
 * 用户取消时抛 AbortError，调用方据此静默返回，不当成失败。
 */
async function pickSaveFile (suggestedName) {
  if (!canChooseSavePath()) return null
  return await window.showSaveFilePicker({
    suggestedName,
    types: [{ description: 'PostgreSQL 备份文件', accept: { 'application/octet-stream': ['.dump'] } }]
  })
}

/** 把 Blob 写入用户选定的文件；失败时中止写入，避免留下半截文件 */
async function writePickedFile (handle, blob) {
  const writable = await handle.createWritable()
  try {
    await writable.write(blob)
    await writable.close()
  } catch (e) {
    try { await writable.abort() } catch {}
    throw e
  }
  return handle.name
}

const qs = params => {
  const u = new URLSearchParams()
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') u.set(k, String(v))
  })
  const s = u.toString()
  return s ? '?' + s : ''
}

export const api = {
  // 首次登录可能在签发会话后同步完成当日自动备份；登录请求与服务端长时备份窗口匹配，不能被普通30s误判超时。
  login: (username, pin, remember = false) => request('POST', '/login', { username, pin, remember: !!remember }, false, { timeoutMs: BACKUP_TIMEOUT_MS }),
  // 两次新口令必须一致：confirm_pin 一并送后端复核，不只依赖界面校验
  changePin: (old_pin, new_pin, confirm_pin) =>
    request('POST', '/auth/change-pin', { old_pin, new_pin, confirm_pin }),
  logout: () => request('POST', '/auth/logout'),
  dailyBackup: () => request('POST', '/auth/daily-backup', {}, false, { timeoutMs: BACKUP_TIMEOUT_MS }),
  // v1.0.5 账号管理（管理员专属）
  listUsers: () => request('GET', '/users'),
  createUser: payload => request('POST', '/users', payload),
  // 编辑账号：账号 / 显示名 / 组别 / 密码 / 停用(禁用) 状态一次提交；UID 与权限组不可改
  updateUser: (id, payload) => request('PUT', `/users/${id}`, payload),
  setUserBanned: (id, banned) => request('POST', `/users/${id}/ban`, { banned }),
  // 观察者重置密码：必须手动指定新密码，不再生成初始密码
  resetUserPin: (id, new_pin, confirm_pin = new_pin) =>
    request('POST', `/users/${id}/reset-pin`, { new_pin, confirm_pin }),
  setUserPin: (id, new_pin, confirm_pin, current_pin = '') =>
    request('POST', `/users/${id}/pin`, { current_pin, new_pin, confirm_pin }),
  // 账号组别：tier1 进完整仓储系统，tier2 只进中转页
  setUserTier: (id, tier) => request('POST', `/users/${id}/tier`, { tier }),
  // 中转页项目清单（tier2 唯一可用的业务接口）
  portalItems: () => request('GET', '/portal/items'),
  createPortalItem: payload => request('POST', '/portal/items', payload),
  deletePortalItem: id => request('DELETE', `/portal/items/${id}`),
  bootstrap: opts => request('GET', '/bootstrap', undefined, false, opts),
  documentsArchive: params => request('GET', '/documents/archive' + qs(params)),
  sessionStatus,
  // 盘点工作台专用接口：PDD 的唯一写入口
  createStocktake: payload => request('POST', '/stocktakes', payload),
  saveStocktake: (id, payload) => request('PUT', `/stocktakes/${id}/counted`, payload),
  confirmStocktake: (id, expected_version) => request('POST', `/stocktakes/${id}/confirm`, { expected_version }),
  removeStocktake: (id, expected_version) => request('DELETE', `/stocktakes/${id}`, { expected_version }),
  createDoc: payload => request('POST', '/documents', payload),
  importDocs: groups => request('POST', '/documents/import', { groups }, false, { timeoutMs: UPLOAD_TIMEOUT_MS }),
  updateDoc: (id, payload) => request('PUT', `/documents/${id}`, payload),
  removeDoc: (id, expected_version) => request('DELETE', `/documents/${id}`, { expected_version }),
  confirm: (id, expected_version) => request('POST', `/documents/${id}/confirm`, { expected_version }),
  suspend: (id, expected_version) => request('POST', `/documents/${id}/suspend`, { expected_version }),
  transfer: (id, expected_version) => request('POST', `/documents/${id}/transfer`, { expected_version }),
  createMaster: (kind, payload) => request('POST', `/${kind}`, payload),
  importMasters: (kind, rows) => request('POST', '/masters/import', { kind, rows }, false, { timeoutMs: UPLOAD_TIMEOUT_MS }),
  setMasterActive: (kind, id, active) => request('POST', '/masters/active', { kind, id, active }),
  reorderCategories: ids => request('POST', '/masters/categories/reorder', { ids }),
  reorderSkus: ids => request('POST', '/masters/skus/reorder', { ids }),
  updateSku: (id, payload) => request('PUT', `/masters/sku/${id}`, payload),
  skuHistory: id => request('GET', `/masters/sku/${Number(id)}/history`),
  deleteSku: id => request('DELETE', `/masters/sku/${id}`),
  // v1.0.27：司机资料的姓名 / 车牌号 / 电话改错可直接编辑（报告不存快照，无回溯风险）
  updateDriver: (id, payload) => request('PUT', `/drivers/${id}`, payload),
  // 备份：服务器端 / 本机（管理员专属，快照含凭证表）
  backupCreate: () => request('POST', '/backup/create', undefined, false, { timeoutMs: BACKUP_TIMEOUT_MS }),
  backupList: () => request('GET', '/backup/list'),
  backupVerify: name => request('POST', '/backup/verify', { name }, false, { timeoutMs: BACKUP_TIMEOUT_MS }),
  backupRestore: name => request('POST', '/backup/restore', { name }, false, { timeoutMs: BACKUP_TIMEOUT_MS }),
  // OSS 异地备份状态：日报（含无改动跳过/失败原因）、占用统计、恢复演练提醒
  ossBackupStatus: () => request('GET', '/backup/oss-status'),
  ackOssDaily: date => request('POST', '/backup/oss-daily/ack', { date }),
  downloadBlob,
  fetchBackupBlob,
  fetchLocalDumpBlob,
  canChooseSavePath,
  pickSaveFile,
  writePickedFile,
  downloadBackupFile: async name => downloadBlob(await fetchBackupBlob(name), name),
  openPeriod: payload => request('POST', '/periods/open', payload),
  queryBalance: params => request('GET', '/query/balance' + qs(params)),
  queryLedger: params => request('GET', '/query/ledger' + qs(params)),
  queryLedgerSummary: params => request('GET', '/query/ledger-summary' + qs(params)),
  // v0.15 库存监控：查询只读、设置/取消管理员专属（服务端强制）
  queryMonitor: () => request('GET', '/monitor'),
  setMonitor: payload => request('POST', '/monitor', payload),
  removeMonitor: payload => request('DELETE', '/monitor', payload),
  // v0.22 商品组合模式：查询只读、增删改管理员专属
  listCombos: () => request('GET', '/combos'),
  createCombo: payload => request('POST', '/combos', payload),
  updateCombo: (id, payload) => request('PUT', `/combos/${id}`, payload),
  deleteCombo: id => request('DELETE', `/combos/${id}`, {}),
  // 资产模块（v1.0.40）
  assetState: () => request('GET', '/assets/state'),
  assetMasters: () => request('GET', '/assets/masters'),
  createAsset: payload => request('POST', '/assets', payload),
  updateAsset: (id, set, reason) => request('PATCH', `/assets/${id}`, { set, reason }),
  reviewAssetInspection: (id, payload) => request('POST', `/assets/${id}/inspection-review`, payload),
  createAssetDoc: payload => request('POST', '/assets/docs', payload),
  returnAsset: (id, payload) => request('POST', `/assets/${id}/return`, payload),
  createAssetStocktake: payload => request('POST', '/assets/stocktakes', payload),
  saveAssetStocktake: (id, payload) => request('PATCH', `/assets/stocktakes/${id}`, payload),
  confirmAssetStocktake: id => request('POST', `/assets/stocktakes/${id}/confirm`, {}),
  deleteAssetStocktake: id => request('DELETE', `/assets/stocktakes/${id}`, {}),
  createAssetCategory: payload => request('POST', '/assets/categories', payload),
  updateAssetCategory: (id, payload) => request('PATCH', `/assets/categories/${id}`, payload),
  createAssetItem: payload => request('POST', '/assets/items', payload),
  updateAssetItem: (id, payload) => request('PATCH', `/assets/items/${id}`, payload),
  reorderAssetItems: ids => request('POST', '/assets/items/reorder', { ids }),
  uploadAssetItemPhoto: payload => request('POST', '/assets/item-photos', payload, false, { timeoutMs: UPLOAD_TIMEOUT_MS }),
  deleteAssetItemPhoto: id => request('DELETE', `/assets/item-photos/${id}`, {}),
  assetItemPhotoBlob: id => fetchAssetItemPhotoBlob(id),
  uploadAssetPhoto: payload => request('POST', '/assets/photos', payload, false, { timeoutMs: UPLOAD_TIMEOUT_MS }),
  deleteAssetPhoto: id => request('DELETE', `/assets/photos/${id}`, {}),
  assetPhotoBlob: id => fetchAssetPhotoBlob(id),
  // 商品图片（v1.0.53）
  uploadSkuPhoto: payload => request('POST', '/skus/photos', payload, false, { timeoutMs: UPLOAD_TIMEOUT_MS }),
  deleteSkuPhoto: id => request('DELETE', `/skus/photos/${id}`, {}),
  skuPhotoBlob: id => fetchSkuPhotoBlob(id)
}
