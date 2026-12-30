#!/usr/bin/env node
// P1-04 回归：外部工作簿解析隔离 + 依赖升级后的导入/导出可执行验证。
// 运行：npm run check:excel   （或 node deploy/check-p1-04-excel-import.mjs）
// 全部为离线可执行逻辑：真实读写 xlsx 字节、真实 Node Worker 线程跑 Worker 入口、真实 fflate 后处理。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import * as XLSX from 'xlsx'
import { unzipSync, strFromU8 } from 'fflate'
import * as excel from '../src/core/excel.js'
import { MASTER_IMPORT_DEFS } from '../src/core/masterImportDefs.js'
import { parseMasterWorkbookBytes, handleExcelImportRequest } from '../src/core/excelImportCore.js'
import {
  EXCEL_IMPORT_MAX_BYTES, EXCEL_IMPORT_MAX_MB, EXCEL_IMPORT_TIMEOUT_MS, EXCEL_IMPORT_MAX_ROWS,
  EXCEL_IMPORT_MAX_COLUMNS, EXCEL_IMPORT_MAX_CELLS, EXCEL_IMPORT_MAX_CELL_CHARS
} from '../src/core/excelImportPolicy.js'
import { assertExcelImportSize, parseMasterImportFile, parseMasterWorkbookInWorker } from '../src/core/excelImport.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const relOf = full => path.relative(ROOT, full).replace(/\\/g, '/')
let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('PASS ' + name) } else {
    fail++
    process.exitCode = 1
    console.error('FAIL ' + name + (detail ? ' :: ' + detail : ''))
  }
}
const capture = fn => { try { return { value: fn() } } catch (err) { return { error: err } } }
const settle = async promise => { try { return { value: await promise } } catch (err) { return { error: err } } }
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const errText = err => err ? `${err.code || ''} ${err.message || err}`.trim() : 'no error'

function walk (dir, exts) {
  const out = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walk(full, exts))
    else if (exts.includes(path.extname(ent.name))) out.push(full)
  }
  return out
}

// ============================================================
// 1. 依赖与锁文件：官方 SheetJS 0.20.3 + fflate 0.8.4
// ============================================================
console.log('\n## 1. 依赖 / 锁文件')
{
  const pkg = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  const installedXlsx = JSON.parse(read('node_modules/xlsx/package.json'))
  const installedFflate = JSON.parse(read('node_modules/fflate/package.json'))
  const OFFICIAL_XLSX = 'https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz'
  const lockRoot = lock.packages['']
  const lockXlsx = lock.packages['node_modules/xlsx']
  const lockFflate = lock.packages['node_modules/fflate']

  check('依赖声明：xlsx 指向 SheetJS 官方 CDN tarball 0.20.3（>=0.20.2），非 npm 旧版 0.18.5',
    pkg.dependencies.xlsx === OFFICIAL_XLSX && installedXlsx.version === '0.20.3' && installedXlsx.license === 'Apache-2.0',
    JSON.stringify({ declared: pkg.dependencies.xlsx, installed: installedXlsx.version }))
  check('依赖声明：fflate ^0.8.4（>=0.8.3），安装版本 0.8.4',
    pkg.dependencies.fflate === '^0.8.4' && installedFflate.version === '0.8.4',
    JSON.stringify({ declared: pkg.dependencies.fflate, installed: installedFflate.version }))
  check('锁文件：根依赖与 package.json 一致，xlsx@0.20.3 / fflate@0.8.4 已锁定',
    lockRoot.dependencies.xlsx === pkg.dependencies.xlsx && lockRoot.dependencies.fflate === pkg.dependencies.fflate &&
    lockXlsx.version === '0.20.3' && lockFflate.version === '0.8.4')
  check('锁文件：xlsx 来自官方 CDN，resolved + sha512 integrity 可审计，且不再拉入 0.18.5 的旧传递依赖',
    lockXlsx.resolved === OFFICIAL_XLSX && /^sha512-[A-Za-z0-9+/]+=*$/.test(lockXlsx.integrity || '') &&
    Object.keys(lockXlsx.dependencies || {}).length === 0)
  const stale = Object.entries(lock.packages).filter(([k, v]) =>
    /(^|\/)(xlsx|fflate)$/.test(k) && v.version && !((k.endsWith('xlsx') && v.version === '0.20.3') || (k.endsWith('fflate') && v.version === '0.8.4')))
  const staleResolved = Object.values(lock.packages).filter(v => typeof v.resolved === 'string' && /xlsx-0\.18\.5|fflate-0\.8\.2/.test(v.resolved))
  check('锁文件：不存在 0.18.5 / fflate 0.8.2 残留条目', stale.length === 0 && staleResolved.length === 0, JSON.stringify({ stale, staleResolved }))
}

// ============================================================
// 2. 隔离边界静态检查：所有活跃外部导入入口都走 Worker
// ============================================================
console.log('\n## 2. 隔离边界（源码结构）')
{
  const srcFiles = walk(path.join(ROOT, 'src'), ['.js', '.mjs', '.vue'])
  const sources = new Map(srcFiles.map(f => [relOf(f), read(relOf(f))]))
  const readCallFiles = [...sources].filter(([, s]) => /XLSX\.read\s*\(/.test(s)).map(([f]) => f)
  check('全 src 只有解析内核 src/core/excelImportCore.js 调用 XLSX.read（Worker 专用）',
    readCallFiles.length === 1 && readCallFiles[0] === 'src/core/excelImportCore.js', JSON.stringify(readCallFiles))
  const xlsxImporters = [...sources].filter(([, s]) => /from\s+['"]xlsx['"]/.test(s)).map(([f]) => f).sort()
  check('只有导出逻辑 excel.js 与 Worker 解析内核静态导入 xlsx；没有任何 .vue 组件直接导入',
    same(xlsxImporters, ['src/core/excel.js', 'src/core/excelImportCore.js']), JSON.stringify(xlsxImporters))
  const legacyRefs = [...sources].filter(([, s]) => /bytesToWorkbook/.test(s)).map(([f]) => f)
  check('旧的 bytesToWorkbook 入口已从 src 全部移除（含 excel.js）', legacyRefs.length === 0, JSON.stringify(legacyRefs))

  const excelSrc = sources.get('src/core/excel.js')
  check('excel.js 只保留生成 / 后处理与对象级矩阵读取，不再含 XLSX.read 原始字节入口；导出函数仍在',
    !/XLSX\.read\s*\(/.test(excelSrc) && !/bytesToWorkbook/.test(excelSrc) &&
    /export function workbookToBytes/.test(excelSrc) && /export function workbookToCenteredBytes/.test(excelSrc) &&
    /export function buildPickListWorkbook/.test(excelSrc) && /export function buildMasterWorkbook/.test(excelSrc) &&
    /export function masterWorkbookToMatrix/.test(excelSrc))

  const panel = sources.get('src/components/MasterImportPanel.vue')
  check('上传入口 MasterImportPanel：不再调用 bytesToWorkbook / masterWorkbookToMatrix / XLSX.read，改走 parseMasterImportFile',
    !/bytesToWorkbook|masterWorkbookToMatrix|XLSX\.read/.test(panel) &&
    /import \{ parseMasterImportFile, EXCEL_IMPORT_MAX_MB \} from '\.\.\/core\/excelImport\.js'/.test(panel) &&
    /parseMasterImportFile\(f, props\.kind, \{ readBytes: readFileBytes, signal: ctrl\.signal \}\)/.test(panel))
  check('上传入口：超时/取消/卸载收口（AbortController + 序号丢弃迟到结果 + onBeforeUnmount）',
    /new AbortController\(\)/.test(panel) && /signal: ctrl\.signal/.test(panel) && /seq !== importSeq/.test(panel) &&
    /function cancelPendingImport/.test(panel) && /onBeforeUnmount\(cancelPendingImport\)/.test(panel) &&
    /const matrix = await parseMasterImportFile\(f, props\.kind/.test(panel) && /setMatrix\(matrix, f\.name\)/.test(panel))
  const externalReaders = [...sources].filter(([f, s]) => f.endsWith('.vue') && /\breadFileBytes\b/.test(s)).map(([f]) => f)
  const highLevelCallers = [...sources].filter(([f, s]) => f !== 'src/core/excelImport.js' && /parseMasterImportFile\s*\(/.test(s)).map(([f]) => f)
  check('活跃外部导入入口盘点：只有 MasterImportPanel.vue 读取用户文件，且只有它调用隔离入口 parseMasterImportFile',
    same(externalReaders, ['src/components/MasterImportPanel.vue']) && same(highLevelCallers, ['src/components/MasterImportPanel.vue']),
    JSON.stringify({ externalReaders, highLevelCallers }))

  const client = sources.get('src/core/excelImport.js')
  const workerEntry = sources.get('src/workers/excelImport.worker.js')
  check('主线程客户端：不静态导入 SheetJS，使用 new Worker(new URL(..., import.meta.url), { type: "module" }) 创建模块 Worker',
    !/from\s+['"]xlsx['"]/.test(client) &&
    client.includes("new Worker(new URL('../workers/excelImport.worker.js', import.meta.url), { type: 'module' })"))
  check('主线程客户端：读取前先校验 file.size，读到的原始字节带 transfer 列表 postMessage，只接受纯字符串矩阵回包',
    client.indexOf('assertExcelImportSize(file.size)') > 0 && client.indexOf('assertExcelImportSize(file.size)') < client.indexOf('await readBytes(file)') &&
    /worker\.postMessage\(\{ kind, bytes: buffer \}, \[buffer\]\)/.test(client) &&
    /data\.ok === true/.test(client) && /typeof c !== 'string'/.test(client) && /worker\.terminate\(\)/.test(client))
  check('Worker 入口：模块 Worker 只加载解析内核并注册 message 监听，回包为 handleExcelImportRequest 的结果（无业务导出）',
    /import \{ handleExcelImportRequest \} from '\.\.\/core\/excelImportCore\.js'/.test(workerEntry) &&
    /self\.addEventListener\('message'/.test(workerEntry) && /self\.postMessage\(handleExcelImportRequest\(event\.data\)\)/.test(workerEntry))
  check('默认策略常量：10 MB / 15 秒 / 行、列、单元格、单格字符上限均为有限正整数',
    EXCEL_IMPORT_MAX_MB === 10 && EXCEL_IMPORT_MAX_BYTES === 10 * 1024 * 1024 && EXCEL_IMPORT_TIMEOUT_MS === 15000 &&
    [EXCEL_IMPORT_MAX_ROWS, EXCEL_IMPORT_MAX_COLUMNS, EXCEL_IMPORT_MAX_CELLS, EXCEL_IMPORT_MAX_CELL_CHARS].every(n => Number.isInteger(n) && n > 0))
}

// ============================================================
// 3. 解析内核真实读写：五类资料往返、模板往返、CSV、限额
// ============================================================
console.log('\n## 3. 解析内核（真实 xlsx / csv 字节）')
const state = { categories: [{ id: 1, code: 'CAT01', name: '包材类' }], skus: [], partners: [], locations: [] }
const encoder = new TextEncoder()
let skusWorkbook = null
for (const kind of Object.keys(MASTER_IMPORT_DEFS)) {
  const def = MASTER_IMPORT_DEFS[kind]
  const wb = XLSX.utils.book_new()
  // 第一张是说明页（且带同名表头干扰），验证优先选 def.sheet 同名页
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['填写说明'], ['这一页不能当导入数据'], ['编码', '名称'], ['DECOY', '假数据']]), '填写说明')
  const row1 = kind === 'skus' ? ['S-01', '苹果', '大果', '箱', '提', 16, 'CAT01'] : ['X-01', '测试一']
  const row2 = kind === 'skus' ? ['S-02', '雪梨', '小果', '箱', '', '', ''] : ['X-02', '测试二']
  const blank = def.headers.map(() => '')
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([def.headers, row1, row2, blank]), def.sheet)
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['导出留底'], ['仅供参考']]), '现有对照')
  if (kind === 'skus') skusWorkbook = wb
  const bytes = new Uint8Array(excel.workbookToBytes(wb))
  const expected = excel.masterWorkbookToMatrix(wb, kind)
  let matrix = null; let err = null
  try { matrix = parseMasterWorkbookBytes(bytes, kind) } catch (e) { err = e }
  const rows = matrix ? excel.masterMatrixToRows(matrix, kind).rows : []
  const normalized = matrix ? excel.normalizeMasterImport(kind, rows, state) : { errors: ['no matrix'], items: [] }
  check(`往返[${kind}]：xlsx 字节 → 内核 → 规范化字符串矩阵，与主线程对象级 masterWorkbookToMatrix 完全一致`,
    !err && matrix.every(r => r.every(c => typeof c === 'string')) && matrix.length === 3 && same(matrix, expected) &&
    matrix[0][0] === '编码' && !JSON.stringify(matrix).includes('DECOY'), errText(err) || JSON.stringify({ got: matrix, expected }))
  check(`往返[${kind}]：矩阵 → masterMatrixToRows → normalizeMasterImport 行为不变（2 行通过，无冲突）`,
    rows.length === 2 && normalized.errors.length === 0 && normalized.items.length === 2 &&
    (kind !== 'skus' || (rows[0]['换算比例'] === '16' && normalized.items[0].spec === '大果' && normalized.items[0].category_id === 'CAT01')),
    JSON.stringify({ rows, errors: normalized.errors }))
}
{
  const wb = excel.buildMasterWorkbook('skus', state, { exported: true, generatedAt: '2026-12-27T01:02:03.000Z' })
  const bytes = new Uint8Array(excel.workbookToBytes(wb))
  const expected = excel.masterWorkbookToMatrix(wb, 'skus')
  const matrix = parseMasterWorkbookBytes(bytes, 'skus')
  check('模板往返：buildMasterWorkbook 生成的模板（说明页在前）经内核读回与主线程口径完全一致，示例行保留待主线程跳过',
    same(matrix, expected) && matrix.length === 2 && matrix[0][0] === '编码' && matrix[1][0].startsWith('#'))
}
{
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['编码', '名称'], ['F-01', '回退命中']]), '任意表名')
  const matrix = parseMasterWorkbookBytes(new Uint8Array(excel.workbookToBytes(wb)), 'categories')
  check('工作表选择：没有同名导入页时回退到第一张工作表', same(matrix, [['编码', '名称'], ['F-01', '回退命中']]), JSON.stringify(matrix))
}
{
  const csv = '\uFEFF编码,名称\r\nC-01,苹果\r\nC-02,"带,逗号"\r\n\r\n'
  const matrix = parseMasterWorkbookBytes(encoder.encode(csv), 'categories')
  check('CSV 入口：UTF-8 BOM、引号内逗号、空行过滤在 Worker 内核中保持原口径',
    same(matrix, [['编码', '名称'], ['C-01', '苹果'], ['C-02', '带,逗号']]), JSON.stringify(matrix))
}
{
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[]]), '类别导入')
  const matrix = parseMasterWorkbookBytes(new Uint8Array(excel.workbookToBytes(wb)), 'categories')
  check('空工作表：返回空矩阵而不是抛错（由导入面板提示缺少编码/名称表头）', Array.isArray(matrix) && matrix.length === 0, JSON.stringify(matrix))
}
{
  const oversized = new Uint8Array(EXCEL_IMPORT_MAX_BYTES + 1)
  check('上限：空字节 → EMPTY_FILE', capture(() => parseMasterWorkbookBytes(new Uint8Array(0), 'skus')).error?.code === 'EMPTY_FILE')
  check('上限：未知资料类型 → BAD_KIND', capture(() => parseMasterWorkbookBytes(new Uint8Array([1]), 'nope')).error?.code === 'BAD_KIND')
  check('上限：__proto__ / constructor 等原型链键不会被当作资料类型 → BAD_KIND',
    ['__proto__', 'constructor', 'toString'].every(k => capture(() => parseMasterWorkbookBytes(new Uint8Array([1]), k)).error?.code === 'BAD_KIND'))
  const big = capture(() => parseMasterWorkbookBytes(oversized, 'skus'))
  check('上限：超过 10 MiB（即使只多 1 字节）内核侧再次拒绝 → TOO_LARGE', big.error?.code === 'TOO_LARGE' && /10 MB/.test(big.error.message), errText(big.error))
  const wideWb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wideWb, XLSX.utils.aoa_to_sheet([
    Array.from({ length: EXCEL_IMPORT_MAX_COLUMNS + 1 }, (_, i) => '列' + i),
    Array.from({ length: EXCEL_IMPORT_MAX_COLUMNS + 1 }, () => 'x')
  ]), '类别导入')
  const wide = capture(() => parseMasterWorkbookBytes(new Uint8Array(excel.workbookToBytes(wideWb)), 'categories'))
  check(`上限：工作表 ${EXCEL_IMPORT_MAX_COLUMNS + 1} 列 → TOO_MANY_COLUMNS`, wide.error?.code === 'TOO_MANY_COLUMNS', errText(wide.error))
}
{
  const mkCsv = n => ['编码,名称', ...Array.from({ length: n }, (_, i) => `C${i},N${i}`)].join('\n')
  const within = capture(() => parseMasterWorkbookBytes(encoder.encode(mkCsv(EXCEL_IMPORT_MAX_ROWS - 1)), 'categories'))
  check(`上限边界：CSV 恰为 ${EXCEL_IMPORT_MAX_ROWS} 行（含表头）允许通过`, !within.error && within.value.length === EXCEL_IMPORT_MAX_ROWS, errText(within.error))
  const over = capture(() => parseMasterWorkbookBytes(encoder.encode(mkCsv(EXCEL_IMPORT_MAX_ROWS + 49)), 'categories'))
  check('上限：CSV 超过行上限（SheetJS 只会读到 MAX_ROWS+1 行）→ TOO_MANY_ROWS，绝不静默截断后放行', over.error?.code === 'TOO_MANY_ROWS' && /行上限/.test(over.error.message), errText(over.error))
  const row200 = Array.from({ length: EXCEL_IMPORT_MAX_COLUMNS }, (_, i) => i === 0 ? '列' : 'x').join(',')
  const tooManyCells = [row200, ...Array.from({ length: 2500 }, () => row200)].join('\n') // 2501 × 200 = 500200
  const cells = capture(() => parseMasterWorkbookBytes(encoder.encode(tooManyCells), 'categories'))
  check('上限：行数 ≤ 50000 且列数 ≤ 200，但 2501×200 = 500200 超过 500000 单元格 → TOO_MANY_CELLS', cells.error?.code === 'TOO_MANY_CELLS', errText(cells.error))
  const longCell = '编码,名称\nC1,' + 'x'.repeat(EXCEL_IMPORT_MAX_CELL_CHARS + 1) + '\n'
  const tooLong = capture(() => parseMasterWorkbookBytes(encoder.encode(longCell), 'categories'))
  check('上限：单格超过 32767 字符 → CELL_TOO_LONG', tooLong.error?.code === 'CELL_TOO_LONG', errText(tooLong.error))
}

// ============================================================
// 4. Worker 消息协议 + 主线程客户端（可控假 Worker：验证超时/取消/异常都 terminate）
// ============================================================
console.log('\n## 4. Worker 协议 / 超时终止 / 取消 / 回包校验')
{
  const good = new Uint8Array(excel.workbookToBytes(skusWorkbook))
  const reqBytes = good.buffer.slice(0)
  const okRes = handleExcelImportRequest({ kind: 'skus', bytes: reqBytes })
  check('消息协议：handleExcelImportRequest 成功时回包键只有 ok / matrix，matrix 为纯字符串二维数组（无 workbook / 函数）',
    same(Object.keys(okRes).sort(), ['matrix', 'ok']) && okRes.ok === true && okRes.matrix.every(r => r.every(c => typeof c === 'string')) &&
    same(okRes.matrix, excel.masterWorkbookToMatrix(skusWorkbook, 'skus')))
  const badKind = handleExcelImportRequest({ kind: 'not-a-kind', bytes: new Uint8Array([1, 2, 3]).buffer })
  check('消息协议：内核异常收敛为 { ok:false, error:{ code, message } }，不抛出到 Worker 全局',
    badKind.ok === false && badKind.error.code === 'BAD_KIND' && typeof badKind.error.message === 'string')
  const badInput = handleExcelImportRequest({ kind: 'skus', bytes: 'not-binary' })
  check('消息协议：非二进制载荷 → BAD_INPUT', badInput.ok === false && badInput.error.code === 'BAD_INPUT')
  check('消息协议：回包可结构化克隆且克隆后完全一致', same(structuredClone(okRes), okRes))
}

function makeFakeWorker () {
  return {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    posted: [],
    terminated: 0,
    postMessage (payload, transfer = []) {
      // 与浏览器 / Node 的真实 transfer 语义一致：记录快照后把转移列表里的 ArrayBuffer 在发送方 detach
      const snapshot = payload && payload.bytes instanceof ArrayBuffer ? Array.from(new Uint8Array(payload.bytes)) : null
      this.posted.push({ payload, transfer, snapshot })
      if (transfer.length) structuredClone(payload, { transfer })
    },
    terminate () { this.terminated++ },
    emitMessage (data) { if (this.onmessage) this.onmessage({ data }) },
    emitError (event) { if (this.onerror) this.onerror(event) },
    emitMessageError () { if (this.onmessageerror) this.onmessageerror({}) }
  }
}
const SAMPLE_MATRIX = [['编码', '名称'], ['C-01', '苹果']]
{
  // 成功：字节 transfer 出主线程，回调只拿到矩阵，结束即 terminate
  const w = makeFakeWorker()
  const input = new Uint8Array([1, 2, 3, 4]).buffer
  const pending = parseMasterWorkbookInWorker(input, 'skus', { createWorker: () => w, timeoutMs: 5000 })
  const call = w.posted[0]
  check('成功路径：postMessage 载荷为 { kind, bytes: ArrayBuffer }，transfer 列表就是同一个 buffer；原始 buffer 已在主线程 detach',
    w.posted.length === 1 && call.payload.kind === 'skus' && call.payload.bytes instanceof ArrayBuffer &&
    call.transfer.length === 1 && call.transfer[0] === call.payload.bytes && same(call.snapshot, [1, 2, 3, 4]) &&
    call.payload.bytes.byteLength === 0 && input.byteLength === 0)
  w.emitMessage({ ok: true, matrix: SAMPLE_MATRIX })
  const res = await pending
  check('成功路径：Promise 结果就是规范化矩阵本身（不是工作簿对象），Worker 随即 terminate 且回调已摘除',
    same(res, SAMPLE_MATRIX) && w.terminated === 1 && w.onmessage === null && w.onerror === null && w.onmessageerror === null)
  w.emitMessage({ ok: true, matrix: [['LATE']] })
  check('成功路径：terminate 后迟到的消息不会二次 settle / 改写结果', same(res, SAMPLE_MATRIX) && w.terminated === 1)
}
{
  // 子视图：只复制出视图范围，不把底层多余字节交给 Worker
  const w = makeFakeWorker()
  const backing = new Uint8Array([9, 1, 2, 3, 9])
  const view = backing.subarray(1, 4)
  const pending = parseMasterWorkbookInWorker(view, 'skus', { createWorker: () => w, timeoutMs: 5000 })
  const sentBuffer = w.posted[0].payload.bytes
  check('子视图：Uint8Array.subarray(1,4) 只把 [1,2,3] 复制进精确长度的新 buffer 交给 Worker，原 buffer 不被 detach',
    same(w.posted[0].snapshot, [1, 2, 3]) && sentBuffer.byteLength === 0 && backing.byteLength === 5 && backing[0] === 9 &&
    w.posted[0].transfer[0] === sentBuffer)
  w.emitMessage({ ok: true, matrix: [] })
  check('空矩阵（空工作表）是合法回包', same(await pending, []))
}
{
  // 上限：主线程侧在创建 Worker 之前就拒绝
  let spawned = 0
  const w = makeFakeWorker()
  const opts = { createWorker: () => { spawned++; return w } }
  const big = await settle(parseMasterWorkbookInWorker(new Uint8Array(EXCEL_IMPORT_MAX_BYTES + 1), 'skus', opts))
  check('主线程上限：超过 10 MiB 的字节在创建 Worker 之前直接拒绝 → TOO_LARGE', big.error?.code === 'TOO_LARGE' && spawned === 0 && /10 MB/.test(big.error.message), errText(big.error))
  const empty = await settle(parseMasterWorkbookInWorker(new Uint8Array(0), 'skus', opts))
  const bad = await settle(parseMasterWorkbookInWorker({ not: 'bytes' }, 'skus', opts))
  check('主线程上限：空字节 → EMPTY_FILE；非二进制 → BAD_INPUT；两种情况都不创建 Worker', empty.error?.code === 'EMPTY_FILE' && bad.error?.code === 'BAD_INPUT' && spawned === 0)
  let assertOk = true; let assertErr = null
  try { assertExcelImportSize(EXCEL_IMPORT_MAX_BYTES) } catch (e) { assertOk = false; assertErr = e }
  const overSize = capture(() => assertExcelImportSize(EXCEL_IMPORT_MAX_BYTES + 1))
  const zeroSize = capture(() => assertExcelImportSize(0))
  check('assertExcelImportSize：恰好 10 MiB 允许；多 1 字节 → TOO_LARGE；0 字节 → EMPTY_FILE',
    assertOk && overSize.error?.code === 'TOO_LARGE' && zeroSize.error?.code === 'EMPTY_FILE', assertErr ? errText(assertErr) : '')
}
{
  // 超时：不回复的 Worker 到点被 terminate，Promise 只 reject 一次
  const w = makeFakeWorker()
  const started = Date.now()
  const res = await settle(parseMasterWorkbookInWorker(new Uint8Array([1]).buffer, 'skus', { createWorker: () => w, timeoutMs: 30 }))
  const elapsed = Date.now() - started
  check('超时终止：Worker 不回复时按 timeoutMs reject(TIMEOUT)，仅 terminate 一次，回调清空',
    res.error?.code === 'TIMEOUT' && /超时/.test(res.error.message) && w.terminated === 1 && w.onmessage === null && elapsed >= 20 && elapsed < 2000,
    JSON.stringify({ code: res.error?.code, elapsed, terminated: w.terminated }))
  w.emitMessage({ ok: true, matrix: [['迟到']] })
  check('超时终止：terminate 之后迟到的回包被忽略，不会把已拒绝的 Promise 变成成功', res.error?.code === 'TIMEOUT' && w.terminated === 1)
}
{
  // 取消：AbortSignal 中止 → terminate；预先已取消则不创建 Worker
  const w = makeFakeWorker()
  const ctrl = new AbortController()
  const pending = parseMasterWorkbookInWorker(new Uint8Array([1]).buffer, 'skus', { createWorker: () => w, timeoutMs: 5000, signal: ctrl.signal })
  ctrl.abort()
  const res = await settle(pending)
  check('取消：解析中 abort → reject(ABORTED) 并立刻 terminate Worker', res.error?.code === 'ABORTED' && w.terminated === 1 && w.onmessage === null, errText(res.error))
  let spawned = 0
  const pre = new AbortController(); pre.abort()
  const res2 = await settle(parseMasterWorkbookInWorker(new Uint8Array([1]).buffer, 'skus', { signal: pre.signal, createWorker: () => { spawned++; return makeFakeWorker() } }))
  check('取消：signal 已预先 aborted 时不创建 Worker，直接 reject(ABORTED)', res2.error?.code === 'ABORTED' && spawned === 0)
}
{
  // Worker 回传业务错误 / 非法回包 / 运行时异常 / 反序列化失败 / 启动失败 / 发送失败
  const w1 = makeFakeWorker()
  const p1 = parseMasterWorkbookInWorker(new Uint8Array([1]).buffer, 'skus', { createWorker: () => w1, timeoutMs: 5000 })
  w1.emitMessage({ ok: false, error: { code: 'TOO_MANY_ROWS', message: '工作表超过行上限' } })
  const r1 = await settle(p1)
  check('业务错误回包：错误码与中文提示原样传给调用方，并 terminate Worker', r1.error?.code === 'TOO_MANY_ROWS' && r1.error?.message === '工作表超过行上限' && w1.terminated === 1, errText(r1.error))

  for (const [label, badReply] of [['非字符串单元格', { ok: true, matrix: [['编码', 123]] }], ['非矩阵行', { ok: true, matrix: ['编码'] }], ['缺少 ok 字段', { matrix: SAMPLE_MATRIX }]]) {
    const w = makeFakeWorker()
    const p = parseMasterWorkbookInWorker(new Uint8Array([1]).buffer, 'skus', { createWorker: () => w, timeoutMs: 5000 })
    w.emitMessage(badReply)
    const r = await settle(p)
    check(`回包校验：${label} → reject(BAD_MATRIX/BAD_REPLY) 并 terminate，绝不把非法结构交给界面`,
      ['BAD_MATRIX', 'BAD_REPLY'].includes(r.error?.code) && w.terminated === 1, errText(r.error))
  }

  const w2 = makeFakeWorker()
  const p2 = parseMasterWorkbookInWorker(new Uint8Array([1]).buffer, 'skus', { createWorker: () => w2, timeoutMs: 5000 })
  let prevented = false
  w2.emitError({ message: 'worker crashed', preventDefault () { prevented = true } })
  const r2 = await settle(p2)
  check('Worker onerror：阻止全局未捕获异常并 reject(WORKER_ERROR)，terminate 一次', r2.error?.code === 'WORKER_ERROR' && /worker crashed/.test(r2.error.message) && prevented && w2.terminated === 1, errText(r2.error))

  const w3 = makeFakeWorker()
  const p3 = parseMasterWorkbookInWorker(new Uint8Array([1]).buffer, 'skus', { createWorker: () => w3, timeoutMs: 5000 })
  w3.emitMessageError()
  const r3 = await settle(p3)
  check('Worker onmessageerror：reject(MESSAGE_ERROR) 并 terminate', r3.error?.code === 'MESSAGE_ERROR' && w3.terminated === 1, errText(r3.error))

  const startFail = await settle(parseMasterWorkbookInWorker(new Uint8Array([1]).buffer, 'skus', { createWorker: () => { throw new Error('CSP blocked') }, timeoutMs: 5000 }))
  check('Worker 启动失败：reject(WORKER_START_FAILED) 且带原因，不悬挂 Promise', startFail.error?.code === 'WORKER_START_FAILED' && /CSP blocked/.test(startFail.error.message), errText(startFail.error))

  const w4 = makeFakeWorker()
  w4.postMessage = () => { throw new Error('DataCloneError') }
  const r4 = await settle(parseMasterWorkbookInWorker(new Uint8Array([1]).buffer, 'skus', { createWorker: () => w4, timeoutMs: 5000 }))
  check('Worker 发送失败：postMessage 抛错 → reject(WORKER_POST_FAILED) 并 terminate，不留定时器', r4.error?.code === 'WORKER_POST_FAILED' && w4.terminated === 1, errText(r4.error))
}
{
  // 编排入口 parseMasterImportFile：先看 size，再 readBytes，再交给 Worker
  let reads = 0; let spawned = 0
  const opts = { readBytes: async () => { reads++; return new Uint8Array([1]).buffer }, createWorker: () => { spawned++; return makeFakeWorker() } }
  const big = await settle(parseMasterImportFile({ size: EXCEL_IMPORT_MAX_BYTES + 1, name: 'huge.xlsx' }, 'skus', opts))
  const zero = await settle(parseMasterImportFile({ size: 0, name: 'empty.xlsx' }, 'skus', opts))
  check('上传编排：超大 / 空文件在读字节与创建 Worker 之前就被拒绝（readBytes=0、createWorker=0）',
    big.error?.code === 'TOO_LARGE' && zero.error?.code === 'EMPTY_FILE' && reads === 0 && spawned === 0,
    JSON.stringify({ big: big.error?.code, zero: zero.error?.code, reads, spawned }))
  const w = makeFakeWorker()
  const valid = parseMasterImportFile({ size: 4, name: 'ok.xlsx' }, 'categories', { readBytes: async () => { reads++; return new Uint8Array([1, 2, 3, 4]).buffer }, createWorker: () => w, timeoutMs: 5000 })
  await tick()
  const posted = w.posted.length === 1 && w.posted[0].payload.kind === 'categories'
  w.emitMessage({ ok: true, matrix: SAMPLE_MATRIX })
  const out = await settle(valid)
  check('上传编排：合法文件按 size → readBytes → Worker 顺序执行，最终只把矩阵交回调用方', posted && reads === 1 && same(out.value, SAMPLE_MATRIX),
    JSON.stringify({ posted, postedCount: w.posted.length, reads, out: out.error ? errText(out.error) : out.value }))
}

// ============================================================
// 5. 真实独立线程运行 src/workers/excelImport.worker.js（Node worker_threads + 浏览器 Worker 全局适配）
// ============================================================
console.log('\n## 5. 真实 Worker 线程（官方 SheetJS 在独立线程内解析）')
function runWorkerThread (payload, transferList = []) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./fixtures/excel-worker-node-host.mjs', import.meta.url))
    let done = false
    const finish = (fn, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      Promise.resolve(worker.terminate()).then(() => fn(value), () => fn(value))
    }
    const timer = setTimeout(() => finish(reject, new Error('worker thread test timeout')), 20000)
    worker.once('message', msg => finish(resolve, msg))
    worker.once('error', err => finish(reject, err))
    try { worker.postMessage(payload, transferList) } catch (err) { finish(reject, err) }
  })
}
{
  const expected = excel.masterWorkbookToMatrix(skusWorkbook, 'skus')
  const bytes = new Uint8Array(excel.workbookToBytes(skusWorkbook))
  const out = await settle(runWorkerThread({ kind: 'skus', bytes: bytes.buffer }, [bytes.buffer]))
  check('真实 Worker 线程：worker 入口在独立线程用 xlsx@0.20.3 解析 xlsx，回包仅有 ok + matrix 且与主线程预期完全一致，入参 buffer 已转移',
    !out.error && out.value?.ok === true && Object.keys(out.value).sort().join(',') === 'matrix,ok' &&
    same(out.value.matrix, expected) && bytes.byteLength === 0,
    out.error ? errText(out.error) : JSON.stringify(out.value)?.slice(0, 300))
  const badIn = new Uint8Array([1, 2, 3])
  const bad = await settle(runWorkerThread({ kind: 'not-a-kind', bytes: badIn.buffer }, [badIn.buffer]))
  check('真实 Worker 线程：解析异常被收敛成错误回包（BAD_KIND），线程不崩溃、主线程收到可读提示',
    !bad.error && bad.value?.ok === false && bad.value.error?.code === 'BAD_KIND' && typeof bad.value.error.message === 'string',
    bad.error ? errText(bad.error) : JSON.stringify(bad.value))
}

// ============================================================
// 6. 导出 / 后处理回归（fflate 0.8.4 改 XML；生成的字节仍可被 SheetJS 0.20.3 读回）
// ============================================================
console.log('\n## 6. 导出 / 后处理回归（拣货单样式化、通用表格、盘点核对表）')
{
  const pick = excel.buildPickListWorkbook({
    categories: [{ id: 1, name: '常温奶类', sort_order: 0 }],
    skus: [{ id: 1, code: 'S1', name: '纯牛奶', spec: '250ml', category_id: 1, sort_order: 0, unit: '箱', active: 1 }],
    partners: [{ id: 5, name: '示例门店 A', kind: 'customer' }],
    documents: [{ id: 10, doc_no: 'CKD-001', doc_type: 'CKD', status: 'confirmed', partner_id: 5, partner_name: '示例门店 A', note: '整箱', lines: [{ sku_id: 1, qty: 2 }] }],
    statuses: ['draft', 'confirmed'], categoryIds: [], partnerIds: [], rowMode: 'customer', onlyNonEmpty: false,
    withCategoryRow: true, showNote: false, showRowTotal: true, generatedAt: '2026-12-22T14:11:00.000Z'
  })
  const rawBytes = new Uint8Array(excel.workbookToBytes(pick))
  const styledBytes = excel.workbookToCenteredBytes(pick)
  const rawFiles = unzipSync(rawBytes)
  const styledFiles = unzipSync(styledBytes)
  const rawSheet = strFromU8(rawFiles['xl/worksheets/sheet1.xml'])
  const styledSheet = strFromU8(styledFiles['xl/worksheets/sheet1.xml'])
  const rawStyles = strFromU8(rawFiles['xl/styles.xml'])
  const styledStyles = strFromU8(styledFiles['xl/styles.xml'])
  const rawXfs = Number((rawStyles.match(/<cellXfs count="(\d+)">/) || [])[1])
  const styledXfs = Number((styledStyles.match(/<cellXfs count="(\d+)">/) || [])[1])
  check('拣货单后处理（fflate 0.8.4 unzipSync/zipSync）：styles.xml 追加 2 条 xf；普通行居中 s=1，客户行黑框 s=2 + ht="25" customHeight="1"',
    rawXfs === 1 && styledXfs === rawXfs + 2 && !/\bs="/.test(rawSheet) && /ht="25" customHeight="1"/.test(styledSheet) &&
    /<c r="A1"[^>]*\bs="1"/.test(styledSheet) && /<c r="A5"[^>]*\bs="2"/.test(styledSheet) && styledSheet.length > rawSheet.length,
    JSON.stringify({ rawXfs, styledXfs, styledLen: styledSheet.length }))
  let reread = null; let rereadErr = null
  try { reread = XLSX.read(styledBytes, { type: 'array' }) } catch (e) { rereadErr = e }
  const summary = reread ? XLSX.utils.sheet_to_json(reread.Sheets['拣货汇总'], { header: 1 }) : []
  check('拣货单读回（SheetJS 0.20.3）：后处理后的 xlsx 仍可正常打开，三张表与客户行数据保留',
    !rereadErr && reread.SheetNames.join('|') === '拣货汇总|拣货明细|导出说明' && JSON.stringify(summary).includes('示例门店 A') && JSON.stringify(summary).includes('纯牛奶'),
    errText(rereadErr))
}
{
  const table = excel.buildTableWorkbook([{ name: '库存查询', headers: ['商品', '数量'], rows: [['纯牛奶', 12], ['杯盖', 0]] }], { generatedAt: '2026-12-27T02:00:00.000Z' })
  excel.appendNoteSheet(table, [['导出时间', '2026-12-27 10:00']], '查询条件')
  const wb = XLSX.read(new Uint8Array(excel.workbookToBytes(table)), { type: 'array' })
  const rows = XLSX.utils.sheet_to_json(wb.Sheets['库存查询'], { header: 1 })
  check('通用表格导出 + 说明页（SheetJS 0.20.3 写出 → 读回）：工作表、表头、数值行与说明页均保留',
    wb.SheetNames.join('|') === '库存查询|查询条件' && rows[0].join('|') === '商品|数量' && rows[1].join('|') === '纯牛奶|12' && rows[2].join('|') === '杯盖|0')
  const checkWb = excel.buildStockCheckWorkbook({
    products: [{ title: '纯牛奶 250ml', locGroups: [{ locName: '成品仓', items: [{ poolLabel: '可用库存', qtyText: '12箱' }] }] }],
    noteRows: [['导出时间', '2026-12-27 10:00']], generatedAt: '2026-12-27T02:00:00.000Z'
  })
  const cw = XLSX.read(new Uint8Array(excel.workbookToBytes(checkWb)), { type: 'array' })
  const crows = XLSX.utils.sheet_to_json(cw.Sheets['盘点核对表'], { header: 1 })
  check('盘点核对表导出（含备注页）：读回后商品行与「其中：库位-库存池」条目保留',
    cw.SheetNames.join('|') === '盘点核对表|导出说明' && JSON.stringify(crows).includes('纯牛奶 250ml') && JSON.stringify(crows).includes('其中：成品仓-可用库存'))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
