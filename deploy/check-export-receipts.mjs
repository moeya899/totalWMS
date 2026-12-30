#!/usr/bin/env node
// P2-05 导出回执与文件完整性回归（无数据库、无真机、无外网）：
// 1) 静态核对 Android 导出线程 / IS_PENDING / 失败清理 / 异步回执契约；
// 2) 在 Node 中执行从 MainActivity.java 提取的下载钩子 JS，验证成功/失败/拒绝都上报；
// 3) 在 Node 中实际导入 src/api/index.js 的下载辅助，用假 WmsAndroid / DOM 验证 Promise 回执；
// 4) 静态核对所有活跃导出调用方都已 await 下载辅助，成功提示只能在落盘回执之后出现。
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ANDROID_ROOT = path.resolve(ROOT, '..', 'warehouse-cloud-android')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const readAndroid = rel => fs.readFileSync(path.join(ANDROID_ROOT, rel), 'utf8')

let pass = 0
let fail = 0
function check (name, ok, detail = '') {
  if (ok) { pass++; console.log('PASS ' + name) }
  else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
function count (text, needle) { return text.split(needle).length - 1 }
function sliceBetween (text, startNeedle, endNeedle) {
  const a = text.indexOf(startNeedle)
  if (a < 0) return ''
  const b = text.indexOf(endNeedle, a + startNeedle.length)
  return b < 0 ? text.slice(a) : text.slice(a, b)
}
function indexOfOrMinus (text, needle) { return text.indexOf(needle) }
const tick = () => new Promise(resolve => setImmediate(resolve))

async function expectReject (promise, predicate, label) {
  let rejected = null
  try { await promise } catch (e) { rejected = e }
  check(label, !!rejected && predicate(rejected), rejected ? `message=${rejected.message} code=${rejected.code}` : 'resolved unexpectedly')
}

// ------------------------------------------------------------
// 1. Android 源码静态核对
// ------------------------------------------------------------
const mainActivity = readAndroid('app/src/main/java/com/warehousecloud/wms/MainActivity.java')
const exportEngineJava = readAndroid('app/src/main/java/com/warehousecloud/wms/ExportEngine.java')
const exportSupportJava = readAndroid('app/src/main/java/com/warehousecloud/wms/ExportSupport.java')
const exportLogicTestJava = readAndroid('app/src/test/java/com/warehousecloud/wms/ExportLogicTest.java')

check('Android 专用单线程 Executor（非主线程）：newSingleThreadExecutor + execute + onDestroy 只 shutdown 不中断',
  /Executors\.newSingleThreadExecutor/.test(mainActivity) &&
  /exportExecutor = Executors\.newSingleThreadExecutor/.test(mainActivity) &&
  count(mainActivity, 'executor.execute(new Runnable()') >= 2 &&
  /exportExecutor\.shutdown\(\);/.test(mainActivity) &&
  !/shutdownNow\(/.test(mainActivity) &&
  /return new Thread\(r, "wms-export"\)/.test(mainActivity))

const bridgeBlock = sliceBetween(mainActivity, 'private class Bridge {', 'protected void onActivityResult')
check('Bridge 暴露新回执方法 saveBase64Async（boolean），保留旧 void saveBase64 兼容壳',
  /public boolean saveBase64Async\(final String name, final String mime, final String base64, final String callbackId\)/.test(bridgeBlock) &&
  /public void saveBase64\(final String name, final String mime, final String base64\)/.test(bridgeBlock) &&
  /enqueueBase64Save\(name, mime, base64, callbackId, true\)/.test(bridgeBlock) &&
  /enqueueBase64Save\(name, mime, base64, null, false\)/.test(bridgeBlock))
check('Bridge 线程不做 Base64.decode / 输出流 / ContentResolver 写盘',
  !/Base64\.decode/.test(bridgeBlock) && !/openOutputStream/.test(bridgeBlock) && !/getContentResolver/.test(bridgeBlock))

const enqueueBlock = sliceBetween(mainActivity, 'private boolean enqueueBase64Save(', '/** 仅在专用导出线程执行')
check('enqueueBase64Save 只校验/投递：主线程不 Base64.decode、不写盘',
  enqueueBlock.length > 0 &&
  !/Base64\.decode/.test(enqueueBlock) && !/openOutputStream/.test(enqueueBlock) &&
  !/getContentResolver/.test(enqueueBlock) && !/saveBytesNow\(/.test(enqueueBlock) &&
  /executor\.execute\(new Runnable\(\)/.test(enqueueBlock) &&
  /outcome = performBase64Save\(name, type, base64\);/.test(enqueueBlock))
const performBlock = sliceBetween(mainActivity, 'private SaveOutcome performBase64Save(', '/** 旧版 DownloadListener data: 下载')
check('performBase64Save（专用导出线程）承担 Base64 解码 + 解码后大小/空内容校验',
  /Base64\.decode\(base64, Base64\.DEFAULT\)/.test(performBlock) &&
  /bytes\.length == 0/.test(performBlock) && /bytes\.length > MAX_BRIDGE_BYTES/.test(performBlock))
check('MainActivity 仅两处 Base64.decode，均在导出线程任务内',
  count(mainActivity, 'Base64.decode(') === 2 &&
  /Base64\.decode\(payload, Base64\.DEFAULT\)/.test(sliceBetween(mainActivity, 'private void enqueueDataUrlSave(', '/** 在专用导出线程执行落盘')))
check('saveBytesNow 在导出线程走 ExportEngine.savePending / writeLegacyFile，并再次校验大小与 MIME',
  /ExportEngine\.savePending\(target, bytes\)/.test(mainActivity) &&
  /ExportEngine\.writeLegacyFile\(dir, name, bytes\)/.test(mainActivity) &&
  /ExportSupport\.normalizeAllowedMime\(mime\)/.test(sliceBetween(mainActivity, 'private SaveOutcome saveBytesNow(', 'private static final class MediaStoreTarget')))

const mediaTargetBlock = sliceBetween(mainActivity, 'private static final class MediaStoreTarget', '/** 把最终结果回传页面')
check('API29+ MediaStore：insert 写 IS_PENDING=1；publish 在完整 close 后清 IS_PENDING=0；delete 只删本次 URI',
  /values\.put\(MediaStore\.MediaColumns\.IS_PENDING, 1\);/.test(mediaTargetBlock) &&
  /done\.put\(MediaStore\.MediaColumns\.IS_PENDING, 0\);/.test(mediaTargetBlock) &&
  /resolver\.openOutputStream\(\(Uri\) handle, "w"\)/.test(mediaTargetBlock) &&
  /resolver\.update\(\(Uri\) handle, done, null, null\)/.test(mediaTargetBlock) &&
  /resolver\.delete\(\(Uri\) handle, null, null\)/.test(mediaTargetBlock))
check('ExportEngine.savePending 顺序：insert -> open -> write/flush -> close -> publish；catch 清理本次 handle',
  /handle = target\.insert\(\);/.test(exportEngineJava) &&
  indexOfOrMinus(exportEngineJava, 'os.write(bytes);') > 0 &&
  indexOfOrMinus(exportEngineJava, 'os.close();') > indexOfOrMinus(exportEngineJava, 'os.write(bytes);') &&
  indexOfOrMinus(exportEngineJava, 'target.publish(handle)') > indexOfOrMinus(exportEngineJava, 'os.close();') &&
  /if \(target\.publish\(handle\) <= 0\) throw new IOException\("publish failed"\);/.test(exportEngineJava) &&
  /catch \(Exception e\) \{[\s\S]{0,220}target\.delete\(handle\)/.test(exportEngineJava))
check('ExportEngine.writeLegacyFile：先独占新建 -> 写/flush/fsync/close；未 committed 必删本次半成品',
  /out = ExportSupport\.createUniqueFile\(dir, name\)/.test(exportEngineJava) &&
  /os\.flush\(\);/.test(exportEngineJava) && /getFD\(\)\.sync\(\)/.test(exportEngineJava) &&
  /finally \{\s*if \(!committed\) \{[\s\S]{0,160}out\.delete\(\)/.test(exportEngineJava))
check('ExportSupport.createUniqueFile：createNewFile 占位防覆盖，重名 -1/-2，拒绝路径分隔符/空字节',
  /out\.createNewFile\(\)/.test(exportSupportJava) &&
  /base \+ "-" \+ i \+ ext/.test(exportSupportJava) &&
  /name\.indexOf\('\/'\) >= 0 \|\| name\.indexOf\('\\\\'\) >= 0 \|\| name\.indexOf\('\\0'\) >= 0/.test(exportSupportJava) ||
  (/name\.indexOf\('\/'\) >= 0/.test(exportSupportJava) && /name\.indexOf\('\\\\'\) >= 0/.test(exportSupportJava) && /name\.indexOf\('\\0'\) >= 0/.test(exportSupportJava)))
check('纯 JVM 单测覆盖 sanitize/防重名/IS_PENDING 各失败清理点与旧系统半成品删除',
  /testPendingMediaCommitAndCleanup/.test(exportLogicTestJava) &&
  /pending write failure -> close stream, delete URI, never publish/.test(exportLogicTestJava) &&
  /pending publish updates 0 rows/.test(exportLogicTestJava) &&
  /legacy write failure -> delete this attempt's partial file/.test(exportLogicTestJava))

const deliverBlock = sliceBetween(mainActivity, 'private void deliverSaveResult(', 'private class Bridge')
check('saveBase64Async 最终回执：主线程 evaluateJavascript 调 window.__wmsNativeSaveResult(callbackId, result)，JSON 转义',
  /runOnUiThread\(new Runnable\(\)/.test(deliverBlock) &&
  /view\.evaluateJavascript\(js, null\);/.test(deliverBlock) &&
  /window\.__wmsNativeSaveResult/.test(deliverBlock) &&
  /JSONObject\.quote\(callbackId\)/.test(deliverBlock) &&
  /result\.put\("ok", outcome\.ok\)/.test(deliverBlock) &&
  /result\.put\("bytes", outcome\.bytes\)/.test(deliverBlock) &&
  /isTrustedExportOrigin\(\)/.test(deliverBlock))

// ------------------------------------------------------------
// 2. 提取并实际执行注入 WebView 的下载钩子 JS
// ------------------------------------------------------------
function extractJavaStringConstant (source, constantName) {
  const m = new RegExp('\\b' + constantName + '\\s*=\\s*').exec(source)
  if (!m) throw new Error('constant not found: ' + constantName)
  let i = m.index + m[0].length
  let out = ''
  while (i < source.length) {
    const ch = source[i]
    if (ch === ';') break
    if (/\s/.test(ch) || ch === '+') { i++; continue }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch !== '"') throw new Error('unexpected char in Java constant: ' + JSON.stringify(ch) + ' at ' + i)
    i++
    let lit = ''
    while (i < source.length && source[i] !== '"') {
      const c = source[i]
      if (c === '\\') {
        const n = source[i + 1]
        const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '"': '"', "'": "'", '\\': '\\' }
        if (n === 'u') { lit += String.fromCharCode(parseInt(source.slice(i + 2, i + 6), 16)); i += 6; continue }
        if (!(n in map)) throw new Error('unsupported Java escape: \\' + n)
        lit += map[n]; i += 2; continue
      }
      lit += c; i++
    }
    if (source[i] !== '"') throw new Error('unterminated Java string literal')
    i++
    out += lit
  }
  return out
}

let hookJs = ''
try { hookJs = extractJavaStringConstant(mainActivity, 'DOWNLOAD_HOOK_JS') } catch (e) { console.log('hook extract error: ' + e.message) }
check('成功从 MainActivity.java 提取 DOWNLOAD_HOOK_JS（可执行 JS）', hookJs.length > 500 && /document\.addEventListener\('click'/.test(hookJs))
check('下载钩子不再吞错：无空 .catch(function(){})，所有失败路径都 report({ok:false,...})',
  !!hookJs && !/\.catch\(function\(\)\{\}\)/.test(hookJs) &&
  /\.catch\(function\(\)\{report\(\{ok:false,message:'保存失败：读取文件失败'\}\);}\);/.test(hookJs) &&
  /report\(\{ok:false,message:'保存失败：App 未接受保存请求'\}\)/.test(hookJs) &&
  /report\(\{ok:false,message:'当前 App 版本过旧，请更新后重试'\}\)/.test(hookJs))

class FakeFileReader {
  readAsDataURL (blob) {
    setImmediate(() => {
      if (this._mode === 'error') { if (this.onerror) this.onerror(new Error('read failed')); return }
      try {
        this.result = blob.dataUrl || `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(blob.bytes || []).toString('base64')}`
        if (this.onload) this.onload()
      } catch (e) { if (this.onerror) this.onerror(e) }
    })
  }
}

function makeHookEnv (bridge, opts = {}) {
  const clickListeners = []
  const notices = []
  const toasts = []
  const win = {
    WmsAndroid: bridge,
    __wmsNativeExportNotice: opts.useNotice === false ? undefined : detail => notices.push(detail),
    dispatchEvent (ev) { notices.push(ev.detail) }
  }
  const doc = { addEventListener (type, fn, capture) { if (type === 'click' && capture === true) clickListeners.push(fn) } }
  const ctx = vm.createContext({
    window: win,
    document: doc,
    console,
    Date,
    btoa,
    atob,
    unescape,
    encodeURIComponent,
    decodeURIComponent,
    String,
    Object,
    CustomEvent: class CustomEvent { constructor (type, init) { this.type = type; this.detail = init?.detail } },
    fetch: opts.fetch || (() => Promise.reject(new Error('fetch unavailable'))),
    FileReader: FakeFileReader
  })
  vm.runInContext(hookJs, ctx, { filename: 'DOWNLOAD_HOOK_JS.js' })
  function click (href, download) {
    const anchor = {
      getAttribute (name) { return name === 'href' ? href : (name === 'download' ? download : null) }
    }
    let prevented = false
    let stopped = false
    const ev = { target: { closest: sel => sel === 'a[download]' ? anchor : null }, preventDefault () { prevented = true }, stopPropagation () { stopped = true } }
    for (const fn of clickListeners) fn(ev)
    return { prevented, stopped }
  }
  return { win, notices, toasts, click, clickListeners }
}

// hook data: 成功回执
{
  const calls = []
  let acceptedReturn = true
  const env = makeHookEnv({ saveBase64Async (name, mime, b64, id) { calls.push({ name, mime, b64, id }); return acceptedReturn } })
  const ev = env.click('data:text/plain;base64,aGVsbG8=', 'a.txt')
  check('钩子 data: 直接调用 saveBase64Async（preventDefault + 传 callbackId，不走 fetch）',
    ev.prevented && ev.stopped && calls.length === 1 && calls[0].name === 'a.txt' && calls[0].mime === 'text/plain' &&
    calls[0].b64 === 'aGVsbG8=' && /^wms-hook-\d+-\d+$/.test(calls[0].id) && env.notices.length === 0)
  env.win.__wmsNativeSaveResult(calls[0].id, { ok: true, name: 'a.txt', location: '下载目录', message: '已保存到下载目录：a.txt' })
  check('钩子成功只在原生 ok:true 回执后上报一次（含保存位置文案）',
    env.notices.length === 1 && env.notices[0].ok === true && env.notices[0].message === '已保存到下载目录：a.txt')
  // 同一 id 重复/迟到回调不再上报
  env.win.__wmsNativeSaveResult(calls[0].id, { ok: false, message: 'late duplicate' })
  check('钩子回调处理器用后即删，重复/迟到回执不重复提示', env.notices.length === 1)

  // 原生失败回执
  acceptedReturn = true
  env.click('data:image/png;base64,AQID', '图.png')
  const id2 = calls[1].id
  env.win.__wmsNativeSaveResult(id2, { ok: false, code: 'SAVE_FAILED', message: '保存失败' })
  check('钩子收到原生 ok:false 回执 -> 上报失败（不与成功混淆）',
    env.notices.length === 2 && env.notices[1].ok === false && env.notices[1].message === '保存失败')

  // 同步拒绝：false / undefined / throw 都不能当成功
  acceptedReturn = false
  env.click('data:text/plain;base64,aGVsbG8=', 'reject.txt')
  check('钩子遇到 saveBase64Async 返回 false 立即上报失败且清理回调', env.notices.length === 3 && env.notices[2].ok === false && env.notices[2].message.includes('未接受'))
  acceptedReturn = undefined
  env.click('data:text/plain;base64,aGVsbG8=', 'undef.txt')
  check('钩子遇到 saveBase64Async 返回 undefined 也不误判成功', env.notices.length === 4 && env.notices[3].ok === false)
  const envThrow = makeHookEnv({ saveBase64Async () { throw new Error('bridge crashed') } })
  envThrow.click('data:text/plain;base64,aGVsbG8=', 'throw.txt')
  check('钩子遇到 saveBase64Async 抛异常 -> 上报失败', envThrow.notices.length === 1 && envThrow.notices[0].ok === false)

  // 旧版桥只有 void saveBase64：不调用、明确失败
  const legacyCalls = []
  const envOld = makeHookEnv({ saveBase64 (...args) { legacyCalls.push(args) } })
  envOld.click('data:text/plain;base64,aGVsbG8=', 'old.txt')
  check('钩子遇到仅 void saveBase64 的旧桥 -> 不调用旧方法并上报“版本过旧”失败',
    legacyCalls.length === 0 && envOld.notices.length === 1 && envOld.notices[0].ok === false && envOld.notices[0].message.includes('版本过旧'))
}

// hook blob: fetch/FileReader 失败不吞
{
  const failFetch = makeHookEnv({ saveBase64Async () { return true } }, { fetch: () => Promise.reject(new Error('network')) })
  failFetch.click('blob:https://wms.example.com/x', 'x.bin')
  await tick(); await tick()
  check('钩子 blob: fetch 失败 -> 上报失败（不再静默）', failFetch.notices.length === 1 && failFetch.notices[0].ok === false && failFetch.notices[0].message.includes('读取文件失败'))

  const okCalls = []
  const envBlob = makeHookEnv(
    { saveBase64Async (name, mime, b64, id) { okCalls.push({ name, mime, b64, id }); return true } },
    { fetch: () => Promise.resolve({ ok: true, blob: async () => ({ size: 3, type: 'image/png', bytes: [1, 2, 3] }) }) }
  )
  envBlob.click('blob:https://wms.example.com/y', 'y.png')
  await tick(); await tick(); await tick()
  check('钩子 blob: 成功读取后走 saveBase64Async 并等待回执',
    okCalls.length === 1 && okCalls[0].mime === 'image/png' && okCalls[0].b64 === 'AQID' && envBlob.notices.length === 0)
  envBlob.win.__wmsNativeSaveResult(okCalls[0].id, { ok: true, name: 'y.png', message: '已保存到相册/图片：仓储系统' })
  check('钩子 blob: 原生成功回执后才上报成功', envBlob.notices.length === 1 && envBlob.notices[0].ok === true)

  let showToast = ''
  const envFallback = makeHookEnv({ saveBase64Async () { return false }, showToast (m) { showToast = m } }, { useNotice: false })
  envFallback.click('data:text/plain;base64,aGVsbG8=', 'f.txt')
  check('无 Promise 承接的旧页面：失败回退到原生 showToast（可通过 webView.evaluateJavascript 调用的桥方法）', showToast.includes('未接受'))
}

// ------------------------------------------------------------
// 3. 在 Node 中实际执行 src/api/index.js 下载辅助
// ------------------------------------------------------------
const anchorLog = []
const revoked = []
const originalDocument = {
  createElement (tag) {
    const el = {
      tagName: tag, href: '', download: '', rel: '', removed: false,
      click () { anchorLog.push({ href: this.href, download: this.download }) },
      remove () { this.removed = true }
    }
    return el
  },
  body: { appendChild () {} }
}
globalThis.document = originalDocument
globalThis.window = {}
globalThis.FileReader = class {
  readAsDataURL (blob) {
    Promise.resolve().then(() => blob.arrayBuffer()).then(buf => {
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(buf).toString('base64')}`
      if (this.onload) this.onload()
    }).catch(e => { if (this.onerror) this.onerror(e) })
  }
}
if (typeof URL.createObjectURL !== 'function') {
  URL.createObjectURL = () => 'blob:test'
  URL.revokeObjectURL = () => {}
}
const origCreate = URL.createObjectURL
const origRevoke = URL.revokeObjectURL
let createSeq = 0
URL.createObjectURL = () => `blob:test:${++createSeq}`
URL.revokeObjectURL = u => { revoked.push(u) }

const api = await import(pathToFileURL(path.join(ROOT, 'src/api/index.js')).href)
const apiSrc = read('src/api/index.js')
check('api.downloadBlob 为 async 函数并返回 Promise；downloadBytes 同样等待',
  /export async function downloadBlob \(blob, filename\)/.test(apiSrc) &&
  /export async function downloadBytes \(bytes, filename\)/.test(apiSrc) &&
  api.downloadBlob.constructor.name === 'AsyncFunction' && api.downloadBytes.constructor.name === 'AsyncFunction')
check('api 新契约：saveBase64Async 必须 === true；监听 __wmsNativeSaveResult；只有原生确认才 confirmed:true',
  /bridge\.saveBase64Async\([^\n]+\) === true/.test(apiSrc) &&
  /window\.__wmsNativeSaveResult/.test(apiSrc) &&
  /confirmed: true/.test(apiSrc) &&
  !/\.saveBase64\(/.test(apiSrc) &&
  /confirmed: false/.test(apiSrc))
check('api.downloadBackup 等 downloadBlob 回执后才返回 SHA256（调用方随后才提示已下载）',
  /await downloadBlob\(blob, `warehouse-snapshot-\$\{day\}\.json`\)/.test(apiSrc))

let bridgeReturn = true
const nativeCalls = []
const win = {
  WmsAndroid: {
    saveBase64Async (name, mime, b64, id) { nativeCalls.push({ name, mime, b64, id }); return bridgeReturn }
  }
}
globalThis.window = win

// 原生成功：Promise 必须等 callback 才 resolve
{
  bridgeReturn = true
  let settled = false
  const p = api.downloadBlob(new Blob(['hello'], { type: 'text/plain' }), '报告.txt')
  p.then(() => { settled = true }, () => { settled = true })
  await tick(); await tick()
  const call = nativeCalls.at(-1)
  check('downloadBlob（原生）：Blob 转 base64 后调用 saveBase64Async(name,mime,b64,callbackId)，返回 true 时 Promise 仍未 settle',
    nativeCalls.length === 1 && call.name === '报告.txt' && call.mime === 'text/plain' && call.b64 === 'aGVsbG8=' &&
    /^wms-save-[a-z0-9]+-[a-z0-9]+$/.test(call.id) && settled === false)
  check('window.__wmsNativeSaveResult 由 api 安装并带 __wmsHandlesHook 标记', typeof win.__wmsNativeSaveResult === 'function' && win.__wmsNativeSaveResult.__wmsHandlesHook === true)
  win.__wmsNativeSaveResult(call.id, { ok: true, name: '报告.txt', location: '下载目录', message: '已保存到下载目录：报告.txt', bytes: 5 })
  const receipt = await p
  check('downloadBlob（原生）：最终成功回执 -> resolve confirmed/saved/channel/message',
    receipt.ok === true && receipt.saved === true && receipt.confirmed === true && receipt.channel === 'native' &&
    receipt.name === '报告.txt' && receipt.location === '下载目录' && receipt.message === '已保存到下载目录：报告.txt' && receipt.bytes === 5)
}

// 原生失败回执
{
  bridgeReturn = true
  const p = api.downloadBlob(new Blob(['x'], { type: 'image/png' }), 'x.png')
  await tick(); await tick()
  win.__wmsNativeSaveResult(nativeCalls.at(-1).id, { ok: false, code: 'SAVE_FAILED', message: '保存失败：磁盘空间不足' })
  await expectReject(p, e => e.message === '保存失败：磁盘空间不足' && e.code === 'SAVE_FAILED', 'downloadBlob（原生失败回执 ok:false）-> reject，带原始 message/code')
}

// 原生返回 false / undefined / 抛异常：一律 reject，不伪造成功
{
  for (const [label, ret] of [['false', false], ['undefined', undefined], ['0', 0], ['"true"', 'true']]) {
    bridgeReturn = ret
    await expectReject(api.downloadBlob(new Blob(['x'], { type: 'text/plain' }), 'x.txt'), e => e.code === 'NATIVE_SAVE_REJECTED', `downloadBlob：saveBase64Async 返回 ${label} -> reject NATIVE_SAVE_REJECTED`)
  }
  bridgeReturn = true
  const original = win.WmsAndroid.saveBase64Async
  win.WmsAndroid.saveBase64Async = () => { throw new Error('bridge throw') }
  await expectReject(api.downloadBlob(new Blob(['x'], { type: 'text/plain' }), 'x.txt'), e => e.code === 'NATIVE_SAVE_REJECTED', 'downloadBlob：saveBase64Async 抛异常 -> reject NATIVE_SAVE_REJECTED')
  win.WmsAndroid.saveBase64Async = original
}

// 旧版 App 只有 void saveBase64：新 Web 不调用它、不触发 anchor、不报告成功
{
  const legacyCalls = []
  win.WmsAndroid = { saveBase64 (...args) { legacyCalls.push(args) } }
  const anchorsBefore = anchorLog.length
  await expectReject(api.downloadBlob(new Blob(['x'], { type: 'text/plain' }), 'x.txt'), e => e.code === 'NATIVE_BRIDGE_OUTDATED', '旧版 void saveBase64 桥：downloadBlob -> reject NATIVE_BRIDGE_OUTDATED')
  check('旧版桥路径不调用 void saveBase64、不落回 anchor 并伪造成功', legacyCalls.length === 0 && anchorLog.length === anchorsBefore)
}

// 大小 / 空文件前置校验
{
  const callsBefore = nativeCalls.length
  win.WmsAndroid = { saveBase64Async (name, mime, b64, id) { nativeCalls.push({ name, mime, b64, id }); return true } }
  await expectReject(api.downloadBlob({ size: 24 * 1024 * 1024 + 1, type: 'image/png' }, 'big.png'), e => e.code === 'FILE_TOO_LARGE', '>24MiB 在 App 内直接拒绝（FILE_TOO_LARGE），不做 base64/原生调用')
  await expectReject(api.downloadBlob({ size: 0, type: 'image/png' }, 'empty.png'), e => e.code === 'EMPTY_FILE', '空 Blob 在 App 内直接拒绝（EMPTY_FILE）')
  check('大小/空文件拒绝未调用原生桥', nativeCalls.length === callsBefore)
}

// downloadBytes / 钩子处理器分发 / 全局提示监听
{
  bridgeReturn = true
  const p = api.downloadBytes(new Uint8Array([1, 2, 3]), '盘点.xlsx')
  await tick(); await tick()
  const call = nativeCalls.at(-1)
  check('downloadBytes：xlsx MIME + bytes base64 走同一回执契约', call.mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' && call.b64 === 'AQID' && call.name === '盘点.xlsx')
  win.__wmsNativeSaveResult(call.id, { ok: true, name: '盘点.xlsx', message: '已保存到下载目录：盘点.xlsx' })
  const receipt = await p
  check('downloadBytes：原生回执成功才 resolve', receipt.confirmed === true && receipt.message === '已保存到下载目录：盘点.xlsx')

  let hookResult = null
  win.__wmsHookSaveHandlers = { 'wms-hook-1-2': r => { hookResult = r } }
  win.__wmsNativeSaveResult('wms-hook-1-2', { ok: false, code: 'SAVE_FAILED', message: '钩子保存失败' })
  check('api 回执分发器兼容普通钩子处理器（无 Promise 等待者时调用并删除）', hookResult && hookResult.ok === false && hookResult.message === '钩子保存失败')

  const notices = []
  api.setNativeExportListener(d => notices.push(d))
  check('setNativeExportListener 安装 __wmsNativeExportNotice', typeof win.__wmsNativeExportNotice === 'function')
  win.__wmsNativeExportNotice({ ok: false, message: '保存失败' })
  win.__wmsNativeExportNotice({ ok: true, message: '已保存到下载目录：a.txt' })
  check('全局提示监听收到失败/成功各一次', notices.length === 2 && notices[0].ok === false && notices[1].ok === true)
  api.setNativeExportListener(null)
  check('清空监听后移除 __wmsNativeExportNotice', !('__wmsNativeExportNotice' in win))
}

// 普通浏览器回退
{
  delete win.WmsAndroid
  const before = anchorLog.length
  const receipt = await api.downloadBlob(new Blob(['abc'], { type: 'text/plain' }), 'browser.txt')
  check('普通浏览器：触发一次 <a download> 并 resolve handedOff（不是原生落盘确认）',
    anchorLog.length === before + 1 && anchorLog.at(-1).download === 'browser.txt' && /^blob:test:/.test(anchorLog.at(-1).href) &&
    receipt.ok === true && receipt.channel === 'browser' && receipt.handedOff === true && receipt.confirmed === false && receipt.saved === false)

  const brokenDoc = globalThis.document
  globalThis.document = { createElement () { throw new Error('dom broken') }, body: { appendChild () {} } }
  await expectReject(api.downloadBlob(new Blob(['abc']), 'x.txt'), e => e.code === 'BROWSER_DOWNLOAD_FAILED' && /下?载|DOM/.test(e.message) || e.code === 'BROWSER_DOWNLOAD_FAILED', '浏览器 createElement/click 抛异常 -> reject BROWSER_DOWNLOAD_FAILED')
  globalThis.document = brokenDoc

  const savedDoc = globalThis.document
  globalThis.document = undefined
  await expectReject(api.downloadBlob(new Blob(['abc']), 'x.txt'), e => e.code === 'BROWSER_DOWNLOAD_UNAVAILABLE', '无 document 环境 -> reject BROWSER_DOWNLOAD_UNAVAILABLE')
  globalThis.document = savedDoc
}
URL.createObjectURL = origCreate
URL.revokeObjectURL = origRevoke

// ------------------------------------------------------------
// 4. 活跃 Web 调用方：全部 await 下载辅助，成功提示只能在 Promise 完成后
// ------------------------------------------------------------
const activeCallers = [
  'src/stores/useApp.js',
  'src/mobile/MobileDailyReport.vue',
  'src/components/DailyReportDialog.vue',
  'src/components/StockCheckExportModal.vue',
  'src/components/MasterImportPanel.vue',
  'src/views/StockQuery.vue',
  'src/views/Stocktakes.vue',
  'src/views/PickLists.vue',
  'src/mobile/MobileStock.vue'
]
function unawaitedDownloadCalls (src) {
  const misses = []
  const lines = src.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue
    if (!/(?:^|[^.\w])(?:api\.)?download(?:Blob|Bytes)\s*\(/.test(line)) continue
    if (/^\s*import\s/.test(line)) continue
    if (/^\s*export\s+async\s+function\s+download(?:Blob|Bytes)\s*\(/.test(line)) continue
    if (/\bawait\s+(?:api\.)?download(?:Blob|Bytes)\s*\(/.test(line)) continue
    if (/\breturn\s+(?:await\s+)?(?:api\.)?download(?:Blob|Bytes)\s*\(/.test(line)) continue
    misses.push(`L${i + 1}: ${line.trim().slice(0, 120)}`)
  }
  return misses
}
for (const rel of activeCallers) {
  const src = read(rel)
  const misses = unawaitedDownloadCalls(src)
  check(`${rel}：所有 downloadBlob/downloadBytes 调用点都 await/return（无 fire-and-forget）`, misses.length === 0, misses.join(' | '))
}
{
  const dlg = read('src/components/DailyReportDialog.vue')
  check('DailyReportDialog：三处下载均 await，成功提示在 await 之后',
    /await downloadBlob\(new Blob\(\[one\.blob\][\s\S]{0,900}actions\.notify\('ok', doneText\.value\)/.test(dlg) &&
    /await downloadBlob\(new Blob\(\[two\.blob\][\s\S]{0,300}actions\.notify\('ok', doneText\.value\)/.test(dlg) &&
    /await downloadBlob\(new Blob\(\[out\.blob\][\s\S]{0,300}actions\.notify\('ok', doneText\.value\)/.test(dlg))
  const sc = read('src/components/StockCheckExportModal.vue')
  check('StockCheckExportModal：Excel/每页 PNG 均 await，成功提示在全部落盘后；分页失败带已保存张数',
    /await downloadBytes\([\s\S]{0,220}actions\.notify\('ok', `已导出盘点核对表（/.test(sc) &&
    /for \(let i = 0; i < pages\.length; i\+\+\)[\s\S]{0,520}await downloadBlob\([\s\S]{0,520}actions\.notify\('ok', `已导出盘点核对表图片/.test(sc) &&
    /前 \$\{i\} 张已保存/.test(sc))
  const sq = read('src/views/StockQuery.vue')
  check('StockQuery：查询结果/每页图片均 await，成功提示在落盘回执后',
    /async function exportResult[\s\S]{0,2600}await downloadBytes\([\s\S]{0,200}actions\.notify\('ok'/.test(sq) &&
    /for \(let ci = 0; ci < res\.pages\.length; ci\+\+\)[\s\S]{0,360}await downloadBlob\([\s\S]{0,420}actions\.notify\('ok', `已按当前显示元素导出/.test(sq) &&
    /前 \$\{ci\} 张已保存/.test(sq))
  const st = read('src/views/Stocktakes.vue')
  check('Stocktakes：exportTake 为 async，await 下载后才提示已导出，失败走 error',
    /async function exportTake[\s\S]{0,520}await downloadBytes\([\s\S]{0,180}actions\.notify\('ok'/.test(st) &&
    /catch \(e\) \{\s*actions\.notify\('error', `导出失败：/.test(st))
  const pl = read('src/views/PickLists.vue')
  check('PickLists：Excel/每页 PNG 均 await，成功提示在落盘回执后；失败有提示',
    /async function doExport[\s\S]{0,700}await downloadBytes\([\s\S]{0,260}actions\.notify\('ok'/.test(pl) &&
    /for \(let i = 0; i < res\.pages\.length; i\+\+\)[\s\S]{0,360}await downloadBlob\([\s\S]{0,420}actions\.notify\('ok', `已导出 \$\{res\.pages\.length\} 张图片/.test(pl) &&
    /前 \$\{i\} 张已保存/.test(pl))
  const ms = read('src/mobile/MobileStock.vue')
  check('MobileStock：逐页 await downloadBlob，全部成功后才提示已导出',
    /for \(let ci = 0; ci < res\.pages\.length; ci\+\+\)[\s\S]{0,520}await downloadBlob\([\s\S]{0,420}actions\.notify\('ok', `已导出 \$\{res\.pages\.length\} 张图片/.test(ms) &&
    /前 \$\{ci\} 张已保存/.test(ms) && !/res\.pages\.forEach/.test(ms))
  const mip = read('src/components/MasterImportPanel.vue')
  check('MasterImportPanel：模板下载/导出均 await，成功提示在回执后，失败走 error',
    /async function downloadTemplate[\s\S]{0,400}await downloadBytes\([\s\S]{0,200}actions\.notify\('ok', `\$\{def\.value\.label\}模板已下载/.test(mip) &&
    /async function exportAll[\s\S]{0,450}await downloadBytes\([\s\S]{0,200}actions\.notify\('ok', `已导出 \$\{def\.value\.label\}/.test(mip) &&
    /下载模板失败/.test(mip))
  const ua = read('src/stores/useApp.js')
  check('useApp：saveBlobToDevice await api.downloadBlob（原生确认后才走成功提示）；钩子回执由全局监听提示一次',
    /await api\.downloadBlob\(blob, name\)/.test(ua) &&
    /setNativeExportListener\(detail => \{[\s\S]{0,260}notify\('ok', detail\.message \|\| '文件已保存'\)[\s\S]{0,120}notify\('error', detail\.message \|\| '保存失败'\)/.test(ua) &&
    /const receipt = await api\.downloadBlob\(blob, name\)[\s\S]{0,120}receipt\?\.name \|\| name/.test(ua))
  const md = read('src/mobile/MobileDailyReport.vue')
  check('MobileDailyReport：只用新版 saveBase64Async + await downloadBlob；无 void saveBase64 / !== false 误判；保存中禁用按钮',
    /typeof native\.saveBase64Async === 'function'/.test(md) &&
    /await downloadBlob\(v\.blob, v\.name\)/.test(md) &&
    !/native\.saveBase64\(/.test(md) && !/!== false/.test(md) &&
    /:disabled="savingImage"/.test(md) &&
    /const msg = receipt\?\.message \|\| `已保存：\$\{receipt\?\.name \|\| v\.name\}`/.test(md) &&
    /保存失败：' \+ \(e\?\.message \|\| '未知错误'\)/.test(md) &&
    /const stillViewing = \(\) => !disposed && epoch === viewerEpoch && viewer\.value === v/.test(md))
  check('所有 src 活跃代码不再出现 void saveBase64(...) !== false 误判',
    ![...activeCallers, 'src/api/index.js'].some(rel => /saveBase64\([^\n]*\)\s*!==\s*false/.test(read(rel))))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
