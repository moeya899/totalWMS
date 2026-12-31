<script setup>
import { ref, computed, provide, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp'
import { getLastUser, getRememberPref } from '../api/index.js'
import { checkNewPin } from '../core/pinPolicy.js'
import { shakeDialog, playWarningTone } from '../core/dialogFeedback.js'
import MobileOverview from './MobileOverview.vue'
import MobileStock from './MobileStock.vue'
import MobileDocs from './MobileDocs.vue'
import MobileAssets from './MobileAssets.vue'
import MobileMine from './MobileMine.vue'
import MobileDailyReport from './MobileDailyReport.vue'
import logoUrl from '../assets/logo-mark.png'
import InfoTip from '../components/InfoTip.vue'
import { colorMode, toggleColorMode } from '../core/theme.js'
const loginRhythm = [8, 12, 18, 26, 36, 46, 58, 44, 30, 20, 14, 22, 34, 50, 66, 48, 32, 22, 16, 12, 16, 24, 36, 54, 42, 28, 18, 12, 8]
// 备案信息属于部署主体，由环境变量注入；开源仓库不内置任何真实备案号。
const icpNumber = import.meta.env.VITE_ICP_NUMBER || ''
const mpsRecord = import.meta.env.VITE_MPS_RECORD || ''
const mpsCode = import.meta.env.VITE_MPS_CODE || ''
// 版本号来自 package.json（vite.config.js 注入），与网页端同源，不单独维护
const APP_VERSION = typeof __APP_VERSION__ === 'undefined' ? '' : __APP_VERSION__
const appVersion = APP_VERSION ? `v${APP_VERSION}` : ''

// 五个页面：告警速览 / 查库存与流水 / 单据 / 资产管理（卡片、单据、分类与照片） / 账号与期间。
// 盘点、合并拣货、期间、基础资料、账号日志不进移动版——电脑上照旧完整可用。
const TABS = [
  { key: 'overview', label: '总览', comp: MobileOverview },
  { key: 'stock', label: '库存', comp: MobileStock },
  { key: 'docs', label: '单据', comp: MobileDocs },
  { key: 'assets', label: '资产', comp: MobileAssets },
  { key: 'mine', label: '我的', comp: MobileMine }
]
// 移动端深链：支持 ?mobile=1#docs，也兼容旧审查示例 #documents；同时保留 history.state 供系统返回键恢复。
const MOBILE_TAB_ALIASES = { documents: 'docs', document: 'docs', stock: 'stock', assets: 'assets', mine: 'mine', overview: 'overview' }
function mobileTabCandidate () {
  let raw = ''
  try { raw = decodeURIComponent(String(location.hash || '').replace(/^#/, '')).trim() } catch { raw = '' }
  if (!raw) {
    try { raw = String(new URLSearchParams(location.search).get('tab') || '').trim() } catch { raw = '' }
  }
  const key = MOBILE_TAB_ALIASES[raw] || raw
  return TABS.some(t => t.key === key) ? key : ''
}
function mobileTabFromLocation (state = null) {
  return mobileTabCandidate() || (state?.mTab && TABS.some(t => t.key === state.mTab) ? state.mTab : 'overview')
}
function writeMobileHistory (mode, key) {
  const url = new URL(location.href)
  url.hash = key
  history[mode]({ ...(history.state || {}), mTab: key }, '', url.pathname + url.search + url.hash)
}
const activeTab = ref(mobileTabFromLocation(typeof history !== 'undefined' ? history.state : null))
const currentView = computed(() => TABS.find(t => t.key === activeTab.value)?.comp || MobileOverview)
// 切页签写入一条历史记录，系统返回键先回到上一个页签，而不是直接退出网站
function setTab (key) {
  if (!TABS.some(t => t.key === key) || key === activeTab.value) return
  activeTab.value = key
  writeMobileHistory('pushState', key)
}
function onTabPop (e) {
  activeTab.value = mobileTabFromLocation(e?.state || null)
}
// 跨页跳转：总览点告警带商品/单号过去，用时间戳保证同一目标重复点击也能触发 watch。
const focus = ref(null)
// 全屏子页面（不占底部 tab 位置）：'' | 'report'（每日报告）。关闭后回到原来的 tab。
const overlay = ref('')
function nav (tab, payload = {}) {
  if (tab === 'report') { overlay.value = 'report'; return }
  setTab(tab)
  focus.value = { ...payload, _t: Date.now() }
}
provide('mobileNav', { nav, focus, activeTab, overlay })

const username = ref(getLastUser())
const pin = ref('')
const rememberLogin = ref(getRememberPref())
const loggingIn = ref(false)
// 登录页就地反馈（不弹全局弹窗）：错误文案放 state.loginError，这两个 ref 只负责聚焦与标红输入框
const loginErrorField = ref('')
const accountInput = ref(null)
const passwordInput = ref(null)
const lockUser = ref(getLastUser())
const lockPin = ref('')
const oldPinForChange = ref('')
const newPin = ref('')
const confirmPin = ref('')
const changingPin = ref(false)
const changePinError = ref('')
const newPinRuleError = computed(() => newPin.value ? checkNewPin(newPin.value, state.user?.username || '') : '')
watch([newPin, confirmPin, oldPinForChange], () => { changePinError.value = '' })
watch(() => state.loginErrorSeq, seq => {
  if (seq && state.loginError) playWarningTone()
})
watch([username, pin], () => {
  if (!state.loginError && !loginErrorField.value) return
  loginErrorField.value = ''
  actions.clearLoginError()
})
let sessionTimer = null
const mobileDialogBox = ref(null)
watch(() => state.dialog, async (d, old) => {
  if (!d || d === old) return
  if (d.severity === 'warning') playWarningTone()
  await nextTick()
  const btns = mobileDialogBox.value?.querySelectorAll('button')
  if (btns?.length) (state.dialog.singleButton ? btns[btns.length - 1] : btns[0]).focus()
})
function bumpDialog () {
  if (!state.dialog) return
  shakeDialog(mobileDialogBox.value)
  if (state.dialog.severity === 'warning') playWarningTone()
}

watch(() => [state.ready, state.user], () => {
  if (state.ready && !state.user) {
    pin.value = ''
    const last = getLastUser()
    if (last) username.value = last
  }
}, { immediate: true })
watch(() => state.mustChangePin, v => {
  if (v) oldPinForChange.value = pin.value || ''
}, { immediate: true })
watch(() => state.sessionLock, lock => {
  if (lock) { lockUser.value = state.user?.username || getLastUser(); lockPin.value = '' }
})

onMounted(async () => {
  window.addEventListener('popstate', onTabPop)
  window.addEventListener('hashchange', onTabPop)
  // 初始历史条目没有 state：补写当前页签，否则 Android 返回键回到初始条目时无状态可恢复
  writeMobileHistory('replaceState', activeTab.value)
  // 15 秒只读探针：到点锁屏，不续期；续登后请求自动重放（机制在 store / api 层）。
  sessionTimer = setInterval(() => actions.checkSession(), 15000)
  // 登录只走登录表单，不接受任何 URL 参数自动登录或调试后门。
  await actions.init()
})
onUnmounted(() => {
  if (sessionTimer) clearInterval(sessionTimer)
  window.removeEventListener('popstate', onTabPop)
  window.removeEventListener('hashchange', onTabPop)
})

function failLogin (message, field = '') {
  loginErrorField.value = field
  actions.setLoginError(message)
  nextTick(() => {
    const el = field === 'username' ? accountInput.value : passwordInput.value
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
  try {
    result = await actions.login(username.value, pin.value, { remember: rememberLogin.value })
  } finally {
    loggingIn.value = false
  }
  if (result === false) {
    loginErrorField.value = 'credentials'
    await nextTick()
    if (passwordInput.value) {
      passwordInput.value.focus()
      if (typeof passwordInput.value.select === 'function') passwordInput.value.select()
    }
  }
  if (result === true) {
    newPin.value = confirmPin.value = ''
    activeTab.value = mobileTabFromLocation(history.state)
    writeMobileHistory('replaceState', activeTab.value)
  }
}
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
async function submitLock () {
  if (!state.sessionLock) return
  if (!lockUser.value) { state.sessionLock.error = '请输入账号'; return }
  if (!lockPin.value) { state.sessionLock.error = '请输入密码'; return }
  await actions.sessionLogin(lockUser.value, lockPin.value)
}
</script>

<template>
  <div v-if="!state.ready" class="loading-page">
    <div class="spinner"></div><p>Connecting…</p>
  </div>

  <!-- 登录 / 强制改密：与桌面版共用同一套 store 逻辑，界面与桌面登录页同款 -->
  <div v-else-if="!state.user || state.mustChangePin" class="m-login">
        <!-- 移动端登录：与桌面共享品牌插画标、品牌主张与深/浅双配色 -->
    <section class="m-login-hero">
      <div class="m-login-brandline">
        <img :src="logoUrl" alt="" />
        <span class="m-wordmark">VIRTUOSA<span>_</span></span>
      </div>
      <p class="m-login-eyebrow">The Art of Order</p>
      <h1>万象有序，<br /><em>尽在掌握。</em></h1>
      <div class="m-login-rhythm" aria-hidden="true">
        <span v-for="(h, i) in loginRhythm" :key="i" :style="{ '--h': h + 'px', '--i': i }"></span>
      </div>
    </section>

    <section class="m-login-body">
      <main v-if="state.mustChangePin" class="m-login-card">
        <span class="m-auth-kicker">Security check</span>
        <h2>设置新密码</h2>
        <p class="m-auth-sub">当前账号仍在使用初始或重置密码，请先完成修改再继续。</p>
        <form @submit.prevent="submitChangePin">
          <div class="field"><label for="m-old-pin">当前密码</label><input id="m-old-pin" v-model="oldPinForChange" type="password" autocomplete="current-password" placeholder="请输入当前密码" /></div>
          <div class="field"><label for="m-new-pin">新密码<InfoTip :width="340">新密码至少 8 位，不能是重复字符，不能与账号名相同。修改后需用新密码重新登录。</InfoTip></label><input id="m-new-pin" v-model="newPin" type="password" autocomplete="new-password" placeholder="至少 8 位，避免重复字符" /></div>
          <div class="field"><label for="m-confirm-pin">确认新密码</label><input id="m-confirm-pin" v-model="confirmPin" type="password" autocomplete="new-password" placeholder="再次输入新密码" /></div>
          <p v-if="newPinRuleError" class="field-error" role="alert">{{ newPinRuleError }}</p>
          <p v-if="changePinError" class="field-error" role="alert">{{ changePinError }}</p>
<button type="submit" class="m-btn-login" :disabled="changingPin" :aria-busy="changingPin">{{ changingPin ? '修改中…' : '确认修改并重新登录' }}</button>
</form>
<button type="button" class="m-auth-exit" @click="actions.logout()">取消并返回登录</button>
</main>

      <main v-else class="m-login-card">
        <span class="m-auth-kicker">Welcome back</span>
        <h2>欢迎回来</h2>
        <form @submit.prevent="doLogin()">
          <div class="field"><label for="m-account">账号</label><input id="m-account" ref="accountInput" v-model="username" type="text" name="account" placeholder="请输入账号" autocomplete="username" :class="{ invalid: loginErrorField === 'username' || loginErrorField === 'credentials' }" :aria-invalid="loginErrorField === 'username' || loginErrorField === 'credentials'" :aria-describedby="state.loginError ? 'm-login-error' : undefined" /></div>
          <div class="field"><label for="m-password">密码</label><input id="m-password" ref="passwordInput" v-model="pin" type="password" name="password" placeholder="请输入密码" autocomplete="current-password" :class="{ invalid: loginErrorField === 'password' || loginErrorField === 'credentials' }" :aria-invalid="loginErrorField === 'password' || loginErrorField === 'credentials'" :aria-describedby="state.loginError ? 'm-login-error' : undefined" /></div>
          <p v-if="state.loginError" :key="state.loginErrorSeq" id="m-login-error" class="login-error" role="alert" aria-live="assertive">{{ state.loginError }}</p>
          <label class="remember-row"><input v-model="rememberLogin" type="checkbox" name="remember" /><span>记住登录（30 天免登录）</span></label>
          <button type="submit" class="m-btn-login" :disabled="loggingIn" :aria-busy="loggingIn">{{ loggingIn ? '登录中…' : '登录' }}</button>
        </form>
      </main>
    </section>

    <!-- 备案信息由部署环境按需提供：落日渐变带之下，奶油色页脚内保持可点击 -->
    <div class="sunset-stripe" aria-hidden="true"></div>
    <footer v-if="icpNumber || (mpsRecord && mpsCode)" class="icp">
      <a v-if="mpsRecord && mpsCode" :href="`https://beian.mps.gov.cn/#/query/webSearch?code=${mpsCode}`" rel="noreferrer" target="_blank">{{ mpsRecord }}</a>
      <a v-if="icpNumber" href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">{{ icpNumber }}</a>
    </footer>
  </div>

  <!-- 主界面 -->
  <div v-else class="m-shell">
    <header class="m-header">
      <div class="m-header-brand">
        <img :src="logoUrl" alt="" />
        <span class="m-wordmark">VIRTUOSA<span>_</span></span>
        <span v-if="appVersion" class="m-header-chip">{{ appVersion }}</span>
      </div>
      <div class="m-header-right">
        <button type="button" class="m-appearance-btn" :aria-label="colorMode === 'light' ? '外观：当前浅色模式，切换到深色模式' : '外观：当前深色模式，切换到浅色模式'" @click="toggleColorMode">
          <svg v-if="colorMode === 'light'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>
          <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/></svg>
          <span>{{ colorMode === 'light' ? '浅色' : '深色' }}</span>
        </button>
      </div>
    </header>
    <main class="m-page"><KeepAlive :max="5"><component :is="currentView" /></KeepAlive></main>

    <nav class="m-tabbar">
      <button v-for="t in TABS" :key="t.key" :class="{ active: activeTab === t.key }" @click="setTab(t.key)">
        <svg v-if="t.key === 'overview'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
        <svg v-else-if="t.key === 'stock'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M21 8 12 3 3 8v8l9 5 9-5V8Z"/><path d="m3 8 9 5 9-5M12 13v8"/></svg>
        <svg v-else-if="t.key === 'docs'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M8 13h8M8 17h6"/></svg>
        <svg v-else-if="t.key === 'assets'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 21 8l-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/></svg>
        <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6"/></svg>
        {{ t.label }}
      </button>
    </nav>
    <!-- 全屏子页面：盖在 tab 栏之上，自带返回键 -->
    <MobileDailyReport v-if="overlay === 'report'" @close="overlay = ''" />
  </div>

  <!-- 全局弹层：放在所有分支之外，登录 / 改密 / 锁屏态也能显示 -->
  <template v-if="state.dialog">
    <div class="m-mask" :class="state.dialog.severity" @click="bumpDialog"></div>
    <div ref="mobileDialogBox" class="m-dialog" :class="state.dialog.severity" :role="state.dialog.severity === 'warning' ? 'alertdialog' : 'dialog'" aria-modal="true" :aria-label="state.dialog.title">
      <div class="m-dialog-head">
        <span v-if="state.dialog.step" class="m-tag amber">{{ state.dialog.step }}</span>
        <h3>{{ state.dialog.title }}</h3>
      </div>
      <div class="m-dialog-body">
        <p style="margin:0">{{ state.dialog.message }}</p>
        <div v-if="state.dialog.table" class="m-dialog-table-wrap">
          <table class="m-dialog-table">
            <thead><tr><th v-for="(h, i) in state.dialog.table.headers" :key="i" :class="{ num: i >= state.dialog.table.numFrom }">{{ h }}</th></tr></thead>
            <tbody>
              <tr v-for="(row, ri) in state.dialog.table.rows" :key="ri">
                <td v-for="(c, ci) in row" :key="ci" :class="{ num: ci >= state.dialog.table.numFrom, neg: c.neg }">{{ c.text }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="state.dialog.table.more" class="m-hint">…另有 {{ state.dialog.table.more }} 条未列出</p>
        </div>
        <ul v-if="state.dialog.detail.length"><li v-for="(x, i) in state.dialog.detail" :key="i">{{ x }}</li></ul>
      </div>
      <div class="m-dialog-foot">
        <button v-if="!state.dialog.singleButton" class="m-btn" @click="actions.resolveDialog(false)">{{ state.dialog.cancelText }}</button>
        <button class="m-btn" :class="state.dialog.danger ? 'danger' : 'primary'" @click="actions.resolveDialog(true)">{{ state.dialog.confirmText }}</button>
      </div>
    </div>
  </template>

  <template v-if="state.sessionLock">
    <div class="m-mask"></div>
    <div class="m-dialog m-lock" role="dialog" aria-modal="true">
      <div class="m-dialog-head"><h3>会话已锁定</h3></div>
      <div class="m-dialog-body">
        <p style="margin:0">{{ state.sessionLock.reason }}</p>
        <div class="m-field" style="margin-top:14px"><label>账号</label><input v-model="lockUser" autocomplete="username" @keyup.enter="submitLock" /></div>
        <div class="m-field"><label>密码</label><input v-model="lockPin" type="password" autocomplete="current-password" @keyup.enter="submitLock" /></div>
        <p v-if="state.sessionLock.error" style="color:var(--red);font-size:13px;margin:0">{{ state.sessionLock.error }}</p>
      </div>
      <div class="m-dialog-foot">
        <button class="m-btn" @click="actions.sessionQuit()">退出系统</button>
        <button class="m-btn primary" :disabled="state.sessionLock.busy" @click="submitLock">{{ state.sessionLock.busy ? '登录中…' : '重新登录并继续' }}</button>
      </div>
    </div>
  </template>

  <div v-if="state.toast" class="m-toast" :class="state.toast.type">
    <strong>{{ state.toast.type === 'error' ? '操作被拒绝' : state.toast.type === 'info' ? '提示' : '完成' }}
      <button class="m-toast-x" aria-label="关闭提示" @click="state.toast = null">×</button></strong>
    <div>{{ state.toast.text }}</div>
    <ul v-if="state.toast.list.length"><li v-for="(x, i) in state.toast.list" :key="i">{{ x }}</li></ul>
  </div>
</template>
