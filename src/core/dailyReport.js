// ============================================================
// 每日报告（纯函数，三端复用，不依赖浏览器 / 数据库）
// 四段口径全部复用现有模块，不新增任何数据源：
//   ① 今日出货详情 = 指定上海日期内「已确认」的出库单（CKD）所属客户，同一客户只列一次，再按司机分组；
//   ② 待发货 = 已录入但未确认（draft）的出库单，一张单一行，可按客户合并（需求方 2026-12-08 新增）；
//   ③ 库存不足 = 库存监控告警行（可支配量 ≤ 最低库存量），与工作台「库存不足提示」同源；
//   ④ 成品仓库存 = 库存查询余额 ∩ 商品组合模式 ∩ 库位，含三池全 0 的商品（日常点数要看到 0）。
// 报告只读：不写库、不产生流水，观察者也可导出（导出算查询，同规则 22）。
// ============================================================
import { fmtNum, dualQtyText } from './format.js'
import { businessDateKey, businessDateTime, businessDateTimeCN } from './time.js'

// 默认口径：模式 / 库位按名称自动定位，找不到时由界面让用户手选
export const DAILY_COMBO_NAME = '日常点数'
export const DAILY_LOC_NAME = '成品仓'
export const OUTBOUND_TYPE = 'CKD'
const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六']

/** 兼容导出：绝对时刻 → 上海业务日。统一实现见 core/time.js。 */
export const shanghaiDateKey = businessDateKey

/** 'YYYY-MM-DD' → '2026年12月05日 星期六' */
export function dateLabel (dateKey) {
  const m = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return String(dateKey || '')
  const wd = new Date(`${dateKey}T00:00:00Z`).getUTCDay()
  return `${m[1]}年${m[2]}月${m[3]}日 星期${WEEKDAY[wd]}`
}

/** 兼容导出：上海 'YYYY-MM-DD HH:mm'。 */
export function shanghaiMinute (iso = new Date().toISOString()) { return businessDateTime(iso, { seconds: false }) }

/**
 * ISO 时刻 → 上海 '2026年12月05日 09:41'。
 * 图片右上角只写这一个时间（需求方 2026-12-05：不再显示「第 N 期」）。
 * 用 formatToParts 逐段拼，避免各浏览器把中文日期拼成 '2026/12/05' 或补上「上午」。
 */
export function shanghaiDateTimeCN (iso = new Date().toISOString()) { return businessDateTimeCN(iso) }

/**
 * ① 当日出货名单：只认「已确认」的出库单，按确认时刻落在上海日期 dateKey 的算。
 * 草稿 / 悬置 / 作废的出库单都不算出货；同一客户多张单只列一次（记单数供界面提示）。
 * 顺序 = 当日首次确认的先后。
 */
export function shipmentCustomers (documents, dateKey) {
  const map = new Map()
  for (const d of documents || []) {
    if (d.doc_type !== OUTBOUND_TYPE || d.status !== 'confirmed' || !d.confirmed_at) continue
    if (shanghaiDateKey(d.confirmed_at) !== dateKey) continue
    const name = String(d.partner_name || '').trim()
    if (!name) continue
    const key = d.partner_id == null ? `name:${name}` : `id:${d.partner_id}`
    const t = new Date(d.confirmed_at).getTime()
    let c = map.get(key)
    if (!c) {
      c = { key, name, partner_id: d.partner_id == null ? null : Number(d.partner_id), doc_count: 0, first_at: t, auto: true }
      map.set(key, c)
    }
    c.doc_count++
    if (t < c.first_at) c.first_at = t
  }
  return [...map.values()].sort((a, b) => a.first_at - b.first_at)
}

// ============================================================
// ② 待发货（需求方 2026-12-08 新增）
// 口径：已录入但还没确认的**出库单**（status = 'draft'），一张单一行。
//   · 不按报告日期过滤 —— 待发货看的是「现在还压在手上的货」，跨天没确认的也要露出来，
//     否则选一个历史日期就看不到昨天那批没发的货了；
//   · 单号 / 客户名 / 开单时刻都取自单据本身，不查客户资料、不写库；
//   · 顺序默认按开单时刻从早到晚（积压最久的排最前），用户可在界面上手工调整。
// ============================================================

/** 两个 'YYYY-MM-DD' 之间的整天数（today - dateKey）；任一非法返回 null */
export function dayDiff (dateKey, todayKey) {
  const parse = k => {
    const m = String(k || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN
  }
  const a = parse(dateKey); const b = parse(todayKey)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return Math.round((b - a) / 86400000)
}

/**
 * 距今天数的胶囊文案：今天 / 昨天 / 前天 / 三天前 / N天前。
 * 时钟偏差导致 days < 0 时按「今天」处理，不写「-1天前」。
 */
export function daysAgoLabel (days) {
  if (days == null) return ''
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days === 2) return '前天'
  if (days === 3) return '三天前'
  return `${days}天前`
}

/** 胶囊色调：今天=可发（绿）、前两天=提醒（琥珀）、三天以上=积压（红） */
export function daysAgoTone (days) {
  if (days == null || days <= 0) return 'today'
  if (days <= 2) return 'warn'
  return 'late'
}

/** 'YYYY-MM-DD' → '12月8日'（开单日期只写月日，图上不占宽） */
export function monthDayLabel (dateKey) {
  const m = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  return m ? `${Number(m[2])}月${Number(m[3])}日` : String(dateKey || '')
}

/** 没有客户名的单据（需求方允许先开单后补客户）：统一显示这个，不用空字符串占位 */
export const NO_PARTNER_NAME = '未指定客户'

/**
 * 待发货单据列表（未排序的原始口径）。todayKey 用于算「距今天数」，
 * 缺省取本机上海日期；报告里应当传 report 当天口径，保持图上文字与生成时刻一致。
 */
export function pendingShipments (documents, todayKey = shanghaiDateKey()) {
  const rows = []
  for (const d of documents || []) {
    if (d.doc_type !== OUTBOUND_TYPE || d.status !== 'draft') continue
    const createdAt = d.created_at || ''
    const dateKey = shanghaiDateKey(createdAt)
    const days = dayDiff(dateKey, todayKey)
    rows.push({
      key: `d:${d.id}`,
      doc_id: Number(d.id),
      doc_no: d.doc_no || '',
      name: String(d.partner_name || '').trim() || NO_PARTNER_NAME,
      partner_id: d.partner_id == null ? null : Number(d.partner_id),
      created_at: createdAt,
      dateKey,
      dateLabel: monthDayLabel(dateKey),
      daysAgo: days,
      daysLabel: daysAgoLabel(days),
      tone: daysAgoTone(days)
    })
  }
  // 开单时刻从早到晚：积压最久的先送。时刻相同再按 id，保证每次导出顺序一致
  return rows.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.doc_id - b.doc_id)
}

/**
 * 按手工顺序排待发货单据。order 是 doc_id 数组（界面维护）。
 * order 里没有的单据（刚录入的新单）排在末尾，仍按开单时刻先后 —— 新单不该插到人工排好的前面。
 */
export function orderPending (rows, order) {
  const list = [...(rows || [])]
  if (!Array.isArray(order) || !order.length) return list
  const rank = new Map(order.map((id, i) => [Number(id), i]))
  const MAX = Number.MAX_SAFE_INTEGER
  return list
    .map((r, i) => ({ r, i, k: rank.has(r.doc_id) ? rank.get(r.doc_id) : MAX }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .map(x => x.r)
}

/**
 * 剔除用户手动隐藏的单据（v1.0.29，需求方 2026-12-08：↑↓ 旁边加 X）。
 *
 * 隐藏只作用于这张报告，不动任何单据：界面上点 X 把单剔出待发货，导出的 PNG 也必须跟着少这一行。
 * 隐藏登记的是 **doc_id**（不是行号 / 客户名），所以：
 *   · 换合并开关、调序、补录新单都不会把隐藏错位到别的单上；
 *   · 单据被确认 / 作废后自然从 pendingShipments 里消失，隐藏记录留着也无害（下次重新识别会清）。
 * hidden 传 doc_id 集合或数组都行。
 */
export function dropHiddenPending (rows, hidden) {
  const set = hidden instanceof Set
    ? hidden
    : new Set((hidden || []).map(v => Number(v)).filter(Number.isFinite))
  if (!set.size) return [...(rows || [])]
  return (rows || []).filter(r => !set.has(Number(r.doc_id)))
}

/**
 * 同客户合并（需求方要求的「用户可以选择同客户合并」）：
 * 把同一客户的未确认单并成一行，开单日期取**最早**那张（这家的货最早什么时候就该发了），
 * 行上带 count 表示合并了几张单。groupOrder 是客户组的手工顺序，未出现的组排在末尾。
 *
 * 客户身份判定与出货详情一致：有 partner_id 按 id，手输客户按名称。
 */
export function mergePendingByCustomer (rows, groupOrder = []) {
  const map = new Map()
  for (const r of rows || []) {
    const key = r.partner_id == null ? `name:${r.name}` : `id:${r.partner_id}`
    let g = map.get(key)
    if (!g) {
      g = {
        key: `c:${key}`, name: r.name, partner_id: r.partner_id,
        count: 0, docs: [],
        created_at: r.created_at, dateKey: r.dateKey, dateLabel: r.dateLabel,
        daysAgo: r.daysAgo, daysLabel: r.daysLabel, tone: r.tone
      }
      map.set(key, g)
    }
    g.count++
    g.docs.push(r)
    if (String(r.created_at) < String(g.created_at)) {
      g.created_at = r.created_at
      g.dateKey = r.dateKey
      g.dateLabel = r.dateLabel
      g.daysAgo = r.daysAgo
      g.daysLabel = r.daysLabel
      g.tone = r.tone
    }
  }
  const list = [...map.values()]
  const rank = new Map((groupOrder || []).map((k, i) => [k, i]))
  const MAX = Number.MAX_SAFE_INTEGER
  return list
    .map((g, i) => ({ g, i, k: rank.has(g.key) ? rank.get(g.key) : MAX }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .map(x => x.g)
}

// 未分配司机的分组标识：客户还没排车时都落在这里，永远排在最后。
export const UNASSIGNED_DRIVER = '__unassigned__'

/**
 * 把「客户名单 + 每家的司机」整理成按司机分组的结构（v1.0.27）。
 *
 * 需求方定调：司机与客户没有稳定映射，每次出报告时临时指定，不写回客户资料。
 * 所以分组只存在这份报告的内存状态里，进不了数据库。
 *
 * groups 里每项：
 *   { key, driver: { id, name, plate_no, phone } | null, customers: [...] }
 * 顺序 = drivers 里传入的司机顺序（用户在报告里排的顺序），未分配的恒排最后。
 * 客户编号在每组内各自从 1 开始（A 司机 1/2/3/4，B 司机又从 1 开始）。
 */
export function groupByDriver (customers, drivers) {
  const list = customers || []
  const byDriver = new Map()
  for (const d of drivers || []) byDriver.set(String(d.id), [])
  const unassigned = []
  for (const c of list) {
    const key = c.driver_id == null ? '' : String(c.driver_id)
    const bucket = key && byDriver.get(key)
    if (bucket) bucket.push(c)
    else unassigned.push(c)   // 司机被删 / 停用后仍指向它：退回未分配，不丢客户
  }
  const out = []
  for (const d of drivers || []) {
    const rows = byDriver.get(String(d.id)) || []
    if (!rows.length) continue
    out.push({ key: `d:${d.id}`, driver: d, customers: rows })
  }
  if (unassigned.length) out.push({ key: UNASSIGNED_DRIVER, driver: null, customers: unassigned })
  return out
}

/** 统计一组出货详情的客户家数（图片标题上的「共 N 家」） */
export function countCustomers (groups) {
  return (groups || []).reduce((n, g) => n + (g.customers || []).length, 0)
}

/**
 * ② 库存不足：直接取监控告警行，口径不在前端重算。
 * v1.0.31（需求方 2026-12-08）：告警口径已从「可用库存」改成「可支配量」——
 * 可支配量 = 可用库存 + 待入库数量（已分配数量的货已有归属，不重复计入），
 * 原因是新定义的「可用库存」不含在途货，直接拿去判缺货会让在途多的商品天天误报。
 */
export function shortageRows (monitorRows) {
  return (monitorRows || []).filter(r => r.alert).map(r => ({
    key: `${r.sku_id}|${r.loc_id}`,
    sku_id: Number(r.sku_id), name: r.sku_name || '', spec: r.spec || '',
    avail_i: Number(r.avail_i || 0), min_i: Number(r.min_i || 0)
  }))
}

/**
 * 数量拆成「主行 + 换算小字」：1600支（100提）→ { base: '1600支', sub: '100提' }。
 * 没配作业单元时 sub 为空。负数原样保留符号。
 */
export function qtyParts (qtyI, sku) {
  const i = Number(qtyI || 0)
  if (!i) return { base: '0', sub: '' } // 0 不带单位、不附换算：日常点数一眼认出空货架
  const full = dualQtyText(fmtNum(i / 10000), i, sku)
  const m = full.match(/^(.*?)（(.*?)）$/)
  return m ? { base: m[1], sub: m[2] } : { base: full, sub: '' }
}

/**
 * ③ 成品仓库存：库存查询余额行 ∩ 模式内商品 ∩ 指定库位。
 * 顺序跟随商品主表（sort_order, id），与「商品组合模式」的展示顺序一致。
 * 余额表里没有该商品×库位的行时补一条全 0（queryBalance 本身就会返回全 0 行，这里只是兜底）。
 */
export function dailyStockRows (balanceRows, skuIds, locId, skus = []) {
  const ids = [...new Set((skuIds || []).map(Number).filter(Boolean))]
  if (!ids.length || locId == null || locId === '') return []
  const idSet = new Set(ids)
  const master = new Map((skus || []).map(s => [Number(s.id), s]))
  // 主表顺序优先；主表里没有的商品（极端情况）排在后面，按模式内顺序
  const rank = new Map()
  ;(skus || []).forEach(s => { if (!rank.has(Number(s.id))) rank.set(Number(s.id), rank.size) })
  const order = new Map(ids.map((id, i) => [id, i]))
  const sortKey = id => (rank.has(id) ? rank.get(id) * 100000 : 1e12 + order.get(id))

  const picked = (balanceRows || []).filter(r => idSet.has(Number(r.sku_id)) && Number(r.loc_id) === Number(locId))
  const seen = new Set(picked.map(r => Number(r.sku_id)))
  for (const id of ids) {
    if (seen.has(id)) continue
    const s = master.get(id) || {}
    picked.push({ sku_id: id, sku_name: s.name || `#${id}`, spec: s.spec || '', unit: s.unit || '', loc_id: Number(locId), po_i: 0, oh_i: 0, so_i: 0 })
  }
  picked.sort((a, b) => sortKey(Number(a.sku_id)) - sortKey(Number(b.sku_id)))
  return picked.map(r => {
    const sku = master.get(Number(r.sku_id)) || r
    return {
      // 规格优先取余额行自带的；余额行没带时退回商品主表（名称、单位同理）
      sku_id: Number(r.sku_id), name: r.sku_name || sku.name || '', spec: r.spec || sku.spec || '', unit: r.unit || sku.unit || '',
      oh_i: Number(r.oh_i || 0), so_i: Number(r.so_i || 0),
      physical_i: Number(r.oh_i || 0) + Number(r.so_i || 0)
    }
  })
}

/** 模式 / 库位定位：用户手选优先，其次精确名称，最后名称包含匹配 */
export function resolveDailyScope (combos, locations, pref = {}) {
  const combo = (combos || []).find(c => pref.comboId != null && pref.comboId !== '' && Number(c.id) === Number(pref.comboId)) ||
    (combos || []).find(c => c.name === DAILY_COMBO_NAME) ||
    (combos || []).find(c => String(c.name || '').includes(DAILY_COMBO_NAME)) ||
    null
  const loc = (locations || []).find(l => pref.locId != null && pref.locId !== '' && Number(l.id) === Number(pref.locId)) ||
    (locations || []).find(l => l.name === DAILY_LOC_NAME) ||
    (locations || []).find(l => String(l.name || '').includes('成品')) ||
    null
  return { combo, loc }
}

/**
 * 组装报告数据（图片渲染与界面预览共用同一份）。
 * customers 传 null 表示用自动识别结果；界面编辑后的名单原样传入即可。
 * drivers 是报告里的司机列表（用户排好顺序），customers 每项可带 driver_id；
 * 两者都由界面传进来，这里只负责按司机分组，不去查客户资料。
 *
 * 待发货（2026-12-08）：
 *   pendingOrder      —— 单据手工顺序（doc_id 数组）
 *   pendingMerge      —— true 时同客户合并成一行
 *   pendingGroupOrder —— 合并模式下的客户组顺序
 *   pendingHidden     —— 用户点 X 剔出报告的 doc_id 集合（v1.0.29）
 *   todayKey          —— 算「距今天数」用的基准日，缺省取本机上海日期
 */
export function buildDailyReport (input) {
  const {
    dateKey, documents = [], monitorRows = [], balanceRows = [], skus = [], combos = [], locations = [],
    customers = null, drivers = [], comboId = null, locId = null, hideZero = false, period = null,
    pendingOrder = null, pendingMerge = false, pendingGroupOrder = null, pendingHidden = null, todayKey = null,
    generatedAt = new Date().toISOString()
  } = input || {}
  const scope = resolveDailyScope(combos, locations, { comboId, locId })
  const skuById = new Map((skus || []).map(s => [Number(s.id), s]))
  const all = dailyStockRows(balanceRows, scope.combo ? scope.combo.sku_ids : [], scope.loc ? scope.loc.id : null, skus)
  const zeroCount = all.filter(r => !r.oh_i && !r.so_i).length
  const stock = (hideZero ? all.filter(r => r.oh_i || r.so_i) : all).map(r => {
    const sku = skuById.get(r.sku_id) || {}
    // v1.0.31 口径（需求方 2026-12-08）：总库存 = 可用库存(oh_i) + 已分配数量(so_i)，**不含待入库**。
    // 后端仍按旧字段名返回，这里补出新名字给图片层用。
    //
    // ⚠ 键名说明：下面同时产出 oh/so 与 available_i/allocated_i 两套，别以为是重复：
    //   · oh / so / total 是**排版好的数量文本**（含单位换算，如 { base:'600件' }），图片层直接画；
    //   · available_i / allocated_i / total_i 是**整数**（×10000），判负、算合计用。
    // 沿用 oh/so 这两个键名是为了不破坏已有调用方（手机库存页、库存查询仍在读它们）。
    const totalI = Number(r.oh_i || 0) + Number(r.so_i || 0)
    return {
      ...r,
      available_i: Number(r.oh_i || 0), allocated_i: Number(r.so_i || 0), total_i: totalI,
      oh: qtyParts(r.oh_i, sku), so: qtyParts(r.so_i, sku), total: qtyParts(totalI, sku),
      // physical 保留：手机端库存页与库存查询的输出列还在用这个键，
      // 语义与新「总库存」完全相同（可用 + 已分配），只是名字旧。
      physical: qtyParts(r.physical_i, sku)
    }
  })
  const customerRows = customers || shipmentCustomers(documents, dateKey)
  const shipmentGroups = groupByDriver(customerRows, drivers)
  // 待发货：先按原始口径取未确认出库单，再按手工顺序排（合并模式下按客户组顺序）
  const baseToday = todayKey || shanghaiDateKey()
  const pendingAll = pendingShipments(documents, baseToday)
  // v1.0.29：用户点 X 剔出报告的单据在排序与合并之前就摘掉，界面与导出图共用这一份结果
  const pendingShown = dropHiddenPending(pendingAll, pendingHidden)
  const pendingRows = orderPending(pendingShown, pendingOrder)
  const pending = pendingMerge
    ? mergePendingByCustomer(pendingRows, pendingGroupOrder)
    : pendingRows
  return {
    dateKey,
    dateLabel: dateLabel(dateKey),
    isToday: dateKey === baseToday,
    generatedLabel: shanghaiDateTimeCN(generatedAt),
    periodSeq: period?.seq ?? '',
    scope: {
      comboName: scope.combo ? scope.combo.name : DAILY_COMBO_NAME,
      comboFound: !!scope.combo,
      locName: scope.loc ? scope.loc.name : DAILY_LOC_NAME,
      locFound: !!scope.loc
    },
    customers: customerRows,
    // 出货详情 = 按司机分组后的客户；图片第一段与「仅导出出货详情」都读这一份
    shipmentGroups,
    shipmentCount: countCustomers(shipmentGroups),
    // 有客户却没有任何司机时，图片上要提示「还没选司机」，不能默默当成一个组
    hasDrivers: (drivers || []).length > 0,
    // 待发货：行数与是否合并；图片第二段与界面第二段都读这一份
    pending,
    pendingCount: pending.length,
    pendingMerged: !!pendingMerge,
    // 未合并时的单据总数（合并后 pendingCount 是客户家数，两者含义不同，界面上要分开说）。
    // 口径 = 自动识别结果里实际展示的单据数，已排除用户点 X 隐藏的单。
    pendingDocCount: pendingShown.length,
    // 被 X 剔出报告的单数（界面用来显示「已隐藏 N 单 / 恢复自动识别」）
    pendingHiddenCount: pendingAll.length - pendingShown.length,
    shortages: shortageRows(monitorRows).map(r => ({ ...r, avail: qtyParts(r.avail_i, skuById.get(r.sku_id) || {}) })),
    stock,
    zeroCount,
    hiddenCount: hideZero ? zeroCount : 0
  }
}
