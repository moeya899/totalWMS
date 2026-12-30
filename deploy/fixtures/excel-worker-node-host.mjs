// ============================================================
// 仅测试用宿主：在 Node worker_threads 里模拟浏览器的模块 Worker 全局，
// 让 deploy/check-p1-04-excel-import.mjs 能在真正的独立线程中执行
// src/workers/excelImport.worker.js（以及它加载的官方 SheetJS）。
// 生产构建 / 浏览器不使用本文件。
// ============================================================
import { parentPort } from 'node:worker_threads'

globalThis.self = {
  addEventListener (type, listener) {
    if (type === 'message') parentPort.on('message', (data) => listener({ data }))
  },
  postMessage (value) {
    parentPort.postMessage(value)
  }
}

await import('../../src/workers/excelImport.worker.js')
