// ============================================================
// Excel 导入 / 导出：纯逻辑层，不碰 DOM、不碰网络。
// 浏览器文件 IO 统一放在 src/api/index.js（downloadBytes / readFileBytes）。
// 迁 uni-app 时，只替换传输层的文件读写，本文件可原样复用。
// 注意：本文件只负责「生成 / 后处理」工作簿，不再提供在主线程把外部原始字节
// 读成工作簿的入口；外部上传文件的 XLSX.read 只在解析 Worker（src/workers/excelImport.worker.js）
// 内执行，主线程经 src/core/excelImport.js 只接收规范化矩阵。
// ============================================================
import * as XLSX from 'xlsx'
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate'
import { businessDateTime, businessParts } from './time.js'
import { MASTER_IMPORT_DEFS } from './masterImportDefs.js'

export { MASTER_IMPORT_DEFS }

export const IMPORT_HEADERS = [
  '组号', '单据类型', '库位编码', '目标库位编码', '商品编码',
  '数量', '调入数量', '实盘数', '绑定盘点单号', '链接单号', '备注', '往来单位编码',
  '借贷方向', '行库位编码' // v0.14 转换单：借/贷 + 每行独立库位
]

export const TYPE_ALIAS = {
  RKD: 'RKD', CKD: 'CKD', DHD: 'DHD', PDD: 'PDD', PDTZD: 'PDTZD', ZHD: 'ZHD',
  入库单: 'RKD', 出库单: 'CKD', 调货单: 'DHD', 盘点单: 'PDD', 盘点调整单: 'PDTZD', 转换单: 'ZHD'
}
export const TYPE_LABEL = {
  RKD: '入库单', CKD: '出库单', DHD: '调货单', PDD: '盘点单', PDTZD: '盘点调整单', ZHD: '转换单'
}
const QTY_RE = /^[+-]?\d+(\.\d{1,4})?$/
// active 只影响新建单据下拉框；对照表照常列出全部资料，只额外标注状态便于核对
export const isActiveMaster = x => x.active === undefined || x.active === true || Number(x.active) === 1
export const activeText = x => x.deleted_at ? '已删除' : (isActiveMaster(x) ? '活跃' : '不活跃')
const norm = v => String(v ?? '').trim()
const cell = v => (v === null || v === undefined) ? '' : String(v)

// ---- 工作簿字节 ----------------------------------------------------------
export function workbookToBytes (wb) {
  return XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: true })
}

// SheetJS 社区版不写单元格样式（cellStyles 开关实测无效）。
// 合并拣货单需要「水平居中 + 垂直居中」「客户行行高」「商品列黑框」，
// 这里在生成 xlsx 字节后直接改内部 XML：styles.xml 追加居中/带框两条 xf，
// worksheet XML 给 <c> 挂样式、给客户行 <row> 加行高。纯字节后处理，不依赖 DOM / 网络。

// 客户行行高（磅），按需求方 2026-11-23 要求固定 25 磅
const PICK_ROW_HEIGHT_PT = 25
const colLetterToIndex = letters => {
  let n = 0
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

export function workbookToCenteredBytes (wb) {
  const raw = workbookToBytes(wb)
  const files = unzipSync(new Uint8Array(raw))
  const styleName = 'xl/styles.xml'
  let stylesXml = strFromU8(files[styleName])
  const xfMatch = stylesXml.match(/<cellXfs count="(\d+)">([\s\S]*?)<\/cellXfs>/)
  if (!xfMatch) return raw // 结构异常时安全降级为无样式版本

  const xfCount = Number(xfMatch[1])
  const centerIndex = xfCount // 居中样式索引
  // 黑框：styles.xml 里追加一条四边 thin 纯黑边框
  let borderId = 0
  const bMatch = stylesXml.match(/<borders count="(\d+)">([\s\S]*?)<\/borders>/)
  if (bMatch) {
    borderId = Number(bMatch[1])
    const blackBorder = '<border><left style="thin"><color rgb="FF000000"/></left><right style="thin"><color rgb="FF000000"/></right><top style="thin"><color rgb="FF000000"/></top><bottom style="thin"><color rgb="FF000000"/></bottom><diagonal/></border>'
    stylesXml = stylesXml.replace(bMatch[0], `<borders count="${borderId + 1}">${bMatch[2]}${blackBorder}</borders>`)
  }
  const borderIndex = xfCount + 1 // 居中+黑框样式索引
  const centerXf = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'
  const borderXf = `<xf numFmtId="0" fontId="0" fillId="0" borderId="${borderId}" xfId="0" applyAlignment="1" applyBorder="1"><alignment horizontal="center" vertical="center"/></xf>`
  stylesXml = stylesXml.replace(
    xfMatch[0],
    `<cellXfs count="${xfCount + 2}">${xfMatch[2]}${centerXf}${borderXf}</cellXfs>`
  )
  files[styleName] = strToU8(stylesXml)

  // 客户行标记由 buildPickListWorkbook 挂在 wb 上：{ sheet, rows:[{ r: Excel行号(1起), cols:[0起列号] }] }
  const meta = wb['!wmsPickStyle']
  const sheetIdx = meta ? Math.max(0, (wb.SheetNames || []).indexOf(meta.sheet)) : -1
  const rowMap = new Map()
  if (meta && Array.isArray(meta.rows)) {
    for (const x of meta.rows) rowMap.set(x.r, new Set(x.cols))
  }

  for (const name of Object.keys(files)) {
    const m = name.match(/^xl\/worksheets\/sheet(\d+)\.xml$/)
    if (!m) continue
    let sheetXml = strFromU8(files[name])
    // 居中：只给已有 <c ...> 加 s；空占位保持原样，不影响合并单元格结构
    sheetXml = sheetXml.replace(/<c\b([^>]*?)(\/?)>/g, (mm, attrs, slash) => {
      if (/\bs\s*=/.test(attrs)) return mm
      return `<c${attrs} s="${centerIndex}"${slash}>`
    })
    if (Number(m[1]) - 1 === sheetIdx && rowMap.size) {
      // 行高：客户行（含客户名）设为 30px
      sheetXml = sheetXml.replace(/<row\b([^>]*)(\/?)>/g, (mm, attrs, slash) => {
        const rm = attrs.match(/\br="(\d+)"/)
        if (!rm || !rowMap.has(Number(rm[1]))) return mm
        let a = attrs
        if (/\bht\s*=/.test(a)) a = a.replace(/\bht\s*=\s*"[^"]*"/, `ht="${PICK_ROW_HEIGHT_PT}"`)
        else a += ` ht="${PICK_ROW_HEIGHT_PT}"`
        if (/\bcustomHeight\s*=/.test(a)) a = a.replace(/\bcustomHeight\s*=\s*"[^"]*"/, 'customHeight="1"')
        else a += ' customHeight="1"'
        return `<row${a}${slash}>`
      })
      // 黑框：客户行整行（含客户名称列、商品列、合计列）的单元格
      sheetXml = sheetXml.replace(/(<row\b[^>]*>)([\s\S]*?)(<\/row>)/g, (mm, open, body, close) => {
        const rm = open.match(/\br="(\d+)"/)
        if (!rm) return mm
        const cols = rowMap.get(Number(rm[1]))
        if (!cols) return mm
        const newBody = body.replace(/<c\b([^>]*?)(\/?)>/g, (cm, attrs, slash) => {
          const cm2 = attrs.match(/\br="([A-Z]+)\d+"/)
          if (!cm2 || !cols.has(colLetterToIndex(cm2[1]))) return cm
          const sAttr = `s="${borderIndex}"`
          const withStyle = /\bs\s*=/.test(attrs)
            ? attrs.replace(/\bs\s*=\s*"[^"]*"/, sAttr)
            : `${attrs} ${sAttr}`
          return `<c${withStyle}${slash}>`
        })
        return open + newBody + close
      })
    }
    files[name] = strToU8(sheetXml)
  }
  return zipSync(files, { level: 6 })
}

function aoaSheet (wb, name, aoa, widths = []) {
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  ws['!cols'] = widths.length ? widths.map(w => ({ wch: w })) : (aoa[0] || []).map(() => ({ wch: 16 }))
  ws['!freeze'] = { xSplit: 0, ySplit: 1 }
  XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31))
  return ws
}

// ---- 文本 → 矩阵：支持 Excel 复制粘贴（TSV）与 CSV ------------------------
// 整文状态机：引号内可含分隔符与换行，"" 转义为字面引号；空行不产出记录
function splitDelimitedRecords (text, sep) {
  const out = []
  const s = String(text || '')
  let row = [], cur = '', quoted = false, touched = false
  const pushField = () => { row.push(cur); cur = '' }
  const pushRow = () => {
    pushField()
    if (row.some(c => norm(c) !== '')) out.push(row)
    row = []
  }
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cur += '"'; i++ }
        else quoted = false
      } else cur += ch
    } else if (ch === '"' && cur === '') {
      quoted = true
    } else if (ch === sep) {
      touched = true
      pushField()
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && s[i + 1] === '\n') i++
      pushRow()
      touched = false
    } else {
      cur += ch
      touched = true
    }
  }
  if (touched || row.length || cur !== '') pushRow()
  return out
}

// 扫描前几条非空记录（引号外）统计 Tab / 逗号，避免首行标题无逗号被误判成 Tab
function detectDelimiter (text) {
  const s = String(text || '')
  let quoted = false, records = 0, tabs = 0, commas = 0, lineContent = false
  for (let i = 0; i < s.length && records < 8; i++) {
    const ch = s[i]
    if (quoted) {
      if (ch === '"') { if (s[i + 1] === '"') i++; else quoted = false }
      continue
    }
    if (ch === '"') { quoted = true; lineContent = true; continue }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && s[i + 1] === '\n') i++
      if (lineContent) records++
      lineContent = false
      continue
    }
    if (ch === '\t') { tabs++; lineContent = true }
    else if (ch === ',') { commas++; lineContent = true }
    else if (ch.trim() !== '') lineContent = true
  }
  if (tabs > 0 && (commas === 0 || tabs >= commas)) return '\t'
  if (commas > 0) return ','
  return '\t'
}

export function textToMatrix (text) {
  const sep = detectDelimiter(text)
  return splitDelimitedRecords(text, sep).map(r => r.map(norm))
}

/** 在工作簿里定位导入数据表：优先按表名，其次按「同一行同时含组号+单据类型」的表头 */
export function workbookToMatrix (wb) {
  const matrixOf = name => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '', raw: false })
    .map(r => r.map(cell))
  const preferred = ['单据导入', '导入格式_可回填']
  for (const name of preferred) {
    if (wb.SheetNames.includes(name)) return matrixOf(name)
  }
  for (const name of wb.SheetNames) {
    const m = matrixOf(name)
    if (m.some(r => r.some(c => norm(c) === '组号') && r.some(c => norm(c) === '单据类型'))) return m
  }
  return matrixOf(wb.SheetNames[0])
}

/** 矩阵 → 行对象数组（自动定位表头行；# 开头的示例行跳过） */
export function matrixToRows (matrix) {
  let hi = matrix.findIndex(r => r.some(c => norm(c) === '组号') && r.some(c => norm(c) === '单据类型'))
  if (hi < 0) hi = matrix.findIndex(r => r.some(c => norm(c) === '组号') || r.some(c => norm(c) === '单据类型'))
  if (hi < 0) hi = 0
  const headers = matrix[hi].map(norm)
  const rows = []
  for (let i = hi + 1; i < matrix.length; i++) {
    const r = matrix[i]
    if (!r || r.every(c => !norm(c))) continue
    const o = {}
    headers.forEach((h, j) => { if (h) o[h] = norm(r[j]) })
    if (norm(o['组号']).startsWith('#')) continue // 模板里的示例行
    rows.push({ ...o, __row: i + 1 })
  }
  return { headers, rows }
}

// ---- 导入校验与分组 ------------------------------------------------------
function resolve (list, value, fields, label) {
  const v = norm(value).toLowerCase()
  if (!v) return { error: `${label}不能为空` }
  for (const f of fields) {
    const hit = list.filter(x => norm(x[f]).toLowerCase() === v)
    if (hit.length === 1) return { id: hit[0].id }
    if (hit.length > 1) return { error: `${label}「${value}」对应多条记录，请改用编码` }
  }
  return { error: `${label}「${value}」在基础资料中不存在` }
}

/**
 * 行对象 → 服务端可直接消费的 groups。
 * 返回 { groups, errors, status }；status 与 rows 一一对应，供预览表显示。
 */
export function normalizeImport (rows, { skus, locations, documents, partners = [] }) {
  const errors = []
  const status = rows.map(() => ({ ok: true, msg: '可导入' }))
  const buckets = new Map()

  const mark = (i, msg) => {
    status[i] = { ok: false, msg }
    errors.push({ row: rows[i].__row || i + 2, msg })
  }

  rows.forEach((r, i) => {
    const typeRaw = norm(r['单据类型']).toUpperCase()
    const docType = TYPE_ALIAS[typeRaw] || TYPE_ALIAS[norm(r['单据类型'])]
    if (!docType) { mark(i, `未知单据类型「${r['单据类型']}」`); return }
    // 转换单每行自带库位（行库位编码），主「库位编码」可留空；其余单据照旧用主库位
    const isConvert = docType === 'ZHD'
    const locCode = isConvert ? (norm(r['行库位编码']) || norm(r['库位编码'])) : r['库位编码']
    const loc = resolve(locations, locCode, ['code', 'name'], isConvert ? '行库位' : '库位')
    if (loc.error) { mark(i, loc.error); return }
    const sku = resolve(skus, r['商品编码'], ['code', 'name'], '商品')
    if (sku.error) { mark(i, sku.error); return }

    // 借贷方向：转换单必填「借/贷」或 debit/credit
    let side = ''
    if (isConvert) {
      const raw = norm(r['借贷方向']).toLowerCase()
      if (['借', 'debit', 'd', '转入', '+'].includes(raw)) side = 'debit'
      else if (['贷', 'credit', 'c', '转出', '-'].includes(raw)) side = 'credit'
      else { mark(i, `转换单「借贷方向」须填 借 或 贷（当前「${r['借贷方向']}」）`); return }
    }

    let toLocId = null
    if (docType === 'DHD') {
      const to = resolve(locations, r['目标库位编码'], ['code', 'name'], '目标库位')
      if (to.error) { mark(i, to.error); return }
      if (Number(to.id) === Number(loc.id)) { mark(i, '调出与目标库位不能相同'); return }
      toLocId = Number(to.id)
    }

    // 往来单位：入库单必须是供应商，出库单必须是客户（与服务端同口径校验）
    let partnerId = null
    if (docType === 'RKD' || docType === 'CKD') {
      const kind = docType === 'RKD' ? 'supplier' : 'customer'
      const label = kind === 'supplier' ? '供应商' : '客户'
      const pr = resolve(partners.filter(p => p.kind === kind), r['往来单位编码'], ['code', 'name'], label)
      if (pr.error) { mark(i, `${pr.error}（${docType === 'RKD' ? '入库单' : '出库单'}须填${label}编码）`); return }
      partnerId = Number(pr.id)
    }

    const qty = norm(r['数量']).replace(/^\+/, '')
    const counted = norm(r['实盘数']).replace(/^\+/, '')
    // v0.29：调入数量列保留在模板中只为兼容旧文件，导入时忽略——调入恒等于调出。
    if (counted && !QTY_RE.test(counted)) { mark(i, `实盘数「${counted}」不合法（最多 4 位小数）`); return }
    if (docType === 'PDD') {
      // 盘点单只需商品 + 实盘数；数量列留空
    } else {
      if (!qty) { mark(i, '数量不能为空'); return }
      if (!QTY_RE.test(qty)) { mark(i, `数量「${qty}」不合法（最多 4 位小数）`); return }
      if (Number(qty) === 0) { mark(i, '数量不能为 0（入库 / 出库不允许 0 数量）'); return }
    }

    const key = norm(r['组号']) || `__single_${i}`
    if (!buckets.has(key)) buckets.set(key, {
      key, docType, locId: isConvert ? null : Number(loc.id), partnerId, toLocId, rows: [], idx: []
    })
    const b = buckets.get(key)
    if (b.docType !== docType) {
      mark(i, `同一组号「${key}」内单据类型必须一致`); return
    }
    if (!isConvert && b.locId !== Number(loc.id)) {
      mark(i, `同一组号「${key}」内库位必须一致`); return
    }
    if (b.partnerId !== partnerId) { mark(i, `同一组号「${key}」内往来单位必须一致`); return }
    if (docType === 'DHD' && toLocId && Number(b.toLocId) !== Number(toLocId)) {
      mark(i, `同一组号「${key}」内目标库位必须一致（整单级）`); return
    }
    b.rows.push({
      sku_id: Number(sku.id), loc_id: Number(loc.id), to_loc_id: toLocId,
      qty, counted_qty: counted,
      ...(isConvert ? { side, line_loc_id: Number(loc.id) } : {})
    })
    b.idx.push(i)
    b.note = norm(r['备注']) || b.note || ''
    b.stocktakeNo = norm(r['绑定盘点单号']) || b.stocktakeNo || ''
    b.linkNo = norm(r['链接单号']) || b.linkNo || ''
  })

  const groups = []
  for (const b of buckets.values()) {
    if (!b.idx.length) continue
    // 组内备注 / 单号取第一非空值；不一致时报错
    for (const i of b.idx) {
      const r = rows[i]
      if (norm(r['备注']) && b.note && norm(r['备注']) !== b.note) { mark(i, '同一组号内备注不一致'); break }
    }
    let stocktakeId = null, linkDocId = null
    if (b.docType === 'PDTZD') {
      if (!b.stocktakeNo) { errors.push({ row: rows[b.idx[0]].__row, msg: '盘点调整单必须填「绑定盘点单号」' }); status[b.idx[0]] = { ok: false, msg: '缺少绑定盘点单号' } }
      else {
        const t = documents.find(d => d.doc_no === b.stocktakeNo && d.doc_type === 'PDD' && d.status === 'confirmed')
        if (!t) { errors.push({ row: rows[b.idx[0]].__row, msg: `绑定盘点单 ${b.stocktakeNo} 不存在或未确认` }); status[b.idx[0]] = { ok: false, msg: '绑定盘点单无效' } }
        else stocktakeId = t.id
      }
    }
    if (b.linkNo) {
      const target = documents.find(d => d.doc_no === b.linkNo)
      if (!target) errors.push({ row: rows[b.idx[0]].__row, msg: `链接单号 ${b.linkNo} 不存在` })
      else linkDocId = target.id
    }
    if (b.docType === 'PDD') {
      const seen = new Set()
      b.idx.forEach((rowIndex, pos) => {
        const skuId = b.rows[pos].sku_id
        if (seen.has(skuId)) mark(rowIndex, '同一盘点组内同一商品只能出现一行')
        seen.add(skuId)
      })
    }
    groups.push({
      key: b.key, doc_type: b.docType, loc_id: b.locId,
      partner_id: b.partnerId || null, to_loc_id: b.toLocId || null,
      note: b.note || '', stocktake_id: stocktakeId, link_doc_id: linkDocId,
      lines: b.rows, rowNos: b.idx.map(i => rows[i].__row || i + 2)
    })
  }
  return { groups, errors, status }
}

/** 盘点工作台专用：粘贴「商品编码/名称 <Tab> 实盘数」 */
export function parseCountedPaste (text, skus) {
  const matrix = textToMatrix(text)
  const matched = [], errors = []
  matrix.forEach((r, i) => {
    if (r.length < 2 || !norm(r[1])) { errors.push(`第 ${i + 1} 行缺少实盘数`); return }
    const first = norm(r[0])
    if (/商品|编码|名称/.test(first) && /实盘|数量/.test(norm(r[1]))) return // 表头
    const s = resolve(skus, first, ['code', 'name'], '商品')
    if (s.error) { errors.push(`第 ${i + 1} 行：${s.error}`); return }
    const q = norm(r[1]).replace(/^\+/, '')
    if (q.startsWith('-')) { errors.push(`第 ${i + 1} 行：实盘数「${r[1]}」不能为负数`); return }
    if (!QTY_RE.test(q)) { errors.push(`第 ${i + 1} 行：实盘数「${r[1]}」不合法`); return }
    matched.push({ sku_id: Number(s.id), qty: q })
  })
  return { matched, errors }
}

// ---- 模板 ----------------------------------------------------------------
const INSTRUCTIONS = [
  ['仓储管理系统 · 单据批量导入模板'],
  [],
  ['怎么用'],
  ['1. 在「单据导入」页按行填写；同一张单据的多行明细使用相同「组号」，组号可以是任意文字（如 1、A、入库001）。'],
  ['2. 组号留空时，每一行各自生成一张独立单据。以 # 开头的行是示例/备注，导入时会被跳过。'],
  ['3. 也可以不下载本文件：在「导入 / 导出」页把 Excel 里复制的区域（含表头）直接粘贴进文本框，系统按同样格式解析。'],
  ['4. 填好后上传 .xlsx 文件，或直接粘贴；先预览校验结果，再点「确认导入」。全部单据在一个事务里创建，有一行不合格就整批回滚。'],
  ['5. 本模板只导入普通单据（RKD/CKD/DHD/ZHD/PDTZD），生成「已录入未确认」草稿，仍需逐单确认；盘点单 PDD 只能在盘点工作台创建与回填，通用导入会整批拒绝含 PDD 的文件。'],
  [],
  ['列说明'],
  ['组号', '同一组号 = 同一张单据；留空 = 每行一张单'],
  ['单据类型', 'RKD 入库单 / CKD 出库单 / DHD 调货单 / PDTZD 盘点调整单 / ZHD 转换单（也接受中文名称）；PDD 盘点单请到盘点工作台处理'],
  ['库位编码', '填「库位对照」页的编码或名称；一张单据只对应一个库位（转换单改用「行库位编码」，此列可留空）'],
  ['目标库位编码', '仅调货单必填，填调入库位'],
  ['商品编码', '填「商品对照」页的编码或名称；名称重复时必须用编码'],
  ['数量', '普通单据必填；可为负（冲销）、最多 4 位小数，例如 -200 / 0.2。模板数量一律以「最小销售单元」（账面基准）为准；作业单元换算只在网页新建单据里提供，例如 1 提 = 16 支时录 1600 表示 1600 支 = 100 提'],
  ['调入数量', '兼容旧文件的保留列，导入时忽略；调货调入数量恒等于调出数量，不需要填写'],
  ['实盘数', '通用导入不使用；盘点实盘数请在盘点工作台录入或粘贴（必须为非负数）'],
  ['绑定盘点单号', '仅盘点调整单必填，填一张已确认盘点单的单号（可来自上一期间，用于前期差错更正）'],
  ['链接单号', '可选，填已存在单据的单号，纯展示关联，不校验数量'],
  ['备注', '同组内保持一致；留空即可'],
  ['往来单位编码', '入库单必填「供应商」、出库单必填「客户」，填「往来单位对照」页的编码或名称；其它单据留空'],
  ['借贷方向', '仅转换单（ZHD）使用：每行填「借」或「贷」。借=转入该行商品，贷=转出该行商品；已取消「借贷账面合计必须相等」，按实际业务填数量，但参与商品必须同族'],
  ['行库位编码', '仅转换单使用：每行各自指定库位（如次品放次品仓），填「库位对照」页的编码或名称'],
  [],
  ['重要限制'],
  ['· 除转换单外，一张单据只有一个「主库位」，明细行不单独指定库位；调货单目标库位是整单级，同组内必须一致。'],
  ['· 转换单（ZHD）是唯一例外：每行用「行库位编码」各自指定库位，并用「借贷方向」标明转入/转出；不要求借贷合计相等，但参与商品须有父子关系（同族）。'],
  ['· 盘点单 PDD 不能通过本模板导入：请到盘点工作台创建；创建要求该库位没有待处理草稿，创建即硬冻结该库位。本模板只支持前端生成的 PDTZD 盘点调整单。'],
  ['· 已确认单据不可修改；本模板只用于新增普通草稿单据，不会改动历史单据或盘点单。'],
  ['· 单号由系统按「前缀 + 上海时区秒级时间戳 + 3 位序号」生成，导入时不接受指定单号。']
]

export function buildTemplateWorkbook ({ skus = [], locations = [], partners = [], categories = [] } = {}) {
  const wb = XLSX.utils.book_new()
  // 软删除商品不进导入模板（服务端也会拒绝其编码）；停用商品仍列出，因为仍有库存、仍可导入。
  const liveSkus = skus.filter(s => !s.deleted_at)
  // 示例行优先取活跃项；对照表列出全部未删除资料
  const preferred = list => list.filter(isActiveMaster).length ? list.filter(isActiveMaster) : list
  const skuEx = preferred(liveSkus), locEx = preferred(locations), partnerEx = preferred(partners)
  const sup = partnerEx.find(p => p.kind === 'supplier')?.code || partners.find(p => p.kind === 'supplier')?.code || ''
  const cus = partnerEx.find(p => p.kind === 'customer')?.code || partners.find(p => p.kind === 'customer')?.code || ''
  const catById = new Map(categories.map(c => [Number(c.id), c.name]))
  aoaSheet(wb, '填写说明', INSTRUCTIONS, [22, 110])
  aoaSheet(wb, '单据导入', [
    IMPORT_HEADERS,
    ['#示例1', 'RKD', locEx[0]?.code || '', '', skuEx[0]?.code || '', '10', '', '', '', '', '# 开头为示例，导入时跳过', sup],
    ['#示例1', 'RKD', locEx[0]?.code || '', '', skuEx[1]?.code || '', '0.5', '', '', '', '', '同一组号 = 同一张单', sup],
    ['#示例2', 'CKD', locEx[0]?.code || '', '', skuEx[0]?.code || '', '-2', '', '', '', '', '负数冲销，一律标红', cus],
    ['#示例3', 'DHD', locEx[0]?.code || '', locEx[1]?.code || '', skuEx[0]?.code || '', '3', '', '', '', '', '调入数量留空 = 与调出相等', ''],
    Array(IMPORT_HEADERS.length).fill('')
  ], [12, 12, 14, 14, 14, 12, 12, 12, 20, 20, 26, 16])
  aoaSheet(wb, '商品对照', [
    ['商品编码', '商品名称', '规格', '最小销售单元', '作业单元', '换算比例', '所属类别', '状态'],
    ...liveSkus.map(s => [s.code, s.name, s.spec, s.unit, s.work_unit || '', s.work_unit ? Number(s.pack_ratio || 1) : '', catById.get(Number(s.category_id)) || '未分类', activeText(s)])
  ], [16, 20, 22, 14, 12, 12, 16, 10])
  aoaSheet(wb, '类别对照', [
    ['顺序', '类别编码', '类别名称', '商品数', '状态'],
    ...categories.map((c, i) => [i + 1, c.code, c.name, liveSkus.filter(s => Number(s.category_id) === Number(c.id)).length, activeText(c)])
  ], [10, 16, 20, 10, 10])
  aoaSheet(wb, '往来单位对照', [
    ['编码', '名称', '类型', '状态'],
    ...partners.map(p => [p.code, p.name, p.kind === 'supplier' ? '供应商' : '客户', activeText(p)])
  ], [16, 24, 12, 10])
  aoaSheet(wb, '库位对照', [
    ['库位编码', '库位名称', '状态'],
    ...locations.map(l => [l.code, l.name, activeText(l)])
  ], [16, 22, 10])
  aoaSheet(wb, '单据类型', [
    ['类型编码', '类型名称', '数量列', '实盘数列', '是否需目标库位/绑定盘点单'],
    ['RKD', '入库单', '必填', '不用', '—'],
    ['CKD', '出库单', '必填', '不用', '—'],
    ['DHD', '调货单', '必填', '不用', '目标库位必填'],
    ['PDD', '盘点单', '不用', '必填', '一库位一单，单独导入'],
    ['PDTZD', '盘点调整单', '必填', '不用', '绑定盘点单号必填']
  ], [14, 16, 12, 12, 30])
  return wb
}

// ---- 单据导出 ------------------------------------------------------------
function docImportRows (d, locById, skuById, partnerById) {
  const locCode = locById.get(d.loc_id)?.code || ''
  const toCode = d.to_loc_id ? locById.get(Number(d.to_loc_id))?.code || '' : ''
  const partner = d.partner_id ? partnerById.get(Number(d.partner_id))?.code || '' : ''
  return d.lines.map(l => {
    const sku = skuById.get(Number(l.sku_id))
    const to = l.to_loc_id ? locById.get(Number(l.to_loc_id))?.code || '' : toCode
    const isConvert = d.doc_type === 'ZHD'
    return [
      d.doc_no,
      d.doc_type,
      isConvert ? (locById.get(Number(l.line_loc_id))?.code || '') : locCode,
      to,
      sku?.code || l.sku_id,
      d.doc_type === 'PDD' ? '' : l.qty,
      '', // 调入数量留空 = 与调出相等（规则 14.2）
      d.doc_type === 'PDD' ? (l.counted_qty ?? '') : '',
      d.stocktake_id ? (d.bound_stocktake_no || '') : '',
      d.link_doc_no || '',
      d.note || '',
      partner,
      isConvert ? (l.side === 'debit' ? '借' : '贷') : '',
      isConvert ? (locById.get(Number(l.line_loc_id))?.code || '') : ''
    ]
  })
}

export function buildDocumentsWorkbook (docs, masters = {}, opts = {}) {
  const { skus = [], locations = [], periods = [], partners = [], categories = [] } = masters
  const { generatedAt = new Date().toISOString() } = opts
  const list = opts.docs || docs
  const skuById = new Map(skus.map(s => [Number(s.id), s]))
  const locById = new Map(locations.map(l => [Number(l.id), l]))
  const partnerById = new Map(partners.map(p => [Number(p.id), p]))
  const catById = new Map(categories.map(c => [Number(c.id), c.name]))
  const periodSeq = new Map(periods.map(p => [Number(p.id), p.seq]))
  const docById = new Map(docs.map(d => [Number(d.id), d]))

  const normalized = list.map(d => ({
    ...d,
    bound_stocktake_no: d.stocktake_id ? docById.get(Number(d.stocktake_id))?.doc_no || '' : ''
  }))

  const wb = XLSX.utils.book_new()
  aoaSheet(wb, '单据清单', [
    ['单号', '单据类型', '类型名称', '状态', '期间', '主库位', '目标库位', '往来单位', '单位类型', '创建时刻', '确认时刻', '链接单号', '绑定盘点单号', '系统生成', '备注'],
    ...normalized.map(d => [
      d.doc_no, d.doc_type, d.type_label || TYPE_LABEL[d.doc_type] || '', d.status_label || d.status,
      periodSeq.get(Number(d.period_id)) || '', locById.get(Number(d.loc_id))?.name || '',
      d.to_loc_id ? locById.get(Number(d.to_loc_id))?.name || '' : '',
      d.partner_name || '', d.partner_kind === 'supplier' ? '供应商' : (d.partner_kind === 'customer' ? '客户' : ''),
      d.created_at_text || businessDateTime(d.created_at) || '', d.confirmed_at_text || businessDateTime(d.confirmed_at) || '',
      d.link_doc_no || '', d.bound_stocktake_no, d.auto_generated ? '是' : '', d.note || ''
    ])
  ], [22, 12, 14, 12, 8, 16, 16, 20, 12, 21, 21, 22, 22, 10, 30])

  aoaSheet(wb, '单据明细', [
    ['单号', '类型', '往来单位', '类别', '商品编码', '商品名称', '规格', '单位', '库位编码', '目标库位编码', '数量', '账面快照', '实盘数', '差异'],
    ...normalized.flatMap(d => d.lines.map(l => {
      const s = skuById.get(Number(l.sku_id))
      const diff = (l.counted_qty_i != null && l.book_qty_i != null)
        ? (l.counted_qty_i - l.book_qty_i) / 10000 : ''
      return [
        d.doc_no, d.doc_type, d.partner_name || '', catById.get(Number(s?.category_id)) || '未分类',
        s?.code || l.sku_id, s?.name || '', s?.spec || '', s?.unit || '',
        locById.get(Number(l.loc_id))?.code || '', l.to_loc_id ? locById.get(Number(l.to_loc_id))?.code || '' : '',
        d.doc_type === 'PDD' ? '' : l.qty, l.book_qty ?? '', l.counted_qty ?? '', diff
      ]
    }))
  ], [22, 10, 20, 14, 14, 16, 20, 10, 14, 14, 12, 12, 12, 12])

  // 兼容历史导出的页名「导入格式_可回填」；现在只作线下核对/存档，不再承载导入回填。
  const importDocs = opts.importDocs !== undefined
    ? opts.importDocs
    : normalized.filter(d => d.doc_type === 'PDD' && d.status === 'draft')
  aoaSheet(wb, '导入格式_可回填', [
    IMPORT_HEADERS,
    ...importDocs.flatMap(d => docImportRows(d, locById, skuById, partnerById))
  ], [22, 12, 14, 14, 14, 12, 12, 12, 20, 20, 26, 16])

  aoaSheet(wb, '商品对照', [
    ['商品编码', '商品名称', '规格', '最小销售单元', '作业单元', '换算比例', '所属类别', '状态'],
    ...skus.map(s => [s.code, s.name, s.spec, s.unit, s.work_unit || '', s.work_unit ? Number(s.pack_ratio || 1) : '', catById.get(Number(s.category_id)) || '未分类', activeText(s)])
  ], [16, 20, 22, 14, 12, 12, 16, 10])
  aoaSheet(wb, '往来单位对照', [
    ['编码', '名称', '类型', '状态'],
    ...partners.map(p => [p.code, p.name, p.kind === 'supplier' ? '供应商' : '客户', activeText(p)])
  ], [16, 24, 12, 10])
  aoaSheet(wb, '库位对照', [
    ['库位编码', '库位名称', '状态'],
    ...locations.map(l => [l.code, l.name, activeText(l)])
  ], [16, 22, 10])
  aoaSheet(wb, '导出说明', [
    ['本文件用途'],
    ['单据清单 / 单据明细：全部导出单据的留底与查询，含已确认、已作废、系统自动生成单据。'],
    ['导入格式_可回填：历史回填模板；单据导入入口已下线，请直接在系统内录入或修改。'],
    ['重复导入「单据清单」会生成重复单据，请勿把留底文件当模板回传。'],
    [], ['导出时刻'], [businessDateTime(generatedAt)],
    [], ['导出范围'], [opts.title || '全部单据']
  ], [26, 100])
  return wb
}

/** 盘点工作台：导出单张盘点单供线下核对/存档（沿用历史工作表布局，导入回填入口已下线） */
export function buildStocktakeWorkbook (take, masters = {}, opts = {}) {
  // 第三参可传 { generatedAt }，也兼容直接传 ISO 字符串 / Date。
  const generatedAt = typeof opts === 'string' || opts instanceof Date
    ? opts
    : (opts?.generatedAt ?? new Date().toISOString())
  const wb = XLSX.utils.book_new()
  const skuById = new Map((masters.skus || []).map(s => [Number(s.id), s]))
  const locById = new Map((masters.locations || []).map(l => [Number(l.id), l]))
  aoaSheet(wb, '单据导入', [
    IMPORT_HEADERS,
    ...take.lines.map(l => [
      take.doc_no, 'PDD', locById.get(Number(take.loc_id))?.code || '',
      '', skuById.get(Number(l.sku_id))?.code || l.sku_id,
      '', '', l.counted_qty ?? '', '', '', `盘点单 ${take.doc_no} 盘点核对`, ''
    ])
  ], [22, 12, 14, 14, 14, 12, 12, 12, 20, 20, 30, 16])
  aoaSheet(wb, '填写说明', [
    ['盘点实盘数核对文件（仅供线下核对与存档）'],
    [],
    ['1. 本文件导出当时的实盘数快照，仅供线下核对与存档，系统不会读取此文件回填。'],
    ['2. 单据导入入口已下线；实盘数请直接在盘点工作台录入或粘贴。'],
    ['3. 已确认的盘点单不可修改；草稿留空 = 未录，确认盘点时会被拒绝。'],
    ['4. 数量允许最多 4 位小数。'],
    [], ['导出时刻', businessDateTime(generatedAt)]
  ], [26, 100])
  aoaSheet(wb, '商品对照', [
    ['商品编码', '商品名称', '规格', '单位'],
    ...(masters.skus || []).map(s => [s.code, s.name, s.spec, s.unit])
  ], [16, 20, 22, 10])
  return wb
}

/** 库存查询结果导出：sheets = [{ name, headers, rows, widths }] */
export function buildTableWorkbook (sheets, opts = {}) {
  // 通用表格不擅自增表；把生成时刻挂在非表数据上，供同一份导出的说明页/文件名复用。
  const generatedAt = typeof opts === 'string' || opts instanceof Date
    ? opts
    : (opts?.generatedAt ?? new Date().toISOString())
  const wb = XLSX.utils.book_new()
  sheets.forEach((s, i) => aoaSheet(wb, s.name || `结果${i + 1}`, [s.headers, ...s.rows], s.widths || []))
  wb['!wmsGeneratedAt'] = generatedAt
  return wb
}

/** 盘点核对表：左侧序号 + 商品名称行 + 缩进的「其中：库位-库存池 数量」条目 */
export function buildStockCheckWorkbook ({ products = [], noteRows = [], generatedAt = new Date().toISOString() } = {}) {
  const aoa = [['盘点核对表', '', ''], []]
  products.forEach((p, pi) => {
    aoa.push([pi + 1, p.title, ''])
    let first = true
    for (const g of p.locGroups) {
      for (const it of g.items) {
        aoa.push(['', `${first ? '其中：' : '      '}${g.locName}-${it.poolLabel}`, it.qtyText])
        first = false
      }
    }
  })
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  ws['!cols'] = [{ wch: 8 }, { wch: 44 }, { wch: 30 }]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, '盘点核对表')
  if (noteRows.length) appendNoteSheet(wb, noteRows, '导出说明')
  wb['!wmsGeneratedAt'] = generatedAt
  return wb
}

/** 追加「查询条件」说明页，便于导出结果留底追溯 */
export function appendNoteSheet (wb, aoa, name = '查询条件') {
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  ws['!cols'] = [{ wch: 24 }, { wch: 100 }]
  XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31))
  return wb
}

// ============================================================
// 合并拣货单：把若干张出库单汇总成「客户 × 商品」矩阵
// 列顺序 = 类别建立先后（类内商品也按建立先后）；可选按类别 / 客户筛选。
// 数量用 ×10000 整数累加后再除回，避免 0.1+0.2 类浮点误差。
// ============================================================
const Q = 10000
const toInt = v => Math.round((Number(v) || 0) * Q)
const fromInt = v => v / Q

// v0.24：拣货数量显示成「最小销售单元 / 作业单元」双口径（如 300支/30提）。
// 商品名不再拼规格和单位，作业单元信息移到数量格里——拣货员按作业单元拿货，
// 账面按最小销售单元记账，两个数并排才不容易拿错。未配作业单元的商品只显示数量。
// 这是 Excel 的口径；页面预览与导出图片可传 pickText 换用 pickDisplay.pickDisplayQtyText。
export function pickQtyText (baseQty, sku) {
  const n = Number(baseQty) || 0 // 已是从 ×10000 还原的数量，最多 4 位小数
  // v0.25：0（含「0支/0提」）在汇总矩阵里留空——A 客户没下单的商品显示空白比 0 可读。
  // 只改显示，不影响底层求和、合计与「拣货明细」页的原始数量留痕。
  if (n === 0) return ''
  const unit = String(sku?.unit || '').trim()
  const workUnit = String(sku?.work_unit || '').trim()
  const ratio = Number(sku?.pack_ratio)
  const hasWork = workUnit && Number.isInteger(ratio) && ratio > 1
  // 最多 4 位小数、去掉尾随 0，与全站 fmtNum 口径一致
  const fmt = x => String(Math.round(x * 10000) / 10000)
  if (hasWork) return `${fmt(n)}${unit}/${fmt(n / ratio)}${workUnit}`
  return fmt(n)
}
// 纯数字格（无双单位商品的合计列 / 总计）同样是 0 就留空
const blankZero = v => (Number(v) || 0) === 0 ? '' : v

// 拣货单顶部打印时间：11月23日19:53。（按上海墙上时间；月/日不补零，时分两位，句末中文句号）
function printTimeText (generatedAt) {
  const p = businessParts(generatedAt)
  if (!p) return ''
  const p2 = n => String(n).padStart(2, '0')
  return `打印时间 ${p.month}月${p.day}日${p2(p.hour)}:${p2(p.minute)}。`
}

export function buildPickListWorkbook ({
  categories = [], skus = [], documents = [], partners = [],
  categoryIds = [], partnerIds = [], statuses = ['draft', 'confirmed'],
  withCategoryRow = true, rowMode = 'customer', onlyNonEmpty = false, title = '',
  skuIds = [], comboName = '', comboSeparate = false, showNote = false, showRowTotal = true,
  pickText = pickQtyText, pickCell = null, pickUnit = null,
  generatedAt = new Date().toISOString()
} = {}) {
  // 列顺序按基础资料里设的 sort_order；老数据没有该字段时退回建立先后（id）。
  // 商品同理（v0.9）：类内上移/下移后，拣货单的列顺序跟着一起变。
  const catOrder = categories.slice().sort((a, b) =>
    (Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0)) || (Number(a.id) - Number(b.id)))
  const skuOrder = skus.slice().sort((a, b) =>
    (Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0)) || (Number(a.id) - Number(b.id)))
  const skuById = new Map(skuOrder.map(s => [Number(s.id), s]))
  const catFilter = categoryIds.length ? categoryIds.map(x => (x === null || x === 'loose' ? null : Number(x))) : null
  const partnerFilter = partnerIds.length ? partnerIds.map(x => (x === null || x === 'none' ? null : Number(x))) : null
  const catAllowed = catId => !catFilter || catFilter.some(x => x === null
    ? (catId === null || !catOrder.some(c => Number(c.id) === Number(catId)))
    : Number(x) === Number(catId))
  // v0.22 商品组合模式：只保留模式里选中的商品列和明细行，类别筛选仍可叠加。
  // v0.26 组合单独列示：不再收窄到组合内，改为全部商品都进 columns，后面再拆两块。
  const skuSet = skuIds.length ? new Set(skuIds.map(Number)) : null
  const skuAllowed = s => comboSeparate || !skuSet || skuSet.has(Number(s.id))

  // 1. 商品列：先按类别顺序，再按基础资料里设的类内商品顺序；未分类永远排最后
  let columns = []
  for (const c of catOrder) {
    if (catFilter && !catFilter.some(x => x !== null && Number(x) === Number(c.id))) continue
    const list = skuOrder.filter(s => Number(s.category_id) === Number(c.id) && skuAllowed(s))
    if (list.length) columns.push({ id: c.id, name: c.name, skus: list })
  }
  if (!catFilter || catFilter.includes(null)) {
    const loose = skuOrder.filter(s => (s.category_id == null || !catOrder.some(c => Number(c.id) === Number(s.category_id))) && skuAllowed(s))
    if (loose.length) columns.push({ id: null, name: '未分类', skus: loose })
  }

  // 2. 选中的出库单（默认排除已悬置 / 已作废，因系统内视作不存在）
  // v1.0.14：不再按 id 排序——调用方（合并拣货页）传入的 documents 已按「加入预览的先后」
  // 排好，这里必须原样保留，否则无论用户怎么选顺序，导出/预览都会被 id 顺序打回原形。
  const statusSet = new Set(statuses)
  const docs = documents
    .filter(d => d.doc_type === 'CKD' && statusSet.has(d.status))
    .filter(d => !partnerFilter || partnerFilter.some(x => x === null
      ? !d.partner_id : Number(x) === Number(d.partner_id)))

  // 3. 逐行求和 + 明细
  const groups = new Map()
  // v1.0.15：分组键决定行粒度。
  //  customer      → 同名客户合并（key=客户id）
  //  document      → 每单一行，第一列=单号（key=单id）
  //  customer_each → 每单一行，第一列=客户名，同名客户不合并（key=单id）
  const groupKey = d => rowMode === 'customer' ? String(d.partner_id ?? 'none') : String(d.id)
  const groupLabel = d => rowMode === 'customer'
    ? (d.partner_name || '未指定客户')
    : (rowMode === 'customer_each' ? (d.partner_name || '未指定客户') : d.doc_no)
  const detail = []
  // 「有客户下过单」的商品集合：按是否出现过明细行判定，而非合计是否为 0。
  // 这样录了 0 或正负冲销抵消的商品仍算下过单，不会被「隐藏未下单商品」误删。
  const orderedSkuIds = new Set()
  let grand = 0
  for (const d of docs) {
    const key = groupKey(d)
    const label = groupLabel(d)
    if (!groups.has(key)) groups.set(key, { label, sums: new Map(), docNos: [], notes: [] })
    const g = groups.get(key)
    if (!g.docNos.includes(d.doc_no)) g.docNos.push(d.doc_no)
    // 备注留痕：合并行会累积同组各单据的备注，逐单行只有本单备注
    if (d.note && String(d.note).trim() && !g.notes.includes(String(d.note).trim())) g.notes.push(String(d.note).trim())
    for (const l of d.lines) {
      const s = skuById.get(Number(l.sku_id))
      if (!s || !skuAllowed(s)) continue
      const catId = s.category_id == null ? null : Number(s.category_id)
      if (!catAllowed(catId)) continue
      const n = toInt(l.qty)
      orderedSkuIds.add(Number(s.id))
      g.sums.set(Number(s.id), (g.sums.get(Number(s.id)) || 0) + n)
      grand += n
      const catName = catOrder.find(c => Number(c.id) === catId)?.name || '未分类'
      detail.push([
        d.doc_no, d.partner_name || '未指定客户', d.status_label || d.status, catName,
        s.code, s.name, s.spec, s.unit, fromInt(n), d.created_at_text || businessDateTime(d.created_at) || ''
      ])
    }
  }

  // 4. 可选：剔除「所有客户都没下单」的商品列（例如只有库存、本次无人要货的商品）
  if (onlyNonEmpty) {
    columns = columns
      .map(c => ({ ...c, skus: c.skus.filter(s => orderedSkuIds.has(Number(s.id))) }))
      .filter(c => c.skus.length)
  }

  // 5. 表头与矩阵。每个「块」= 可选类别行 + 商品行 + 客户行 + 合计行，各带自己的合计列。
  //    comboSeparate 时拆两块：组合内商品 / 组合外商品，中间隔两行空行。
  //    withNote：备注列只出现在一个块里（见下方 splitBlocks），不重复。
  const firstColLabel = rowMode === 'document' ? '出库单号' : '客户'
  const buildBlock = (cols, grandTotal, withNote) => {
    const catRow = withCategoryRow ? ['类别 →'] : null
    const skuRow = [firstColLabel]
    const unitRow = pickUnit ? ['单位'] : null
    const merges = []
    for (const col of cols) {
      const start = skuRow.length
      for (const s of col.skus) skuRow.push(s.name)
      if (unitRow) for (const s of col.skus) unitRow.push(pickUnit(s))
      if (withCategoryRow) {
        catRow.push(col.name, ...Array(Math.max(0, col.skus.length - 1)).fill(''))
        if (col.skus.length > 1) {
          merges.push({ s: { r: 0, c: start }, e: { r: 0, c: start + col.skus.length - 1 } })
        }
      }
    }
    // v1.0.39：右侧合计列可隐藏（底部合计行不受影响）
    if (showRowTotal) {
      if (withCategoryRow) catRow.push('合计')
      skuRow.push('合计')
    }
    // v1.0.15：备注列固定放在最右边（最后一列）
    if (withNote) {
      if (withCategoryRow) catRow.push('')
      skuRow.push('备注')
    }
    if (unitRow) {
      if (showRowTotal) unitRow.push('')
      if (withNote) unitRow.push('')
    }

    const dataRows = []
    // 与 dataRows 等长的结构化数量格（pickCell 给出）；非数量列为 null
    const cells = []
    for (const g of groups.values()) {
      const row = [g.label]
      const cellRow = [null]
      let total = 0
      for (const col of cols) for (const s of col.skus) {
        const n = g.sums.get(Number(s.id)) || 0
        row.push(pickText(fromInt(n), s))
        cellRow.push(pickCell ? pickCell(fromInt(n), s) : null)
        total += n
      }
      // 行末合计跨商品混合，作业单元不统一，保持纯数字；0 留空
      if (showRowTotal) row.push(blankZero(fromInt(total)))
      if (showRowTotal) cellRow.push(null)
      if (withNote) row.push(g.notes.join('；'))
      if (withNote) cellRow.push(null)
      dataRows.push(row)
      cells.push(cellRow)
    }
    const totalRow = ['合计']
    const totalCells = [null]
    let blockGrand = 0
    for (const col of cols) for (const s of col.skus) {
      let n = 0
      for (const g of groups.values()) n += g.sums.get(Number(s.id)) || 0
      totalRow.push(pickText(fromInt(n), s))
      totalCells.push(pickCell ? pickCell(fromInt(n), s) : null)
      blockGrand += n
    }
    // 非分离模式沿用原口径 grand（含被「隐藏未下单列」剔除的商品）；
    // 分离模式每块各算各的总计，便于两拨独立核对。0 留空。
    if (showRowTotal) totalRow.push(blankZero(fromInt(grandTotal == null ? blockGrand : grandTotal)))
    if (showRowTotal) totalCells.push(null)
    if (withNote) totalRow.push('')
    if (withNote) totalCells.push(null)
    if (groups.size) { dataRows.push(totalRow); cells.push(totalCells) }

    const rows = []
    if (withCategoryRow) rows.push(catRow)
    rows.push(skuRow)
    if (unitRow) rows.push(unitRow)
    rows.push(...dataRows)
    // 客户行在块内的 0 基下标（dataRows 末行是「合计」，不算客户行）
    const headCount = rows.length - dataRows.length
    const customerIdx = Array.from({ length: groups.size }, (_, i) => headCount + i)
    const skuCount = cols.reduce((n, c) => n + c.skus.length, 0)
    return { rows, merges, width: skuRow.length, headers: skuRow, categoryRow: withCategoryRow ? catRow : null, units: unitRow, customerIdx, dataRowCount: dataRows.length, cells, skuCount }
  }

  let blocks
  if (comboSeparate && skuSet && skuSet.size) {
    const inCols = columns.map(c => ({ ...c, skus: c.skus.filter(s => skuSet.has(Number(s.id))) })).filter(c => c.skus.length)
    const outCols = columns.map(c => ({ ...c, skus: c.skus.filter(s => !skuSet.has(Number(s.id))) })).filter(c => c.skus.length)
    const parts = [inCols, outCols].filter(c => c.length)
    // v1.0.39：备注只显示一次。两块都在时放进商品列较少（表格较短）的那块，
    // 一样长放最后一块；只有一块时它自己带备注。
    const shorter = parts.length === 2 && parts[0].reduce((n, c) => n + c.skus.length, 0)
      < parts[1].reduce((n, c) => n + c.skus.length, 0) ? 0 : (parts.length - 1)
    blocks = parts.map((c, i) => buildBlock(c, null, showNote && i === shorter)).filter(b => b.skuCount > 0)
    if (!blocks.length) blocks = [buildBlock(columns, grand, showNote)]
  } else {
    blocks = [buildBlock(columns, grand, showNote)]
  }

  // 顶部两行：合并拣货单 / 打印时间。跨全表合并，配合居中样式居中显示。
  const maxWidth = Math.max(2, ...blocks.map(b => b.width))
  const aoa = [['合并拣货单'], [printTimeText(generatedAt)]]
  const merges = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: maxWidth - 1 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: maxWidth - 1 } }
  ]
  // 客户行样式元数据：行高 25 磅 + 整行（含客户名列与合计列）黑框。只标记真实客户行，表头/合计行不动。
  const styleRows = []
  blocks.forEach((b, bi) => {
    if (bi > 0) aoa.push([], []) // 块间空两行
    const base = aoa.length
    b.merges.forEach(m => merges.push({ s: { r: base + m.s.r, c: m.s.c }, e: { r: base + m.e.r, c: m.e.c } }))
    b.rows.forEach(r => aoa.push(r))
    for (const idx of b.customerIdx || []) {
      styleRows.push({
        r: base + idx + 1, // Excel 行号从 1 起
        cols: Array.from({ length: Math.max(0, b.width) }, (_, i) => i) // 整行：客户名列 + 商品列 + 合计列
      })
    }
  })

  const ws = XLSX.utils.aoa_to_sheet(aoa)
  ws['!cols'] = [{ wch: 22 }, ...Array(Math.max(0, maxWidth - 1)).fill({ wch: 18 })]
  ws['!freeze'] = { xSplit: 1, ySplit: 2 + (withCategoryRow ? 1 : 0) + (pickUnit ? 1 : 0) } // 冻结顶部两行 + 首块表头
  if (merges.length) ws['!merges'] = merges
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, '拣货汇总')
  wb['!wmsPickStyle'] = { sheet: '拣货汇总', rows: styleRows }
  wb['!wmsGeneratedAt'] = generatedAt
  // 结构化数量格（仅传了 pickCell 时有值）：页面预览 / 导出图片按「上行最小销售单元 + 下行作业单元」绘制
  wb['!wmsPickCells'] = blocks.map(b => ({
    categoryRow: b.categoryRow,
    headers: b.headers,
    units: b.units,
    rows: b.rows.slice(b.rows.length - b.dataRowCount),
    cells: b.cells
  }))

  aoaSheet(wb, '拣货明细', [
    ['单号', '客户', '状态', '类别', '商品编码', '商品名称', '规格', '单位', '数量', '创建时刻'],
    ...detail
  ], [22, 20, 12, 14, 14, 16, 20, 10, 12, 21])

  const catNames = catFilter
    ? catOrder.filter(c => catFilter.some(x => x !== null && Number(x) === Number(c.id))).map(c => c.name).join('、') || '（无）'
    : '全部类别'
  const cusNames = partnerFilter
    ? partners.filter(p => partnerFilter.some(x => x !== null && Number(x) === Number(p.id))).map(p => p.name).join('、') || '仅未指定客户'
    : '全部客户'
  aoaSheet(wb, '导出说明', [
    ['合并拣货单 · 导出说明'],
    ['导出时刻', businessDateTime(generatedAt)],
    ['导出范围', title || '所选出库单'],
    ['出库单数', docs.length], [],
    ['行粒度', rowMode === 'customer' ? '按客户合并（第一列为客户）'
      : rowMode === 'customer_each' ? '按客户逐一列示并且不合并（第一列为客户，同名客户各自成行）'
      : '按出库单逐单（第一列为单号）'],
    ['表头', withCategoryRow ? '第 1 行类别分组（合并单元格）＋第 2 行商品' : '第 1 行直接是商品（严格单行表头）'],
    ['商品列数', blocks.reduce((n, b) => n + pickSkuColCount(b.headers), 0)],
    ['类别筛选', catNames],
    ['客户筛选', cusNames],
    ['商品组合模式', comboName || '全部商品'],
    ['列示方式', comboSeparate && skuSet?.size
      ? `商品组合单独列示：上块为组合内 ${skuSet.size} 个商品，空两行，下块为其余商品；两块各自带表头与合计`
      : '单块列示（全部商品 / 仅组合商品）'],
    ['单据状态', statuses.join('、')],
    ['类别顺序', catOrder.map((c, i) => `${i + 1}. ${c.name}`).join('  →  ')], [],
    ['商品列范围', onlyNonEmpty ? '仅显示本次选中单据中有客户下单的商品（录 0 或冲销抵消也算下过单）' : '所选类别下的全部商品（含本次无人下单的）'],
    ['数量口径', '按出库单明细行数量求和；负数（冲销单）参与求和，可能为负。商品列下方「单位」行已标明该商品适用单位，数量格不再逐格重复单位：「出货时拣」商品按作业单元显示（如 4 表示 4 箱，有零头写成 4箱+1盒）；其余商品显示最小销售单元，仅当数量大于 1 个作业单元且有散货时在下方另列（如 13 下方 1箱+1盒）；每单每行的原始数量仍见「拣货明细」页'],
    ['商品列', '仅显示商品名称；其下一行为单位栏，列示该商品适用单位（出货时拣为作业单元，其余为最小销售单元）'],
    ['空格含义', '汇总矩阵中留空 = 该客户未下单该商品（原本显示 0 / 0支/0提），等于 0；仅影响显示，底层求和与「拣货明细」原始数量不变'],
    ['精度', '内部按 ×10000 整数累加后除回，最多 4 位小数，无浮点累积误差'],
    ['排除项', '非出库单、已悬置、已作废单据默认不计入（悬置在系统内视作不存在）'],
    ['留痕', '「拣货明细」页保留每张单每一行原始数量，便于回查差异']
  ], [22, 100])
  return wb
}

/** 商品列数：从表头里剔除「第一列（客户/单号）」「合计」「备注」后剩余的就是商品列。 */
export function pickSkuColCount (headers = []) {
  return Math.max(0, headers.filter(h => h !== '合计' && h !== '备注').length - 1)
}

/** 给页面预览用的矩阵数据（与 buildPickListWorkbook 同一套口径） */
export function computePickList (opts) {
  const wb = buildPickListWorkbook(opts)
  const ws = wb.Sheets['拣货汇总']
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false })
  // 前两行固定是「合并拣货单 / 打印时间」，之后按块解析：
  // 每块 = 可选类别行 + 商品行 + 若干客户行(含末行合计)；空行是块间分隔。
  const firstCol = rowModeLabel(opts.rowMode)
  const headerRows = []
  for (let i = 2; i < aoa.length; i++) {
    if ((aoa[i] || [])[0] === firstCol) headerRows.push(i)
  }
  const parsedBlocks = headerRows.map((hi, k) => {
    const end = k + 1 < headerRows.length ? headerRows[k + 1] : aoa.length
    // 下一块的类别行位于本块尾部边界前，别把它当成本块数据行；单位栏也不是数据行
    const body = aoa.slice(hi + 1, end).filter(r => r && r.some(c => String(c) !== '') && String(r[0]) !== '类别 →' && String(r[0]) !== '单位')
    const hasCat = opts.withCategoryRow !== false && hi > 2 && (aoa[hi - 1] || [])[0] === '类别 →'
    const hasUnits = (aoa[hi + 1] || [])[0] === '单位'
    return {
      categoryRow: hasCat ? aoa[hi - 1] : null,
      headers: aoa[hi] || [],
      units: hasUnits ? aoa[hi + 1] : null,
      rows: body
    }
  })
  // 传了 pickCell 时刻意用工作簿里的结构化块：它带着 cells（上下两行数量），与 dataRows 严格对齐
  const cellBlocks = wb['!wmsPickCells'] || []
  const blocks = cellBlocks.length ? cellBlocks : parsedBlocks
  const main = blocks[0] || { categoryRow: null, headers: [], rows: [] }
  return {
    blocks,
    categoryRow: main.categoryRow,
    headers: main.headers,
    units: main.units || null,
    rows: main.rows,
    detailRowCount: (wb.Sheets['拣货明细'] ? XLSX.utils.sheet_to_json(wb.Sheets['拣货明细'], { header: 1 }).length - 1 : 0),
    docCount: (opts.documents || []).filter(d =>
      d.doc_type === 'CKD' && new Set(opts.statuses || ['draft', 'confirmed']).has(d.status)).length
  }
}
function rowModeLabel (rowMode) { return rowMode === 'document' ? '出库单号' : '客户' }

// ============================================================
// 基础资料批量导入 / 导出（v0.12）
// 五类：categories / skus / suppliers / customers / locations
// 规则：编码 + 名称均不可与系统现有资料冲突，同一批内也不可互相冲突。
// 名称判定维度与服务端 / 手写新增完全一致：
//   categories/locations → name；skus → (name,spec)；partners → (name,kind)
// 定义已抽到 ./masterImportDefs.js，与外部工作簿解析 Worker 共用。
// ============================================================

function masterNameKey (kind, x) {
  const name = norm(x.name)
  if (kind === 'skus') return `${name}\u0000${norm(x.spec)}`
  if (kind === 'suppliers' || kind === 'customers') return `${name}\u0000${kind === 'suppliers' ? 'supplier' : 'customer'}`
  return name
}

/** 某类资料的现有行（用于模板对照页与前端查重） */
export function masterExistingList (kind, state) {
  const list = {
    categories: state.categories || [], locations: state.locations || [],
    suppliers: (state.partners || []).filter(p => p.kind === 'supplier'),
    customers: (state.partners || []).filter(p => p.kind === 'customer'),
    skus: (state.skus || []).filter(s => !s.deleted_at)
  }[kind] || []
  return list
}

/** 现有行 → 导入页同款的一行（导出留底用） */
function masterRowOf (kind, x, catById) {
  if (kind === 'skus') {
    return [x.code, x.name, x.spec || '', x.unit,
      x.work_unit || '', x.work_unit ? Number(x.pack_ratio || 1) : '',
      x.category_id != null ? (catById.get(Number(x.category_id)) || '') : '']
  }
  return [x.code, x.name]
}

/** 下载模板 / 导出：同一份工作簿，导出时把当前资料填进「导出留底」页 */
export function buildMasterWorkbook (kind, state = {}, opts = {}) {
  const def = MASTER_IMPORT_DEFS[kind]
  if (!def) throw new Error('未知基础资料类型：' + kind)
  const { generatedAt = new Date().toISOString() } = opts
  const wb = XLSX.utils.book_new()
  const catById = new Map((state.categories || []).map(c => [Number(c.id), c.code || c.name]))
  const existing = masterExistingList(kind, state)

  const notes = [
    [`基础资料批量导入 · ${def.label}`],
    [],
    ['怎么用'],
    [`1. 在「${def.sheet}」页按列填写要新增的资料，一行一条；以 # 开头的行是示例，导入时跳过。`],
    ['2. 下载模板后上传，或把 Excel 里连同表头一起复制粘贴到导入面板；先预览校验，再确认导入。'],
    ['3. 导入只新增、不修改、不删除；编码和名称都不能与系统现有资料重复。'],
    ['4. 全部行在一个事务里写入：任一行不合法，整批不写入，不会留下半截资料。'],
    ['5. 导入只允许管理员操作；导出 / 下载模板观察者也可使用。'],
    [],
    ['去重规则（重点）'],
    ['· 编码已占用、名称未占用 → 拒绝；编码未占用、名称已占用 → 同样拒绝。两个条件必须同时满足。'],
    ['· 同一批 Excel 内，两行使用相同编码或相同名称 → 第二行会被拒绝。'],
    ['· 商品的名称维度是「名称 + 规格」：同名不同规格允许；供应商 / 客户是「名称 + 类型」：同名可各属一类。'],
    [],
    ['列说明'],
    ...def.columns.map(c => [c[0], c[1]]),
    [],
    ['现有资料'],
    [`系统当前有 ${existing.length} 条${def.label}，见「现有对照」页（只读参考，不要整页回传）。`]
  ]
  if (opts.exported) notes.push([], ['导出时刻', businessDateTime(generatedAt)])
  aoaSheet(wb, '填写说明', notes, [24, 92])

  // 导入页：表头 + 示例行（即使「导出」也保持干净可填写，现有资料放对照页）
  const sample = def.headers.map((h, i) => {
    const ex = {
      编码: '#' + def.prefix + '99', 名称: '#示例（# 开头跳过）', 规格: '#示例规格',
      最小销售单元: '支', 作业单元: '提', 换算比例: '16', 所属类别: '常温奶'
    }
    return ex[h] || ''
  })
  aoaSheet(wb, def.sheet, [def.headers, sample, def.headers.map(() => '')], def.widths)
  aoaSheet(wb, '现有对照', [def.headers, ...existing.map(x => masterRowOf(kind, x, catById))], def.widths)
  return wb
}

/**
 * 已生成的工作簿对象 → 某个基础资料导入页的矩阵（优先按 sheet 名，退化到第一张）。
 * 仅用于内部导出后的对象级后处理；外部上传的原始字节不在主线程调用 SheetJS.read，
 * 而是由 src/core/excelImport.js 交给 Worker 解析并返回同口径的规范化矩阵。
 */
export function masterWorkbookToMatrix (wb, kind) {
  const def = MASTER_IMPORT_DEFS[kind]
  if (!def) throw new Error('未知基础资料类型：' + kind)
  const name = wb.SheetNames.includes(def.sheet) ? def.sheet : wb.SheetNames[0]
  return XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '', raw: false })
    .map(r => r.map(cell)).filter(r => r.some(c => norm(c)))
}

/** 矩阵 → 行对象（自动定位「编码/名称」表头；# 示例行跳过） */
export function masterMatrixToRows (matrix, kind) {
  const def = MASTER_IMPORT_DEFS[kind]
  let hi = matrix.findIndex(r => norm(r[0]) === '编码' && norm(r[1]) === '名称')
  if (hi < 0) hi = 0
  const headers = matrix[hi].map(norm)
  const rows = []
  for (let i = hi + 1; i < matrix.length; i++) {
    const r = matrix[i]
    if (!r || r.every(c => !norm(c))) continue
    const o = {}
    headers.forEach((h, j) => { if (h) o[h] = norm(r[j]) })
    if (norm(o['编码']).startsWith('#')) continue
    rows.push({ ...o, __row: i + 1 })
  }
  return { headers, rows }
}

/**
 * 逐行校验：与服务端 importMasters 同口径。
 * 返回 { items, errors, status }；status 与 rows 一一对应，供预览表显示。
 */
export function normalizeMasterImport (kind, rows, state = {}) {
  const def = MASTER_IMPORT_DEFS[kind]
  const catList = state.categories || []
  const existing = masterExistingList(kind, state)
  const existCodes = new Set(existing.map(x => norm(x.code)))
  const existNames = new Set(existing.map(x => masterNameKey(kind, x)))
  const errors = []
  const status = rows.map(() => ({ ok: true, msg: '可导入' }))
  const items = []
  const seenCodes = new Set()
  const seenNames = new Set()
  const mark = (i, msg) => { status[i] = { ok: false, msg }; errors.push({ row: rows[i].__row || i + 2, msg }) }

  rows.forEach((r, i) => {
    const code = norm(r['编码']), name = norm(r['名称'])
    if (!code) { mark(i, '编码不能为空'); return }
    if (!name) { mark(i, '名称不能为空'); return }
    if (existCodes.has(code) || seenCodes.has(code)) {
      mark(i, `编码「${code}」已被占用（${existCodes.has(code) ? '系统已存在' : '本批内重复'}）`); return
    }
    const nk = masterNameKey(kind, { name, spec: r['规格'] })
    if (existNames.has(nk) || seenNames.has(nk)) {
      const dim = kind === 'skus' ? `+规格「${norm(r['规格'])}」` : (kind === 'suppliers' || kind === 'customers' ? `（${def.label}）` : '')
      mark(i, `名称「${name}」${dim}已被占用（${existNames.has(nk) ? '系统已存在' : '本批内重复'}）`); return
    }
    const item = { __row: r.__row, code, name }
    if (kind === 'skus') {
      const unit = norm(r['最小销售单元'])
      if (!unit) { mark(i, '最小销售单元为必填'); return }
      const workUnit = norm(r['作业单元']), ratioRaw = norm(r['换算比例'])
      if (!!workUnit !== !!ratioRaw) { mark(i, '作业单元与换算比例必须同时填写，或同时留空'); return }
      if (workUnit) {
        const ratio = Number(ratioRaw)
        if (!Number.isInteger(ratio) || ratio < 1 || ratio > 1000000) { mark(i, '换算比例必须是 1~1000000 的整数'); return }
      }
      const catRaw = norm(r['所属类别'])
      if (catRaw) {
        const catKey = catRaw.toLowerCase()
        const c = catList.find(x => norm(x.code).toLowerCase() === catKey || norm(x.name).toLowerCase() === catKey)
        if (!c) { mark(i, `所属类别「${catRaw}」不存在`); return }
        item.category_id = String(c.code || c.name)
      }
      item.spec = norm(r['规格']); item.unit = unit
      item.work_unit = workUnit; item.pack_ratio = ratioRaw
    }
    seenCodes.add(code); seenNames.add(nk)
    items.push(item)
  })
  return { items, errors, status }
}
