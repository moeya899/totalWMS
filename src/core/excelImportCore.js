// ============================================================
// 外部工作簿解析内核：只在 Web Worker 中执行（Node 逻辑测试可直接导入）。
// - 输入是不可信的外部 .xlsx / .xls / .csv 原始字节；
// - 用官方 SheetJS 读取，选中与模板同名的工作表（否则第一张），输出与
//   excel.js masterWorkbookToMatrix 同口径的「纯字符串二维矩阵」；
// - 不返回工作簿对象、不访问 DOM / 网络；超限直接报错，绝不静默截断后继续导入。
// ============================================================
import * as XLSX from 'xlsx'
import { MASTER_IMPORT_DEFS } from './masterImportDefs.js'
import {
  EXCEL_IMPORT_MAX_BYTES, EXCEL_IMPORT_MAX_MB, EXCEL_IMPORT_MAX_ROWS,
  EXCEL_IMPORT_MAX_COLUMNS, EXCEL_IMPORT_MAX_CELLS, EXCEL_IMPORT_MAX_CELL_CHARS
} from './excelImportPolicy.js'

const norm = v => String(v ?? '').trim()

function importError (message, code) {
  const err = new Error(message)
  err.code = code
  return err
}

const tooLargeMessage = () => `文件超过 ${EXCEL_IMPORT_MAX_MB} MB 上限，请拆分后再导入`
const tooManyRowsMessage = name => `工作表「${name}」超过 ${EXCEL_IMPORT_MAX_ROWS} 行上限，请拆分后再导入`
const tooManyColsMessage = name => `工作表「${name}」超过 ${EXCEL_IMPORT_MAX_COLUMNS} 列上限，请精简后再导入`
const tooManyCellsMessage = name => `工作表「${name}」有效区域超过 ${EXCEL_IMPORT_MAX_CELLS} 个单元格上限，请拆分后再导入`

/**
 * 外部工作簿字节 → 规范化矩阵（全部单元格转为字符串；丢弃整行为空的记录）。
 * 只读取 def.sheet 同名工作表，找不到时退回第一张，与模板导入口径一致。
 */
export function parseMasterWorkbookBytes (bytes, kind) {
  // 只接受定义表自有键，避免 __proto__ / constructor 之类的字符串命中原型链
  const def = typeof kind === 'string' && Object.hasOwn(MASTER_IMPORT_DEFS, kind) ? MASTER_IMPORT_DEFS[kind] : null
  if (!def) throw importError('未知基础资料类型：' + String(kind), 'BAD_KIND')
  if (!(bytes instanceof Uint8Array)) throw importError('文件内容格式无效', 'BAD_INPUT')
  if (bytes.byteLength === 0) throw importError('文件内容为空', 'EMPTY_FILE')
  if (bytes.byteLength > EXCEL_IMPORT_MAX_BYTES) throw importError(tooLargeMessage(), 'TOO_LARGE')

  let wb
  try {
    // sheetRows 让 SheetJS 最多只解析 MAX_ROWS+1 行，避免异常工作簿把解析内存撑爆；
    // 是否超限由下面的范围检查判定并报错，不会拿截断后的半份数据继续导入。
    wb = XLSX.read(bytes, { type: 'array', sheetRows: EXCEL_IMPORT_MAX_ROWS + 1 })
  } catch (err) {
    throw importError('无法识别该文件，请确认是有效的 .xlsx / .xls / .csv 工作簿', 'UNREADABLE')
  }
  const names = wb && Array.isArray(wb.SheetNames) ? wb.SheetNames : []
  if (!names.length) throw importError('工作簿里没有可读取的工作表', 'NO_SHEET')
  const name = names.includes(def.sheet) ? def.sheet : names[0]
  const ws = wb.Sheets ? wb.Sheets[name] : null
  if (!ws) throw importError('工作簿里没有可读取的工作表', 'NO_SHEET')

  // 先看工作表范围再展开成矩阵：sheetRows 截断时 SheetJS 会标 !fullref；
  // CSV 不标 !fullref，但行数会停在 MAX_ROWS+1，同样会被下面的行数检查拒绝。
  if (ws['!fullref']) throw importError(tooManyRowsMessage(name), 'TOO_MANY_ROWS')
  if (!ws['!ref']) return []
  let range
  try {
    range = XLSX.utils.decode_range(ws['!ref'])
  } catch (err) {
    throw importError('工作表范围异常，无法解析', 'BAD_RANGE')
  }
  const height = range.e.r - range.s.r + 1
  const width = range.e.c - range.s.c + 1
  if (height > EXCEL_IMPORT_MAX_ROWS) throw importError(tooManyRowsMessage(name), 'TOO_MANY_ROWS')
  if (width > EXCEL_IMPORT_MAX_COLUMNS) throw importError(tooManyColsMessage(name), 'TOO_MANY_COLUMNS')
  // 展开前先按范围估算，避免宽表 × 高表把 Worker 内存打满后才检查
  if (height * width > EXCEL_IMPORT_MAX_CELLS) throw importError(tooManyCellsMessage(name), 'TOO_MANY_CELLS')

  let raw
  try {
    raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false })
  } catch (err) {
    throw importError('工作表内容异常，无法解析', 'UNREADABLE_SHEET')
  }
  if (!Array.isArray(raw)) throw importError('工作表内容异常，无法解析', 'UNREADABLE_SHEET')
  if (raw.length > EXCEL_IMPORT_MAX_ROWS) throw importError(tooManyRowsMessage(name), 'TOO_MANY_ROWS')

  const matrix = []
  let cells = 0
  for (const row of raw) {
    if (!Array.isArray(row)) throw importError('工作表内容异常，无法解析', 'UNREADABLE_SHEET')
    if (row.length > EXCEL_IMPORT_MAX_COLUMNS) throw importError(tooManyColsMessage(name), 'TOO_MANY_COLUMNS')
    cells += row.length
    if (cells > EXCEL_IMPORT_MAX_CELLS) throw importError(tooManyCellsMessage(name), 'TOO_MANY_CELLS')
    const out = new Array(row.length)
    let hasValue = false
    for (let i = 0; i < row.length; i++) {
      const value = row[i]
      const text = (value === null || value === undefined) ? '' : String(value)
      if (text.length > EXCEL_IMPORT_MAX_CELL_CHARS) {
        throw importError(`工作表「${name}」存在超过 ${EXCEL_IMPORT_MAX_CELL_CHARS} 字符的单元格，请精简后再导入`, 'CELL_TOO_LONG')
      }
      out[i] = text
      if (!hasValue && norm(text) !== '') hasValue = true
    }
    if (hasValue) matrix.push(out)
  }
  return matrix
}

/**
 * Worker 消息处理：任何异常都收敛成可结构化克隆的 { ok:false, error:{ code, message } }，
 * 成功时只返回纯字符串矩阵 { ok:true, matrix }，不把工作簿对象带回主线程。
 */
export function handleExcelImportRequest (data) {
  try {
    const raw = data && typeof data === 'object' ? data.bytes : null
    let bytes
    if (raw instanceof Uint8Array) bytes = raw
    else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw)
    else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    else throw importError('文件内容格式无效', 'BAD_INPUT')
    return { ok: true, matrix: parseMasterWorkbookBytes(bytes, data.kind) }
  } catch (err) {
    return {
      ok: false,
      error: {
        code: err && typeof err.code === 'string' ? err.code : 'PARSE_FAILED',
        message: err && typeof err.message === 'string' && err.message ? err.message : '文件解析失败'
      }
    }
  }
}
