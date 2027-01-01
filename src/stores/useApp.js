// ============================================================
// 业务状态层：不含任何 DOM / 浏览器 API，视图层只调用这里的 actions。
// 迁移 uni-app 时整个文件可原样搬过去（Vue3 响应式在小程序端同样可用）。
// ============================================================
import { reactive, computed } from 'vue'
import { api, setToken, getToken, downloadBackup, setSessionHook, setLastUser, getRememberPref, setRememberPref, setNativeExportListener } from '../api/index.js'
import { syncServerClock, businessFileStamp, businessDateKey } from '../core/time.js'

const empty = {
  server_time: '', data_epoch: '', user: null, doc_types: {}, period: null, periods: [], period_overview: null, users: [],
  documents_total: 0, documents_limit: 0, documents_truncated: false, documents_terminal_oldest_id: null,
  documents_loading_more: false,
  skus: [], sku_photos: [], locations: [], categories: [], partners: [], drivers: [], balance: [], documents: [], frozen_loc_ids: [],
  suspended_count: 0, suspended_prev_count: 0, anchor_count: 0,
  closing_blockers: [], opening: [], ledger: [], audit: [], audit_restricted: false,
  monitor_rows: [], monitor_alert_count: 0,
  negative_rows: [], negative_count: 0,
  combos: [],
  // 登录页就地反馈：只给登录表单显示，绝不进入全局弹窗队列（避免输错 N 次后登录成功连弹 N 个警告）
  loginError: '',
  loginErrorSeq: 0
}

export const state = reactive({
  ...structuredClone(empty),
  ready: false,
  route: 'dashboard',
  busy: false,
  refreshing: false, // 正在重新拉取全量数据（顶栏下沿显示进度条）
  dataVersion: 0,         // 每次 refresh 成功自增；查询页据此判断数据已更新并自动重查
  dialog: null,           // 应用内确认弹窗（不依赖 window.confirm）
  docDetail: null,        // 全局「点击单号看详情」当前单号（跨页面共用）
  stocktake_loc_id: null, // 盘点工作台当前选中的库位
  mustChangePin: false,   // 管理员首登仍用初始口令 → 强制改密，未改完不进入系统
  sessionLock: null       // 会话到期锁屏：{ reason, busy, error }；null 表示未锁。只加遮罩，不清业务 state
})

export const isAdmin = computed(() => state.user?.role === 'admin')
export const activePeriod = computed(() => state.period)

// 高级功能分组已对观察者开放；页面内的写操作/备份能力仍由服务端按角色硬拒绝，前端按 isAdmin 只读呈现。

// refresh 被更新的请求顶掉时不是失败：更新的那次快照已经（或正在）接管界面。
// 用独立标记与真正失败/中止的 null 区分，避免 mutate 把写成功误报成“界面刷新失败”。
const REFRESH_SUPERSEDED = Symbol('refresh-superseded')
let backupPromptMemoryDay = ''
// 统一通知队列：所有结果/警告都进入模态队列，确认一条才显示下一条。
// 这样异步结果不会被自动计时、页面切换或后一条通知覆盖掉。
let dialogQueue = []
let dialogResolve = null

function showNextDialog () {
  if (dialogResolve || !dialogQueue.length) return
  const next = dialogQueue.shift()
  dialogResolve = next.resolve
  state.dialog = next.item
}

function enqueueDialog (item, resolve = () => {}) {
  dialogQueue.push({ item, resolve })
  showNextDialog()
}

function notify (type, text, list = []) {
  const warning = type === 'error' || type === 'warning'
  enqueueDialog({
    title: warning ? '警告' : (type === 'ok' ? '完成' : '提示'),
    message: String(text ?? ''),
    detail: Array.isArray(list) ? list : [],
    table: null,
    confirmText: '我知道了',
    cancelText: '',
    danger: warning,
    singleButton: true,
    step: '',
    checkbox: null,
    severity: warning ? 'warning' : 'prompt',
    kind: 'notice'
  })
}

// 普通 <a download> 钩子/旧页面没有 Promise 承接原生回执时，由这里统一提示一次结果（失败绝不能被吞）。
setNativeExportListener(detail => {
  if (!detail) return
  if (detail.ok === true) notify('ok', detail.message || '文件已保存')
  else notify('error', detail.message || '保存失败')
})

// 登录页专用反馈：写入内联错误并递增序号（同一句错误重复提交也会重新触发动画 / 提示音一次）。
/** 当前界面快照里的单据版本；仅作状态操作/未显式携带令牌时的取值，编辑页必须发送打开时捕获的版本。 */
function docVersionOf (id) {
  const d = (state.documents || []).find(x => Number(x.id) === Number(id))
  return d?.version
}

function setLoginError (text) {
  state.loginError = String(text ?? '')
  state.loginErrorSeq++
}
function clearLoginError () {
  state.loginError = ''
}

async function mutate (fn, successPrefix = '操作成功', opts = {}) {
  if (state.busy) {
    notify('warning', '上一个操作还在处理中，请稍候')
    return false
  }
  state.busy = true
  state.lastMutationError = null
  try {
    const out = await fn()
    const refreshed = await actions.refresh()
    if (refreshed === REFRESH_SUPERSEDED) {
      if (!opts.silent) notify('ok', out?.message || successPrefix)
    } else if (refreshed) {
      if (!opts.silent) notify('ok', out?.message || successPrefix)
    } else {
      // 写请求已经成功，只是全量快照刷新失败：不能再用「操作成功」把错误盖掉
      notify('error', '操作已保存，但界面刷新失败，请稍后重试或手动刷新')
    }
    return out ?? true
  } catch (e) {
    // 调用方据 state.lastMutationError 判断是否 409 版本冲突并保留本地表单/选择重新加载。
    state.lastMutationError = e
    if (e?.status === 409 && e?.payload?.code === 'VERSION_CONFLICT') {
      notify('warning', '他人已修改，本次保存未覆盖服务端', [
        e.message,
        '你的本地输入仍保留在当前页面，可复制/人工合并后再处理；要放弃本地修改时可关闭编辑并重新加载最新数据。'
      ])
    } else {
      notify('error', e.message || '操作失败', e.payload?.blockers || e.payload?.docs?.map(d => d.doc_no) || [])
    }
    return false
  } finally {
    state.busy = false
  }
}

// 应用内确认/决策弹窗：返回 Promise<boolean>。按产品口径归入“提示”类，危险只影响按钮样式。
// 不用 window.confirm —— 预览 iframe / 小程序 WebView 会屏蔽原生模态框，
// 导致「点了没反应」。将来迁 uni-app 只需把这里换成 uni.showModal。
function confirmDialog (opts) {
  return new Promise(resolve => {
    enqueueDialog({
      title: opts.title || '请确认',
      message: opts.message || '',
      detail: opts.detail || [],
      // 表格：{ headers: [], numFrom: 数字列起始下标, rows: [[{ text, neg?, sub? }]], more: 未列出的条数 }
      table: opts.table || null,
      confirmText: opts.confirmText || '确认',
      cancelText: opts.cancelText || '取消',
      danger: !!opts.danger,
      red: !!opts.red, // 红色背景强警示弹窗（用于商品创建前不可逆规则告知等）
      singleButton: !!opts.singleButton,
      step: opts.step || '',
      checkbox: opts.checkbox || null,
      severity: opts.severity === 'warning' ? 'warning' : 'prompt',
      kind: 'confirm'
    }, resolve)
  })
}
function resolveDialog (ok) {
  state.dialog = null
  const r = dialogResolve
  dialogResolve = null
  if (r) r(!!ok)
  showNextDialog()
}

// ---- 会话锁定：到点硬锁，但业务 state 一个字段都不动，单据表单原样保留 ----------
let sessionLockResolve = null
let sessionLockPromise = null

function lockSession (reason) {
  if (sessionLockPromise) return sessionLockPromise // 多个请求同时撞上过期，只弹一次锁屏
  state.sessionLock = { reason, busy: false, error: '' }
  sessionLockPromise = new Promise(resolve => { sessionLockResolve = resolve })
  return sessionLockPromise
}

function finishSessionLock (ok) {
  state.sessionLock = null
  const resolve = sessionLockResolve
  sessionLockResolve = null
  sessionLockPromise = null
  if (resolve) resolve(ok)
}

let rememberLoginPref = getRememberPref()
function sessionLostReason (err) {
  if (err?.sessionExpired) {
    const msg = String(err?.message || '')
    if (/登录已过期/.test(msg)) return `${msg}。当前填写的单据内容会保留，重新登录后可继续。`
    return '会话已超时（30 分钟无操作）。当前填写的单据内容会保留，重新登录后可继续。'
  }
  return '会话已失效（登录状态已变化）。当前填写的单据内容会保留，重新登录后可继续。'
}

async function handleSessionLost (err) {
  // 初始化 / 未登录 / 改密态下的 401 只是在清理残留 token，不该弹锁屏
  if (!state.ready || !state.user || state.mustChangePin) return false
  return lockSession(sessionLostReason(err))
}
setSessionHook(handleSessionLost)

// 把一份备份写到本机：能自选位置就弹系统保存对话框，不能就退回浏览器默认下载目录。
// 注意顺序——先拿文件句柄再取字节：浏览器只在点击手势后的短暂窗口内允许弹窗，
// 先做几十秒的 pg_dump 再弹就一定会被拒。
async function saveBlobToDevice (suggestedName, loadBlob) {
  let handle = null
  if (api.canChooseSavePath()) {
    try {
      handle = await api.pickSaveFile(suggestedName)
    } catch (e) {
      if (e?.name === 'AbortError') return { cancelled: true } // 用户主动取消，不算失败
      throw e
    }
  }
  const { blob, filename } = await loadBlob()
  const name = filename || suggestedName
  if (handle) return { saved: await api.writePickedFile(handle, blob), filename: name }
  // 必须等下载交付完成（App 内是原生最终落盘回执）；失败会抛到这里，由调用方提示错误而不是“已保存”。
  const receipt = await api.downloadBlob(blob, name)
  return { saved: receipt?.name || name, filename: name, fallback: true }
}

const nowStamp = () => businessFileStamp(new Date(), { milliseconds: true })

// refresh 并发：每次写操作后、日报里、登录与解锁都会各拉一次全量快照，响应可能乱序到达。
// 先发的旧快照后到时，刚确认的单据会在界面上回退成草稿，用户可能照着再提交一次。
// 不用「复用 in-flight Promise」：那样写操作之后的调用会拿到写之前发出的那份快照，
// 恰好把刚确认的单据显示成旧状态。正确做法是每次都发新请求，用递增序号丢弃过期响应。
let refreshSeq = 0
let initEpoch = 0

// tier2 不进仓储系统：登录、初始化、锁屏续登、解锁门禁四条路径只要拿到 tier2 会话，
// 一律整页跳到中转页。后端对 tier2 的 WMS 接口一律 404，这里不能等它报错再处理。
const PORTAL_URL = '/portal.html'
let portalLeaving = false
async function leaveForPortal () {
  if (portalLeaving) return
  portalLeaving = true
  try {
    // 先确认当前会话能通过中转页门禁：浏览器重启后 Cookie 可能未同步，直接 replace 会被
    // 302 弹回登录页，前端又认为自己是 tier2 → 无限循环。失败就清会话回登录页。
    const res = await fetch(PORTAL_URL, {
      method: 'GET', redirect: 'follow', credentials: 'same-origin', cache: 'no-store'
    })
    const landed = typeof res.url === 'string' && res.url
      ? new URL(res.url, (typeof location !== 'undefined' && location.origin) || 'http://localhost').pathname.toLowerCase()
      : ''
    if (!res.ok || res.redirected || landed !== '/portal.html') throw new Error('portal gate check failed')
    if (typeof location !== 'undefined') location.replace(PORTAL_URL)
  } catch {
    setToken('')
    finishSessionLock(false)
    Object.assign(state, structuredClone(empty))
    state.user = null
    state.sessionLock = null
    state.mustChangePin = false
    state.ready = true
    state.route = 'dashboard'
    notify('error', '登录状态同步失败，请重新登录后再试')
  } finally {
    portalLeaving = false
  }
}
export const actions = {
  async refresh (opts = {}) {
    const seq = ++refreshSeq
    const tokenAtStart = getToken()
    try {
      state.refreshing = true
      const data = await api.bootstrap(opts)
      if (seq !== refreshSeq) return REFRESH_SUPERSEDED // 已有更新的 refresh 在跑或已完成，丢弃这份过期快照
      syncServerClock(data.server_time)
      Object.assign(state, data)
      state.ready = true
      state.dataVersion++
      return data
    } catch (e) {
      if (seq !== refreshSeq) return REFRESH_SUPERSEDED
      // 调用方主动取消（初始化 20 秒超时）：静默返回，由调用方给出超时提示
      if (e?.aborted || e?.code === 'ABORTED') return null
      if (e.status === 428 || e.message?.includes('初始口令')) {
        // 待改密：会话有效，只是被后端锁住 → 进入改密弹窗（刷新页面也能正确恢复）
        state.mustChangePin = true
        state.user = state.user || { display_name: '待改密账号', role: 'viewer' }
        state.ready = true
      } else if (e.sessionExpired || e.sessionMissing || e.message?.includes('会话已超时') || e.message?.includes('未登录') || e.message?.includes('HTTP 401') || e.status === 401) {
        // 会话类 401 一律静默回登录页：
        // · 初始化时残留 token 失效 → 不再误报「30 分钟超时」（每次登录弹窗的根因）
        // · 使用中过期 → 上面的 sessionHook 已弹锁屏；走到这里说明用户主动退出，不必重复提示
        // 发起时的 token 已被换掉（锁屏续登 / 重新登录）说明这份 401 属于旧会话，不能清空新状态。
        if (getToken() !== tokenAtStart) return null
        Object.assign(state, structuredClone(empty))
        state.user = null
        state.sessionLock = null
        state.ready = true
        state.route = 'dashboard'
      } else {
        notify('error', e.message)
        // 任何失败都不能把界面停在「加载中」转圈：标记就绪，让用户看到登录页与错误提示
        state.ready = true
      }
      return null
    } finally {
      if (seq === refreshSeq) state.refreshing = false
    }
  },

  async init () {
    // 浏览器 bearer 只驻内存；刷新后必须先用同源 HttpOnly Cookie 探针恢复会话，
    // 不能以 getToken() 为空直接回登录页，否则 Cookie 永远不会被使用。
    const epoch = ++initEpoch
    // 首次进入绝不能卡在转圈：探针与首屏拉取都可超时/取消，超时按「未登录」处理回登录页。
    // 用 AbortController 真正取消底层请求，并用 epoch 丢弃晚到的探针结果，避免影响新初始化。
    let tier = ''
    let probeUser = null
    const probeCtrl = new AbortController()
    const probeTimer = setTimeout(() => probeCtrl.abort(), 5000)
    try {
      probeUser = (await api.sessionStatus({ signal: probeCtrl.signal }))?.user || null
      tier = probeUser?.tier || ''
    } catch {
    } finally {
      clearTimeout(probeTimer)
    }
    if (epoch !== initEpoch) return
    if (tier === 'tier2') { leaveForPortal(); return }
    if (probeUser?.must_change_pin) {
      // 未完成首次改密的会话不跨刷新保留：刷新/重开页面即注销这条待改密会话并回到登录页，
      // 重新登录后在当次流程里完成改密（避免用户被一直困在改密界面）。
      try { await api.logout() } catch {}
      setToken('')
      finishSessionLock(false)
      Object.assign(state, structuredClone(empty))
      state.user = null
      state.mustChangePin = false
      state.sessionLock = null
      state.ready = true
      state.route = 'dashboard'
      return
    }
    const refreshCtrl = new AbortController()
    let refreshTimedOut = false
    const refreshTimer = setTimeout(() => { refreshTimedOut = true; refreshCtrl.abort() }, 20000)
    try {
      await actions.refresh({ signal: refreshCtrl.signal })
      if (epoch !== initEpoch) return
      if (refreshTimedOut) notify('error', '连接服务器超时，请重新登录')
      // 刷新/新标签通过 HttpOnly Cookie 恢复的会话不走 login()；仅管理员领取“每天首次”备份并询问本机副本。
      // 观察者不调用该接口、不触发任何备份；服务端仍会再按角色拦截一次。
      if (!refreshTimedOut && state.user?.role === 'admin') await actions.claimDailyBackup()
    } catch (e) {
      if (epoch !== initEpoch) return
      if (refreshTimedOut || e?.aborted || e?.timeout) notify('error', '连接服务器超时，请重新登录')
      else notify('error', e?.message || '初始化失败')
    } finally {
      clearTimeout(refreshTimer)
    }
    if (epoch === initEpoch && !state.ready) state.ready = true
  },

  /**
   * 定时探活：到点锁屏。探针不续期，所以每 15 秒调一次也不会延长会话。
   * 只有「已登录 + 未锁定 + 非改密态」才需要探；其它错误（网络抖动）忽略等下一轮。
   */
  async checkSession () {
    if (!state.ready || !state.user || state.sessionLock || state.mustChangePin) return
    try {
      await api.sessionStatus()
    } catch (e) {
      if (e.sessionExpired || e.sessionMissing) await lockSession(sessionLostReason(e))
    }
  },

  /** 锁屏内原地续登：只换 token 和 user，绝不 Object.assign(empty)，单据表单不丢 */
  async sessionLogin (username, pin) {
    const lock = state.sessionLock
    if (!lock) return false
    lock.busy = true
    lock.error = ''
    try {
      const out = await api.login(username, pin, rememberLoginPref)
      setToken(out.token)
      if (out.must_change_pin) {
        lock.error = '该账号仍在使用初始或重置口令，请退出系统完成改密后再登录'
        return false
      }
      // 组别在会话期间被改成 tier2 的人会走到这里：续登成功也不该留在 WMS。
      if (out.user?.tier === 'tier2') { finishSessionLock(false); leaveForPortal(); return false }
      state.user = out.user
      finishSessionLock(true)
      notify('ok', `会话已恢复，继续以「${out.user.display_name}」身份操作`)
      return true
    } catch (e) {
      lock.error = e.message || '登录失败，请重试'
      return false
    } finally {
      if (state.sessionLock) state.sessionLock.busy = false
    }
  },

  /** 锁屏内主动退出：明确告知会丢失未提交内容 */
  sessionQuit () {
    api.logout().catch(() => {}) // 尽力注销后端会话（此时 token 还在）
    setToken('')
    finishSessionLock(false)
    Object.assign(state, structuredClone(empty))
    state.docDetail = null
    state.mustChangePin = false
    state.ready = true
    state.route = 'dashboard'
  },

  async login (username, pin, opts = {}) {
    const remember = !!opts?.remember
    clearLoginError()
    try {
      const out = await api.login(String(username || '').trim(), pin, remember)
      setToken(out.token)
      rememberLoginPref = !!out.remember
      setRememberPref(rememberLoginPref)
      if (out.user?.username) setLastUser(out.user.username)
      if (out.must_change_pin) {
        // 管理员首登 / 观察者被重置：会话暂存，不 refresh（后端会 428），交给改密弹窗
        state.mustChangePin = true
        state.ready = true
        state.user = out.user
        return 'must_change_pin'
      }
      // tier2 只有中转页：不 refresh（对它是 404），直接整页跳走。
      if (out.user?.tier === 'tier2') { leaveForPortal(); return false }
      await actions.refresh()
      // 管理员无论今天是否已做过服务器自动留存，都应收到「保存当前最新数据到本机」的询问；
      // 服务器留存文件缺失/失败也不影响实时本机备份。
      if (out.first_login_backup || out.local_backup_allowed) await actions.offerLoginBackup(out)
      return true
    } catch (e) {
      // 账号 / 口令错误只回到登录表单内联显示：不 notify、不入弹窗队列。
      setLoginError(e?.message || '登录失败，请重试')
      return false
    }
  },

  /** Cookie 恢复会话后的每日备份领取：后端原子认领，跨设备只生成一份；本机弹窗由 offerLoginBackup 每日一次记忆。 */
  async claimDailyBackup () {
    if (state.user?.role !== 'admin') return { first_login_backup: null, local_backup_allowed: false }
    try {
      const out = await api.dailyBackup()
      if (out?.first_login_backup || out?.local_backup_allowed) await actions.offerLoginBackup(out)
      return out
    } catch (e) {
      // 备份失败不能阻断已恢复的会话；后端已回滚当天认领并记日志，下次刷新/登录可重试。
      console.error('[daily backup claim failed]', e?.message || e)
      return null
    }
  },

  /** 强制改密：管理员首登或被重置的观察者，改完清会话、要求用新口令重新登录 */
  async changePinAndRelogin (newPin, oldPin, confirmPin, opts = {}) {
    try {
      // 把界面第二次输入原样交给后端复核，不能用 newPin 冒充 confirmPin。
      await api.changePin(oldPin, newPin, confirmPin)
      await actions.finishPinChange(state.user?.username, '密码已修改，请用新密码重新登录')
      return true
    } catch (e) {
      const msg = e.message || '密码修改失败'
      if (typeof opts?.onError === 'function') opts.onError(msg)
      notify('error', msg)
      return false
    }
  },

  /**
   * 改密后的统一收尾：后端已作废该账号所有会话，前端必须同步回到登录页。
   * 不这么做就会出现「改了密码但页面还在里面」——用户以为没生效，再刷新就登不进来。
   * 这里刻意不再调 api.logout()：token 已在服务端失效，再发一次只会触发
   * 「会话已失效」钩子弹锁屏，把登录页盖住。
   */
  async finishPinChange (username, message) {
    const name = String(username || state.user?.username || '').trim()
    setToken('')
    finishSessionLock(false)
    Object.assign(state, structuredClone(empty))
    state.user = null
    state.mustChangePin = false
    state.sessionLock = null
    state.ready = true
    state.route = 'dashboard'
    if (name) setLastUser(name)
    notify('ok', message || '密码已修改，请用新密码重新登录')
  },

  /** 退出登录前确认：误点一次被踢回登录页，未提交的表单就白填了 */
  async confirmLogout () {
    const yes = await confirmDialog({
      title: '确认退出系统？',
      message: '退出后需要重新输入账号与口令，当前页面未提交的内容不会保留。',
      detail: ['退出只是结束本次登录，库存、单据与备份数据都不受影响。'],
      confirmText: '确认退出',
      cancelText: '取消',
      danger: true
    })
    if (yes) await actions.logout()
  },

  async logout () {
    try { await api.logout() } catch {}
    setToken('')
    finishSessionLock(false)
    Object.assign(state, structuredClone(empty))
    state.docDetail = null
    state.mustChangePin = false
    state.ready = true
    state.route = 'dashboard'
  },

  go (route) {
    state.route = route
    if (typeof location !== 'undefined') location.hash = route
    return true
  },

  // 单号超链接统一入口：任何页面点单号都进这里，单据页显示带操作的详情，
  // 其他页面显示只读详情浮层（见 App.vue 的 DocDetailPanel）。
  openDocDetail (no) {
    if (no == null || String(no).trim() === '') return
    state.docDetail = String(no)
  },
  closeDocDetail () { state.docDetail = null },

  // bootstrap 只带未结束工作项 + 最近窗口；更早的已确认/作废单据点按钮按游标分批加载到同一 state.documents。
  async loadOlderDocuments () {
    if (state.documents_loading_more || !state.documents_truncated) return false
    const before = Number(state.documents_terminal_oldest_id)
    if (!before) { state.documents_truncated = false; return false }
    state.documents_loading_more = true
    try {
      const r = await api.documentsArchive({ before_id: before, limit: 200 })
      const seen = new Set(state.documents.map(d => Number(d.id)))
      state.documents = [...state.documents, ...(r?.documents || []).filter(d => !seen.has(Number(d.id)))]
        .sort((a, b) => Number(b.id) - Number(a.id))
      state.documents_terminal_oldest_id = r?.next_before_id ?? before
      state.documents_truncated = !!r?.has_more
      return true
    } catch (e) {
      notify('error', e?.message || '加载更早单据失败')
      return false
    } finally { state.documents_loading_more = false }
  },

  openStocktake (locId) {
    if (locId) state.stocktake_loc_id = Number(locId)
    actions.go('stocktakes')
  },

  confirmDialog,
  resolveDialog,
  setLoginError,
  clearLoginError,

  createStocktake: payload => mutate(() => api.createStocktake(payload)),
  saveStocktake: (id, payload) => mutate(() => api.saveStocktake(id, { ...payload, expected_version: payload?.expected_version ?? docVersionOf(id) })),
  confirmStocktake: (id, expectedVersion) => mutate(() => api.confirmStocktake(id, expectedVersion ?? docVersionOf(id))),
  removeStocktake: (id, expectedVersion) => mutate(() => api.removeStocktake(id, expectedVersion ?? docVersionOf(id))),
  createDoc: payload => mutate(() => api.createDoc(payload)),
  updateDoc: (id, payload) => mutate(() => api.updateDoc(id, { ...payload, expected_version: payload?.expected_version ?? docVersionOf(id) })),
  removeDoc: (id, expectedVersion) => mutate(() => api.removeDoc(id, expectedVersion ?? docVersionOf(id))),
  confirm: (id, expectedVersion) => mutate(() => api.confirm(id, expectedVersion ?? docVersionOf(id))),
  suspend: (id, expectedVersion) => mutate(() => api.suspend(id, expectedVersion ?? docVersionOf(id))),
  transfer: (id, expectedVersion) => mutate(() => api.transfer(id, expectedVersion ?? docVersionOf(id))),
  importDocs: groups => mutate(() => api.importDocs(groups), '导入完成'),
  createMaster: (kind, payload) => mutate(() => api.createMaster(kind, payload)),
  importMasters: (kind, rows) => mutate(() => api.importMasters(kind, rows), '基础资料导入完成'),
  setMasterActive: (kind, id, active) => mutate(() => api.setMasterActive(kind, id, active)),
  // 排序由页面自己先弹出「变更前后对比」确认框；用户同意后静默落库并保持当前滚动位置，不再弹整序列完成框。
  reorderCategories: ids => mutate(() => api.reorderCategories(ids), '', { silent: true }),
  reorderSkus: ids => mutate(() => api.reorderSkus(ids), '', { silent: true }),
  updateSku: (id, payload) => mutate(() => api.updateSku(id, payload)),
  deleteSku: id => mutate(() => api.deleteSku(id), '商品不可删除'),
  updateDriver: (id, payload) => mutate(() => api.updateDriver(id, payload)),
  setMonitor: payload => mutate(() => api.setMonitor(payload), '最低库存量已保存'),
  removeMonitor: payload => mutate(() => api.removeMonitor(payload), '监控已取消'),
  createCombo: payload => mutate(() => api.createCombo(payload), '商品组合模式已保存'),
  updateCombo: (id, payload) => mutate(() => api.updateCombo(id, payload), '商品组合模式已更新'),
  deleteCombo: id => mutate(() => api.deleteCombo(id), '商品组合模式已删除'),
  openPeriod: payload => mutate(() => api.openPeriod(payload)),

  // 查询类：直接返回数据，不触发全量刷新；opts.silent / opts.onError 供页面统一只提示一次
  async queryBalance (params, opts = {}) {
    try { return await api.queryBalance(params) } catch (e) {
      if (opts.onError) opts.onError(e)
      else if (!opts.silent) notify('error', e.message)
      return null
    }
  },
  async queryLedger (params, opts = {}) {
    try { return await api.queryLedger(params) } catch (e) {
      if (opts.onError) opts.onError(e)
      else if (!opts.silent) notify('error', e.message)
      return null
    }
  },
  async queryLedgerSummary (params, opts = {}) {
    try { return await api.queryLedgerSummary(params) } catch (e) {
      if (opts.onError) opts.onError(e)
      else if (!opts.silent) notify('error', e.message)
      return null
    }
  },

  async backup () {
    if (!isAdmin.value) { notify('error', '观察者无备份与快照导出权限'); return }
    try {
      const sha = await downloadBackup()
      notify('ok', `业务数据 JSON 快照（非完整备份）已下载（SHA256 ${sha.slice(0, 16)}…）`)
    } catch (e) { notify('error', e.message) }
  },

  /**
   * 登录后的本机备份询问。
   *
   * 服务器端的自动留存仍是一天一次；但「保存到本机」不再复用早先那份服务器文件：
   * 用户晚上/换设备登录时，确认后直接按此刻数据库生成一份全新 dump（/backup/local），
   * 因此拿到的一定是截至点击确认时的最新数据，而不是当天凌晨的 first-login 备份。
   * 观察者没有下载完整快照的权限，只提示服务器留存结果，不弹保存询问。
   */
  async offerLoginBackup (out) {
    const b = out?.first_login_backup || {}
    // 观察者不触发、不提示任何自动备份或本机保存（后端也不会为其生成备份）。
    if (!out?.local_backup_allowed) return
    const today = businessDateKey()
    let promptedDay = ''
    try { promptedDay = globalThis.localStorage?.getItem('backupPromptDay') || '' } catch {}
    if (today && (promptedDay === today || backupPromptMemoryDay === today)) return
    const markPrompted = () => {
      if (!today) return
      backupPromptMemoryDay = today
      try { globalThis.localStorage?.setItem('backupPromptDay', today) } catch {}
    }
    // 只告知“服务器自动留存”的结果；管理员的本机备份目标永远是稍后实时生成的新快照。
    if (b.created) notify('ok', `今日首次登录，已在服务器自动留存备份：${b.name}`)
    try {
      const yes = await confirmDialog({
        step: '保存最新备份到本机',
        title: '是否把当前最新数据保存到本机？',
        message: '点击「保存到本机」后，系统会按此刻的数据库重新生成一份全新备份。即使服务器今天早些时候已自动备份过，保存到本机的也是现在的最新数据，而不是早先那一份。',
        detail: [
          b.name
            ? (b.created
                ? `服务器刚生成的 ${b.name} 已作为今日自动留存；本机那份仍按点击确认时的最新数据实时生成。`
                : `服务器今日自动留存的是较早的 ${b.name}，仅用于服务器日常恢复，不会作为本机下载目标。`)
            : '服务器自动留存仅用于日常恢复，不会作为本机下载目标。',
          '本机这份是实时快照，包含截至点击确认时的最新业务数据；不占服务器备份留存额度，也不会落盘到服务器备份目录。',
          '支持时先弹出系统保存对话框，自己挑文件夹和文件名；不支持时存到系统默认下载文件夹。',
          '保存前服务端会做完整性与全量校验，残缺备份不会交给你。'
        ],
        confirmText: '保存到本机',
        cancelText: '暂不保存'
      })
      if (!yes) return
      try {
        // 关键：不是下载 b.name（服务器当天首次登录那份），而是现做一份最新 dump。
        const r = await saveBlobToDevice(`wms-${nowStamp()}-local.dump`, () => api.fetchLocalDumpBlob())
        if (r.cancelled) { notify('ok', '已取消，未保存到本机'); return }
        notify('ok', r.fallback ? `已下载到浏览器默认位置：${r.saved}` : `已保存到本机：${r.saved}`)
      } catch (e) { notify('error', e.message || '保存到本机失败') }
    } finally {
      // “不用了”/取消/保存成功/失败都记为本设备今天已询问，避免每次登录重复弹窗。
      markPrompted()
    }
  },

  // 物理快照：列表 / 备份到服务器 / 恢复到本机
  async backupList () {
    try { return (await api.backupList()).backups || [] }
    catch (e) { notify('error', e.message); return [] }
  },
  /** 备份到服务器：类型固定为「用户手动备份」 */
  async backupCreate () {
    if (!isAdmin.value) { notify('error', '观察者无备份权限'); return null }
    try {
      const out = await api.backupCreate()
      notify('ok', out.message)
      return out
    } catch (e) { notify('error', e.message); return null }
  },
  /** 备份到本地：只落本机；存完再问一句要不要同步到服务器（同步则记为用户手动备份） */
  async backupToLocal () {
    if (!isAdmin.value) { notify('error', '观察者无备份权限'); return false }
    try {
      const r = await saveBlobToDevice(`wms-${nowStamp()}-local.dump`, () => api.fetchLocalDumpBlob())
      if (r.cancelled) { notify('ok', '已取消，未生成本地备份'); return false }
      notify('ok', r.fallback ? `备份已下载到浏览器默认位置：${r.saved}` : `备份已保存到本机：${r.saved}`)
    } catch (e) { notify('error', e.message || '备份到本地失败'); return false }

    const yes = await confirmDialog({
      title: '是否同步备份到服务器？',
      message: '本机已经有一份了。要不要在服务器也存一份？',
      detail: [
        '同步后类型为「用户手动备份」，服务器保留 45 天，可在「日志与备份」里一键恢复。',
        '不同步也不影响本机这份的可用性。'
      ],
      confirmText: '同步到服务器',
      cancelText: '不用了'
    })
    if (!yes) return true
    return !!(await actions.backupCreate())
  },
  async backupDownload (name) {
    if (!isAdmin.value) { notify('error', '观察者无下载备份权限'); return }
    try {
      const r = await saveBlobToDevice(name, async () => ({ blob: await api.fetchBackupBlob(name), filename: name }))
      if (r.cancelled) { notify('ok', '已取消下载'); return }
      notify('ok', r.fallback ? `备份已下载到浏览器默认位置：${r.saved}` : `备份已保存到本机：${r.saved}`)
    } catch (e) { notify('error', e.message) }
  },
  /** 给已有备份补做全量校验（老备份没有结论，或怀疑某份文件时手动触发） */
  async backupVerify (name) {
    if (!isAdmin.value) { notify('error', '观察者无校验备份权限'); return null }
    try {
      const out = await api.backupVerify(name)
      notify('ok', out.message)
      return out
    } catch (e) { notify('error', e.message); return null }
  },
  // 恢复：后端成功后作废全部会话（库里的口令/角色/封禁都换回了备份时点，旧会话不再可信），
  // 前端同步回登录页，复用改密的那套收尾。不能在这里 refresh()：token 已失效，
  // 刷新只会 401，还会弹「本地服务可能重启过」的锁屏盖住恢复成功的提示。
  async backupRestore (name) {
    if (!isAdmin.value) { notify('error', '观察者无恢复备份权限'); return null }
    try {
      const out = await api.backupRestore(name)
      await actions.finishPinChange(state.user?.username, out.message)
      return out
    } catch (e) { notify('error', e.message); return null }
  },
  /** OSS 异地备份状态（工作台日报/演练提醒 + 日志与备份页占用）：只读，失败不弹窗打扰 */
  async ossBackupStatus () {
    try { return await api.ossBackupStatus() } catch (e) { return null }
  },
  /** 管理员确认某日 OSS 备份日报，确认后该日不再显示（当天若出现更高级别错误会重新出现） */
  async ackOssDaily (date) {
    if (!isAdmin.value) { notify('error', '观察者无确认 OSS 备份日报权限'); return null }
    try {
      const out = await api.ackOssDaily(date)
      notify('ok', out.message)
      return out
    } catch (e) { notify('error', e.message); return null }
  },

  notify
}
