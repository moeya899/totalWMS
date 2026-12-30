// v1.0.16：草稿改动对比的行为级自检。既可单独 node deploy/check-diff.mjs，
// 也由 check-cloud.mjs import 后并入 npm run check。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { snapshotView, formView, countedSnapshotView, countedFormView, diffDocument, diffSummary } =
  await import(new URL('../src/core/diff.js', import.meta.url).href)

const ctx = {
  skus: [
    { id: 1, name: '桑果汁', spec: '300ml', unit: '支', code: 'S1' },
    { id: 2, name: '纯牛奶', spec: '', unit: '盒', code: 'S2' }
  ],
  partners: [{ id: 10, name: '示例客户 A' }, { id: 11, name: '示例客户 B' }],
  locations: [{ id: 3, name: '冷库' }, { id: 4, name: '常温仓' }],
  documents: [{ id: 100, doc_no: 'RK20261203' }, { id: 101, doc_no: 'CK20261203' }]
}
const doc = (over = {}) => ({
  id: 100, doc_no: 'CK001', doc_type: 'CKD', partner_id: 10, to_loc_id: null,
  link_doc_id: null, note: '老板', version: 1,
  lines: [{ id: 1, sku_id: 1, qty_i: 1000000, qty: '100', side: '', line_loc_id: null }],
  ...over
})
const form = (over = {}) => ({
  doc_type: 'CKD', partner_id: 10, to_loc_id: '', link_doc_id: '', note: '老板',
  lines: [{ sku_id: 1, qty: '100' }],
  ...over
})
const diff = (d, f) => diffDocument(snapshotView(d, ctx), formView(f, ctx, 'CK001'))

export function runDiffChecks (check) {
  // 1. 没改动：摘要必须说「什么也没改动」
  const same = diff(doc(), form())
  check('改动对比：内容未变时 changed=false 且无条目',
    same.changed === false && same.fields.length === 0 && same.lines.length === 0)
  check('改动对比：未变时摘要为「什么也没改动」',
    diffSummary(same, 'CK001')[0].includes('什么也没改动'))

  // 2. 表头字段
  const note = diff(doc(), form({ note: '公司' }))
  check('改动对比：备注变化识别为字段改动',
    note.fields.length === 1 && note.fields[0].label === '备注' &&
    note.fields[0].before === '老板' && note.fields[0].after === '公司')

  // 3. 数量 / 往来单位 / 链接单同时改
  const multi = diff(doc(), form({ partner_id: 11, link_doc_id: 100, lines: [{ sku_id: 1, qty: '120' }] }))
  check('改动对比：数量、往来单位、链接单同时改动都能列出',
    multi.changed && multi.fields.length === 2 && multi.lines.length === 1 &&
    multi.lines[0].type === 'changed' && multi.lines[0].after.includes('120'))

  // 4. 换商品 = 删除 + 新增
  const addDel = diff(doc(), form({ lines: [{ sku_id: 2, qty: '5' }] }))
  check('改动对比：换商品报一行删除 + 一行新增',
    addDel.lines.length === 2 &&
    addDel.lines.some(l => l.type === 'removed' && l.label.includes('桑果汁')) &&
    addDel.lines.some(l => l.type === 'added' && l.label.includes('纯牛奶')))

  // 5. 同一商品两行（后端允许），删其中一行不能误报成另一行数量变化
  const two = doc({ lines: [
    { id: 1, sku_id: 1, qty_i: 1000000, qty: '100', side: '', line_loc_id: null },
    { id: 2, sku_id: 1, qty_i: 2000000, qty: '200', side: '', line_loc_id: null }
  ] })
  const delOne = diff(two, form({ lines: [{ sku_id: 1, qty: '100' }] }))
  check('改动对比：同商品多行删一行只报删除，不误报数量变化',
    delOne.lines.length === 1 && delOne.lines[0].type === 'removed' &&
    delOne.lines[0].before.includes('200'))

  // 6. 数量按 ×10000 整数比，格式差异不误报
  check('改动对比：100 与 100.0000 不算改动',
    diff(doc(), form({ lines: [{ sku_id: 1, qty: '100.0000' }] })).changed === false)

  // 7. 非调货单不显示「目标库位」差异（后端编辑时也不写这个字段）
  check('改动对比：非调货单忽略目标库位',
    diff(doc(), form({ to_loc_id: 4 })).fields.length === 0)

  // 8. 核心口径：第二次编辑的快照是第一次保存后的版本，不累积更早改动
  const afterFirstSave = doc({ note: '公司' })
  const second = diff(afterFirstSave, form({ note: '公司', lines: [{ sku_id: 1, qty: '120' }] }))
  check('改动对比：第二次编辑只报本次改动，不累积第一次的备注',
    second.fields.length === 0 && second.lines.length === 1 && second.lines[0].after.includes('120'))

  // 9. 盘点单实盘数
  const pdd = doc({ doc_type: 'PDD', lines: [{
    id: 7, sku_id: 1, qty_i: 0, qty: '0', book_qty_i: 500000, book_qty: '50',
    counted_qty_i: null, counted_qty: null, side: '', line_loc_id: null
  }] })
  const pddDiff = diffDocument(countedSnapshotView(pdd, ctx), countedFormView(pdd, { 7: '48' }, ctx))
  check('改动对比：盘点单实盘数「50 → 48」被识别',
    pddDiff.lines.length === 1 && pddDiff.lines[0].before.includes('50') && pddDiff.lines[0].after.includes('48'))
  check('改动对比：盘点单未录时界面预填账面数，直接保存不误报改动',
    diffDocument(countedSnapshotView(pdd, ctx), countedFormView(pdd, { 7: '50' }, ctx)).changed === false)
  check('改动对比：盘点单实盘数被清空也算改动',
    diffDocument(countedSnapshotView(pdd, ctx), countedFormView(pdd, { 7: '' }, ctx)).lines[0]?.after === '未录')

  // 10. 变动列：按「本次 - 上一次」显示差值
  const lineOf = (beforeQtyI, beforeQty, afterQty) => diff(
    doc({ lines: [{ id: 1, sku_id: 1, qty_i: beforeQtyI, qty: beforeQty, side: '', line_loc_id: null }] }),
    form({ lines: [{ sku_id: 1, qty: afterQty }] })).lines[0]
  check('改动对比：变动列 20 → 30 显示 +10',
    lineOf(200000, '20', '30').delta === '+10')
  check('改动对比：变动列 30 → 20 显示 -10',
    lineOf(300000, '30', '20').delta === '-10')
  check('改动对比：新增行变动为 +全额，删除行变动为 -全额',
    addDel.lines.find(l => l.type === 'added')?.delta === '+5' &&
    addDel.lines.find(l => l.type === 'removed')?.delta === '-100')

  // 11. 源码契约：两个保存入口都必须先弹窗再写库
  const vue = fs.readFileSync(path.join(ROOT, 'src/views/Documents.vue'), 'utf8')
  const submitFn = vue.slice(vue.indexOf('async function submit'), vue.indexOf('async function act'))
  check('改动对比：单据草稿保存先弹窗再写库；盘点单在单据页只读，不再保留 saveCounted',
    /askDiff\(result/.test(submitFn) &&
    submitFn.indexOf('askDiff(result') < submitFn.indexOf('actions.updateDoc') &&
    !/async function saveCounted/.test(vue) &&
    !/<DocDetailLines[^>]*editable-counted/.test(vue))
  check('改动对比：进入编辑时固快照，弹窗 Teleport 到 body；盘点单仅在工作台维护',
    /editSnapshot\.value = snapshotView\(d, viewCtx\(\)\)/.test(vue) &&
    !/countedSnapshot/.test(vue) &&
    /<Teleport to="body">[\s\S]*diff-mask/.test(vue))
  check('改动对比：旧值深灰无删除线，新增行横线红色，两张表都有变动列',
    /\.diff-old \{ color: var\(--muted\); \}/.test(vue) &&
    /\.diff-none \{ color: var\(--red\); \}/.test(vue) &&
    !/line-through/.test(vue) &&
    (vue.match(/<th>变动<\/th>/g) || []).length === 2 &&
    /l\.type === 'added' \? 'diff-none' : 'diff-old'/.test(vue))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let ok = 0, fail = 0
  runDiffChecks((name, cond, extra = '') => {
    if (cond) { ok++; console.log('  PASS  ' + name + (extra ? ' — ' + extra : '')) }
    else { fail++; console.log('  FAIL  ' + name + (extra ? ' — ' + extra : '')) }
  })
  console.log(`\n结果：${ok} 通过 / ${fail} 失败`)
  if (fail) process.exitCode = 1
}
