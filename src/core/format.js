// 纯函数：无平台依赖，三端复用
import { instantToWallTime, wallTimeToInstant } from './time.js'
export const isNeg = v => String(v ?? '').trim().startsWith('-')
export const qtyClass = v => isNeg(v) ? 'num neg' : 'num'
// v1.0.31 库存口径改名（需求方 2026-12-08）——这里是全站库存术语的**唯一来源**，
// 改名称只改这一处，别在各个视图里另抄一份（历史上 StockQuery 就抄过一份，改了这边忘那边）。
//
// 新口径（界面上不出现任何英文缩写）：
//   待入库数量 = 已录入未确认的入库单数量         ← 库里存的是 po_i（旧名，未改，见下）
//   已分配数量 = 已录入未确认的出库单数量         ← 库里存的是 so_i
//   可用库存   = 可以使用的净额（已扣掉已分配）    ← 库里存的是 oh_i
//   总库存     = 可用库存 + 已分配数量（不含待入库）← 库里没有这一列，接口算出来给前端
//
// 为什么数据库字段名不改：改列名要动生产库（RENAME COLUMN + pool 取值迁移），
// 一次失败就是全站 42703。需求方 2026-12-08 拍板「只在前端改名 + 后端加注释」，
// 所以 po_i / oh_i / so_i 这些列名与 stock_ledger.pool 的 'PO'/'OH'/'SO' 取值
// **保持原样**，只在展示层翻译。后端 api.js 里对应的注释写清了这层对应关系。
export const POOL_TERM = {
  pendingIn: '待入库数量',
  allocated: '已分配数量',
  available: '可用库存',
  total: '总库存'
}

/** 旧的 pool 字段键（po/oh/so）→ 新术语。表格列定义、标签都用它，避免各处手写中文。 */
export const POOL_LABEL = {
  po: POOL_TERM.pendingIn,
  oh: POOL_TERM.available,
  so: POOL_TERM.allocated
}

/**
 * 把后端返回的库存三元组翻成新口径。
 * 后端仍按旧名（po_i/oh_i/so_i）返回，这里集中换算，视图层只认新名字：
 *   available / allocated / pendingIn / total（外加各自的 _i 整数版）。
 * total 不含待入库，这是需求方 2026-12-08 明确的口径。
 */
export function stockTerms (r) {
  if (!r) return r
  const pendingInI = Number(r.po_i || 0)
  const availableI = Number(r.oh_i || 0)
  const allocatedI = Number(r.so_i || 0)
  return {
    ...r,
    pendingIn_i: pendingInI,
    available_i: availableI,
    allocated_i: allocatedI,
    total_i: availableI + allocatedI
  }
}

export const STATUS_CLASS = {
  draft: 'tag tag-amber', confirmed: 'tag tag-green',
  suspended: 'tag tag-purple', voided: 'tag tag-gray',
  active: 'tag tag-green', closed: 'tag tag-gray'
}

// v1.0.32：单据类型标签配色。六种单据一眼可分，避免详情里只剩一行「已确认」而看不出是什么单。
// 语义沿用货物流向：入库绿、出库红、调货琥珀、转换紫、盘点蓝绿、盘点调整灰。
// 只在此处定义，详情浮层/抽屉/手机端都从这里取，别再各写一份。
export const DOC_TYPE_CLASS = {
  RKD: 'dt-rkd',
  CKD: 'dt-ckd',
  DHD: 'dt-dhd',
  ZHD: 'dt-zhd',
  PDD: 'dt-pdd',
  PDTZD: 'dt-pdtzd'
}
export const docTypeClass = t => `dd-type ${DOC_TYPE_CLASS[t] || 'dt-pdtzd'}`

export const TYPE_ORDER = ['RKD', 'CKD', 'DHD', 'PDD', 'PDTZD']

export function localInputValue (iso) {
  // UTC -> Asia/Shanghai 的 datetime-local 字符串
  return instantToWallTime(iso)
}

export function localInputToIso (v) {
  // datetime-local 是上海墙上时间；严格校验后转成 UTC 绝对时刻。规则唯一来源见 time.js。
  return wallTimeToInstant(v)
}

// ============================================================
// 双单位换算（纯函数，三端复用）
// 账面唯一基准 = 最小销售单元，×10000 存整数；作业单元只是录入视角，不进账。
// 这样历史库存、盘点、拣货、导入导出、会计规则完全不用改。
// ============================================================
const SCALE = 10000

function toNumber (v) {
  const s = String(v ?? '').trim()
  if (s === '') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/** 去掉尾随 0，最多保留 4 位小数 */
export function fmtNum (n) {
  if (n == null || !Number.isFinite(n)) return ''
  const s = (Math.round(n * SCALE) / SCALE).toFixed(4).replace(/\.?0+$/, '')
  return s === '-0' ? '0' : s
}

/** 比例合法才 >1；否则视为「未启用作业单元」 */
export function packRatio (sku) {
  const r = Number(sku?.pack_ratio)
  return Number.isInteger(r) && r > 1 ? r : 1
}

export function hasWorkUnit (sku) {
  return !!(sku && String(sku.work_unit || '').trim() && packRatio(sku) > 1)
}

/** 把按 unit（base / work）输入的数量换算成账面基准「最小销售单元」 */
export function toBaseQty (qty, unit, sku) {
  const n = toNumber(qty)
  if (n == null) return ''
  if (unit !== 'work' || !hasWorkUnit(sku)) return fmtNum(n)
  return fmtNum(Math.round(n * SCALE) * packRatio(sku) / SCALE)
}

/** 把数量换算成作业单元视角（仅用于界面提示，不入库） */
export function toWorkQty (qty, unit, sku) {
  const n = toNumber(qty)
  if (n == null || !hasWorkUnit(sku)) return ''
  const baseI = unit === 'work' ? Math.round(n * SCALE) * packRatio(sku) : Math.round(n * SCALE)
  return fmtNum(Math.round(baseI / packRatio(sku)) / SCALE)
}

/** 数量格显示：最小销售单元数 + 单位，紧跟着附作业单元换算。
 *  整除 → 1000支（100提）；不能整除 → 121盒（10箱+1盒）；负数 → -121盒（-10箱-1盒）。
 *  未配作业单元 / 比例非法 / 非整数数量 → 只显示「数 + 单位」。
 *  baseText 是已按最小单元格式化的字符串，qtyI 是 ×10000 的整数值。纯函数，三端复用。 */
export function dualQtyText (baseText, qtyI, sku) {
  const base = String(baseText ?? '')
  const unit = String(sku?.unit || '').trim()
  if (!unit) return base
  if (!hasWorkUnit(sku)) return `${base}${unit}`
  const n = Number(qtyI) / SCALE // 库里是 ×10000 整数，先还原成实际数量
  if (!Number.isInteger(n)) return `${base}${unit}`
  const ratio = packRatio(sku)
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  const full = Math.floor(abs / ratio)
  const rem = abs % ratio
  const wu = String(sku.work_unit).trim()
  return rem === 0
    ? `${base}${unit}（${sign}${full}${wu}）`
    : `${base}${unit}（${sign}${full}${wu}${sign ? '-' : '+'}${rem}${unit}）`
}
