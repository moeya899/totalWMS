#!/usr/bin/env node
// v1.0.68 登录反馈 + 低对比按钮回归：无数据库、无真实外网；源码契约 + 真实 store 行为（桩 fetch）。
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
let pass = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('PASS ' + name) } else { console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')); process.exitCode = 1 }
}

const app = read('src/App.vue')
const mobile = read('src/mobile/MobileApp.vue')
const store = read('src/stores/useApp.js')
const desktopCss = read('src/mistral.css')
const mobileCss = read('src/mistral-mobile.css')
const exportModal = read('src/components/StockCheckExportModal.vue')

// ---------- 1. 登录错误只能走内联反馈，不能进全局弹窗队列 ----------
const loginFnStart = store.indexOf('async login (username, pin, opts = {})')
const loginFnEnd = store.indexOf('/** Cookie 恢复会话后的每日备份领取', loginFnStart)
const loginFn = store.slice(loginFnStart, loginFnEnd < 0 ? undefined : loginFnEnd)
check('store.login：失败只写 loginError，不再 notify(error)；成功也不再 notify(ok)',
  loginFn.length > 0 && /setLoginError\(e\?\.message/.test(loginFn) &&
  !/notify\(/.test(loginFn) && /clearLoginError\(\)/.test(loginFn))
check('store：setLoginError 只改 state.loginError / seq，不入 dialogQueue、不设置 state.dialog',
  /function setLoginError \(text\) \{\s*state\.loginError = String\(text \?\? ''\)\s*state\.loginErrorSeq\+\+\s*\}/.test(store) &&
  !/function setLoginError[\s\S]{0,300}(enqueueDialog|state\.dialog\s*=)/.test(store))
check('桌面登录：必填校验改用内联 setLoginError，不再调用 actions.notify',
  /failLogin\('请输入账号', 'username'\)/.test(app) && /failLogin\('请输入密码', 'password'\)/.test(app) &&
  !/actions\.notify\('error', '请输入账号'\)/.test(app) && !/actions\.notify\('error', '请输入密码'\)/.test(app))
check('移动登录：同样改为内联反馈，不再调用 actions.notify',
  /failLogin\('请输入账号', 'username'\)/.test(mobile) && /failLogin\('请输入密码', 'password'\)/.test(mobile) &&
  !/actions\.notify\('error', '请输入账号'\)/.test(mobile) && !/actions\.notify\('error', '请输入密码'\)/.test(mobile))
check('桌面 / 移动登录表单都有 role=alert 的内联错误节点，key 绑定 loginErrorSeq（重复错误也重放入场动画）',
  [app, mobile].every(s => /v-if="state\.loginError" :key="state\.loginErrorSeq"[^>]*class="login-error"[^>]*role="alert"/.test(s)) &&
  [app, mobile].every(s => /watch\(\(\) => state\.loginErrorSeq, seq => \{[\s\S]{0,180}playWarningTone\(\)/.test(s)))
check('登录失败：输入框标红 invalid / aria-invalid，并在失败后聚焦密码框；输入变化即清除旧错误',
  [app, mobile].every(s => /loginErrorField === 'username' \|\| loginErrorField === 'credentials'/.test(s) &&
    /loginErrorField === 'password' \|\| loginErrorField === 'credentials'/.test(s) &&
    /passwordInput\.value\.focus\(\)/.test(s) && /actions\.clearLoginError\(\)/.test(s)))
check('样式：桌面 / 移动都有 .login-error 红底提示条与输入框 invalid 红框，且支持 reduced-motion',
  [desktopCss, mobileCss].every(css => /\.login-error\s*\{[\s\S]{0,420}background: var\(--red-soft\); color: var\(--red\);/.test(css) &&
    /\.login-error::before\s*\{[\s\S]{0,240}background: var\(--red\); color: #fff/.test(css) &&
    /@keyframes login-error-in/.test(css) && /prefers-reduced-motion: reduce/.test(css) &&
    /input\.invalid,\s*[\s\S]{0,100}input\.invalid:focus\s*\{[^}]*border-color: var\(--red\)/.test(css)))

// ---------- 2. 按钮可见性：透明底次级按钮全部改成可见填充 / 描边 ----------
const ghostRule = desktopCss.match(/\.btn\.ghost\s*\{([^}]*)\}/)
check('桌面 .btn.ghost：浅金底 + 实线描边 + 默认文字色，不再 transparent',
  ghostRule && /background:\s*#fff3cf/.test(ghostRule[1]) && /border-color:\s*#d2b16f/.test(ghostRule[1]) &&
  !/background:\s*(transparent|none)/.test(ghostRule[1]) &&
  /\.btn\.ghost:hover:not\(:disabled\)[^{]*\{[^}]*background:\s*#ffe7a8/.test(desktopCss) &&
  /\.btn\.ghost:disabled\s*\{[^}]*background:\s*#f1ede4/.test(desktopCss) &&
  /\.btn\.ghost\.danger\s*\{[^}]*background:\s*#fff1ea/.test(desktopCss) &&
  /\.btn\.ghost\.danger:disabled\s*\{/.test(desktopCss))
check('桌面：顶栏「退出」也有浅色填充，不再 transparent',
  /\.top-right \.btn\.danger\.small\s*\{[^}]*background:\s*var\(--cream-light\)/.test(desktopCss))
check('移动 .m-btn.ghost：浅金底 + 实线描边，禁用态也有可见底色',
  /\.m-btn\.ghost\s*\{[^}]*background:\s*#fff3cf[^}]*border-color:\s*#d2b16f/.test(mobileCss) &&
  /\.m-btn\.ghost:disabled\s*\{[^}]*background:\s*#f1ede4/.test(mobileCss))
check('移动「清除」筛选（m-clear-link）：从纯文字改成可见胶囊按钮',
  /\.m-clear-link\s*\{[\s\S]{0,500}border:\s*1px solid #d2b16f[\s\S]{0,200}background:\s*#fff3cf/.test(mobileCss))
check('盘点核对表导出弹窗「全选 / 清空」（link-btn）：保持可见描边按钮（WMS 系统层圆角 4px）',
  /\.link-btn\s*\{[\s\S]{0,520}border:\s*1px solid var\(--wms-border,\s*#293f60\)[\s\S]{0,160}border-radius:\s*4px[\s\S]{0,260}background:\s*var\(--wms-surface-2,\s*#16243a\)[\s\S]{0,180}color:\s*var\(--wms-text-2,\s*#b1c2d9\)/.test(exportModal))

// ---------- 3. 行为：连续输错 N 次不产生任何弹窗；正确登录后也不弹队列 ----------
const { state, actions } = await import(new URL('../src/stores/useApp.js?login-feedback=' + Date.now(), import.meta.url).href)
const realFetch = globalThis.fetch
let loginCalls = 0
const jsonResponse = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data })
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url)
  if (u.endsWith('/api/login')) {
    loginCalls++
    const body = JSON.parse(opts.body || '{}')
    if (body.pin === 'RightPass2026') {
      return jsonResponse(200, {
        token: 'tok-test', remember: false, must_change_pin: false, first_login_backup: null,
        user: { id: 99, username: body.username, display_name: '测试用户', role: 'admin', tier: 'tier1' }
      })
    }
    return jsonResponse(401, { error: '账号或口令不正确' })
  }
  if (u.endsWith('/api/bootstrap')) {
    return jsonResponse(200, {
      server_time: new Date().toISOString(),
      user: { id: 99, username: 'demo_user', display_name: '测试用户', role: 'admin', tier: 'tier1' },
      skus: [], documents: [], balance: []
    })
  }
  return jsonResponse(404, { error: 'not found' })
}
try {
  assert.equal(state.dialog, null)
  assert.equal(state.loginError, '')
  const before = state.loginErrorSeq
  for (let i = 1; i <= 4; i++) {
    const ok = await actions.login('demo_user', 'WrongPass' + i, {})
    assert.equal(ok, false)
    assert.equal(state.loginError, '账号或口令不正确')
    assert.equal(state.loginErrorSeq, before + i, '每次失败都必须递增 seq（重复同文案也要重新提示）')
    assert.equal(state.dialog, null, `第 ${i} 次输错后不得出现弹窗`)
  }
  // 同一句错误连续提交也推进 seq
  await actions.login('demo_user', 'WrongPass4', {})
  assert.equal(state.loginErrorSeq, before + 5)
  // 连续失败后正确登录：只进入系统，不补弹任何警告
  const ok = await actions.login('demo_user', 'RightPass2026', {})
  assert.equal(ok, true)
  assert.equal(state.user?.username, 'demo_user')
  assert.equal(state.loginError, '')
  assert.equal(state.dialog, null, '正确登录后不得出现历史错误弹窗')
  assert.equal(loginCalls, 6)
  pass++
  console.log('PASS 行为：连续 5 次密码错误 state.dialog 始终为 null，第 6 次正确登录直接进入且无排队弹窗')
  // 必填校验同样内联
  actions.setLoginError('请输入密码')
  assert.equal(state.loginError, '请输入密码')
  assert.equal(state.dialog, null)
  actions.clearLoginError()
  assert.equal(state.loginError, '')
  pass++
  console.log('PASS 行为：必填校验的 setLoginError 只影响内联提示')
} finally {
  globalThis.fetch = realFetch
}

console.log(`\n${pass} passed, failures: ${process.exitCode ? 1 : 0}`)
