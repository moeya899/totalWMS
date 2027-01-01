<script setup>
import { ref, computed, watch, onMounted, onUnmounted, defineAsyncComponent, nextTick } from 'vue'
import { state, actions, isAdmin } from './stores/useApp.js'
import { getLastUser, getRememberPref } from './api/index.js'
import { checkNewPin } from './core/pinPolicy.js'
import { shakeDialog, playWarningTone } from './core/dialogFeedback.js'
import DocDetailPanel from './components/DocDetailPanel.vue'
import NavIcon from './components/NavIcon.vue'
import InfoTip from './components/InfoTip.vue'
import Dashboard from './views/Dashboard.vue'
import logoUrl from './assets/logo-mark.png'
import { colorMode, toggleColorMode } from './core/theme.js'
// 版本号来自 package.json（vite.config.js 注入），界面不再硬编码，避免多处不一致。
const APP_VERSION = typeof __APP_VERSION__ === 'undefined' ? '' : __APP_VERSION__
const appVersion = APP_VERSION ? `v${APP_VERSION}` : 'v1.0'
// 安卓版下载：APK 由 deploy/upload.ps1 放进 public/downloads/（随构建进 dist）。
// 固定文件名、不带版本号：网页与安卓壳各自独立发版，链接不随网页版本漂移；
// 装到手机上的是哪个版本，以 APK 自己的 versionName 为准（系统「应用信息」可见）。
const apkUrl = encodeURI('/downloads/VIRTUOSA_-手机端.apk')
// 开源仓库内置的公开地址：底栏“代码已开源”入口直达；仓库内不含任何密钥或私有配置。
const repoUrl = 'https://github.com/moeya899/totalWMS'
// 备案信息属于部署主体，由环境变量注入；开源仓库不内置任何真实备案号。
const icpNumber = import.meta.env.VITE_ICP_NUMBER || ''
const mpsRecord = import.meta.env.VITE_MPS_RECORD || ''
const mpsCode = import.meta.env.VITE_MPS_CODE || ''
// 登录页声音签名的视觉节奏：从低语到舒展再收束，纯装饰、不承载任何数据。
const loginRhythm = [8, 12, 18, 26, 36, 46, 58, 44, 30, 20, 14, 22, 34, 50, 66, 48, 32, 22, 16, 12, 16, 24, 36, 54, 42, 28, 18, 12, 8]
// 可收起侧栏：手动选择才写入偏好；<1280px 的自动紧凑只是视口临时态，不覆盖手动偏好。
const SIDEBAR_PREF_KEY = 'wms_sidebar_collapsed'
function readSidebarCollapsed () {
  try {
    const saved = localStorage.getItem(SIDEBAR_PREF_KEY)
    if (saved === '0') return false
    if (saved === '1') return true
  } catch {}
  return null
}
let sidebarManualPref = typeof window !== 'undefined' ? readSidebarCollapsed() : null
let viewportWasNarrow = typeof window !== 'undefined' && window.innerWidth < 1280
const sidebarCollapsed = ref(sidebarManualPref !== null ? sidebarManualPref : viewportWasNarrow)
function setSidebarCollapsed (value, { persist = true } = {}) {
  sidebarCollapsed.value = !!value
  if (!persist) return
  sidebarManualPref = sidebarCollapsed.value
  try { localStorage.setItem(SIDEBAR_PREF_KEY, sidebarManualPref ? '1' : '0') } catch {}
}
function toggleSidebar () { setSidebarCollapsed(!sidebarCollapsed.value) }
function onViewportResize () {
  if (typeof window === 'undefined') return
  const narrow = window.innerWidth < 1280
  if (narrow && !viewportWasNarrow) {
    // 刚进入窄屏：临时紧凑，不写 localStorage，也不改 sidebarManualPref。
    setSidebarCollapsed(true, { persist: false })
  } else if (!narrow && viewportWasNarrow) {
    // 回到宽屏：恢复用户手动选择；从未手动设置过则按宽屏默认展开。
    setSidebarCollapsed(sidebarManualPref === null ? false : sidebarManualPref, { persist: false })
  }
  viewportWasNarrow = narrow
}
const isGroupActive = n => !!n.children && n.children.some(c => c.key === state.route)
// 按需加载：SheetJS 只在导入/导出、盘点、查询页用到，避免把 600KB 塞进首屏。
// 将来迁微信小程序时，分包/主包体积同样靠这层控制。
const lazy = loader => defineAsyncComponent(loader)
const Documents = lazy(() => import('./views/Documents.vue'))
const PickLists = lazy(() => import('./views/PickLists.vue'))
const Stocktakes = lazy(() => import('./views/Stocktakes.vue'))
const StockQuery = lazy(() => import('./views/StockQuery.vue'))
const StockMonitor = lazy(() => import('./views/StockMonitor.vue'))
const Accounts = lazy(() => import('./views/Accounts.vue'))
const Periods = lazy(() => import('./views/Periods.vue'))
const PeriodClose = lazy(() => import('./views/PeriodClose.vue'))
const Masters = lazy(() => import('./views/Masters.vue'))
const Permissions = lazy(() => import('./views/Permissions.vue'))
const Assets = lazy(() => import('./views/Assets.vue'))
const Logs = lazy(() => import('./views/Logs.vue'))

// 侧边栏：单据 / 库存管理 / 高级功能为可展开分组，点一级展开子模块，点子项切换页面。
// 高级功能分组对管理员与观察者都开放；首次进入仅做一次「谨慎使用」提醒，具体写操作仍按角色前后端双重限制。
const NAV = [
  { key: 'dashboard', label: '工作台', short: '工作台', icon: 'grid', comp: Dashboard },
  { key: 'documents', label: '单据', short: '单据', icon: 'file', children: [
    { key: 'documents', label: '单据录入', icon: 'file', comp: Documents },
    { key: 'picklists', label: '合并拣货', icon: 'list', comp: PickLists }
  ] },
  { key: 'stock', label: '库存管理', short: '库存', icon: 'layers', children: [
    { key: 'query', label: '库存查询', icon: 'search', comp: StockQuery },
    { key: 'monitor', label: '库存监控', icon: 'flag', comp: StockMonitor }
  ] },
  { key: 'assets', label: '资产管理', short: '资产', icon: 'box', children: [
    { key: 'assets-cards', label: '资产卡片', icon: 'grid', comp: Assets },
    { key: 'assets-docs', label: '资产单据', icon: 'file', comp: Assets },
    { key: 'assets-ledger', label: '资产流水', icon: 'logs', comp: Assets },
    { key: 'assets-stocktakes', label: '资产盘点', icon: 'clipboard', comp: Assets }
  ] },
  { key: 'stocktakes', label: '盘点工作台', short: '盘点', icon: 'clipboard', comp: Stocktakes },
  { key: 'masters', label: '基础资料', short: '基础', icon: 'book', comp: Masters },
  { key: 'advanced', label: '高级功能', short: '高级', icon: 'sliders', warn: true, children: [
    { key: 'accounts', label: '账号', icon: 'users', comp: Accounts },
    { key: 'periods', label: '期间概览', icon: 'clock', comp: Periods },
    { key: 'period-close', label: '结账开期', icon: 'transfer', comp: PeriodClose },
    { key: 'permissions', label: '权限', icon: 'lock', comp: Permissions },
    { key: 'logs', label: '日志与备份', icon: 'logs', comp: Logs }
  ] }
]
// 所有可跳转的叶子视图（含分组首个 key 指向的 comp），供 hash 同步 / 详情面板判断
const LEAF = NAV.flatMap(n => n.children || [n])
const currentView = computed(() => LEAF.find(n => n.key === state.route)?.comp || Dashboard)
const expanded = ref('')
const username = ref(getLastUser())
const pin = ref('')
const rememberLogin = ref(getRememberPref())
const loggingIn = ref(false)
// 登录页就地反馈（不弹全局弹窗）：错误文案放 state.loginError，下面两个 ref 只负责聚焦与标红输入框
const loginErrorField = ref('')
const accountInput = ref(null)
const passwordInput = ref(null)
watch(() => state.loginErrorSeq, seq => {
  // 每次提交失败（含连续输错同一错误）都重新给一声短提示；可见反馈由表单内红色提示条承担
  if (seq && state.loginError) playWarningTone()
})
watch([username, pin], () => {
  if (!state.loginError && !loginErrorField.value) return
  loginErrorField.value = ''
  actions.clearLoginError()
})
// 会话锁屏：账号用普通输入框（锁屏遮罩层级高于下拉面板，ComboSelect 会被自己的遮罩盖住）
const lockUser = ref(getLastUser())
const lockPin = ref('')
let sessionTimer = null

const ADV_KEYS = new Set((NAV.find(n => n.key === 'advanced')?.children || []).map(n => n.key))
const GROUP_KEYS = new Set(NAV.filter(n => n.children).map(n => n.key))
// 浏览器前进/后退、手动改 hash 也要切换页面（只改 state，不回调 actions.go，避免循环）
// 观察者与管理员一样可直跳高级功能子页；账号页的数据范围与所有写操作由后端按角色限制。
function syncHash () {
  const h = (typeof location !== 'undefined' && location.hash.slice(1)) || ''
  if (!LEAF.some(n => n.key === h) || state.route === h) return
  state.route = h
  expandForRoute(h)
}
function expandForRoute (key) {
  const group = NAV.find(n => n.children?.some(c => c.key === key))
  expanded.value = group ? group.key : ''
}
// 任何来源的路由变化（actions.go / 告警角标 / 单据超链接）都自动展开所属分组
watch(() => state.route, k => expandForRoute(k))
// 拿到登录用户后再同步一次地址栏深链：init 前 user 为空，不能提前把管理员的 #accounts 等改回首页
watch(() => [state.ready, state.user?.id, state.mustChangePin], () => {
  if (state.ready && state.user && !state.mustChangePin) syncHash()
})
// 进入登录页时清空密码框，并把账号框回填成「上次登录的账号」：
// 账号被改过名后，写死 admin 会把用户带进「账号不存在」的死循环。
watch(() => [state.ready, state.user], () => {
  if (state.ready && !state.user) {
    pin.value = ''
    const last = getLastUser()
    if (last) username.value = last
  }
}, { immediate: true })
onMounted(async () => {
  window.addEventListener('hashchange', syncHash)
  window.addEventListener('resize', onViewportResize)
  document.addEventListener('keydown', onDialogKey)
  // 每 15 秒探一次会话，到点立即锁屏——不让用户在「看起来能用、提交才失败」的状态下填单。
  // 探针只读不续期，所以轮询本身不会延长 30 分钟时限。
  sessionTimer = setInterval(() => actions.checkSession(), 15000)
  // 登录只走登录表单，不接受任何 URL 参数自动登录或调试后门。
  await actions.init()
  // 初始化完成后再按已登录用户同步深链（越权路由在此回退）
  syncHash()
})
onUnmounted(() => {
  window.removeEventListener('hashchange', syncHash)
  window.removeEventListener('resize', onViewportResize)
  document.removeEventListener('keydown', onDialogKey)
  if (sessionTimer) clearInterval(sessionTimer)
})

// 锁屏出现时预填当前账号并清空密码框；重登成功后单据页组件不卸载，表单内容原样保留。
watch(() => state.sessionLock, lock => {
  if (lock) { lockUser.value = state.user?.username || getLastUser(); lockPin.value = '' }
})
async function submitLock () {
  if (!state.sessionLock) return
  if (!lockUser.value) { state.sessionLock.error = '请输入账号'; return }
  if (!lockPin.value) { state.sessionLock.error = '请输入密码'; return }
  await actions.sessionLogin(lockUser.value, lockPin.value)
}
function quitLock () { actions.sessionQuit() }

function failLogin (message, field = '') {
  loginErrorField.value = field
  actions.setLoginError(message)
  nextTick(() => {
    const el = field === 'username' ? accountInput.value : field === 'password' ? passwordInput.value : passwordInput.value
    if (el && typeof el.focus === 'function') el.focus()
  })
}

async function doLogin (u) {
  if (loggingIn.value) return
  if (u) username.value = u
  username.value = String(username.value || '').trim()
  loginErrorField.value = ''
  if (!username.value) { failLogin('请输入账号', 'username'); return }
  if (!pin.value) { failLogin('请输入密码', 'password'); return }
  loggingIn.value = true
  let result = false
  try { result = await actions.login(username.value, pin.value, { remember: rememberLogin.value }) } finally { loggingIn.value = false }
  if (result === false) {
    // 账号或口令不正确：标红两个输入框、聚焦密码框并全选，方便直接重输；状态由 actions.login 写入内联提示
    loginErrorField.value = 'credentials'
    await nextTick()
    if (passwordInput.value) {
      passwordInput.value.focus()
      if (typeof passwordInput.value.select === 'function') passwordInput.value.select()
    }
  }
  // result === 'must_change_pin' 时改密弹窗由 state.mustChangePin 驱动
  if (result === true) newPin.value = confirmPin.value = ''
}

// ---- 高级功能：管理员/观察者免口令，只在本次登录第一次点进去时弹一次对话框提醒 ----
// 对话框用应用内确认框（带遮罩，周围点不动），不是左上角的提示条。
const advancedWarned = ref(false)
// 换人登录 / 退出后重新登录，提醒要重新计一次
watch(() => state.user?.id, () => { advancedWarned.value = false })
function warnAdvancedOnce () {
  if (advancedWarned.value) return
  advancedWarned.value = true
  actions.confirmDialog({
    title: '高级功能',
    message: '高级功能，请谨慎使用',
    confirmText: '我知道了',
    singleButton: true,
    severity: 'warning'
  })
}

function clickNav (n) {
  if (!n.children) { actions.go(n.key); expanded.value = ''; return }
  // 收起态点分组图标：先展开侧栏并露出该分组的子菜单，由用户选择具体子页（不代替用户跳转）
  if (sidebarCollapsed.value) { setSidebarCollapsed(false); expanded.value = n.key; return }
  // 分组：点一级先展开子项
  if (n.key === expanded.value) { expanded.value = ''; return }
  expanded.value = n.key
  // 进入分组时自动打开第一个子页面，避免内容区停留在上一个模块
  actions.go(n.children[0].key)
  if (n.warn) warnAdvancedOnce()
}
function clickLeaf (childKey) {
  actions.go(childKey)
  if (ADV_KEYS.has(childKey)) warnAdvancedOnce()
}

// ---- 统一提示/警告框：焦点移入、Tab 不逃逸；Esc/点遮罩只晃动，绝不代替用户确认 ----
const dialogBox = ref(null)
let dialogReturnFocus = null
watch(() => state.dialog, async (d, old) => {
  if (d && d !== old) {
    if (!old) dialogReturnFocus = document.activeElement
    if (d.severity === 'warning') playWarningTone()
    await nextTick()
    const btns = dialogBox.value?.querySelectorAll('button')
    if (btns?.length) {
      // 危险确认先落在「取消」上；警告/提示只有一个确认按钮。
      ;(state.dialog.singleButton ? btns[btns.length - 1] : btns[0]).focus()
    }
  }
  if (!d) {
    const el = dialogReturnFocus
    dialogReturnFocus = null
    if (el && typeof el.focus === 'function' && document.contains(el)) el.focus()
  }
})
function bumpDialog () {
  if (!state.dialog) return
  shakeDialog(dialogBox.value)
  if (state.dialog.severity === 'warning') playWarningTone()
}
function onDialogKey (e) {
  if (!state.dialog) return
  if (e.key === 'Escape') { e.preventDefault(); bumpDialog(); return }
  if (e.key === 'Tab') {
    const items = [...(dialogBox.value?.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])') || [])]
      .filter(el => !el.hidden && el.getClientRects().length > 0)
    if (!items.length) return
    const first = items[0]
    const last = items[items.length - 1]
    const inside = dialogBox.value?.contains(document.activeElement)
    if ((e.shiftKey && (document.activeElement === first || !inside)) || (!e.shiftKey && (document.activeElement === last || !inside))) {
      e.preventDefault()
      ;(e.shiftKey ? last : first).focus()
    }
  }
}

// ---- 强制改密（管理员首登 / 观察者被重置） ----
const oldPinForChange = ref('')
const newPin = ref('')
const confirmPin = ref('')
const changingPin = ref(false)
const changePinError = ref('')
const newPinRuleError = computed(() => newPin.value ? checkNewPin(newPin.value, state.user?.username || '') : '')
watch([newPin, confirmPin, oldPinForChange], () => { changePinError.value = '' })
// 刚登录时 pin 里还留着刚输入的密码，直接带进「当前密码」；
// 若刷新页面后进入改密态，pin 已清空，让用户自己补输当前密码，绝不写死任何默认口令。
watch(() => state.mustChangePin, v => {
  if (v) oldPinForChange.value = pin.value || ''
}, { immediate: true })
async function submitChangePin () {
  if (changingPin.value) return
  if (!oldPinForChange.value) { changePinError.value = '请输入当前密码'; return }
  const ruleErr = checkNewPin(newPin.value, state.user?.username || '')
  if (ruleErr) { changePinError.value = ruleErr; return }
  if (newPin.value !== confirmPin.value) { changePinError.value = '两次输入的新密码不一致'; return }
  changePinError.value = ''
  changingPin.value = true
  try {
    const ok = await actions.changePinAndRelogin(newPin.value, oldPinForChange.value, confirmPin.value, {
      onError: msg => { changePinError.value = msg }
    })
    if (ok) { oldPinForChange.value = newPin.value = confirmPin.value = ''; pin.value = '' }
  } finally {
    changingPin.value = false
  }
}
</script>

<template>
  <div v-if="!state.ready" class="center-page"><div class="spinner"></div></div>

  <div v-else-if="!state.user || state.mustChangePin" class="center-page login-page">
    <!-- VIRTUOSA_ 登录：指定品牌插画标志、两段式品牌主张、右侧登录面板；实际登录/改密逻辑保持原样 -->
    <div class="auth-stage">
      <section class="auth-hero" aria-label="VIRTUOSA_">
        <div class="auth-brandline">
          <img :src="logoUrl" alt="" />
          <span class="brand-word">VIRTUOSA<span class="brand-underscore">_</span></span>
        </div>

        <div class="auth-copy">
          <p class="auth-eyebrow">The Art of Order</p>
          <h1>
            <span class="cn-line">万象有序，</span>
            <em>尽在掌握。</em>
          </h1>
          <div class="auth-rhythm" aria-hidden="true">
            <span v-for="(h, i) in loginRhythm" :key="i" :style="{ '--h': h + 'px', '--i': i }"></span>
          </div>
        </div>
      </section>

      <!-- 管理员首登 / 观察者被重置：先改密，改完退出重新登录 -->
      <main v-if="state.mustChangePin" class="auth-panel">
        <span class="auth-kicker">Security check</span>
        <h2>设置新密码</h2>
        <p class="auth-sub">当前账号仍在使用初始或重置密码，请先完成修改再继续。</p>
        <form @submit.prevent="submitChangePin">
          <div class="field"><label for="wms-old-pin">当前密码</label><input id="wms-old-pin" v-model="oldPinForChange" type="password" name="wms-old-pin" autocomplete="current-password" placeholder="请输入当前密码" /></div>
          <div class="field">
            <div style="display:flex;align-items:center"><label for="wms-new-pin">新密码</label><InfoTip place="right" :width="360">新密码至少 8 位，不能为重复字符或账号名；修改后需重新登录。</InfoTip></div>
            <input id="wms-new-pin" v-model="newPin" type="password" name="wms-new-pin" autocomplete="new-password" placeholder="至少 8 位，避免重复字符" />
          </div>
          <div class="field"><label for="wms-confirm-pin">确认新密码</label><input id="wms-confirm-pin" v-model="confirmPin" type="password" name="wms-confirm-pin" autocomplete="new-password" placeholder="再次输入新密码" /></div>
          <p v-if="newPinRuleError" class="field-error" role="alert">{{ newPinRuleError }}</p>
          <p v-if="changePinError" class="field-error" role="alert">{{ changePinError }}</p>
          <button type="submit" class="btn-login" :disabled="changingPin" :aria-busy="changingPin">{{ changingPin ? '修改中…' : '确认修改并重新登录' }}</button>
        </form>
        <button type="button" class="auth-exit" @click="actions.logout()">取消并返回登录</button>
        <div class="auth-panel-foot"><span class="auth-secure">云端加密会话</span><span class="version">{{ appVersion }}</span></div>
      </main>

      <main v-else class="auth-panel">
        <span class="auth-kicker">Welcome back</span>
        <h2>欢迎回来</h2>
        <p class="auth-sub">继续今天的节奏。</p>
        <form @submit.prevent="doLogin()">
          <div class="field"><label for="wms-account">账号</label><input id="wms-account" ref="accountInput" v-model="username" type="text" name="account" placeholder="请输入账号" autocomplete="username" :class="{ invalid: loginErrorField === 'username' || loginErrorField === 'credentials' }" :aria-invalid="loginErrorField === 'username' || loginErrorField === 'credentials'" :aria-describedby="state.loginError ? 'wms-login-error' : undefined" /></div>
          <div class="field"><label for="wms-password">密码</label><input id="wms-password" ref="passwordInput" v-model="pin" type="password" name="password" placeholder="请输入密码" autocomplete="current-password" :class="{ invalid: loginErrorField === 'password' || loginErrorField === 'credentials' }" :aria-invalid="loginErrorField === 'password' || loginErrorField === 'credentials'" :aria-describedby="state.loginError ? 'wms-login-error' : undefined" /></div>
          <p v-if="state.loginError" :key="state.loginErrorSeq" id="wms-login-error" class="login-error" role="alert" aria-live="assertive">{{ state.loginError }}</p>
          <label class="remember-row"><input v-model="rememberLogin" type="checkbox" name="remember" /><span>记住登录（30 天免登录）</span></label>
          <button type="submit" class="btn-login" :disabled="loggingIn" :aria-busy="loggingIn">{{ loggingIn ? '登录中…' : '登录' }}</button>
        </form>
        <div class="auth-panel-foot"><span class="auth-secure">私有站点 · 安全访问</span><span class="version">{{ appVersion }}</span></div>
      </main>
    </div>

    <!-- 每页闭环：落日渐变识别带 → 奶油色页脚；备案信息由部署环境按需提供 -->
    <div class="auth-end">
      <div class="sunset-stripe" aria-hidden="true"></div>
      <footer v-if="icpNumber || (mpsRecord && mpsCode)" class="icp">
        <a v-if="mpsRecord && mpsCode" :href="`https://beian.mps.gov.cn/#/query/webSearch?code=${mpsCode}`" rel="noreferrer" target="_blank">{{ mpsRecord }}</a>
        <a v-if="icpNumber" href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">{{ icpNumber }}</a>
      </footer>
    </div>
  </div>

  <div v-else class="shell" :class="{ 'sidebar-collapsed': sidebarCollapsed }">
    <aside id="desktop-sidebar" class="sidebar">
      <div class="brand">
        <img class="logo" :src="logoUrl" alt="" />
        <div class="brand-copy">
          <strong>VIRTUOSA<span class="brand-underscore">_</span></strong>
          <small>仓储云 · {{ appVersion }}</small>
        </div>
        <button type="button" class="sidebar-toggle" :title="sidebarCollapsed ? '展开导航栏' : '收起导航栏'" :aria-label="sidebarCollapsed ? '展开导航栏' : '收起导航栏'" :aria-expanded="!sidebarCollapsed" aria-controls="desktop-sidebar" @click="toggleSidebar">
          <NavIcon class="sidebar-toggle-icon" name="chevron-right" />
        </button>
      </div>
      <nav>
        <template v-for="n in NAV" :key="n.key">
          <a :href="'#' + (n.children ? n.children[0].key : n.key)" :class="{ active: (!n.children && state.route === n.key) || (sidebarCollapsed && isGroupActive(n)), 'group-head': n.children, 'group-open': !sidebarCollapsed && expanded === n.key }" :title="n.label" :aria-expanded="n.children ? (!sidebarCollapsed && expanded === n.key) : undefined" @click.prevent="clickNav(n)">
            <NavIcon class="nav-icon" :name="n.icon" /><span class="nav-label">{{ n.label }}</span><span class="nav-short" aria-hidden="true">{{ n.short || n.label }}</span>
            <NavIcon v-if="n.children" class="nav-caret nav-caret-icon" :name="expanded === n.key ? 'chevron-down' : 'chevron-right'" />
          </a>
          <div v-if="n.children && !sidebarCollapsed && expanded === n.key" class="nav-children">
            <a v-for="c in n.children" :key="c.key" :href="'#' + c.key" :title="c.label" :class="{ active: state.route === c.key }" @click.prevent="clickLeaf(c.key)">
              <NavIcon class="nav-icon" :name="c.icon" /><span class="nav-label">{{ c.label }}</span>
            </a>
          </div>
        </template>
      </nav>
      <div class="side-foot">
        <div class="side-link-list">
          <a class="apk-dl side-link" :href="apkUrl" download title="下载安卓版 APK">
            <svg class="apk-dl-icon side-link-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.6 9.48l1.84-3.18c.16-.31.04-.69-.26-.85a.637.637 0 0 0-.83.22l-1.88 3.24a11.43 11.43 0 0 0-8.94 0L5.65 5.67a.643.643 0 0 0-.87-.2c-.28.18-.37.54-.22.83L6.4 9.48A10.81 10.81 0 0 0 1 18h22a10.81 10.81 0 0 0-5.4-8.52zM7 15.25a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5zm10 0a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5z" /></svg>
            <span class="apk-dl-text side-link-text">安卓版下载</span>
          </a>
          <a class="repo-link side-link" :href="repoUrl" target="_blank" rel="noopener noreferrer" title="代码已开源 · GitHub 仓库">
            <svg class="repo-link-icon side-link-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" /></svg>
            <span class="side-link-text">代码已开源</span>
          </a>
        </div>
      </div>
    </aside>

    <div class="main">
      <header class="topbar">
        <div class="period-chip" :title="state.period ? `开始 ${state.period.start_at_text || '—'}；实际开期 ${state.period.opened_at_text || '—'}` : '无激活期间'">
          <span class="tag tag-green" v-if="state.period">激活期间</span>
          <span class="tag tag-gray" v-else>无激活期间</span>
          <strong v-if="state.period">第 {{ state.period.seq }} 期</strong>
          <span class="muted" v-if="state.period">{{ (state.period.start_at_text || '—').slice(0, 10) }} 开期</span>
        </div>
        <div class="top-right">
          <button v-if="state.monitor_alert_count" type="button" class="tag tag-amber alert-chip" @click="actions.go('monitor')" title="点击查看库存不足明细"><NavIcon inline name="warning" /> {{ state.monitor_alert_count }} 项库存不足</button>
          <button v-if="state.negative_count" type="button" class="tag tag-red alert-chip" @click="actions.go('dashboard')" title="点击查看负库存明细"><NavIcon inline name="warning" /> {{ state.negative_count }} 条负库存</button>
          <span v-if="state.frozen_loc_ids.length" class="tag tag-amber">{{ state.frozen_loc_ids.length }} 个库位已冻结</span>
          <button type="button" class="appearance-toggle" :title="colorMode === 'light' ? '外观：当前浅色模式，点击切换到深色' : '外观：当前深色模式，点击切换到浅色'" :aria-label="colorMode === 'light' ? '外观：当前浅色模式，切换到深色模式' : '外观：当前深色模式，切换到浅色模式'" @click="toggleColorMode">
            <svg v-if="colorMode === 'light'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>
            <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/></svg>
            <span>{{ colorMode === 'light' ? '浅色' : '深色' }}</span>
          </button>
          <span class="user-chip"><span class="user-avatar" aria-hidden="true">{{ (state.user.display_name || '用户').slice(0, 1) }}</span><span class="user-name">{{ state.user.display_name }}</span></span>
          <span class="user-role" :class="isAdmin ? 'admin' : 'viewer'" :title="isAdmin ? '管理员 · 全部权限' : '观察者 · 仅只读'">{{ isAdmin ? '管理员 · 全部权限' : '观察者 · 仅只读' }}</span>
          <button class="btn danger small" @click="actions.confirmLogout()">退出</button>
        </div>
      </header>

      <button v-if="state.suspended_count" type="button" class="suspend-banner" @click="actions.go('documents')">
        <span class="pulse">●</span>
        <strong>有 {{ state.suspended_count }} 张单据被悬置</strong>
        <span v-if="state.suspended_prev_count">（其中 {{ state.suspended_prev_count }} 张属于上一期间，待转期）</span>
        <span class="muted">实物在现场且已计入实盘，系统内视作不存在 · 点击前往处理 →</span>
      </button>

      <div v-if="state.refreshing" class="refresh-bar"></div>
      <div class="content"><KeepAlive :max="8"><component :is="currentView" /></KeepAlive></div>

    </div>

    <!-- 应用内确认弹窗：替代 window.confirm，iframe / 小程序 WebView 均可用 -->
    <template v-if="state.dialog">
      <div class="mask dialog-mask" :class="state.dialog.severity" @click="bumpDialog"></div>
      <div ref="dialogBox" class="confirm-box" :class="[state.dialog.severity, { 'has-table': state.dialog.table, 'red-bg': state.dialog.red }]" :role="state.dialog.severity === 'warning' || state.dialog.red ? 'alertdialog' : 'dialog'" aria-modal="true" :aria-label="state.dialog.title">
        <div class="confirm-head">
          <span v-if="state.dialog.step" class="tag tag-amber">{{ state.dialog.step }}</span>
          <h3>{{ state.dialog.title }}</h3>
        </div>
        <div class="confirm-body">
          <p>{{ state.dialog.message }}</p>
          <div v-if="state.dialog.table" class="confirm-table-wrap">
            <table class="confirm-table">
              <thead><tr><th v-for="(h, i) in state.dialog.table.headers" :key="i" :class="{ num: i >= state.dialog.table.numFrom }">{{ h }}</th></tr></thead>
              <tbody>
                <tr v-for="(row, ri) in state.dialog.table.rows" :key="ri">
                  <td v-for="(c, ci) in row" :key="ci" :class="{ num: ci >= state.dialog.table.numFrom, neg: c.neg }">{{ c.text }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="state.dialog.table.more" class="hint">…另有 {{ state.dialog.table.more }} 条未列出</p>
          </div>
          <ul v-else-if="state.dialog.detail.length"><li v-for="(x, i) in state.dialog.detail" :key="i">{{ x }}</li></ul>
          <label v-if="state.dialog.checkbox" class="dialog-checkbox">
            <input type="checkbox" v-model="state.dialog.checkbox.value" /> {{ state.dialog.checkbox.label }}
          </label>
        </div>
        <div class="confirm-foot">
          <button v-if="!state.dialog.singleButton" class="btn" @click="actions.resolveDialog(false)">{{ state.dialog.cancelText }}</button>
          <button :class="['btn', state.dialog.danger ? 'danger' : 'primary']" @click="actions.resolveDialog(true)">{{ state.dialog.confirmText }}</button>
        </div>
      </div>
    </template>

    <!-- 会话到期锁屏：只盖住画面，不卸载当前视图 —— 单据表单原样保留，续登后可直接继续 -->
    <template v-if="state.sessionLock">
      <div class="mask lock-mask"></div>
      <div class="confirm-box lock-box" role="dialog" aria-modal="true">
        <div class="confirm-head"><h3>会话已锁定</h3></div>
        <div class="confirm-body">
          <p>{{ state.sessionLock.reason }}</p>
          <div class="login-field" style="margin-top:14px"><label>账号</label>
            <input v-model="lockUser" placeholder="admin" autocomplete="username" @keyup.enter="submitLock" />
          </div>
          <div class="login-field"><label>密码</label>
            <input v-model="lockPin" type="password" placeholder="请输入密码" autocomplete="current-password" @keyup.enter="submitLock" />
          </div>
          <p v-if="state.sessionLock.error" class="lock-error">{{ state.sessionLock.error }}</p>
        </div>
        <div class="confirm-foot">
          <button class="btn" @click="quitLock">退出系统</button>
          <button class="btn primary" :disabled="state.sessionLock.busy" @click="submitLock">{{ state.sessionLock.busy ? '登录中…' : '重新登录并继续' }}</button>
        </div>
      </div>
    </template>

    <!-- 单号超链接：非单据页点单号时弹出只读详情；单据页由 Documents.vue 显示带操作详情 -->
    <DocDetailPanel v-if="state.docDetail && state.route !== 'documents'" :no="state.docDetail" />
  </div>

  <!-- 登录页 / 强制改密页上的统一提示弹窗：改密成功等提示必须先在这里（登录之前）显示并被确认，
       不能留在队列里等用户进入系统后才弹出来（观察者/管理员首次改密后的异常体验修复）。 -->
  <template v-if="state.dialog && (!state.ready || !state.user || state.mustChangePin)">
    <div class="mask dialog-mask" :class="state.dialog.severity" @click="bumpDialog"></div>
    <div ref="dialogBox" class="confirm-box" :class="[state.dialog.severity, { 'has-table': state.dialog.table, 'red-bg': state.dialog.red }]" :role="state.dialog.severity === 'warning' || state.dialog.red ? 'alertdialog' : 'dialog'" aria-modal="true" :aria-label="state.dialog.title">
      <div class="confirm-head">
        <span v-if="state.dialog.step" class="tag tag-amber">{{ state.dialog.step }}</span>
        <h3>{{ state.dialog.title }}</h3>
      </div>
      <div class="confirm-body">
        <p>{{ state.dialog.message }}</p>
        <div v-if="state.dialog.table" class="confirm-table-wrap">
          <table class="confirm-table">
            <thead><tr><th v-for="(h, i) in state.dialog.table.headers" :key="i" :class="{ num: i >= state.dialog.table.numFrom }">{{ h }}</th></tr></thead>
            <tbody>
              <tr v-for="(row, ri) in state.dialog.table.rows" :key="ri">
                <td v-for="(c, ci) in row" :key="ci" :class="{ num: ci >= state.dialog.table.numFrom, neg: c.neg }">{{ c.text }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="state.dialog.table.more" class="hint">…另有 {{ state.dialog.table.more }} 条未列出</p>
        </div>
        <ul v-else-if="state.dialog.detail.length"><li v-for="(x, i) in state.dialog.detail" :key="i">{{ x }}</li></ul>
        <label v-if="state.dialog.checkbox" class="dialog-checkbox">
          <input type="checkbox" v-model="state.dialog.checkbox.value" /> {{ state.dialog.checkbox.label }}
        </label>
      </div>
      <div class="confirm-foot">
        <button v-if="!state.dialog.singleButton" class="btn" @click="actions.resolveDialog(false)">{{ state.dialog.cancelText }}</button>
        <button :class="['btn', state.dialog.danger ? 'danger' : 'primary']" @click="actions.resolveDialog(true)">{{ state.dialog.confirmText }}</button>
      </div>
    </div>
  </template>

</template>
