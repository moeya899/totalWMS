// ============================================================
// 外部工作簿导入（主线程侧，唯一入口）：
//   file.size 上限 → readBytes → ArrayBuffer transfer 给 Worker →
//   Worker 内 SheetJS.read / 规范化 → 主线程只接收纯字符串矩阵。
// 超时、取消、Worker 异常、异常消息都会立刻 terminate，Promise 只 settle 一次。
// 本文件不导入 SheetJS；默认 Worker 由 Vite 以独立模块 Worker 打包。
// ============================================================
import {
  EXCEL_IMPORT_MAX_BYTES, EXCEL_IMPORT_MAX_MB, EXCEL_IMPORT_TIMEOUT_MS,
  EXCEL_IMPORT_MAX_ROWS, EXCEL_IMPORT_MAX_COLUMNS, EXCEL_IMPORT_MAX_CELLS, EXCEL_IMPORT_MAX_CELL_CHARS
} from './excelImportPolicy.js'

// 供组件 / 测试直接读取同一份上限，避免界面提示与校验各写一套数字
export {
  EXCEL_IMPORT_MAX_BYTES, EXCEL_IMPORT_MAX_MB, EXCEL_IMPORT_TIMEOUT_MS,
  EXCEL_IMPORT_MAX_ROWS, EXCEL_IMPORT_MAX_COLUMNS, EXCEL_IMPORT_MAX_CELLS, EXCEL_IMPORT_MAX_CELL_CHARS
}

const MB = 1024 * 1024
const tooLargeMessage = () => `文件超过 ${EXCEL_IMPORT_MAX_MB} MB 上限，请拆分后再导入`

function importError (message, code) {
  const err = new Error(message)
  err.code = code
  return err
}
const abortedError = () => importError('解析已取消', 'ABORTED')
const timeoutLabel = ms => (ms >= 1000 && ms % 1000 === 0) ? `${ms / 1000} 秒` : `${Math.round(ms)} 毫秒`

function createDefaultWorker () {
  return new Worker(new URL('../workers/excelImport.worker.js', import.meta.url), { type: 'module' })
}

/** 读取文件内容之前先校验声明大小：超大 / 空文件直接拒绝，不把字节读进主线程内存 */
export function assertExcelImportSize (size) {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return
  if (size === 0) throw importError('文件内容为空', 'EMPTY_FILE')
  if (size > EXCEL_IMPORT_MAX_BYTES) throw importError(tooLargeMessage(), 'TOO_LARGE')
}

// 主线程对 Worker 回包做结构校验：只接受纯字符串二维矩阵，且不超过同一组上限
function isNormalizedMatrix (value) {
  if (!Array.isArray(value) || value.length > EXCEL_IMPORT_MAX_ROWS) return false
  let cells = 0
  for (const row of value) {
    if (!Array.isArray(row) || row.length > EXCEL_IMPORT_MAX_COLUMNS) return false
    cells += row.length
    if (cells > EXCEL_IMPORT_MAX_CELLS) return false
    for (const c of row) {
      if (typeof c !== 'string' || c.length > EXCEL_IMPORT_MAX_CELL_CHARS) return false
    }
  }
  return true
}

function toSourceBytes (bytes) {
  if (bytes instanceof Uint8Array) return bytes
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes)
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return null
}

/**
 * 把外部工作簿原始字节交给 Worker 解析，Promise 结果为规范化字符串矩阵。
 * - bytes：ArrayBuffer / Uint8Array（会被 transfer 给 Worker，传入的 buffer 随之 detach）
 * - options.timeoutMs：超时上限，默认 EXCEL_IMPORT_TIMEOUT_MS；到点 terminate Worker 并 reject(TIMEOUT)
 * - options.signal：AbortSignal；取消时 terminate Worker 并 reject(ABORTED)
 * - options.createWorker：仅测试注入用；生产默认创建模块 Worker
 */
export function parseMasterWorkbookInWorker (bytes, kind, options = {}) {
  const { timeoutMs = EXCEL_IMPORT_TIMEOUT_MS, signal, createWorker = createDefaultWorker } = options
  return new Promise((resolve, reject) => {
    const source = toSourceBytes(bytes)
    if (!source) { reject(importError('文件内容格式无效', 'BAD_INPUT')); return }
    if (source.byteLength === 0) { reject(importError('文件内容为空', 'EMPTY_FILE')); return }
    if (source.byteLength > EXCEL_IMPORT_MAX_BYTES) { reject(importError(tooLargeMessage(), 'TOO_LARGE')); return }
    if (signal && signal.aborted) { reject(abortedError()); return }

    let worker
    try {
      worker = createWorker()
    } catch (err) {
      reject(importError('无法启动 Excel 解析线程：' + (err?.message || 'Worker 不可用'), 'WORKER_START_FAILED'))
      return
    }
    if (!worker || typeof worker.postMessage !== 'function' || typeof worker.terminate !== 'function') {
      try { worker?.terminate?.() } catch {}
      reject(importError('无法启动 Excel 解析线程：Worker 不可用', 'WORKER_START_FAILED'))
      return
    }

    let settled = false
    let timer = null
    let onAbort = null
    const cleanup = () => {
      if (timer !== null) { clearTimeout(timer); timer = null }
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort) } catch {}
      }
      // 先摘掉回调再终止，确保终止过程中排队的消息不会再进入业务逻辑
      try { worker.onmessage = null } catch {}
      try { worker.onerror = null } catch {}
      try { worker.onmessageerror = null } catch {}
      try { worker.terminate() } catch {}
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }

    const delay = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : EXCEL_IMPORT_TIMEOUT_MS
    timer = setTimeout(() => {
      finish(reject, importError(`解析超时（${timeoutLabel(delay)}），已终止解析线程；请检查文件是否过大或内容是否异常`, 'TIMEOUT'))
    }, delay)
    if (signal && typeof signal.addEventListener === 'function') {
      onAbort = () => finish(reject, abortedError())
      signal.addEventListener('abort', onAbort, { once: true })
    }

    worker.onmessage = (event) => {
      const data = event ? event.data : null
      if (!data || typeof data !== 'object' || typeof data.ok !== 'boolean') {
        finish(reject, importError('解析线程返回了无效结果', 'BAD_REPLY'))
        return
      }
      if (data.ok === true) {
        if (!isNormalizedMatrix(data.matrix)) {
          finish(reject, importError('解析结果格式异常，已丢弃', 'BAD_MATRIX'))
          return
        }
        finish(resolve, data.matrix)
        return
      }
      const code = data.error && typeof data.error.code === 'string' ? data.error.code : 'PARSE_FAILED'
      const message = data.error && typeof data.error.message === 'string' && data.error.message ? data.error.message : '无法解析该文件'
      finish(reject, importError(message, code))
    }
    worker.onerror = (event) => {
      // 阻止浏览器再把 Worker 的未捕获异常抛到全局；错误由 Promise 统一交给调用方提示
      if (event && typeof event.preventDefault === 'function') { try { event.preventDefault() } catch {} }
      const detail = event && typeof event.message === 'string' && event.message ? '：' + event.message : ''
      finish(reject, importError('解析线程异常退出' + detail, 'WORKER_ERROR'))
    }
    worker.onmessageerror = () => {
      finish(reject, importError('解析结果无法读取（消息反序列化失败）', 'MESSAGE_ERROR'))
    }

    try {
      // 整段恰好是一个独立 ArrayBuffer 时直接转移所有权；子视图 / 共享缓冲先复制出精确范围
      const buffer = (source.byteOffset === 0 && source.byteLength === source.buffer.byteLength && source.buffer instanceof ArrayBuffer)
        ? source.buffer
        : new Uint8Array(source).buffer
      worker.postMessage({ kind, bytes: buffer }, [buffer])
    } catch (err) {
      finish(reject, importError('无法把文件交给解析线程：' + (err?.message || '未知错误'), 'WORKER_POST_FAILED'))
    }
  })
}

/**
 * 组件上传入口的完整编排：先校验 file.size（不通过就不读），再读字节并交给 Worker。
 * options.readBytes 由调用方注入（浏览器为 src/api/index.js 的 readFileBytes）。
 */
export async function parseMasterImportFile (file, kind, options = {}) {
  if (!file) throw importError('未选择文件', 'NO_FILE')
  assertExcelImportSize(file.size)
  const { readBytes, signal } = options
  if (typeof readBytes !== 'function') throw importError('缺少文件读取实现', 'BAD_READER')
  if (signal && signal.aborted) throw abortedError()
  const bytes = await readBytes(file)
  if (signal && signal.aborted) throw abortedError()
  return parseMasterWorkbookInWorker(bytes, kind, options)
}
