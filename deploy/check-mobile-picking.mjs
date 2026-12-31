#!/usr/bin/env node
// 手机端拣货模式回归：无数据库、无外网。
// 覆盖：SFC 编译、确认弹窗分支、合并拣货、「出货时拣」优先与类别分组、
//       双单位文案、滑动解锁、同步本地持久化/恢复、仅手机端与 Android 原子存储桥。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ANDROID_ROOT = path.resolve(ROOT, 'warehouse-cloud-android')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const readAndroid = rel => fs.readFileSync(path.join(ANDROID_ROOT, rel), 'utf8')

const {
  SHIP_PICK_COMBO_NAME, PICK_CONFIRMED_MESSAGE, PICK_MERGE_MESSAGE,
  canPickDocument, findOtherUnconfirmedDocs, pickPromptFor, pickQtyDisplay,
  pickWorkText, completionPrompt, completionTable, COMPLETION_TITLE, summarizePickQty, buildPickSession
} = await import(pathToFileURL(path.join(ROOT, 'src/core/mobilePicking.js')).href)
const {
  PICK_STATE_KEY, PICK_STATE_VERSION, MAX_PICK_STATE_BYTES,
  emptyPickState, normalizePickState, parsePickState, loadPickState, savePickState,
  activatePickSession, markPickItem, clearActivePickSession, resetPickSession,
  pickNamespaceKey, namespaceOf
} = await import(pathToFileURL(path.join(ROOT, 'src/core/mobilePickStore.js')).href)

let pass = 0
let fail = 0
function check (name, ok, detail = '') {
  if (ok) { pass++; console.log('PASS ' + name) }
  else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

// ------------------------------------------------------------
// 1. SFC 编译
// ------------------------------------------------------------
for (const rel of ['src/mobile/MobileDocs.vue', 'src/mobile/MobilePickMode.vue']) {
  const source = read(rel)
  const { descriptor, errors } = parse(source, { filename: rel })
  let ok = errors.length === 0 && !!descriptor.template
  let detail = errors.map(String).join('; ')
  try {
    const script = compileScript(descriptor, { id: rel })
    const tpl = compileTemplate({
      source: descriptor.template.content,
      filename: rel,
      id: rel,
      compilerOptions: { bindingMetadata: script.bindings }
    })
    if (tpl.errors.length) { ok = false; detail = tpl.errors.map(String).join('; ') }
  } catch (e) { ok = false; detail = e.message }
  check(`SFC 编译通过：${rel}`, ok, detail)
}

// ------------------------------------------------------------
// 2. 领域纯函数夹具
// ------------------------------------------------------------
const categories = [
  { id: 1, name: '常温奶类' }, { id: 2, name: '米类' },
  { id: 3, name: '面条类' }, { id: 4, name: '包材类' }
]
const skus = [
  { id: 1, name: '300桑果汁', spec: '300mL/支;10支/提', unit: '支', work_unit: '提', pack_ratio: 10, category_id: 1 },
  { id: 2, name: '25016纯牛奶', spec: '250mL/支;16支/提', unit: '支', work_unit: '提', pack_ratio: 16, category_id: 1 },
  { id: 3, name: '细条', spec: '2000g/盒', unit: '盒', work_unit: '', pack_ratio: 1, category_id: 3 },
  { id: 4, name: '环保袋', spec: '50个/扎', unit: '个', work_unit: '', pack_ratio: 1, category_id: 4 },
  { id: 5, name: '白杯', spec: '500个/箱', unit: '个', work_unit: '箱', pack_ratio: 500, category_id: 4 },
  { id: 6, name: '275茶油', spec: '275mL/瓶', unit: '瓶', work_unit: '', pack_ratio: 1, category_id: 2 }
]
const locations = [{ id: 1, name: '成品仓' }, { id: 2, name: '暂存仓' }]
const combos = [{ id: 1, name: '日常点数', sku_ids: [1, 2] }, { id: 2, name: '出货时拣', sku_ids: [5, 2, 6] }]
const docs = [
  {
    id: 101, doc_no: 'CKD-101', doc_type: 'CKD', type_label: '出库单', status: 'draft', status_label: '待确认',
    partner_id: 7, partner_kind: 'customer', partner_name: '测试客户', loc_id: 1,
    created_at: '2026-12-24T01:00:00Z', created_at_text: '2026-12-24 09:00:00',
    lines: [
      { sku_id: 1, qty_i: 1000000 }, { sku_id: 2, qty_i: 3200000 },
      { sku_id: 4, qty_i: 150000 }, { sku_id: 5, qty_i: 10000000 }
    ]
  },
  {
    id: 100, doc_no: 'CKD-100', doc_type: 'CKD', type_label: '出库单', status: 'draft', status_label: '待确认',
    partner_id: 7, partner_kind: 'customer', partner_name: '测试客户', loc_id: 2,
    created_at: '2026-12-23T01:00:00Z', created_at_text: '2026-12-23 09:00:00',
    lines: [
      { sku_id: 1, qty_i: 500000 }, { sku_id: 2, qty_i: 1600000 },
      { sku_id: 3, qty_i: 30000 }, { sku_id: 6, qty_i: 300000 }
    ]
  },
  {
    id: 102, doc_no: 'CKD-102', doc_type: 'CKD', type_label: '出库单', status: 'draft', status_label: '待确认',
    partner_id: 8, partner_kind: 'customer', partner_name: '另一客户', loc_id: 1,
    created_at: '2026-12-24T02:00:00Z', created_at_text: '2026-12-24 10:00:00',
    lines: [{ sku_id: 1, qty_i: 10000 }]
  },
  {
    id: 103, doc_no: 'CKD-103', doc_type: 'CKD', type_label: '出库单', status: 'confirmed', status_label: '已确认',
    partner_id: 7, partner_kind: 'customer', partner_name: '测试客户', loc_id: 1,
    created_at: '2026-12-22T01:00:00Z', created_at_text: '2026-12-22 09:00:00',
    lines: [{ sku_id: 1, qty_i: 100000 }]
  },
  {
    id: 104, doc_no: 'PDD-104', doc_type: 'PDD', type_label: '盘点单', status: 'draft', status_label: '待确认',
    partner_id: 7, partner_kind: 'customer', partner_name: '测试客户', loc_id: 1,
    created_at: '2026-12-24T03:00:00Z', created_at_text: '2026-12-24 11:00:00', lines: []
  },
  {
    id: 105, doc_no: 'RKD-105', doc_type: 'RKD', type_label: '入库单', status: 'draft', status_label: '待确认',
    partner_id: 9, partner_kind: 'supplier', partner_name: '测试供应商', loc_id: 1,
    created_at: '2026-12-24T04:00:00Z', created_at_text: '2026-12-24 12:00:00', lines: [{ sku_id: 3, qty_i: 50000 }]
  },
  {
    id: 106, doc_no: 'RKD-106', doc_type: 'RKD', type_label: '入库单', status: 'draft', status_label: '待确认',
    partner_id: 9, partner_kind: 'supplier', partner_name: '测试供应商', loc_id: 1,
    created_at: '2026-12-24T05:00:00Z', created_at_text: '2026-12-24 13:00:00', lines: [{ sku_id: 4, qty_i: 10000 }]
  },
  {
    id: 107, doc_no: 'CKD-107', doc_type: 'CKD', type_label: '出库单', status: 'suspended', status_label: '已悬置',
    partner_id: 8, partner_kind: 'customer', partner_name: '另一客户', loc_id: 1,
    created_at: '2026-12-24T06:00:00Z', created_at_text: '2026-12-24 14:00:00', lines: []
  },
  {
    id: 108, doc_no: 'CKD-108', doc_type: 'CKD', type_label: '出库单', status: 'voided', status_label: '已作废',
    partner_id: 8, partner_kind: 'customer', partner_name: '另一客户', loc_id: 1,
    created_at: '2026-12-24T07:00:00Z', created_at_text: '2026-12-24 15:00:00', lines: []
  }
]
const byId = id => docs.find(doc => doc.id === id)
const pickContext = {
  documents: docs, skus, locations, categories, combos
}

// ------------------------------------------------------------
// 3. 入口条件与精确提示文案
// ------------------------------------------------------------
check('可拣货范围（整改后仅 CKD）：待确认/已确认出库单可拣；RKD/PDD/悬置/作废不可拣',
  canPickDocument(byId(101)) && canPickDocument(byId(103)) && !canPickDocument(byId(105)) &&
  !canPickDocument(byId(104)) && !canPickDocument(byId(107)) && !canPickDocument(byId(108)))
check('确认状态精确提示文案', PICK_CONFIRMED_MESSAGE === '该单据已经确认，还重新拣货吗？')
check('合并提示文案', PICK_MERGE_MESSAGE === '该客户还有其他的未确认单据，合并拣货吗？')
check('已确认单据：只提示重新拣货，不提示合并',
  pickPromptFor(byId(103), docs)?.kind === 'confirmed' &&
  pickPromptFor(byId(103), docs)?.merge === false &&
  pickPromptFor(byId(103), docs)?.message === '该单据已经确认，还重新拣货吗？')
const mergePrompt = pickPromptFor(byId(101), docs)
check('未确认且有同客户其他未确认单据：提示合并，只纳入同客户草稿（排除已确认/PDD/他客户）',
  mergePrompt?.kind === 'merge' && mergePrompt?.merge === true &&
  mergePrompt.message === '该客户还有其他的未确认单据，合并拣货吗？' &&
  mergePrompt.otherDocs.length === 1 && mergePrompt.otherDocs[0].id === 100)
check('findOtherUnconfirmedDocs 只返回同客户未确认普通单据并按开单时间升序',
  findOtherUnconfirmedDocs(byId(101), docs).map(doc => doc.id).join(',') === '100')
check('未确认但无同客户其他未确认单：不弹窗直接开始',
  pickPromptFor(byId(102), docs)?.kind === 'start' && pickPromptFor(byId(102), docs)?.merge === false)
check('入库单 RKD 不再进入拣货：即使草稿也不弹合并、不生成会话',
  pickPromptFor(byId(105), docs) === null && buildPickSession({ ...pickContext, docIds: [105], targetId: 105 }) === null)
check('非可拣单据返回 null', pickPromptFor(byId(104), docs) === null)

// ------------------------------------------------------------
// 4. 双单位 / 对话框文案 / 合计
// ------------------------------------------------------------
const juice = skus[0]
const juice100 = pickQtyDisplay(1000000, juice)
check('数量展示：100 支（10 提）', juice100.base === '100支' && juice100.work === '10提' && juice100.text === '100支（10提）')
check('完成拣货对话框标题固定为「将以下商品完成拣货吗？」',
  completionPrompt() === '将以下商品完成拣货吗？' && COMPLETION_TITLE === '将以下商品完成拣货吗？')
{
  const t = completionTable({ name: '238桑果汁', qtyBase: '200支', qtyWork: '5提', workUnit: '提', hasWorkUnit: true })
  check('有作业单元：2×3 表格 = 商品名称 / 最小销售单元 / 作业单元，数据行 238桑果汁 / 200支 / 5提',
    t.hasWorkUnit === true && t.rows.length === 2 && t.headers.join('|') === '商品名称|最小销售单元|作业单元' &&
    t.cells.join('|') === '238桑果汁|200支|5提' && t.rows.every(r => r.length === 3))
  const t2 = completionTable({ name: '环保袋', unit: '个', qtyBase: '3个', qtyWork: '', workUnit: '', hasWorkUnit: false })
  check('没有作业单元：退化为 2×2 表格 = 商品名称 / 最小销售单元，数据行 环保袋 / 3个',
    t2.hasWorkUnit === false && t2.rows.length === 2 && t2.headers.join('|') === '商品名称|最小销售单元' &&
    t2.cells.join('|') === '环保袋|3个' && t2.rows.every(r => r.length === 2))
  const t3 = completionTable({ name: '300桑果汁', qtyBase: '5支', qtyWork: '', workUnit: '提', hasWorkUnit: true })
  check('有作业单元但数量不足一个单位：仍保留 3 列，作业单元列显示 — 不捏造数量',
    t3.headers.length === 3 && t3.cells.join('|') === '300桑果汁|5支|—')
}
check('数量展示：300 支（30 提）', pickQtyDisplay(3000000, juice).text === '300支（30提）')
check('数量展示：105 支（10 提 + 5 支零头）', pickQtyDisplay(1050000, juice).text === '105支（10提+5支）')
check('不足 1 个作业单元时退回最小销售单元括号省略', pickQtyDisplay(50000, juice).text === '5支')
check('无作业单元商品只显示最小销售单元', pickQtyDisplay(30000, skus[2]).text === '3盒' && pickWorkText(30000, skus[2]) === '')
const summarySingle = summarizePickQty([{ ...skus[0], qtyI: 3000000, hasWorkUnit: true, workUnit: '提', packRatio: 10 }])
check('合计：单 SKU 300 支同时折合 30 提', summarySingle.count === 1 && summarySingle.primary === '300支' && summarySingle.secondary === '折合 30提')
const summaryMixed = summarizePickQty([
  { qtyI: 1000000, unit: '支', hasWorkUnit: true, workUnit: '提', packRatio: 10 },
  { qtyI: 30000, unit: '盒', hasWorkUnit: false, workUnit: '', packRatio: 1 }
])
check('合计：不同最小销售单元不硬拼单位，作业单位仅累计有作业单元的商品',
  summaryMixed.count === 2 && summaryMixed.primary === '103' && summaryMixed.secondary === '折合 10提' && summaryMixed.mixedBaseUnits)

// ------------------------------------------------------------
// 5. 拣货模式会话：合并、分组顺序、字段
// ------------------------------------------------------------
const merged = buildPickSession({ ...pickContext, docIds: [101, 100], targetId: 101 })
check('合并拣货：客户名、单据类型、目标开单时间、库位、确认状态',
  merged && merged.key === '100,101' && merged.merged && merged.mergedSuffix === '已合并2张单' &&
  merged.customerName === '测试客户' && merged.typeLabel === '出库单' &&
  merged.openedAtText === '2026-12-24 09:00:00' && merged.locationsText === '成品仓、暂存仓' &&
  merged.statusLabel === '未确认' && merged.docSummaries.length === 2)
check('合并拣货：同 SKU 跨单合并，待拣货项目按商品种类计（6 项）',
  merged.items.length === 6 && merged.items.find(item => item.skuId === 1).qtyI === 1500000 &&
  merged.items.find(item => item.skuId === 2).qtyI === 4800000)
check('先列「出货时拣」全部商品，并按组合内商品顺序排列',
  merged.sections[0].title === SHIP_PICK_COMBO_NAME && merged.sections[0].kind === 'ship' &&
  merged.sections[0].items.map(item => item.skuId).join(',') === '5,2,6')
check('其余商品按商品类别排序分组：常温奶类 → 面条类 → 包材类',
  merged.sections.slice(1).map(section => section.title).join('|') === '常温奶类|面条类|包材类' &&
  merged.sections[1].items.map(item => item.skuId).join(',') === '1' &&
  merged.sections[2].items.map(item => item.skuId).join(',') === '3' &&
  merged.sections[3].items.map(item => item.skuId).join(',') === '4')
check('「出货时拣」商品不在类别分组重复出现',
  merged.sections.slice(1).every(section => section.items.every(item => !item.inShipPick)) &&
  merged.shipPickCount === 3)
const sampleItem = merged.items.find(item => item.skuId === 2)
check('每个商品带名称、规格、最小销售单元、作业单元（如有）与换算',
  sampleItem.name === '25016纯牛奶' && sampleItem.spec === '250mL/支;16支/提' &&
  sampleItem.unit === '支' && sampleItem.workUnit === '提' && sampleItem.hasWorkUnit &&
  sampleItem.packRatio === 16 && sampleItem.qtyText === '480支（30提）')
const noWorkItem = merged.items.find(item => item.skuId === 3)
check('没有作业单元的商品 hasWorkUnit=false、文案不捏造单位',
  noWorkItem.hasWorkUnit === false && noWorkItem.workUnit === '' && noWorkItem.qtyText === '3盒')
check('目标单据开单时间取点击单据，而非最早合并单',
  merged.openedAtText === byId(101).created_at_text && merged.targetId === 101)
const single = buildPickSession({ ...pickContext, docIds: [101], targetId: 101 })
check('单张拣货：不标合并，类别分组仅含非「出货时拣」商品',
  single && !single.merged && single.mergedSuffix === '' &&
  single.sections[0].items.map(item => item.skuId).join(',') === '5,2' &&
  single.sections.slice(1).map(section => section.title).join('|') === '常温奶类|包材类')
check('会话构造：任一单据缺失、作废或为盘点单时返回 null（避免过期会话恢复）',
  buildPickSession({ ...pickContext, docIds: [101, 108] }) === null &&
  buildPickSession({ ...pickContext, docIds: [101, 104] }) === null &&
  buildPickSession({ ...pickContext, docIds: [999] }) === null)
const zeroNet = buildPickSession({
  ...pickContext,
  docIds: [900],
  targetId: 900,
  documents: [{ ...byId(101), id: 900, doc_no: 'CKD-900', lines: [{ sku_id: 1, qty_i: 1000000 }, { sku_id: 1, qty_i: -1000000 }, { sku_id: 3, qty_i: 20000 }] }]
})
check('数量净额为 0 的商品不进入待拣货清单', zeroNet.items.length === 1 && zeroNet.items[0].skuId === 3)

// ------------------------------------------------------------
// 6. 持久化核心：同步保存、恢复、回退、原子字段不丢
// ------------------------------------------------------------
function makeEnv ({ native = true } = {}) {
  const state = { local: {}, file: '', failNative: false, failLocal: false }
  const env = {
    native: native ? {
      pickingLoad: () => state.file,
      pickingSave: json => {
        if (state.failNative) return false
        state.file = json
        return true
      }
    } : null,
    localStorage: {
      getItem: key => Object.prototype.hasOwnProperty.call(state.local, key) ? state.local[key] : null,
      setItem: (key, value) => {
        if (state.failLocal) throw new Error('quota exceeded')
        state.local[key] = String(value)
      }
    },
    now: () => '2026-12-24T10:00:00.000Z'
  }
  return { env, state }
}
const NS = pickNamespaceKey({ serverKey: 'http://127.0.0.1:18878/', dataEpoch: 'epoch-A', userId: 101 })
const NS_OTHER = pickNamespaceKey({ serverKey: 'http://127.0.0.1:18878', dataEpoch: 'epoch-B', userId: 101 })
const nsOf = (st, ns = NS) => namespaceOf(st, ns)
const h1 = makeEnv()
let saved = savePickState(activatePickSession(emptyPickState(), {
  namespace: NS, key: merged.key, docIds: merged.docIds, targetId: merged.targetId, roundId: 'round-1', now: '2026-12-24T10:00:00.000Z'
}), h1.env)
check('v2 首次保存：同步写原生文件并镜像 localStorage，命名空间 activeKey 立即生效',
  saved.ok && saved.backend === 'native' && saved.mirrored === true && saved.state.rev === 1 &&
  JSON.parse(h1.state.file).namespaces[NS].activeKey === '100,101' && h1.state.local[PICK_STATE_KEY] === h1.state.file)
const loaded1 = loadPickState({ native: h1.env.native, localStorage: h1.env.localStorage })
check('v2 重新读取（模拟应用重启）：恢复命名空间、activeKey、单据组合与版本号',
  nsOf(loaded1).activeKey === '100,101' && nsOf(loaded1).sessions['100,101'].targetId === 101 &&
  nsOf(loaded1).sessions['100,101'].docIds.join(',') === '100,101' && loaded1.rev === 1)
const marked = markPickItem(loaded1, { namespace: NS, key: merged.key, itemKey: sampleItem.key, entry: { qtyI: sampleItem.qtyI, sig: sampleItem.sig, pickedAt: '2026-12-24T10:01:00.000Z' }, allDone: false, now: '2026-12-24T10:01:00.000Z' })
const saved2 = savePickState(marked, h1.env)
const loaded2 = loadPickState({ native: h1.env.native, localStorage: h1.env.localStorage })
check('标记完成并重启：已拣货记录按 SKU、v2任务指纹、时间完整保留，activeKey 仍在',
  saved2.ok && saved2.state.rev === 2 && nsOf(loaded2).activeKey === '100,101' &&
  nsOf(loaded2).sessions['100,101'].items['2'].qtyI === 4800000 &&
  nsOf(loaded2).sessions['100,101'].items['2'].sig === sampleItem.sig &&
  nsOf(loaded2).sessions['100,101'].items['2'].pickedAt === '2026-12-24T10:01:00.000Z')
const doneState = savePickState(markPickItem(loaded2, { namespace: NS, key: merged.key, itemKey: '5', entry: { qtyI: 10000000, sig: 'x' }, allDone: true, now: '2026-12-24T10:02:00.000Z' }), h1.env)
const loadedDone = loadPickState({ native: h1.env.native, localStorage: h1.env.localStorage })
check('全部拣完后 activeKey 清空，但已拣记录仍在，可再次进入查看蓝色完成态',
  doneState.ok && nsOf(loadedDone).activeKey === null && Object.keys(nsOf(loadedDone).sessions['100,101'].items).length === 2)
check('同单据组合同轮重新打开：保留既有已拣记录（不匹配项由页面 reconcile 淘汰）',
  Object.keys(nsOf(activatePickSession(loadedDone, { namespace: NS, key: merged.key, docIds: merged.docIds, targetId: merged.targetId, allDone: false })).sessions[merged.key].items).length === 2)
check('clearActivePickSession 只清自动恢复入口，不删进度',
  nsOf(clearActivePickSession(loaded2, NS)).activeKey === null && Object.keys(nsOf(clearActivePickSession(loaded2, NS)).sessions[merged.key].items).length === 1)
const reset = resetPickSession(loadedDone, { namespace: NS, key: merged.key, roundId: 'round-2', now: '2026-12-24T10:03:00.000Z' })
check('显式 resetPickSession：新 roundId、activeKey 重开、items 清空且旧轮进入 archive.stale',
  Object.keys(nsOf(reset).sessions[merged.key].items).length === 0 && nsOf(reset).sessions[merged.key].roundId === 'round-2' &&
  nsOf(reset).activeKey === merged.key && reset.archive.stale.length === 1 && reset.archive.stale[0].roundId === 'round-1')
check('命名空间隔离：规范化同源尾部斜杠后 epoch/账号不同必须生成不同 key；缺 epoch 或 userId 拒绝生成',
  NS === pickNamespaceKey({ serverKey: 'HTTP://127.0.0.1:18878', dataEpoch: 'epoch-A', userId: 101 }) && NS !== NS_OTHER &&
  pickNamespaceKey({ serverKey: 'http://127.0.0.1:18878', dataEpoch: '', userId: 101 }) === '' && pickNamespaceKey({ serverKey: 'http://127.0.0.1:18878', dataEpoch: 'x', userId: '' }) === '')
const fp1 = buildPickSession({ ...pickContext, docIds: [100, 101], targetId: 101 }).items.find(i => i.skuId === 1).sig
const changedDocs = docs.map(d => d.id === 100 ? { ...d, version: 2, lines: d.lines.map(l => l.sku_id === 1 ? { ...l, qty_i: 400000 } : l) } : d.id === 101 ? { ...d, version: 2, lines: d.lines.map(l => l.sku_id === 1 ? { ...l, qty_i: 1100000 } : l) } : d)
const fp2 = buildPickSession({ ...pickContext, documents: changedDocs, docIds: [100, 101], targetId: 101 }).items.find(i => i.skuId === 1).sig
check('v2 任务指纹包含版本与逐单/逐库分摊：总净额不变但两单改版/重分摊，指纹必须变化', fp1 !== fp2 && String(fp1).includes('"CKD"'))

const h2 = makeEnv({ native: false })
const localOnly = savePickState(activatePickSession(emptyPickState(), { namespace: NS, key: '101', docIds: [101], targetId: 101 }), h2.env)
check('无原生桥（普通手机浏览器）：回退 localStorage 并正常读取',
  localOnly.ok && localOnly.backend === 'localStorage' && nsOf(loadPickState({ native: null, localStorage: h2.env.localStorage })).activeKey === '101')
const h3 = makeEnv(); h3.state.failNative = true
const nativeFailed = savePickState(activatePickSession(emptyPickState(), { namespace: NS, key: '101', docIds: [101], targetId: 101 }), h3.env)
check('原生桥失败但 localStorage 成功：不丢本次进度，读取时自动回退', nativeFailed.ok && nativeFailed.backend === 'localStorage')
const goodRaw = h1.state.file
const brokenStorage = { getItem: () => '{broken json', setItem: () => {} }
check('localStorage 损坏时回退原生文件', nsOf(loadPickState({ native: { pickingLoad: () => goodRaw, pickingSave: () => true }, localStorage: brokenStorage })).sessions['100,101'].items['2'].pickedAt === '2026-12-24T10:01:00.000Z')
check('原生文件损坏时回退 localStorage', nsOf(loadPickState({ native: { pickingLoad: () => '{broken json', pickingSave: () => true }, localStorage: { getItem: () => goodRaw, setItem: () => {} } })).sessions['100,101'].items['2'].qtyI === 4800000)

const h4 = makeEnv()
const nsLocal = { activeKey: null, sessions: { '101': { docIds: [101], targetId: 101, items: {}, updatedAt: '' } } }
const nsNative = { activeKey: '102', sessions: { '102': { docIds: [102], targetId: 102, items: {}, updatedAt: '' } } }
h4.state.local[PICK_STATE_KEY] = JSON.stringify({ version: 2, rev: 1, namespaces: { [NS]: nsLocal }, archive: {} })
h4.state.file = JSON.stringify({ version: 2, rev: 9, namespaces: { [NS_OTHER]: nsNative }, archive: {} })
const loadedH4 = loadPickState({ native: h4.env.native, localStorage: h4.env.localStorage })
check('双来源都是v2：取 rev 更高的快照，且不同 epoch 的进度仍在各自命名空间', loadedH4.rev === 9 && loadedH4.namespaces[NS_OTHER].activeKey === '102' && loadedH4.namespaces[NS] === undefined)
const legacyMigrated = parsePickState(JSON.stringify({ version: 1, rev: 9, savedAt: '2026-12-24T10:00:00.000Z', activeKey: '100,101', sessions: { '100,101': { docIds: [100,101], targetId: 101, items: { '2': { qtyI: 1, sig: 'old' } } } } }))
check('旧v1无命名空间进度只归档到 archive.legacy，不产生可激活的 namespaces/activeKey',
  legacyMigrated && Object.keys(legacyMigrated.namespaces).length === 0 && legacyMigrated.archive.legacy.length === 1 && legacyMigrated.archive.legacy[0].activeKey === '100,101')

const h5 = makeEnv(); h5.state.failNative = true; h5.state.failLocal = true
const beforeFail = { ...emptyPickState(), rev: 4 }
const failed = savePickState(beforeFail, h5.env)
check('双来源均失败：返回 ok=false，不产生假成功/假 rev', failed.ok === false && failed.state.rev === 4 && /存储/.test(failed.error))
const huge = savePickState({ ...emptyPickState(), namespaces: { [NS]: { activeKey: '1', sessions: { '1': { docIds: [1], targetId: 1, items: { '1': { qtyI: 1, sig: 'x'.repeat(MAX_PICK_STATE_BYTES) } } } } } } }, makeEnv().env)
check('超过本机存储上限：拒绝保存并返回明确错误', huge.ok === false && /上限/.test(huge.error))
const malformed = normalizePickState({ version: 2, namespaces: { [NS]: { sessions: { a: { docIds: [1], items: { foo: { qtyI: 1, sig: 's' }, '2': { qtyI: 1 } } } } } } })
check('畸形数据清洗：非法版本拒绝；v2丢弃非数字SKU/缺指纹条目', parsePickState('{"version":99}') === null && malformed.namespaces[NS].sessions['1'].items['2'] === undefined && Object.keys(malformed.namespaces[NS].sessions['1'].items).length === 0)
check('存储常量与版本（v2新key，v1只读迁移）', PICK_STATE_KEY === 'wms_mobile_pick_v2' && PICK_STATE_VERSION === 2)

// ------------------------------------------------------------
// 7. 源码契约：手机端专属、长按 1 秒、滑动未解锁禁用、无网络
// ------------------------------------------------------------
const mobileDocs = read('src/mobile/MobileDocs.vue')
const pickMode = read('src/mobile/MobilePickMode.vue')
const pickCss = read('src/mobile-picking.css')
const mainJs = read('src/main.js')
check('手机端单据详情有「拣货」按钮且调用 beginPick，保留原确认按钮',
  /data-pick-entry[\s\S]{0,100}@click="beginPick\(detailDoc\)"/.test(mobileDocs) &&
  />拣货<\/button>/.test(mobileDocs) &&
  />确认这张单<\/button>/.test(mobileDocs))
check('手机端弹窗分支由纯函数驱动（已确认 / 合并 / 直接进入）',
  /pickPromptFor\(d, state\.documents \|\| \[\]\)/.test(mobileDocs) &&
  /prompt\.kind === 'confirmed'/.test(mobileDocs) && /prompt\.kind === 'merge'/.test(mobileDocs) &&
  /confirmText: '合并拣货'[\s\S]{0,40}cancelText: '只拣这张'/.test(mobileDocs))
check('合并时带入同客户其他未确认单据，否则只带当前单',
  /const others = merge \? findOtherUnconfirmedDocs\(d, state\.documents \|\| \[\]\) : \[\]/.test(mobileDocs) &&
  /\[d\.id, \.\.\.others\.map\(x => x\.id\)\]/.test(mobileDocs))
check('进入单据页时自动恢复上次中断的拣货会话，并保留 activeKey 入口',
  /onMounted\(\(\) => \{[\s\S]{0,180}resumeActivePick\(\)/.test(mobileDocs) &&
  /class="mp-resume"/.test(mobileDocs) && /继续拣货/.test(mobileDocs))
check('长按计时严格为 1000ms，移动超过阈值或抬起会取消',
  /pressTimer = setTimeout\(\(\) => \{[\s\S]{0,300}\}, 1000\)/.test(pickMode) &&
  /Math\.hypot\(event\.clientX - pressOrigin\.x, event\.clientY - pressOrigin\.y\) > 12/.test(pickMode) &&
  /function onPressEnd[\s\S]{0,120}clearPress\(\)/.test(pickMode))
check('完成拣货按钮滑动解锁前禁用',
  /data-complete-pick :disabled="!sliderArmed \|\| saving"/.test(pickMode) &&
  /@pointerdown="beginSlide"/.test(pickMode) && /@pointermove="moveSlide"/.test(pickMode))
check('滑动到阈值才 arm，未到右侧抬手回到起点',
  /if \(offset >= threshold\) armSlider\(\)/.test(pickMode) &&
  /if \(!sliderArmed\.value\) sliderOffset\.value = 0/.test(pickMode))
check('确认框：删除蓝色小标题/规格行/未滑动提示，标题固定，下面用真表格展示商品与双单位数量',
  !/mp-complete-kicker/.test(pickMode) && !/mp-complete-specs/.test(pickMode) && !/mp-complete-msg/.test(pickMode) &&
  !/未滑动滑块时无法点击/.test(pickMode) && /v-if="sliderArmed" class="mp-slider-hint"/.test(pickMode) &&
  /<h3 id="mp-complete-title" class="mp-complete-title">\{\{ completeTitle \}\}<\/h3>/.test(pickMode) &&
  /<table class="mp-complete-table"/.test(pickMode) && /completeTableData\.headers/.test(pickMode) && /completeTableData\.cells/.test(pickMode) &&
  /const completeTitle = completionPrompt\(\)/.test(pickMode) && /completionTable\(completeItem\.value\)/.test(pickMode))
check('确认框：标题与右上角 X 同一行平行，表格表头与数据全部居中',
  /<div class="mp-complete-head">\s*<h3 id="mp-complete-title" class="mp-complete-title">\{\{ completeTitle \}\}<\/h3>\s*<button type="button" class="mp-complete-x"/.test(pickMode) &&
  /\.mp-complete-head \{[^}]*justify-content: space-between;/.test(pickCss) &&
  /\.mp-complete-title \{[^}]*margin: 0;/.test(pickCss) &&
  /\.mp-complete-table th, \.mp-complete-table td \{[^}]*text-align: center;/.test(pickCss))
check('沉浸式安全区：主壳/拣货页/每日报告不留顶部底色条，白色顶栏自身向上延伸覆盖状态栏',
  /\.m-shell \{ min-height: 100dvh; display: flex; flex-direction: column; padding-top: 0; \}/.test(read('src/mobile.css')) &&
  /html\[data-theme\] \.m-shell \.m-header \{[\s\S]{0,180}height: calc\(56px \+ var\(--safe-top\)\);[\s\S]{0,180}padding: var\(--safe-top\) 14px 0;/.test(read('src/wms-system-mobile.css')) &&
  /\.mp-page \{[\s\S]{0,260}padding-top: 0;/.test(pickCss) &&
  /\.mp-head \{[\s\S]{0,220}min-height: calc\(54px \+ var\(--safe-top\)\);[\s\S]{0,120}padding: calc\(4px \+ var\(--safe-top\)\) 14px 4px 2px;/.test(pickCss) &&
  /\.m-dr-page \{[^}]*padding-top: 0;/.test(read('src/mobile.css')) &&
  /\.m-dr-head \{[^}]*padding: calc\(6px \+ var\(--safe-top\)\) 12px 6px 4px;/.test(read('src/mobile.css')))
check('滑块几何：轨道内高60、滑块54四边内缩3，位移上限按内宽减滑块宽减左右各3，圆帽与滑块同心',
  /\.mp-slider \{[\s\S]{0,120}height: 62px;/.test(pickCss) && /\.mp-slider \{[\s\S]{0,180}border: 1px solid var\(--line\);/.test(pickCss) &&
  /\.mp-slider-thumb \{[\s\S]{0,420}left: 3px;[\s\S]{0,120}top: 3px;/.test(pickCss) &&
  /track\.clientWidth - thumb\.offsetWidth - 6/.test(pickMode))
check('完成拣货先同步写本机再更新界面，失败不标记完成',
  /const result = markDone\(props\.session, item, remaining === 0\)/.test(pickMode) &&
  /if \(!result\.ok\) \{[\s\S]{0,90}本机保存失败，未标记完成/.test(pickMode))
check('拣货完成商品用蓝色背景，未完成为默认卡片背景',
  /\.mp-item\.done\s*\{[\s\S]{0,140}background:\s*var\(--mp-done-bg\)/.test(pickCss) &&
  /--mp-done-bg:\s*#173d6d/.test(pickCss) && /--mp-done-bg:\s*#dbeafe/.test(pickCss) &&
  /\.mp-item\s*\{[\s\S]{0,520}background:\s*var\(--mp-card-bg\)/.test(pickCss))
check('拣货模式无任何网络请求 / API 引用',
  !/\bfetch\s*\(/.test(pickMode) && !/\brequest\s*\(/.test(pickMode) &&
  !/from ['"].*api/.test(pickMode) && !/\bXMLHttpRequest\b/.test(pickMode) &&
  !/\bfetch\s*\(/.test(read('src/core/mobilePickStore.js')))
check('手机端专属：桌面入口与桌面视图不引用拣货模式组件 / 状态模块',
  !/MobilePickMode|mobilePicking|useMobilePicking|data-pick-entry|mp-page/.test(read('src/App.vue')) &&
  !/MobilePickMode|mobilePicking|useMobilePicking|data-pick-entry|mp-page/.test(read('src/views/Documents.vue')) &&
  !/MobilePickMode|mobilePicking|useMobilePicking|data-pick-entry|mp-page/.test(read('src/components/DocDetailPanel.vue')) &&
  !/MobilePickMode|mobilePicking|useMobilePicking|data-pick-entry|mp-page/.test(read('src/components/DocDetailHead.vue')))
const mobileBranch = mainJs.slice(mainJs.indexOf('if (isMobile) {'), mainJs.indexOf('} else {'))
const desktopBranch = mainJs.slice(mainJs.indexOf('} else {', mainJs.indexOf('if (isMobile) {')))
check('仅移动端分支引入拣货样式与 MobileApp；桌面分支不加载',
  /mobile-picking\.css/.test(mobileBranch) && /MobileApp\.vue/.test(mobileBranch) &&
  !/mobile-picking\.css/.test(desktopBranch))
const nginxTemplate = read('deploy/nginx.conf')
check('Nginx：SPA 入口禁止启发式缓存，避免手机 WebView 部署后仍跑旧包',
  /location = \/index\.html\s*\{[\s\S]{0,80}expires -1;/.test(nginxTemplate))
check('Nginx：/assets/ 缺失返回 404 且带 hash 资源可长缓存',
  /location (?:\^~ )?\/assets\/\s*\{[\s\S]{0,100}try_files \$uri =404;[\s\S]{0,60}expires 30d;/.test(nginxTemplate))
check('单据筛选第一行：待确认 → 已拣货 → 未拣货 → 已确认 → 悬置，已/未拣货相邻且不再有“全部”按钮',
  /aria-label="单据状态与拣货筛选"[\s\S]{0,220}>待确认<\/button>[\s\S]{0,340}MOBILE_DOC_PICK_OPTIONS[\s\S]{0,280}\{\{ p\.label \}\}[\s\S]{0,360}>已确认<\/button>[\s\S]{0,500}>悬置<\/button>[\s\S]{0,100}class="m-doc-clear" @click="clearFilters">清除<\/button>/.test(mobileDocs) &&
  !/label: '全部'/.test(mobileDocs) && !/>全部<\/button>/.test(mobileDocs) && !/m-clear-link/.test(mobileDocs))
const docFilterCore = read('src/core/mobileDocumentFilters.js')
check('单据类型筛选在状态行之后；六种类型来自统一纯规则',
  mobileDocs.indexOf('m-doc-status-filters') < mobileDocs.indexOf('m-doc-type-filters') &&
  /aria-label="单据类型筛选"/.test(mobileDocs) && /v-for="t in MOBILE_DOC_TYPE_OPTIONS"/.test(mobileDocs) &&
  ['RKD', 'CKD', 'PDD', 'PDTZD', 'DHD', 'ZHD'].every(k => docFilterCore.includes(`key: '${k}'`)))
check('筛选三维度正交；清除不选任何状态/拣货/类型/关键字；已拣=allDone，未拣=可拣CKD尚未全部完成',
  /const cleared = clearedDocFilter\(\)\s*filter\.value = cleared\.status\s*pickFilter\.value = cleared\.pick\s*typeFilter\.value = cleared\.type\s*keyword\.value = cleared\.keyword\s*detailId\.value = null/.test(mobileDocs) &&
  /function togglePickFilter \(key\) \{ pickFilter\.value = pickFilter\.value === key \? null : key \}/.test(mobileDocs) &&
  /function toggleTypeFilter \(key\) \{ typeFilter\.value = typeFilter\.value === key \? null : key \}/.test(mobileDocs) &&
  /filterMobileDocs\(state\.documents \|\| \[\], \{\s*status: filter\.value, pick: pickFilter\.value, type: typeFilter\.value, keyword: keyword\.value, pickedInfo: pickedInfoByDoc\.value/.test(mobileDocs) &&
  /status: null, pick: null, type: null, keyword: ''/.test(docFilterCore) &&
  /const pickEligible = d\.doc_type === 'CKD' && \(d\.status === 'draft' \|\| d\.status === 'confirmed'\)/.test(docFilterCore) &&
  /pick === 'unpicked' && \(!pickEligible \|\| pickedMap\.get\(Number\(d\.id\)\)\?\.allDone === true\)/.test(docFilterCore) &&
  /watch\(\[filter, pickFilter, typeFilter, keyword\]/.test(mobileDocs))
check('首页未拣完出库单：不再强制单号，只发送 pendingOutbound；单据页自动选择 待确认+未拣货+出库单',
  /nav\('docs', \{ pendingOutbound: true \}\)/.test(read('src/mobile/MobileOverview.vue')) &&
  /if \(f\.pendingOutbound\) \{\s*const next = pendingOutboundFilter\(\)\s*filter\.value = next\.status\s*pickFilter\.value = next\.pick\s*typeFilter\.value = next\.type\s*keyword\.value = next\.keyword/.test(mobileDocs) &&
  /status: 'draft', pick: 'unpicked', type: 'CKD', keyword: ''/.test(docFilterCore))
check('详情独立弹卡：列表卡片只打开详情，不内联展开；弹卡含期间/库位/确认/进度/备注/明细/操作',
  /@click="openDetail\(d\)"/.test(mobileDocs) && /data-doc-detail-dialog/.test(mobileDocs) &&
  /class="m-sheet m-doc-detail"/.test(mobileDocs) && /aria-modal="true"/.test(mobileDocs) &&
  !/<template v-if="expandedId === d\.id">/.test(mobileDocs) &&
  /class="m-doc-detail-scroll"[\s\S]*class="m-dd-meta"[\s\S]*class="m-dd-lines"[\s\S]*class="m-doc-detail-actions"[\s\S]*class="m-doc-detail-foot"/.test(mobileDocs))
check('单据标识三态：未开始不显示；部分拣货显示「正在拣货 已拣/待拣」；全部拣完才显示「已拣货」',
  /<span v-if="pickedInfo\(d\)\?\.allDone" class="m-tag mp-doc-picked-tag">已拣货<\/span>\s*<span v-else-if="pickedInfo\(d\)" class="m-tag mp-doc-progress-tag">正在拣货 \{\{ pickedInfo\(d\)\.done \}\}\/\{\{ pickedInfo\(d\)\.pending \}\}<\/span>/.test(mobileDocs) &&
  /class="mp-doc-progress" :class="\{ 'is-doing': !pickedInfo\(detailDoc\)\.allDone \}"/.test(mobileDocs) &&
  /mp-doc-progress-badge">\{\{ pickedInfo\(detailDoc\)\.allDone \? '已拣货' : '正在拣货' \}\}<\/span>[\s\S]{0,200}待拣 \{\{ pickedInfo\(detailDoc\)\.pending \}\} 项/.test(mobileDocs) &&
  /const pending = progress\.pending\.length\s*const info = \{ done, pending, total: progress\.total, allDone: pending === 0 \}/.test(read('src/mobile/useMobilePicking.js')) &&
  /html\[data-theme\] \.m-shell \.m-tag\.mp-doc-progress-tag/.test(pickCss) &&
  /\.mp-doc-progress\.is-doing/.test(pickCss) &&
  /const pickedInfoByDoc = computed\(\(\) => picking\.pickedDocs\(\{/.test(mobileDocs) &&
  /function pickedDocs \(override = \{\}\)/.test(read('src/mobile/useMobilePicking.js')))
check('开单按钮与搜索框同高对齐（48px，同一 flex 行）',
  /class="m-search-row m-doc-search-row"/.test(mobileDocs) &&
  /html\[data-theme\] \.m-shell \.m-doc-search-row \.m-search \{[\s\S]{0,180}height: 48px;[\s\S]{0,120}margin: 0;/.test(pickCss) &&
  /html\[data-theme\] \.m-shell \.m-doc-search-row \.m-btn,\s*html\[data-theme\] \.m-shell \.m-doc-search-row \.m-btn\.primary \{[\s\S]{0,220}height: 48px;/.test(pickCss))
check('拣货商品卡精简为两行两列：名称/状态 + 规格/数量，删除冗余字段与提示',
  /<h4 class="mp-item-name">\{\{ item\.name \}\}<\/h4>\s*<span class="mp-item-state">/.test(pickMode) &&
  /<span class="mp-item-spec"><em>规格<\/em>\{\{ item\.spec \|\| '无规格' \}\}<\/span>\s*<span class="mp-item-qty"><em>数量<\/em><strong>\{\{ item\.qtyText \}\}<\/strong><\/span>/.test(pickMode) &&
  !/class="mp-tip"/.test(pickMode) && !/class="mp-item-specs"/.test(pickMode) &&
  !/class="mp-item-foot"/.test(pickMode) && !/class="mp-item-ship"/.test(pickMode) &&
  !/class="mp-cat"/.test(pickMode) && !/长按商品 1 秒，滑动滑块/.test(pickMode) &&
  !/长按 1 秒完成拣货/.test(pickMode) &&
  /\.mp-item \{[\s\S]{0,420}display: grid;[\s\S]{0,220}grid-template-columns: minmax\(0, 1fr\) auto;/.test(pickCss))
check('拣货统计合并为单行「已拣货项/待拣货项 done/pending」',
  /class="mp-progress-row" aria-label="拣货进度">\s*<span>已拣货项\/待拣货项<\/span>\s*<strong>\{\{ progress\.done\.length \}\}\/\{\{ progress\.pending\.length \}\}<\/strong>/.test(pickMode) &&
  !/class="mp-stats"/.test(pickMode) && !/summarizePickQty/.test(pickMode))
const mobileDailyReportVue = read('src/mobile/MobileDailyReport.vue')
check('每日报告下载：App 内走有落盘回执的 saveBase64Async（await downloadBlob），不再用 void saveBase64 !== false 判成功',
  /const native = typeof window !== 'undefined' \? window\.WmsAndroid : null/.test(mobileDailyReportVue) &&
  /typeof native\.saveBase64Async === 'function'/.test(mobileDailyReportVue) &&
  /await downloadBlob\(v\.blob, v\.name\)/.test(mobileDailyReportVue) &&
  !/native\.saveBase64\(/.test(mobileDailyReportVue) &&
  !/!== false/.test(mobileDailyReportVue))
check('Nginx CSP 允许本地生成的 blob:/data: 供下载钩子读取（不放行外部域）',
  /connect-src 'self' blob: data:;/.test(nginxTemplate) &&
  /default-src 'self';/.test(nginxTemplate) && !/connect-src[^;]*\*/.test(nginxTemplate))

// ------------------------------------------------------------
// 8. Android 原子存储桥
// ------------------------------------------------------------
let mainActivity = ''
let pickingStoreJava = ''
let androidBuild = ''
try {
  mainActivity = readAndroid('app/src/main/java/com/warehousecloud/wms/MainActivity.java')
  pickingStoreJava = readAndroid('app/src/main/java/com/warehousecloud/wms/PickingStore.java')
  androidBuild = readAndroid('build.sh')
} catch (e) {
  check('Android 壳源码可读', false, e.message)
}
if (mainActivity) {
  check('Android 下载钩子 data: 直通 saveBase64Async，并上报最终回执/失败（不再 fetch(data:)、不再静默吞错）',
    /if\(\/\^data:\/i\.test\(href\)\)\{/.test(mainActivity) &&
    /dmime=dm\.split\(';'\)\[0\]/.test(mainActivity) &&
    /bridge\.saveBase64Async\(name,mime,b64,id\)===true/.test(mainActivity) &&
    /window\.__wmsNativeSaveResult/.test(mainActivity) &&
    !/\.catch\(function\(\)\{\}\)/.test(mainActivity))
  check('Android Bridge 暴露同步 pickingLoad / pickingSave，并校验受信任 HTTPS 页面来源',
    /@JavascriptInterface\s+public String pickingLoad\(\)/.test(mainActivity) &&
    /@JavascriptInterface\s+public boolean pickingSave\(final String json\)/.test(mainActivity) &&
    /isTrustedBridgeOrigin\(\)/.test(mainActivity) && /runOnUiThread/.test(mainActivity) &&
    /isTrustedExportOrigin\(\)/.test(mainActivity))
  check('Android 原子写入：临时文件 → fd.sync → Os.rename 原子替换 → 目录 fsync',
    /new FileOutputStream\(temp\)/.test(pickingStoreJava) && /out\.getFD\(\)\.sync\(\)/.test(pickingStoreJava) &&
    /Os\.rename\(temp\.getAbsolutePath\(\), target\.getAbsolutePath\(\)\)/.test(pickingStoreJava) &&
    /directory\.getFD\(\)\.sync\(\)/.test(pickingStoreJava) && /MAX_BYTES = 512 \* 1024/.test(pickingStoreJava))
  check('Android 壳版本号由 build.sh 默认值给出（与网页版本各自独立），HTTPS 入口由构建时 BuildConfig 注入并带 v 参数绕过旧 WebView 缓存',
    /VERSION_CODE="\$\{WMS_VERSION_CODE:-\d+\}"/.test(androidBuild) &&
    /VERSION_NAME="\$\{WMS_VERSION_NAME:-\d+\.\d+\.\d+\}"/.test(androidBuild) &&
    /\?mobile=1&v=\$\{VERSION_NAME\}/.test(androidBuild) && /BuildConfig\.START_URL/.test(mainActivity))
  check('Android 壳沉浸式：透明系统栏 + edge-to-edge + 原生 inset 注入 --safe-top/--safe-bottom + 随主题反色图标',
    /setDecorFitsSystemWindows\(false\)/.test(mainActivity) &&
    /setStatusBarColor\(Color\.TRANSPARENT\)/.test(mainActivity) &&
    /setNavigationBarColor\(Color\.TRANSPARENT\)/.test(mainActivity) &&
    /setNavigationBarContrastEnforced\(false\)/.test(mainActivity) &&
    /setStatusBarContrastEnforced\(false\)/.test(mainActivity) &&
    /setProperty\('--safe-top','" \+ top \+ "'\)/.test(mainActivity) &&
    /setProperty\('--safe-bottom','" \+ bottom \+ "'\)/.test(mainActivity) &&
    /setSystemBarTheme\(final boolean darkBackground\)/.test(mainActivity) &&
    /APPEARANCE_LIGHT_STATUS_BARS/.test(mainActivity) &&
    /APPEARANCE_LIGHT_NAVIGATION_BARS/.test(mainActivity))
  check('Android 存储路径为应用私有目录，文件名固定无路径注入',
    /new PickingStore\(new File\(getFilesDir\(\), "picking"\)\)/.test(mainActivity) &&
    /FILE_NAME = "state-v1\.json"/.test(pickingStoreJava) && /TEMP_NAME = "state-v1\.json\.tmp"/.test(pickingStoreJava))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
