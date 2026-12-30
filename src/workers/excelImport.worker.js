// ============================================================
// 外部工作簿解析 Worker（模块 Worker）。
// 只有这里会在独立线程里对上传的原始字节调用 SheetJS.read；主线程通过
// src/core/excelImport.js 把 ArrayBuffer transfer 进来，只接收规范化字符串矩阵。
// 超时 / 取消 / 异常由主线程 terminate 本 Worker，解析失败只回传错误码与提示。
// ============================================================
import { handleExcelImportRequest } from '../core/excelImportCore.js'

self.addEventListener('message', (event) => {
  self.postMessage(handleExcelImportRequest(event.data))
})
