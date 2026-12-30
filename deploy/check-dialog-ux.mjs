import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'

const root = path.resolve(import.meta.dirname, '..')
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')
const storeSrc = read('src/stores/useApp.js')
const appSrc = read('src/App.vue')
const mobileSrc = read('src/mobile/MobileApp.vue')
const desktopCss = read('src/styles.css')
const mobileCss = read('src/mobile.css')
const feedbackSrc = read('src/core/dialogFeedback.js')
const specSrc = read('spec/提示与警告交互规范.md')

let pass = 0
function check (name, cond, detail = '') {
  if (cond) { pass++; console.log('PASS', name) } else { console.error('FAIL', name, detail); process.exitCode = 1 }
}

// 静态契约：旧 toast 通道与自动计时彻底停用。
check('规范文档：只分提示/警告两类，确认决策归提示，禁止 toast/自动消失/点外关闭',
  /原“确认\/决策”不再单列第三类，统一归入 \*\*提示\*\*/.test(specSrc) &&
  /禁止顶部\/底部轻提示/.test(specSrc) && /禁止自动关闭/.test(specSrc) &&
  /禁止点击外部关闭/.test(specSrc) && /FIFO/.test(specSrc))
check('store：notify 不再写 state.toast，不再创建自动关闭计时器',
  !/state\.toast\s*=\s*\{/.test(storeSrc) && !/toastTimer|setTimeout\([^\n]*state\.toast/.test(storeSrc) &&
  /function notify[\s\S]{0,500}enqueueDialog\(/.test(storeSrc))
check('store：confirmDialog 不再抢占并 resolve(false) 上一条，而是入 FIFO 队列',
  !/if \(dialogResolve\) dialogResolve\(false\)/.test(storeSrc) &&
  /dialogQueue\.push\(\{ item, resolve \}\)/.test(storeSrc) && /dialogQueue\.shift\(\)/.test(storeSrc))
check('store：错误/警告映射为 warning，成功/信息与确认决策映射为 prompt',
  /type === 'error' \|\| type === 'warning'/.test(storeSrc) &&
  /severity: warning \? 'warning' : 'prompt'/.test(storeSrc) &&
  /severity: opts\.severity === 'warning' \? 'warning' : 'prompt'/.test(storeSrc))
check('桌面：遮罩与 Esc 只调用 bumpDialog，不再 resolveDialog(false)；焦点 Tab 被限制在对话框内',
  /class="mask dialog-mask"[^>]*@click="bumpDialog"/.test(appSrc) &&
  !/class="mask dialog-mask"[^>]*resolveDialog/.test(appSrc) &&
  /e\.key === 'Escape'[\s\S]{0,100}bumpDialog\(\)/.test(appSrc) && /e\.key === 'Tab'/.test(appSrc))
check('移动：遮罩只调用 bumpDialog，不再点击关闭',
  /class="m-mask"[^>]*@click="bumpDialog"/.test(mobileSrc) && !/class="m-mask"[^>]*resolveDialog/.test(mobileSrc))
check('反馈：警告类淡红笼罩、合成短音、晃动；提示类同样晃动但只有 warning 才播音',
  /\.dialog-mask\.warning\s*\{[^}]*rgba\(190,\s*42,\s*42/.test(desktopCss) &&
  /\.m-mask\.warning\s*\{[^}]*rgba\(190,\s*42,\s*42/.test(mobileCss) &&
  /AudioContext/.test(feedbackSrc) && /function playWarningTone/.test(feedbackSrc) && /function shakeDialog/.test(feedbackSrc) &&
  /shakeDialog\(dialogBox\.value\)[\s\S]{0,120}state\.dialog\.severity === 'warning'[\s\S]{0,80}playWarningTone\(\)/.test(appSrc) &&
  /shakeDialog\(mobileDialogBox\.value\)[\s\S]{0,120}state\.dialog\.severity === 'warning'[\s\S]{0,80}playWarningTone\(\)/.test(mobileSrc))
check('分类落点：忙碌/手机端盘点单/高级功能告知/盘点未录完不能确认均显式归 warning',
  /notify\('warning', '上一个操作还在处理中/.test(storeSrc) &&
  /notify\('warning', '盘点单请到电脑端/.test(read('src/mobile/MobileDocs.vue')) &&
  /singleButton: true,\s*severity: 'warning'/.test(appSrc) &&
  /singleButton: true, severity: 'warning'/.test(read('src/views/Stocktakes.vue')))

// 行为契约：直接加载真实 store，验证队列、严重级别、不覆盖、不静默取消。
const { state, actions } = await import(new URL(`../src/stores/useApp.js?dialog-ux=${Date.now()}`, import.meta.url).href)
actions.notify('ok', '第一条成功')
assert.equal(state.toast, null, '旧 toast 必须保持停用')
assert.equal(state.dialog.severity, 'prompt')
assert.equal(state.dialog.title, '完成')
assert.equal(state.dialog.singleButton, true)
actions.notify('error', '第二条警告')
assert.equal(state.dialog.message, '第一条成功', '新通知不得覆盖当前通知')
let p1Resolved = 'pending'
const p1 = actions.confirmDialog({ title: '确认决策一', danger: true }).then(v => { p1Resolved = v; return v })
const p2 = actions.confirmDialog({ title: '确认决策二' })
assert.equal(state.dialog.message, '第一条成功', '确认也必须排队，不得抢占')
actions.resolveDialog(true)
assert.equal(state.dialog.severity, 'warning', '第一条确认后应显示下一条警告')
assert.equal(state.dialog.message, '第二条警告')
assert.equal(state.dialog.danger, true)
assert.equal(p1Resolved, 'pending', '后续 confirmDialog 出现不得自动取消前一个')
actions.resolveDialog(true)
assert.equal(state.dialog.title, '确认决策一')
assert.equal(state.dialog.severity, 'prompt', '确认/决策归入提示，不染红不播音')
assert.equal(state.dialog.danger, true, '危险只影响按钮样式')
actions.resolveDialog(true)
assert.equal(await p1, true)
assert.equal(state.dialog.title, '确认决策二')
actions.resolveDialog(false)
assert.equal(await p2, false)
assert.equal(state.dialog, null)
const warn = actions.confirmDialog({ title: '系统不允许', singleButton: true, severity: 'warning' })
assert.equal(state.dialog.severity, 'warning')
assert.equal(state.dialog.singleButton, true)
actions.resolveDialog(true)
assert.equal(await warn, true)
assert.equal(state.dialog, null)
check('行为：真实 store 的警告/提示/确认 FIFO、级别映射、危险仅样式、不覆盖、不静默取消全部通过', true)

if (!process.exitCode) console.log(`结果：${pass} 通过 / 0 失败`)
