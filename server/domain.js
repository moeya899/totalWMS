// ============================================================
// 纯业务规则层：不依赖 Node / 浏览器 / 数据库 / 小程序运行时
// 将来迁到 uni-app 或换 PostgreSQL，这一层可原样复用。
// ============================================================
import {
  businessStamp, businessDateKey, businessDateTime, businessDateTimeIso,
  isValidCalendarDate, parseInstantStrict, toEpochMillis
} from '../src/core/time.js'

export const SCALE = 10000 // 数量 = 最小单位 × 10000 的整数，杜绝浮点误差

export class ApiError extends Error {
  constructor (message, status = 400, extra = {}) {
    super(message)
    this.status = status
    this.extra = extra
  }
}

// ---- 数量：字符串进、字符串出，全程整数 ----
export function parseQty (value) {
  const s = String(value ?? '').trim()
  if (!/^-?\d+(\.\d{1,4})?$/.test(s)) {
    throw new ApiError(`数量「${s}」不合法：最多 4 位小数，例如 0.2、-200`)
  }
  // 先限制数字总长度再转 BigInt，避免超长输入消耗资源；再以 ×10000 后的整数做安全整数上限校验。
  const neg = s.startsWith('-')
  const body = neg ? s.slice(1) : s
  const [intPart, fracPart = ''] = body.split('.')
  if (intPart.length + fracPart.length > 13) {
    throw new ApiError(`数量「${s}」超出系统可处理位数上限（最多 13 位数字）`, 400)
  }
  const padded = (fracPart + '0000').slice(0, 4)
  const n = BigInt(intPart) * 10000n + BigInt(padded)
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ApiError(`数量「${s}」超出系统可处理上限`, 400)
  }
  return Number(neg ? -n : n)
}

export function fmtQty (i) {
  const n = BigInt(i)
  const neg = n < 0n
  const abs = neg ? -n : n
  const intPart = abs / 10000n
  const frac = (abs % 10000n).toString().padStart(4, '0').replace(/0+$/, '')
  return (neg ? '-' : '') + intPart.toString() + (frac ? '.' + frac : '')
}

// ---- 单据类型：前缀显式固化，绝不运行时算拼音（多音字 / 历史单号解析会翻车）----
export const DOC_TYPES = Object.freeze({
  RKD:   { label: '入库单',     prefix: 'RKD',   suspendable: true },
  CKD:   { label: '出库单',     prefix: 'CKD',   suspendable: true },
  PDD:   { label: '盘点单',     prefix: 'PDD',   suspendable: false },
  PDTZD: { label: '盘点调整单', prefix: 'PDTZD', suspendable: false },
  DHD:   { label: '调货单',     prefix: 'DHD',   suspendable: true },
  // v0.14：转换单（会计分录式）。借=转入某商品、贷=转出某商品；v0.25 起不再要求借贷相等。
  // 只在 OH 池内换「商品身份」与「库位」，不改变在手总量；每行各自指定库位。
  ZHD:   { label: '转换单',     prefix: 'ZHD',   suspendable: true }
})
export const PREFIX_LIST = Object.keys(DOC_TYPES).sort((a, b) => b.length - a.length) // 最长匹配优先

export function docTypeOfNo (docNo) {
  const hit = PREFIX_LIST.find(p => docNo.startsWith(p))
  return hit || null
}

// 服务端按 Asia/Shanghai 生成时间戳；规则统一在 src/core/time.js，客户端时间不参与单号。
export function shanghaiStamp (iso = new Date().toISOString()) { return businessStamp(iso) }

/** 单号 = 前缀 + 上海时区秒级时间戳 + 3 位同秒序号；只做展示，不承载期间归属 */
export function makeDocNo (docType, iso, seqInSecond) {
  if (!DOC_TYPES[docType]) throw new ApiError(`未知单据类型 ${docType}`)
  return `${docType}${shanghaiStamp(iso)}${String(seqInSecond).padStart(3, '0')}`
}

/** 上海自然日 'YYYY-MM-DD'（UTC+8 日界，与 shanghaiStamp 同口径；服务端默认日期一律用它，不用 UTC） */
export function shanghaiDay (iso = new Date().toISOString()) {
  return businessDateKey(iso)
}

/** 严格日历校验：格式为 YYYY-MM-DD 且日历上真实存在（挡掉 2026-02-30 / 2026-13-01） */
export function validCalendarDate (s) { return isValidCalendarDate(s) }

export const nowIso = () => new Date().toISOString()

/** UTC 存储 -> Asia/Shanghai 展示 */
export function showTime (iso, withSeconds = true) {
  if (!iso) return '—'
  return businessDateTime(iso, { seconds: withSeconds }) || '—'
}

/** 导出 JSON 等给人读的文本：上海时区 ISO 8601（带 +08:00）。 */
export function showTimeIso (iso) { return businessDateTimeIso(iso, { milliseconds: false }) || '—' }
export { parseInstantStrict, toEpochMillis }

/**
 * 三池守恒表（带符号 q，允许负数）。录入即生效；确认只做状态转换或池间转移，绝不重复扣可用库存。
 *
 * 【字段名与界面名称的对应关系】（v1.0.31 需求方 2026-12-08，数据库字段名有意保留旧名，详见 api.js 顶部对照表）
 *   pool: 'PO' = 库字段 po_i = 界面「待入库数量」（已录入未确认的入库单，在途）
 *   pool: 'OH' = 库字段 oh_i = 界面「可用库存」  （可以使用的净额，出库单录入时已扣）
 *   pool: 'SO' = 库字段 so_i = 界面「已分配数量」（已录入未确认的出库单）
 *   界面「总库存」= 可用库存 + 已分配数量（oh_i + so_i），**不含待入库**，不落库。
 *
 *  动作          PO 待入库数量   OH 可用库存     SO 已分配数量
 *  录入入库      +q            —              —
 *  确认入库      −q            +q             —
 *  录入出库      —             −q             +q
 *  确认出库      —             不动            −q
 *  录入调货      —             from −q / to +q —
 *  录入调整      —             +q             —
 *  盘点单录入    —             不动（只固化账面快照）—
 */
export function createDeltas (docType, line) {
  const q = line.qty_i
  switch (docType) {
    case 'RKD':
      return [{ sku: line.sku_id, loc: line.loc_id, pool: 'PO', delta: q }]
    case 'CKD':
      return [
        { sku: line.sku_id, loc: line.loc_id, pool: 'OH', delta: -q },
        { sku: line.sku_id, loc: line.loc_id, pool: 'SO', delta: q }
      ]
    case 'DHD':
      // v0.29：整单调货，调入恒等于调出；不再有独立的实收数量。
      return [
        { sku: line.sku_id, loc: line.loc_id, pool: 'OH', delta: -q },
        { sku: line.sku_id, loc: line.to_loc_id, pool: 'OH', delta: q }
      ]
    case 'PDTZD':
      return [{ sku: line.sku_id, loc: line.loc_id, pool: 'OH', delta: q }]
    case 'ZHD':
      // 转换单：借(side=debit)=转入该行商品 +q，贷(side=credit)=转出该行商品 -q。
      // qty_i 恒为正（在 parseLines 里取绝对值），方向完全由 side 决定。
      // 每行库位独立存放在 line_loc_id（现有单据的 loc_id 仍由主库位注入，互不干扰）。
      return [{
        sku: line.sku_id, loc: line.line_loc_id, pool: 'OH',
        delta: line.side === 'debit' ? q : -q
      }]
    case 'PDD':
      return [] // 盘点单录入不产生库存变动
    default:
      throw new ApiError(`未知单据类型 ${docType}`)
  }
}

export function confirmDeltas (docType, line) {
  const q = line.qty_i
  switch (docType) {
    case 'RKD':
      return [
        { sku: line.sku_id, loc: line.loc_id, pool: 'PO', delta: -q },
        { sku: line.sku_id, loc: line.loc_id, pool: 'OH', delta: q }
      ]
    case 'CKD':
      return [{ sku: line.sku_id, loc: line.loc_id, pool: 'SO', delta: -q }]
    default:
      return [] // DHD / PDTZD / PDD 确认时不再动库存
  }
}

/** 调货规则（v0.29）：整单一个目标库位，每张调货单一对库位；调入恒等于调出。
 * 因此守恒不再需要逐商品比对——createDeltas 天然按同一 q 一减一加。
 * 这里只校验：主/目标库位存在且不同、数量非 0、整单目标库位一致。 */
export function assertTransferBalanced (lines) {
  let toLoc = null
  for (const l of lines) {
    if (!l.loc_id || !l.to_loc_id || Number(l.loc_id) === Number(l.to_loc_id)) {
      throw new ApiError('调货单必须指定调出库位与不同的目标库位')
    }
    if (!l.qty_i) throw new ApiError('调货数量不可为 0')
    if (toLoc == null) toLoc = Number(l.to_loc_id)
    else if (Number(l.to_loc_id) !== toLoc) throw new ApiError('一张调货单只能调往一个目标库位')
  }
}

/**
 * 转换单校验（v0.25：废除借贷必相等 + 多父级同族）：
 *  1) 每行须有借/贷方向（debit=转入 / credit=转出）、正数量、独立库位；
 *  2) 【已废除】借方合计 === 贷方合计。现实是 1A + 1B → 1C 礼盒、2A → 1B 组合，
 *     账面数量本就不守恒；差额即为组装/拆解的件数变化，库存按各行方向如实增减。
 *  3) 参与转换的商品必须「同族」：父子边视作无向边，沿边连通即同族。
 *     多父级下 A、B 同为 C 的父 → A、B、C 三者连通，可在同一张单里 1A+1B→1C。
 *     getFamilyId 由调用方注入（domain 层不碰数据库），返回该商品所属连通分量的唯一 id。
 *  4) 同一商品不能同时出现在借、贷两侧（自转换无意义）。
 *  5) 必须同时有借方和贷方行，且两侧数量都 > 0。
 */
export async function assertConvertBalanced (lines, getFamilyId) {
  let debit = 0, credit = 0
  const sides = new Set()
  const skuSides = new Map()
  const families = new Set()
  for (const l of lines) {
    if (l.side !== 'debit' && l.side !== 'credit') {
      throw new ApiError('转换单每行必须标明「借」或「贷」')
    }
    if (!l.line_loc_id) throw new ApiError('转换单每行都必须指定库位')
    if (!l.qty_i || l.qty_i <= 0) throw new ApiError('转换单每行数量必须大于 0（方向由借/贷决定，不填负数）')
    sides.add(l.side)
    if (l.side === 'debit') debit += l.qty_i
    else credit += l.qty_i
    const prev = skuSides.get(l.sku_id)
    if (prev && prev !== l.side) {
      throw new ApiError('同一商品不能同时出现在借方和贷方（自己转自己无意义）')
    }
    skuSides.set(l.sku_id, l.side)
    families.add(Number(await getFamilyId(l.sku_id)))
  }
  if (!sides.has('debit') || !sides.has('credit')) {
    throw new ApiError('转换单必须同时有借方（转入）与贷方（转出）行')
  }
  if (!debit || !credit) {
    throw new ApiError('转换单借方与贷方数量都必须大于 0')
  }
  if (families.size > 1) {
    throw new ApiError('转换单只允许同一商品族内转换：参与的商品必须通过父子关系相互连通；无父子关系的商品不可互转')
  }
}

export const STATUS_LABEL = Object.freeze({
  draft: '待确认', confirmed: '已确认', suspended: '已悬置', voided: '已作废'
})
