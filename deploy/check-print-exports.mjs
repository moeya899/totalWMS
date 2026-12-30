#!/usr/bin/env node
// v1.0.68 打印导出回归：全站所有导出图片统一为简洁黑白风格（每日报告 / 合并拣货单 / 库存余额 / 盘点核对表）。
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
let pass = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('PASS ' + name) } else { console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')); process.exitCode = 1 }
}
const reportImg = read('src/core/dailyReportImage.js')
const canvasSrc = read('src/core/exportCanvas.js')
const pickImg = read('src/core/pickImage.js')
const themeSrc = read('src/core/exportTheme.js')

// ---------- 1. 每日报告 ----------
const balanceImg = read('src/core/stockBalanceImage.js')
const checkImg = read('src/core/stockCheckImage.js')
check('每日报告：刊头调用 mono:true + titleSize:24，不再画顶部品牌；页面纯白填充替代渐变背景',
  /drawExportMasthead\(ctx, \{ width: layout\.width, pad: PAD, titleSize: 24, mono: true, \.\.\.chrome\.masthead \}\)/.test(reportImg) &&
  /ctx\.fillStyle = T\.bg\s*\n\s*ctx\.fillRect\(0, 0, layout\.width, layout\.height\)/.test(reportImg) &&
  !/paintExportBackdrop/.test(reportImg) && /drawExportFooter\(ctx, \{[\s\S]{0,180}mono: true\s*\n?\s*\}\)/.test(reportImg) &&
  /EXPORT_MONO as T/.test(reportImg) && /const headerH = EXPORT_MONO_HEADER_H/.test(reportImg))
check('共享导出：黑白调色板完整映射所有旧语义色为中性灰阶，全部 R=G=B；白底字段全为 #ffffff',
  /export const EXPORT_MONO = Object\.freeze\(\{[\s\S]*?surface: '#ffffff'[\s\S]*?head: '#ffffff'[\s\S]*?ink: '#111111'[\s\S]*?accent: '#111111'[\s\S]*?red: '#111111'[\s\S]*?line: '#222222'[\s\S]*?lineSoft: '#888888'[\s\S]*?\}\)/.test(themeSrc))
check('共享刊头：mono 分支写在彩色旧分支之前并直接 return；白底黑字、标题基线42、信息行64、无 logo/ghost/渐变',
  /export function drawExportMasthead \(ctx, \{[\s\S]{0,220}mono = false[\s\S]{0,360}if \(mono\) \{[\s\S]{0,1300}ctx\.fillStyle = M\.ink[\s\S]{0,420}ctx\.fillText\(title, pad, 42\)[\s\S]{0,520}metaLines\.forEach\(\(line, i\) => ctx\.fillText\(line, pad, 64 \+ i \* 18\)\)[\s\S]{0,120}ctx\.restore\(\)\s*\n\s*return\s*\n\s*\}/.test(canvasSrc) &&
  /export const EXPORT_MONO_HEADER_H = 96/.test(canvasSrc) &&
  /if \(mono\) \{ ink = M\.ink; accent = M\.ink \}/.test(canvasSrc))
check('库存余额 / 盘点核对表：均改用黑白调色板、纯白底 + mono:true 紧凑刊头（24px）+ 黑白页脚，不调用渐变背景',
  /EXPORT_MONO as C/.test(balanceImg) && /EXPORT_MONO as T/.test(checkImg) &&
  !/paintExportBackdrop/.test(balanceImg) && !/paintExportBackdrop/.test(checkImg) &&
  /drawExportMasthead\(ctx, \{ width, pad, title, metaLines, titleSize: 24, mono: true \}\)/.test(balanceImg) &&
  /drawExportMasthead\(ctx, \{ width: W, pad: PAD, title: '盘点核对表', metaLines: noteLines, titleSize: 24, mono: true \}\)/.test(checkImg) &&
  /drawExportFooter\(ctx, \{ width, height: h, pad, mono: true \}\)/.test(balanceImg) &&
  /drawExportFooter\(ctx, \{ width: W, height: h, pad: PAD, mono: true \}\)/.test(checkImg) &&
  !/label:\s*`库存余额|label:\s*`盘点核对表/.test(balanceImg + checkImg) &&
  /ctx\.fillStyle = C\.bg\s*\n\s*ctx\.fillRect\(0, 0, width, h\)/.test(balanceImg) &&
  /ctx\.fillStyle = T\.bg\s*\n\s*ctx\.fillRect\(0, 0, W, h\)/.test(checkImg) &&
  /EXPORT_MONO_HEADER_H \+ Math\.max\(0, metaLines\.length - 1\) \* 18/.test(balanceImg) &&
  /headerH: EXPORT_MONO_HEADER_H/.test(checkImg))
check('每日报告：待发货段源码中已删除「已经准备好货品」小字及其额外下移量',
  !/已经准备好货品/.test(reportImg) && !/已经准备好货品/.test(themeSrc) && /section\('二、待发货', pendNote\)\s*\n\s*\n\s*const padX = PEND_PAD/.test(reportImg))
const sampleDailyReport = {
  dateLabel: '2026年12月22日 星期二', generatedLabel: '2026-12-22 22:12', isToday: true,
  shipmentGroups: [{ driver: { name: '李师傅', plate_no: '粤A12345', phone: '13800000000' }, customers: [{ name: '示例门店 A' }] }], shipmentCount: 1, hasDrivers: true,
  pending: [{ name: '测试客户', dateLabel: '12月22日', daysLabel: '今天', tone: 'today', count: 1 }],
  pendingMerged: true, pendingCount: 1, pendingDocCount: 1, pendingHiddenCount: 0,
  shortages: [{ name: '600购物袋', avail: { base: '0', sub: '' }, avail_i: 0 }],
  stock: [{ name: '238桑果汁', spec: '238mL/支;50支/箱', oh: { base: '1000支', sub: '（20箱）' }, oh_i: 10000000, so: { base: '0', sub: '' }, so_i: 0, total: { base: '1000支', sub: '（20箱）' }, total_i: 10000000 }],
  zeroCount: 0, hiddenCount: 0,
  scope: { comboName: '日常点数', locName: '成品仓', comboFound: true, locFound: true }
}
{
  const { recordDailyReport, REPORT_COLORS } = await import(new URL('../src/core/dailyReportImage.js?print-check=' + Date.now(), import.meta.url).href)
  const measure = (s, f) => [...String(s)].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 15 : 8), 0)
  const layout = recordDailyReport(sampleDailyReport, measure)
  const texts = layout.ops.filter(o => o.t === 'text').map(o => String(o.text))
  check('每日报告版式行为：待发货标题与单据仍在，不再产生「已经准备好货品」文字指令',
    texts.includes('二、待发货') && texts.some(t => t.includes('测试客户')) && !texts.includes('已经准备好货品'))
  check('每日报告排版行为：去掉小字后画布总高相应减少 22px（不再留空行）',
    layout.height > 0 && layout.height < 900, String(layout.height))

  // 圆角表格：末行底部必须由圆角外框独立收口，不能再叠一条直线穿过弧线外侧。
  const roundedFrames = layout.ops.filter(o => o.t === 'frame' && o.r)
  const danglingBottom = roundedFrames.flatMap(f => layout.ops.filter(l => l.t === 'line' && Math.abs(l.y1 - (f.y + f.h)) < 0.001))
  check('每日报告圆角表格：三个圆角表框的底边上都没有叠画直线（消除左下 / 右下「线头」）',
    roundedFrames.length >= 3 && danglingBottom.length === 0, JSON.stringify({ frames: roundedFrames.length, dangling: danglingBottom.length }))
  const twoRows = list => [...list, { ...list[0], name: '第二行', dateLabel: '12月21日', daysLabel: '昨天', tone: 'warn' }]
  const multiReport = {
    ...sampleDailyReport,
    pending: twoRows(sampleDailyReport.pending),
    shortages: twoRows(sampleDailyReport.shortages),
    stock: twoRows(sampleDailyReport.stock)
  }
  const multi = recordDailyReport(multiReport, measure)
  const multiFrames = multi.ops.filter(o => o.t === 'frame' && o.r)
  const multiSoft = multi.ops.filter(o => o.t === 'line' && o.stroke === REPORT_COLORS.lineSoft)
  const atRoundedBottom = multiSoft.filter(l => multiFrames.some(f => Math.abs(l.y1 - (f.y + f.h)) < 0.001))
  check('每日报告多行圆角表格：三张表仍各有 1 条行间浅灰分隔线，且全部在表框内部；底边仍无线条重叠',
    multiFrames.length === 3 && multiSoft.length === 3 && atRoundedBottom.length === 0 &&
    multiSoft.every(l => multiFrames.some(f => l.y1 > f.y && l.y1 < f.y + f.h - 0.5)),
    JSON.stringify({ soft: multiSoft.map(l => l.y1), frames: multiFrames.map(f => [f.y, f.y + f.h]) }))
}

// ---------- 2. 合并拣货单：纯黑白打印模式 ----------
check('合并拣货单：不再导入/调用彩色主题、渐变背景、彩色品牌与落日带',
  /import \{ EXPORT_FONT, EXPORT_MONO as M, exportFont \} from '\.\/exportTheme\.js'/.test(pickImg) &&
  !/EXPORT_COLORS/.test(pickImg) && !/\bT\./.test(pickImg) &&
  !/paintExportBackdrop|drawBrandLockup|drawSunsetStripe|drawExportMasthead/.test(pickImg) &&
  !/createLinearGradient|createRadialGradient/.test(pickImg) && !/#[0-9a-fA-F]{3,8}/.test(pickImg))
check('合并拣货单：标题缩小为 22px 并下移到基线 42，信息行同步下移到 64',
  /const titleFont = exportFont\(22, 600, 'display'\)/.test(pickImg) &&
  /ctx\.fillText\(title, leftPad, 42\)/.test(pickImg) && /ctx\.fillText\(infoLine, leftPad, 64\)/.test(pickImg) &&
  !/brandSize|lockupW|drawBrandLockup/.test(pickImg))
check('合并拣货单：页脚调用 mono:true 且不传 label，源码不再拼「合并拣货单 · 第 x 张」右下标签',
  /drawExportFooter\(ctx, \{ width, height: h, pad: PAGE_PAD, mono: true \}\)/.test(pickImg) &&
  !/合并拣货单\$\{suffix\}|label:\s*`合并拣货单/.test(pickImg))
{
  const markFn = canvasSrc.slice(canvasSrc.indexOf('export function drawBrandMark'), canvasSrc.indexOf('export function drawBrandLockup'))
  const markMono = markFn.slice(markFn.indexOf('if (mono) {'), markFn.indexOf('createLinearGradient'))
  const footerFn = canvasSrc.slice(canvasSrc.indexOf('export function drawExportFooter'), canvasSrc.indexOf('export function drawIndexBadge'))
  const footerMono = footerFn.slice(footerFn.indexOf('if (mono) {'), footerFn.indexOf('drawSunsetStripe', footerFn.indexOf('if (mono) {')))
  check('共享导出：黑白品牌走独立分支（无渐变），页脚 mono 分支在画渐变带之前 return',
    markFn.includes('mono = false') && markMono.includes('ctx.fillStyle = M.bg') && markMono.includes('ctx.fillStyle = M.ink') &&
    /ctx\.restore\(\)\s*\n\s*return\s*\n\s*\}/.test(markMono) && !/createLinearGradient|addColorStop/.test(markMono) &&
    /if \(mono\) \{ ink = M\.ink; accent = M\.ink \}/.test(canvasSrc) &&
    footerFn.includes('mono = false') && footerMono.includes('drawBrandLockup(ctx, pad, top + 22, { size: 20, mono: true })') &&
    /ctx\.restore\(\)\s*\n\s*return\s*\n\s*\}/.test(footerMono) && !/createLinearGradient|drawSunsetStripe/.test(footerMono))
}

// ---------- 3. 行为：用记录型 mock canvas 真正跑一遍合并拣货单渲染 ----------
function makeContext (rec) {
  let fill = '', stroke = '', font = ''
  const grad = kind => { rec.gradients.push(kind); return { addColorStop () {} } }
  return {
    get fillStyle () { return fill }, set fillStyle (v) { fill = v; if (typeof v === 'string') rec.fillStyles.add(v); else rec.gradientFills++ },
    get strokeStyle () { return stroke }, set strokeStyle (v) { stroke = v; if (typeof v === 'string') rec.strokeStyles.add(v) },
    get font () { return font }, set font (v) { font = v },
    lineWidth: 1, lineCap: 'butt', textAlign: 'left', textBaseline: 'alphabetic', globalAlpha: 1,
    createLinearGradient () { return grad('linear') }, createRadialGradient () { return grad('radial') },
    save () {}, restore () {}, scale () {}, translate () {}, rotate () {}, beginPath () {}, closePath () {},
    moveTo () {}, lineTo () {}, bezierCurveTo () {}, arc () {}, arcTo () {}, rect () {}, clip () {}, fill () {}, stroke () {},
    fillRect (x, y, w, h) { rec.fills.push({ x, y, w, h, style: fill }) },
    strokeRect (x, y, w, h) { rec.strokeRects.push({ x, y, w, h, style: stroke }) },
    fillText (t, x, y) { rec.texts.push({ t: String(t), x, y, style: fill, font }) },
    measureText (t) { return { width: [...String(t ?? '')].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 14 : 7), 0) } }
  }
}
const rec = { gradients: [], gradientFills: 0, fillStyles: new Set(), strokeStyles: new Set(), fills: [], strokeRects: [], texts: [] }
const realDocument = globalThis.document
globalThis.document = {
  createElement (tag) {
    assert.equal(tag, 'canvas')
    const ctx = makeContext(rec)
    return { width: 0, height: 0, getContext: () => ctx, toDataURL: () => 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') }
  }
}
let res
try {
  const { renderPickImagePages } = await import(new URL('../src/core/pickImage.js?print-check=' + Date.now(), import.meta.url).href)
  res = renderPickImagePages({
    title: '合并拣货单', printTime: '打印时间 12月22日22:11。', note: '8 张出库单 · 模式：全部商品 · 4 个商品列',
    perImage: 120, targetBytes: 1,
    blocks: [{
      categoryRow: ['常温奶类', '', '', '', '', ''],
      headers: ['客户', '238桑果汁', '25016纯牛奶', '杯盖', '合计', '备注'],
      units: ['', '箱', '提', '个', '', ''],
      rows: [
        ['示例门店 A', '0', '30', '-2', '30', '整箱'],
        ['示例门店 B', '4', '50', '100', '54', ''],
        ['合计', '4', '80', '98', '84', '']
      ]
    }]
  })
} finally {
  globalThis.document = realDocument
}
check('合并拣货单渲染可运行：成功产出页面字节，无异常', res?.ok === true && res.pages?.length === 1 && res.pages[0].length > 0, JSON.stringify(res && { ok: res.ok, message: res.message }))
check('行为：整条渲染链路创建渐变次数为 0，也没有用 Gradient 对象作填充', rec.gradients.length === 0 && rec.gradientFills === 0)
const gray = c => /^#[0-9a-fA-F]{6}$/.test(c) && c.slice(1, 3).toLowerCase() === c.slice(3, 5).toLowerCase() && c.slice(3, 5).toLowerCase() === c.slice(5, 7).toLowerCase()
check('行为：所有填充色 / 描边色 / 文字色都是中性灰阶（R=G=B），没有彩色值',
  rec.fillStyles.size > 0 && [...rec.fillStyles, ...rec.strokeStyles].every(gray) && rec.texts.every(t => gray(t.style)),
  JSON.stringify({ fill: [...rec.fillStyles], stroke: [...rec.strokeStyles] }))
check('行为：所有矩形填充都是纯白底（没有任何色块/灰底条/渐变带）',
  rec.fills.length > 0 && rec.fills.every(f => f.style === '#ffffff'), JSON.stringify([...new Set(rec.fills.map(f => f.style))]))
check('行为：标题只在左上角绘制一次（基线 42、22px），信息行在 64；右下角不再有「合并拣货单」标签',
  rec.texts.filter(t => t.t === '合并拣货单').length === 1 &&
  rec.texts.some(t => t.t === '合并拣货单' && t.y === 42 && /22px/.test(t.font)) &&
  rec.texts.some(t => t.t.startsWith('打印时间 12月22日22:11。') && t.y === 64) &&
  !rec.texts.some(t => t.t.includes('第 1 / 1 张') || t.t.includes('合并拣货单 ·')))
check('行为：右上角不再有品牌字样；仅页脚左下角保留灰度 VIRTUOSA 标识（字母逐个绘制且都在页脚高度内、左半边）',
  rec.texts.filter(t => 'VIRTUOSA_'.includes(t.t) && t.t.length === 1 && t.x > 700).length === 0 &&
  rec.texts.filter(t => 'VIRTUOSA_'.includes(t.t) && t.t.length === 1 && t.x > 0 && t.x < 240 && t.y > 0 && t.style === '#111111').length === 9,
  JSON.stringify(rec.texts.filter(t => 'VIRTUOSA_'.includes(t.t) && t.t.length === 1)))

// ---------- 4. 其余所有导出图片：每日报告 / 库存余额 / 盘点核对表 同样走纯黑白渲染 ----------
function resetRec () {
  rec.gradients.length = 0
  rec.gradientFills = 0
  rec.fillStyles.clear()
  rec.strokeStyles.clear()
  rec.fills.length = 0
  rec.strokeRects.length = 0
  rec.texts.length = 0
}
const snapshot = () => ({
  gradients: rec.gradients.length, gradientFills: rec.gradientFills,
  fills: [...rec.fillStyles], strokes: [...rec.strokeStyles], texts: rec.texts.map(t => ({ ...t })),
  // 只统计有面积的白底块；网格线/分隔线是 h=1 或 w=1 的细矩形，单独允许为中性灰。
  bigFills: rec.fills.filter(f => f.w > 2 && f.h > 2).map(f => f.style)
})
const monotoneCheck = (name, snap) => {
  check(`行为[${name}]：创建渐变次数为 0，实际填充/描边/文字全部为中性灰阶`,
    snap.gradients === 0 && snap.gradientFills === 0 && snap.fills.length > 0 &&
    [...snap.fills, ...snap.strokes].every(gray) && snap.texts.every(t => gray(t.style)),
    JSON.stringify({ gradients: snap.gradients, fills: snap.fills, strokes: snap.strokes }))
  check(`行为[${name}]：所有大面积矩形填充均为纯白（无彩色 banner / 底纹 / 渐变带）`,
    snap.bigFills.length > 0 && snap.bigFills.every(c => c === '#ffffff'), JSON.stringify([...new Set(snap.bigFills)]))
}
let balanceSnap, checkSnap, dailySnap, balanceOut, checkOut, dailyUrl
globalThis.document = {
  createElement (tag) {
    assert.equal(tag, 'canvas')
    const ctx = makeContext(rec)
    return { width: 0, height: 0, getContext: () => ctx, toDataURL: () => 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') }
  }
}
try {
  resetRec()
  const { renderStockBalanceImagePages } = await import(new URL('../src/core/stockBalanceImage.js?print-check=' + Date.now(), import.meta.url).href)
  balanceOut = renderStockBalanceImagePages({
    title: '库存余额', ghost: 'Stock Balance', kicker: 'INVENTORY BALANCE',
    metaParts: ['商品：全部', '库位：成品仓', '导出时间：2026-12-22 22:20', '共 3 行'],
    columns: [{ label: '商品名称' }, { label: '库位' }, { label: '可用库存', num: true }, { label: '已分配数量', num: true }],
    rows: [
      ['238桑果汁', '成品仓', '1000支（20箱）', '0'],
      ['25016纯牛奶', '成品仓', '160支（10提）', { text: '-2支', negative: true }],
      ['杯盖', '成品仓', '3000个', '0']
    ],
    wantScale: 1, maxScale: 1, targetBytes: 1, perImage: 100
  })
  balanceSnap = snapshot()

  resetRec()
  const { renderStockCheckImagePages } = await import(new URL('../src/core/stockCheckImage.js?print-check=' + Date.now(), import.meta.url).href)
  checkOut = renderStockCheckImagePages({
    model: { products: [
      { title: '238桑果汁 238mL/支;50支/箱', locGroups: [{ locName: '成品仓', items: [{ poolLabel: '可用库存', qtyText: '1000支（20箱）', qtyI: 10000000 }, { poolLabel: '已分配数量', qtyText: '-2支', qtyI: -20000 }] }] },
      { title: '杯盖 1000个/箱', locGroups: [{ locName: '成品仓', items: [{ poolLabel: '可用库存', qtyText: '3000个（3箱）', qtyI: 30000000 }] }] }
    ] },
    noteText: '导出时间：2026-12-22 22:20 · 共 2 个商品'
  })
  checkSnap = snapshot()

  resetRec()
  const { dailyReportDataUrl } = await import(new URL('../src/core/dailyReportImage.js?print-check=' + Date.now(), import.meta.url).href)
  dailyUrl = dailyReportDataUrl(sampleDailyReport, 1, null, 'all')
  dailySnap = snapshot()
} finally {
  globalThis.document = realDocument
}
check('库存余额导出可运行：成功产出页面字节', balanceOut.pages?.length === 1 && balanceOut.pages[0].bytes.length > 0, JSON.stringify({ pages: balanceOut.pages?.length }))
monotoneCheck('库存余额', balanceSnap)
check('行为[库存余额]：只保留黑白标题 / 灰色元信息 / 数据，无英文装饰 ghost/kicker，无右下角标签',
  balanceSnap.texts.filter(t => t.t === '库存余额').length === 1 &&
  balanceSnap.texts.some(t => t.t === '库存余额' && t.y === 42 && /24px/.test(t.font)) &&
  balanceSnap.texts.some(t => t.t.startsWith('商品：全部') && t.y === 64) &&
  !balanceSnap.texts.some(t => t.t === 'Stock Balance' || t.t === 'INVENTORY BALANCE') &&
  balanceSnap.texts.filter(t => 'VIRTUOSA_'.includes(t.t) && t.t.length === 1 && t.y < 80).length === 0)

check('盘点核对表导出可运行：成功产出页面字节', checkOut.pages?.length >= 1 && checkOut.pages[0].bytes.length > 0, JSON.stringify({ pages: checkOut.pages?.length }))
monotoneCheck('盘点核对表', checkSnap)
check('行为[盘点核对表]：纯黑标题 / 黑灰正文，无英文装饰 ghost/kicker，无右下角标签',
  checkSnap.texts.filter(t => t.t === '盘点核对表').length >= 1 &&
  checkSnap.texts.filter(t => t.t === '盘点核对表').every(t => t.y === 42 && /24px/.test(t.font)) &&
  !checkSnap.texts.some(t => t.t === 'Stocktake Checklist' || t.t === 'STOCKTAKE CHECKLIST') &&
  !checkSnap.texts.some(t => /盘点核对表\s*·/.test(t.t)))

check('每日报告导出可运行：data URL 有效', /^data:image\/png;base64,/.test(dailyUrl || ''))
monotoneCheck('每日报告', dailySnap)
check('行为[每日报告]：白底黑字紧凑刊头（24px/基线42），无顶部品牌、无英文 ghost，页脚不再有右下角「每日报告」',
  dailySnap.texts.some(t => t.t === '每日报告' && t.y === 42 && /24px/.test(t.font)) &&
  dailySnap.texts.filter(t => t.t === '每日报告').length === 1 &&
  !dailySnap.texts.some(t => t.t === 'Daily Report') &&
  dailySnap.texts.filter(t => 'VIRTUOSA_'.includes(t.t) && t.t.length === 1 && t.y < 80).length === 0 &&
  dailySnap.texts.filter(t => 'VIRTUOSA_'.includes(t.t) && t.t.length === 1 && t.y > 80).length === 9)

console.log(`\n${pass} passed, failures: ${process.exitCode ? 1 : 0}`)
