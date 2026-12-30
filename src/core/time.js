// ============================================================
// 全站唯一的业务时间工具（纯函数，浏览器与 Node 共用）。
//
// 四类语义分开：
//   1. 绝对时刻：数据库 TIMESTAMPTZ / API 原始字段统一 UTC ISO（...Z）；内部比较用毫秒。
//   2. 业务日历日：纯 YYYY-MM-DD，按 Asia/Shanghai 自然日解释，不携带时区。
//   3. 墙上时间输入：datetime-local 的 YYYY-MM-DDTHH:mm[:ss]，按上海墙上时间严格解析为绝对时刻。
//   4. 展示文本/文件名：只由绝对时刻生成，不再是业务计算输入。
//
// 任何视图、API、导出都从这里取规则；不要再手写 +8、slice(0,10) 或浏览器本地 getters。
// ============================================================

export const BUSINESS_TIME_ZONE = 'Asia/Shanghai'
export const BUSINESS_TZ_LABEL = '上海时间（Asia/Shanghai）'
const BUSINESS_OFFSET_MINUTES = 8 * 60
const DAY_MS = 24 * 60 * 60 * 1000
const pad = (n, len = 2) => String(n).padStart(len, '0')
const IS_DAY = /^\d{4}-\d{2}-\d{2}$/
const IS_WALL_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/
const INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/

function isLeapYear (year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function daysInMonth (year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

function validDateTimeParts (y, mo, d, h, mi, s) {
  return Number.isInteger(y) && y >= 1 && y <= 9999 &&
    Number.isInteger(mo) && mo >= 1 && mo <= 12 &&
    Number.isInteger(d) && d >= 1 && d <= daysInMonth(y, mo) &&
    Number.isInteger(h) && h >= 0 && h <= 23 &&
    Number.isInteger(mi) && mi >= 0 && mi <= 59 &&
    Number.isInteger(s) && s >= 0 && s <= 59
}

// 用 Intl 按 IANA Asia/Shanghai 取墙上时间（覆盖历史规则；不依赖运行环境本地时区）。
let partsFormatter = null
function formatter () {
  if (!partsFormatter) {
    partsFormatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: BUSINESS_TIME_ZONE,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    })
  }
  return partsFormatter
}

/** 严格解析 API 时刻：必须带 Z 或 ±HH:MM，且日期/时间字段真实。返回 epoch 毫秒；非法抛 RangeError。 */
export function parseInstantStrict (value) {
  if (value instanceof Date) {
    const t = value.getTime()
    if (!Number.isFinite(t)) throw new RangeError('无效的时刻')
    return t
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('无效的时刻')
    return value
  }
  const text = String(value ?? '').trim()
  const m = INSTANT_RE.exec(text)
  if (!m) throw new RangeError('时刻必须是带时区的 ISO 8601（Z 或 ±HH:MM）')
  const [, ys, mos, ds, hs, mis, ss, frac = '', zone] = m
  const [y, mo, d, h, mi, s] = [ys, mos, ds, hs, mis, ss].map(Number)
  if (!validDateTimeParts(y, mo, d, h, mi, s)) throw new RangeError('时刻的日期或时间字段不合法')
  if (zone !== 'Z') {
    const [oh, om] = zone.slice(1).split(':').map(Number)
    if (oh > 14 || om > 59) throw new RangeError('时刻的时区偏移不合法')
  }
  const ms = Date.parse(text.slice(0, 19) + '.' + (frac + '000').slice(0, 3) + (zone === 'Z' ? 'Z' : zone))
  if (!Number.isFinite(ms)) throw new RangeError('无效的时刻')
  return ms
}

export function isValidInstant (value) {
  try { parseInstantStrict(value); return true } catch { return false }
}

/** 内部工具：接受 Date、毫秒或合法带时区 ISO；非法返回 NaN（展示函数据此返回空串）。 */
export function toEpochMillis (value) {
  if (value == null || value === '') return NaN
  try { return parseInstantStrict(value) } catch { return NaN }
}

/** 严格日历日校验：YYYY-MM-DD 且真实存在（含闰年）。 */
export function isValidCalendarDate (value) {
  if (typeof value !== 'string' || !IS_DAY.test(value)) return false
  const [y, mo, d] = value.split('-').map(Number)
  return validDateTimeParts(y, mo, d, 0, 0, 0)
}

function rawShanghaiParts (ms) {
  const out = {}
  for (const p of formatter().formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = p.value
  }
  return {
    year: Number(out.year), month: Number(out.month), day: Number(out.day),
    hour: Number(out.hour), minute: Number(out.minute), second: Number(out.second),
    ms: ((Math.trunc(ms) % 1000) + 1000) % 1000
  }
}

/** 绝对时刻 → 上海业务日 YYYY-MM-DD；非法返回空串。 */
export function businessDateKey (instant = new Date()) {
  const ms = toEpochMillis(instant)
  if (!Number.isFinite(ms)) return ''
  const p = rawShanghaiParts(ms)
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`
}

/** 绝对时刻 → 上海墙上时间字段（用于格式化，不用于业务比较）。 */
export function businessParts (instant) {
  const ms = toEpochMillis(instant)
  if (!Number.isFinite(ms)) return null
  return rawShanghaiParts(ms)
}

/** 上海展示格式 YYYY-MM-DD HH:mm:ss（可去秒）；非法返回空串。 */
export function businessDateTime (instant, { seconds = true } = {}) {
  const p = businessParts(instant)
  if (!p) return ''
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}` +
    (seconds ? `:${pad(p.second)}` : '')
}

/** 上海时刻的 ISO 8601 文本（含真实偏移，用于导出 JSON 等给人读的文件）。 */
export function businessDateTimeIso (instant, { milliseconds = false } = {}) {
  const ms = toEpochMillis(instant)
  if (!Number.isFinite(ms)) return ''
  const p = rawShanghaiParts(ms)
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, p.ms)
  const offsetMinutes = Math.round((wallAsUtc - ms) / 60000)
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const a = Math.abs(offsetMinutes)
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}` +
    (milliseconds ? `.${pad(p.ms, 3)}` : '') + `${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`
}

/** 中文展示（日报图片等处）：YYYY年MM月DD日 HH:mm。 */
export function businessDateTimeCN (instant) {
  const p = businessParts(instant)
  return p ? `${pad(p.year, 4)}年${pad(p.month)}月${pad(p.day)}日 ${pad(p.hour)}:${pad(p.minute)}` : ''
}

/** 拣货单打印抬头沿用原样式：M月D日HH:mm（上海时间）。 */
export function businessPrintTime (instant) {
  const p = businessParts(instant)
  return p ? `${p.month}月${p.day}日${pad(p.hour)}:${pad(p.minute)}` : ''
}

/** 单号/紧凑标识用：YYYYMMDDHHmmss（上海时间）。 */
export function businessStamp (instant = new Date()) {
  const p = businessParts(instant)
  return p ? `${pad(p.year, 4)}${pad(p.month)}${pad(p.day)}${pad(p.hour)}${pad(p.minute)}${pad(p.second)}` : ''
}

/** 文件名安全时间戳：YYYYMMDD-HHmmss 或 YYYYMMDD-HHmmss-SSS（上海时间）。 */
export function businessFileStamp (instant = new Date(), { milliseconds = false } = {}) {
  const p = businessParts(instant)
  if (!p) return ''
  return `${pad(p.year, 4)}${pad(p.month)}${pad(p.day)}-${pad(p.hour)}${pad(p.minute)}${pad(p.second)}` +
    (milliseconds ? `-${pad(p.ms, 3)}` : '')
}

/** 旧 API 名称的兼容包装（格式不变）：YYYY-MM-DD。 */
export function shanghaiDateKey (instant = new Date()) { return businessDateKey(instant) }

/** 旧 API 名称的兼容包装：YYYY-MM-DD HH:mm。 */
export function shanghaiMinute (instant = new Date()) { return businessDateTime(instant, { seconds: false }) }

/** 日历日加减（纯日期算法，按 UTC 字段避免浏览器时区影响）。非法返回空串。 */
export function addBusinessDays (dateKey, delta) {
  if (!isValidCalendarDate(dateKey) || !Number.isInteger(delta)) return ''
  const [y, m, d] = dateKey.split('-').map(Number)
  const t = Date.UTC(y, m - 1, d) + delta * DAY_MS
  const dt = new Date(t)
  return `${pad(dt.getUTCFullYear(), 4)}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`
}

/** 上海业务日的绝对时刻区间 [from,toExclusive)，供查询边界与日筛选统一使用。 */
export function businessDayRange (dateKey) {
  if (!isValidCalendarDate(dateKey)) return null
  const next = addBusinessDays(dateKey, 1)
  const from = new Date(`${dateKey}T00:00:00+08:00`).toISOString()
  const toExclusive = new Date(`${next}T00:00:00+08:00`).toISOString()
  return { from, toExclusive }
}

/** 上海墙上时间输入 → UTC ISO；严格校验真实日历/24 小时制，非法返回 null。 */
export function wallTimeToInstant (value) {
  const text = String(value ?? '').trim()
  const m = IS_WALL_DATETIME.exec(text)
  if (!m) return null
  const [, ys, mos, ds, hs, mis, ss = '0', frac = ''] = m
  const [y, mo, d, h, mi, s] = [ys, mos, ds, hs, mis, ss].map(Number)
  if (!validDateTimeParts(y, mo, d, h, mi, s)) return null
  const ms = Date.parse(`${ys}-${mos}-${ds}T${pad(h)}:${pad(mi)}:${pad(s)}.${(frac + '000').slice(0, 3)}+08:00`)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** UTC 绝对时刻 → datetime-local 值（上海墙上时间，无时区后缀）。 */
export function instantToWallTime (instant) {
  const p = businessParts(instant)
  return p ? `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}` : ''
}

function monotonicNow () {
  return globalThis.performance && typeof globalThis.performance.now === 'function'
    ? globalThis.performance.now()
    : Date.now()
}

/**
 * 服务端对齐时钟：state.server_time 是“快照生成时刻”，不是永久实时的当前时间。
 * 同步一次偏移后，用单调时钟推进当前业务时刻，跨零点/长会话无需等 refresh。
 */
export class ServerClock {
  constructor ({ serverInstant = null, receivedMono = monotonicNow(), now = monotonicNow } = {}) {
    this._now = now
    this.offsetMs = null
    if (serverInstant != null) this.sync(serverInstant, receivedMono)
  }

  sync (serverInstant, receivedMono = this._now()) {
    const ms = toEpochMillis(serverInstant)
    if (Number.isFinite(ms) && Number.isFinite(receivedMono)) this.offsetMs = ms - receivedMono
    return Number.isFinite(this.offsetMs)
  }

  nowMs () {
    return this.offsetMs == null ? Date.now() : this._now() + this.offsetMs
  }

  nowIso () { return new Date(this.nowMs()).toISOString() }
  todayKey () { return businessDateKey(this.nowMs()) }
}

// 浏览器运行时共享实例；Node 脚本不调用它（各自使用纯函数并传显式时刻）。
export const serverClock = new ServerClock()
export function syncServerClock (serverInstant, receivedMono = monotonicNow()) {
  return serverClock.sync(serverInstant, receivedMono)
}
export function businessNowIso () { return serverClock.nowIso() }
export function currentBusinessDateKey (fallbackInstant = null) {
  // 已从一次服务端响应同步过：始终用偏移后的实时时钟（跨零点自动推进）。
  if (serverClock.offsetMs != null) return serverClock.todayKey()
  // 尚未同步（或纯函数调用给了显式服务端快照）：优先用调用方给的服务端时刻，最后才回退本机。
  if (fallbackInstant) return businessDateKey(fallbackInstant) || businessDateKey(new Date())
  return serverClock.todayKey()
}
