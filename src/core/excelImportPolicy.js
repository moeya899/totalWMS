// 外部工作簿导入的安全边界：主线程与解析 Worker 共用，不依赖 DOM / SheetJS。
// 文件字节数在主线程读取前先判断；行 / 列 / 单元格上限在 Worker 解析时兜底，
// 防止压缩比异常的工作簿把规范化矩阵撑得过大，再经结构化克隆拖住主线程。
export const EXCEL_IMPORT_MAX_MB = 10
export const EXCEL_IMPORT_MAX_BYTES = EXCEL_IMPORT_MAX_MB * 1024 * 1024
// 单次解析超时：到点直接 terminate Worker，主线程不再等待
export const EXCEL_IMPORT_TIMEOUT_MS = 15000
export const EXCEL_IMPORT_MAX_ROWS = 50000
export const EXCEL_IMPORT_MAX_COLUMNS = 200
export const EXCEL_IMPORT_MAX_CELLS = 500000
// 与 Excel 单元格文本上限一致（32767 个字符）
export const EXCEL_IMPORT_MAX_CELL_CHARS = 32767
