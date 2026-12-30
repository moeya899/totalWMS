// ============================================================
// 资产管理 v2（记录驱动，不再维护状态机）
//
// 口径：
//   · 卡片不再有 在库/损坏/待维修/已出库 状态；状况只用四维描述：
//     外观成色 appearance / 功能状态 func_state / 质检 inspection / 配件 accessories。
//     四维随时可在卡片上编辑，每次改动写入 asset_changes（只追加）。
//   · 卡片记录「保管人」custodian：东西在仓库写「仓库」，领用写领用人，
//     在店铺/客户处写店铺或客户名称。默认「仓库」。资产没有库位概念，所在地由保管人表达。
//   · 卡片带数量 qty（默认 1）：可以一张卡代表「一堆扫描枪」，领用 N 支按部分出库处理；
//     SN 降级为普通选填文本，可空、可改、不唯一。
//   · 单据两种：ZCRK 资产入库单（新资产唯一入口，一行建一张卡）、
//     ZCCK 资产出库单（按卡片+数量出库，写原因与保管人去向）；另有 ZCPD 资产盘点单。
//   · 单据只追加确认，不提供作废；旧版（v1）单据与流水由迁移清理，不再读取或展示。
//   · 与仓库库存账（skus/stock_balance）完全独立，不影响期间结账。
// ============================================================
import { ApiError, nowIso, showTime, shanghaiStamp, shanghaiDay, validCalendarDate } from './domain.js'
import { all, get, run, withTx, audit } from './db.js'
import { abbrOfName } from '../src/core/assetNo.js'
export { abbrOfName }

export const ASSET_CUSTODIAN_WAREHOUSE = '仓库'
export const ASSET_OUT_REASONS = Object.freeze(['销售', '领用', '报废', '退供', '其他'])
export const ASSET_DOC_TYPES = Object.freeze({
  ZCRK: { label: '资产入库单', action: 'in' },
  ZCCK: { label: '资产出库单', action: 'out' },
  ZCPD: { label: '资产盘点单', action: 'stocktake' }
})

export const ASSET_PERF = {
  appearance: { label: '外观成色', options: { intact: '外观完好', minor: '轻微破损', damaged: '破损', severe: '完全破损' } },
  func_state: { label: '功能状态', options: { runnable: '可运行', partial: '部分功能异常', down: '故障停机', unknown: '未知' } },
  inspection: { label: '质检', options: { power: '仅通电测试', ok: '性能合格', unchecked: '未质检', unable: '无法质检' } },
  accessories: { label: '配件', options: { complete: '配件完好', missing: '缺失配件' } }
}
const PERF_KEYS = Object.keys(ASSET_PERF)
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
export const ASSET_PERF_DEFAULTS = Object.freeze({
  appearance: 'intact', func_state: 'unknown', inspection: 'unchecked', accessories: 'complete'
})
const UNINSPECTED_INSPECTION = new Set(['unchecked', 'unable'])
export const isUninspectedInspection = v => UNINSPECTED_INSPECTION.has(String(v ?? ''))

// 结构不变量：未质检 / 无法质检时功能状态只能是「未知」；仅通电不足以判定可运行。
export function enforcePerfRule (o) {
  if (!o) return o
  if (UNINSPECTED_INSPECTION.has(String(o.inspection))) o.func_state = 'unknown'
  else if (o.func_state === 'runnable' && o.inspection !== 'ok') o.func_state = 'unknown'
  return o
}

// 资产照片：客户端压到约 100KB（优先 WebP，回退 JPEG）后以 base64 上传；服务端按解码后的实际字节硬复核。
export const ASSET_PHOTO_MAX_BYTES = 100 * 1024

export function sniffImageMime (buf) {
  if (!buf || buf.length < 4) return ''
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg'
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
      buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) return 'image/png'
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return ''
}

const num = v => (v == null ? null : Number(v))
const actorOf = user => user?.display_name || user?.username || '系统'

// ---------- 编号 ----------
async function nextAssetNo (q, catCode, abbr, year) {
  const yy = String(year % 100).padStart(2, '0')
  const key = `${catCode}|${abbr}|${yy}`
  const row = await q.get(
    'INSERT INTO asset_seq (key, val) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET val = asset_seq.val + 1 RETURNING val',
    key)
  // 资产编号不带 ZC- 前缀：分类BG · 名称缩写SMQ · 26年 · 当年该分类/缩写流水号。
  // 修改资产名称或缩写只影响今后新生成的编号，已有卡片编号终身不变。
  return `${catCode}-${abbr}-${yy}-${String(Number(row.val)).padStart(4, '0')}`
}

// 单号 = 类型 + 上海时区时间戳 + 同秒 3 位序号。序号同样落在 asset_seq（key 带时间戳），upsert 保证并发不撞号。
async function nextAssetDocNo (q, type, at) {
  const stamp = shanghaiStamp(at)
  const row = await q.get(
    'INSERT INTO asset_seq (key, val) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET val = asset_seq.val + 1 RETURNING val',
    `DOC|${type}|${stamp}`)
  return `${type}${stamp}${String(Number(row.val)).padStart(3, '0')}`
}

// ---------- 校验与归一化 ----------
function checkPerf (o) {
  for (const key of PERF_KEYS) {
    const v = o?.[key]
    if (v !== undefined && v !== '' && !hasOwn(ASSET_PERF[key].options, String(v))) {
      throw new ApiError(`性能维度「${ASSET_PERF[key].label}」取值不合法`)
    }
  }
}
function pickPerf (base) {
  const out = {}
  for (const key of PERF_KEYS) out[key] = String(base?.[key] ?? '')
  return out
}
export function resolveCreatePerf (raw) {
  checkPerf(raw)
  const out = {}
  for (const key of PERF_KEYS) out[key] = (raw?.[key] === undefined || raw[key] === '') ? ASSET_PERF_DEFAULTS[key] : String(raw[key])
  return enforcePerfRule(out)
}
// 编辑：只处理本次提交的四维字段；未提交的沿用 base。不受单据锁定。
export function resolveEditPerf (base, raw) {
  const out = pickPerf(base)
  for (const key of PERF_KEYS) {
    if (!hasOwn(raw || {}, key)) continue
    const v = String(raw[key])
    if (!hasOwn(ASSET_PERF[key].options, v)) throw new ApiError(`「${EDIT_LABEL[key]}」取值不合法`)
    out[key] = v
  }
  return enforcePerfRule(out)
}
// 兼容旧导出名；语义等同于按本次提交覆盖。
export function resolveOverridePerf (base, raw) {
  return resolveEditPerf(base, raw)
}

function cleanText (v, max = 0) {
  let s = String(v == null ? '' : v).trim()
  if (max > 0 && s.length > max) s = s.slice(0, max)
  return s
}
// 金额按「元」字符串进、×10000 整数出。留空按 0。最多 2 位小数，禁止负数。
export function parseAssetPriceI (raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return 0
  if (!/^\d+(\.\d{1,2})?$/.test(text)) {
    throw new ApiError('金额格式不正确：请输入非负数字，最多 2 位小数（如 299.00）')
  }
  const [intPart, fracPart = ''] = text.split('.')
  if (intPart.length + fracPart.length > 13) throw new ApiError('金额超出系统可处理上限')
  const cents = BigInt(intPart) * 100n + BigInt((fracPart + '00').slice(0, 2))
  const i = cents * 100n
  if (i > BigInt(Number.MAX_SAFE_INTEGER)) throw new ApiError('金额超出系统可处理上限')
  return Number(i)
}
function parseIntStrict (raw, label, { min = 0, max = 1_000_000 } = {}) {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) throw new ApiError(`${label}必须是非负整数`)
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new ApiError(`${label}超出范围（${min}–${max}）`)
  return n
}

// ---------- 照片 ----------
export function parsePhotoPayload (raw) {
  let text = String(raw ?? '').trim()
  if (!text) throw new ApiError('缺少照片数据', 400)
  const mm = /^data:[^;,]*;base64,/i.exec(text)
  if (mm) text = text.slice(mm[0].length)
  text = text.replace(/\s+/g, '')
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new ApiError('照片数据不是合法的 base64', 400)
  if (text.length > 1_000_000) throw new ApiError('照片数据过大', 413)
  const buf = Buffer.from(text, 'base64')
  if (!buf.length) throw new ApiError('照片数据为空', 400)
  if (buf.length > ASSET_PHOTO_MAX_BYTES) {
    throw new ApiError(`照片压缩后不能超过 ${ASSET_PHOTO_MAX_BYTES / 1024}KB（当前 ${Math.ceil(buf.length / 1024)}KB）`, 413)
  }
  const mime = sniffImageMime(buf)
  if (!mime) throw new ApiError('仅支持 JPEG / PNG / WebP 图片', 415)
  return { buf, mime }
}

export async function uploadAssetPhoto (body, user) {
  const { buf, mime } = parsePhotoPayload(body?.data)
  const assetId = Number(body?.assetId)
  if (!Number.isInteger(assetId) || assetId <= 0) throw new ApiError('缺少资产 ID', 400)
  const width = Number.isFinite(Number(body?.width)) && Number(body.width) > 0 ? Math.round(Number(body.width)) : 0
  const height = Number.isFinite(Number(body?.height)) && Number(body.height) > 0 ? Math.round(Number(body.height)) : 0
  const originalName = String(body?.name || '').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').trim().slice(0, 120)
  return withTx(async q => {
    const asset = await q.get('SELECT id, asset_no FROM assets WHERE id = ?', assetId)
    if (!asset) throw new ApiError('资产不存在')
    const at = nowIso()
    const actor = actorOf(user)
    const row = await q.run(
      `INSERT INTO asset_photos (asset_id, mime, size, width, height, original_name, data, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      assetId, mime, buf.length, width, height, originalName, buf, actor, at)
    const id = Number(row.lastInsertRowid)
    await audit(user.username, 'ASSET_PHOTO_UPLOAD', 'asset_photo', id, {
      asset_id: assetId, asset_no: asset.asset_no, size: buf.length, mime
    })
    return {
      photo: {
        id, asset_id: assetId, mime, size: buf.length, width, height,
        original_name: originalName, created_by: actor, created_at_text: showTime(at)
      }
    }
  })
}

export async function getAssetPhoto (id) {
  const row = await get('SELECT id, mime, data FROM asset_photos WHERE id = ?', Number(id))
  if (!row) throw new ApiError('照片不存在', 404)
  const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data || '')
  return {
    __raw: buf,
    __headers: {
      'Content-Type': row.mime,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    }
  }
}

export async function deleteAssetPhoto (id, user) {
  return withTx(async q => {
    const photoId = Number(id)
    const row = await q.get(
      `SELECT p.id, p.asset_id, p.original_name, a.asset_no
         FROM asset_photos p JOIN assets a ON a.id = p.asset_id
        WHERE p.id = ?`, photoId)
    if (!row) throw new ApiError('照片不存在', 404)
    await q.run('DELETE FROM asset_photos WHERE id = ?', photoId)
    await audit(user.username, 'ASSET_PHOTO_DELETE', 'asset_photo', photoId, {
      asset_id: Number(row.asset_id), asset_no: row.asset_no, original_name: row.original_name
    })
    return { ok: true, message: '资产照片已删除' }
  })
}

// ---------- 资产类别 / 资产名称（基础资料） ----------
function mapAssetCat (c) {
  return { ...c, id: Number(c.id), sort_order: Number(c.sort_order || 0), active: c.active === false || Number(c.active) === 0 ? 0 : 1 }
}
function mapAssetItem (i) {
  return {
    ...i, id: Number(i.id), category_id: Number(i.category_id),
    code: i.abbr, abbr: i.abbr,
    spec: i.spec || '', sort_order: Number(i.sort_order || 0),
    active: i.active === false || Number(i.active) === 0 ? 0 : 1
  }
}
export async function assetMasters () {
  const cats = (await all('SELECT * FROM asset_categories ORDER BY sort_order, id')).map(mapAssetCat)
  const items = (await all('SELECT * FROM asset_items ORDER BY category_id, sort_order, id')).map(mapAssetItem)
  const photos = (await all(`SELECT id, item_id, mime, size, width, height, original_name, created_by, created_at
                               FROM asset_item_photos ORDER BY item_id, created_at, id`)).map(p => ({
    ...p, id: Number(p.id), item_id: Number(p.item_id), size: Number(p.size),
    width: Number(p.width), height: Number(p.height), created_at_text: showTime(p.created_at), created_at: undefined
  }))
  return { cats, items, photos }
}

// ---------- 资产名称图片（比照商品图片；元数据随基础资料下发，字节走鉴权接口） ----------
export async function uploadAssetItemPhoto (body, user) {
  const { buf, mime } = parsePhotoPayload(body?.data)
  const itemId = Number(body?.itemId)
  if (!Number.isInteger(itemId) || itemId <= 0) throw new ApiError('缺少资产名称 ID', 400)
  const width = Number.isFinite(Number(body?.width)) && Number(body.width) > 0 ? Math.round(Number(body.width)) : 0
  const height = Number.isFinite(Number(body?.height)) && Number(body.height) > 0 ? Math.round(Number(body.height)) : 0
  const originalName = String(body?.name || '').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').trim().slice(0, 120)
  return withTx(async q => {
    const item = await q.get('SELECT id, name, abbr FROM asset_items WHERE id = ?', itemId)
    if (!item) throw new ApiError('资产名称不存在')
    const at = nowIso()
    const actor = actorOf(user)
    const row = await q.run(
      `INSERT INTO asset_item_photos (item_id, mime, size, width, height, original_name, data, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      itemId, mime, buf.length, width, height, originalName, buf, actor, at)
    const id = Number(row.lastInsertRowid)
    await audit(user.username, 'ASSET_ITEM_PHOTO_UPLOAD', 'asset_item_photo', id, {
      item_id: itemId, code: item.abbr, name: item.name, size: buf.length, mime
    })
    return {
      photo: {
        id, item_id: itemId, mime, size: buf.length, width, height,
        original_name: originalName, created_by: actor, created_at_text: showTime(at)
      }
    }
  })
}

export async function getAssetItemPhoto (id) {
  const row = await get('SELECT id, mime, data FROM asset_item_photos WHERE id = ?', Number(id))
  if (!row) throw new ApiError('资产名称图片不存在', 404)
  const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data || '')
  return {
    __raw: buf,
    __headers: {
      'Content-Type': row.mime,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    }
  }
}

export async function deleteAssetItemPhoto (id, user) {
  return withTx(async q => {
    const photoId = Number(id)
    const row = await q.get(
      `SELECT p.id, p.item_id, p.original_name, i.name, i.abbr
         FROM asset_item_photos p JOIN asset_items i ON i.id = p.item_id
        WHERE p.id = ?`, photoId)
    if (!row) throw new ApiError('资产名称图片不存在', 404)
    await q.run('DELETE FROM asset_item_photos WHERE id = ?', photoId)
    await audit(user.username, 'ASSET_ITEM_PHOTO_DELETE', 'asset_item_photo', photoId, {
      item_id: Number(row.item_id), code: row.abbr, name: row.name, original_name: row.original_name
    })
    return { ok: true, message: '资产名称图片已删除' }
  })
}

// ---------- 读取：一次返回资产模块全量（只含 v2 有效单据与有效流水） ----------
export async function assetState (user) {
  const { cats, items } = await assetMasters()
  const assets = (await all(`SELECT a.*, to_char(a.acquired_at, 'YYYY-MM-DD') AS acquired_at_text,
      r.status AS inspection_review_status, r.review_note AS inspection_review_note,
      r.reviewed_by AS inspection_reviewed_by, r.reviewed_at AS inspection_reviewed_at
      FROM assets a LEFT JOIN asset_inspection_reviews r ON r.asset_id = a.id ORDER BY a.asset_no`)).map(a => ({
    ...a, id: Number(a.id), category_id: Number(a.category_id), item_id: Number(a.item_id),
    loc_id: num(a.loc_id), price_i: Number(a.price_i), qty: Number(a.qty),
    acquired_at: a.acquired_at_text, acquired_at_text: undefined,
    inspection_review_status: a.inspection_review_status || 'normal',
    inspection_review_note: a.inspection_review_note || '',
    inspection_reviewed_by: a.inspection_reviewed_by || '',
    inspection_reviewed_at_text: a.inspection_reviewed_at ? showTime(a.inspection_reviewed_at) : '',
    inspection_reviewed_at_ms: a.inspection_reviewed_at ? new Date(a.inspection_reviewed_at).getTime() : 0,
    inspection_reviewed_at: undefined
  }))
  const docs = (await all(`SELECT d.*, p.code AS partner_code, p.name AS partner_name
                             FROM asset_docs d LEFT JOIN partners p ON p.id = d.partner_id
                            WHERE d.model_version = 2 AND d.status = 'confirmed'
                            ORDER BY d.created_at DESC, d.id DESC`)).map(d => ({
    ...d, id: Number(d.id), partner_id: num(d.partner_id), model_version: 2,
    created_at_text: showTime(d.created_at), voided_at_text: ''
  }))
  const lines = (await all(`SELECT l.* FROM asset_doc_lines l
                              JOIN asset_docs d ON d.id = l.document_id
                             WHERE d.model_version = 2 AND d.status = 'confirmed'
                             ORDER BY l.document_id, l.id`)).map(l => ({
    ...l, id: Number(l.id), document_id: Number(l.document_id), asset_id: Number(l.asset_id),
    before_loc_id: num(l.before_loc_id), after_loc_id: num(l.after_loc_id),
    before_partner_id: num(l.before_partner_id), after_partner_id: num(l.after_partner_id),
    before_qty: num(l.before_qty), after_qty: num(l.after_qty), split_asset_id: num(l.split_asset_id)
  }))
  const ACTIVE_LEDGER_ACTIONS = `('create','out','out_split','return','stocktake_gain','stocktake_loss')`
  const ledger = (await all(`SELECT l.* FROM asset_ledger l
                              WHERE l.action IN ${ACTIVE_LEDGER_ACTIONS}
                                AND NOT (l.action = 'create' AND COALESCE(l.qty_delta, 0) <= 0)
                                AND (l.document_id IS NULL OR l.document_id IN (
                                      SELECT id FROM asset_docs WHERE model_version = 2 AND status = 'confirmed'))
                              ORDER BY l.at, l.id`)).map(l => ({
    ...l, id: Number(l.id), asset_id: Number(l.asset_id), document_id: num(l.document_id),
    line_id: num(l.line_id), from_loc_id: num(l.from_loc_id), to_loc_id: num(l.to_loc_id),
    qty_delta: Number(l.qty_delta || 0), stocktake_id: num(l.stocktake_id), at_text: showTime(l.at)
  }))
  const changes = (await all('SELECT * FROM asset_changes ORDER BY at, id')).map(c => ({
    ...c, id: Number(c.id), asset_id: Number(c.asset_id), at_text: showTime(c.at)
  }))
  const photos = (await all(`SELECT id, asset_id, mime, size, width, height, original_name, created_by, created_at
                               FROM asset_photos ORDER BY asset_id, id`)).map(p => ({
    ...p, id: Number(p.id), asset_id: Number(p.asset_id), size: Number(p.size),
    width: Number(p.width), height: Number(p.height), created_at_text: showTime(p.created_at), created_at: undefined
  }))
  const partners = (await all('SELECT * FROM partners ORDER BY code')).map(p => ({
    id: Number(p.id), code: p.code, name: p.name, kind: p.kind, active: p.active ? 1 : 0
  }))
  const stocktakes = (await all(`SELECT s.*, to_char(s.created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') AS created_at_text_raw
                                   FROM asset_stocktakes s ORDER BY s.id DESC`)).map(s => ({
    ...s, id: Number(s.id), scope_id: num(s.scope_id),
    created_at_text: showTime(s.created_at), confirmed_at_text: s.confirmed_at ? showTime(s.confirmed_at) : ''
  }))
  const stocktakeLines = (await all('SELECT * FROM asset_stocktake_lines ORDER BY stocktake_id, id')).map(l => ({
    ...l, id: Number(l.id), stocktake_id: Number(l.stocktake_id), asset_id: Number(l.asset_id),
    book_qty: Number(l.book_qty), actual_qty: num(l.actual_qty), book_loc_id: num(l.book_loc_id)
  }))
  return {
    actor: actorOf(user),
    docLabel: ASSET_DOC_TYPES,
    outReasons: ASSET_OUT_REASONS,
    perf: ASSET_PERF,
    warehouseName: ASSET_CUSTODIAN_WAREHOUSE,
    cats, items, assets, docs, lines, ledger, changes, photos,
    customers: partners.filter(p => p.kind === 'customer'),
    suppliers: partners.filter(p => p.kind === 'supplier'),
    stocktakes, stocktakeLines
  }
}

// ---------- 卡片编辑：可随时改型号/SN/品牌/规格/价格/备注/四维；保管人、数量不能在此改 ----------
const EDIT_LABEL = {
  model: '型号', sn: 'SN', brand: '品牌', spec: '规格', price: '金额', remark: '备注',
  appearance: '外观成色', func_state: '功能状态', inspection: '质检', accessories: '配件'
}

export async function editAsset (id, set, reason, user) {
  return withTx(async q => {
    const a = await q.get('SELECT * FROM assets WHERE id = ? FOR UPDATE', Number(id))
    if (!a) throw new ApiError('资产不存在')
    const wanted = { ...(set || {}) }
    for (const key of Object.keys(wanted)) {
      if (!hasOwn(EDIT_LABEL, key)) throw new ApiError(`字段「${key}」不可直接编辑（保管人/数量只能通过入库、出库、收回、盘点变更）`)
    }
    const reasonText = cleanText(reason, 500)
    const perfRaw = {}
    for (const key of PERF_KEYS) if (hasOwn(wanted, key)) perfRaw[key] = wanted[key]
    const finalPerf = resolveEditPerf({
      appearance: a.appearance, func_state: a.func_state, inspection: a.inspection, accessories: a.accessories
    }, perfRaw)
    const at = nowIso()
    const actor = actorOf(user)
    let changed = 0
    // 先处理非四维字段（模型/SN/品牌/规格/价格/备注）
    for (const key of Object.keys(wanted)) {
      if (hasOwn(ASSET_PERF, key)) continue
      const raw = wanted[key]
      let oldText, newText, apply
      if (key === 'price') {
        const priceI = parseAssetPriceI(raw)
        if (priceI === Number(a.price_i || 0)) continue
        oldText = '¥ ' + (Number(a.price_i) / 10000).toFixed(2)
        newText = '¥ ' + (priceI / 10000).toFixed(2)
        apply = async () => q.run('UPDATE assets SET price_i = ? WHERE id = ?', priceI, a.id)
      } else {
        const v = key === 'sn' ? cleanText(raw, 200) : cleanText(raw, 500)
        oldText = String(a[key] ?? '')
        newText = v
        apply = async () => q.run(`UPDATE assets SET ${key} = ? WHERE id = ?`, v, a.id)
      }
      if (oldText === newText) continue
      await apply()
      changed += 1
      await q.run(`INSERT INTO asset_changes (asset_id, field, old_value, new_value, reason, at, actor)
                   VALUES (?,?,?,?,?,?,?)`,
        a.id, EDIT_LABEL[key], String(oldText), String(newText), reasonText, at, actor)
    }
    // 四维必须一次性整组更新：分列 UPDATE 会在中途触发「未质检→功能只能未知」的 CHECK（如 ok→unchecked）。
    const perfDiffs = PERF_KEYS.filter(k => finalPerf[k] !== String(a[k] ?? ''))
    if (perfDiffs.length) {
      await q.run('UPDATE assets SET appearance = ?, func_state = ?, inspection = ?, accessories = ? WHERE id = ?',
        finalPerf.appearance, finalPerf.func_state, finalPerf.inspection, finalPerf.accessories, a.id)
      for (const key of perfDiffs) {
        const oldRaw = String(a[key] ?? '')
        changed += 1
        await q.run(`INSERT INTO asset_changes (asset_id, field, old_value, new_value, reason, at, actor)
                     VALUES (?,?,?,?,?,?,?)`,
          a.id, EDIT_LABEL[key], ASSET_PERF[key].options[oldRaw] || oldRaw, ASSET_PERF[key].options[finalPerf[key]], reasonText, at, actor)
      }
      // 历史待复核卡若通过编辑属性改成了“未质检/未知”等不再命中复核条件的结论，视为人工已处理；
      // 仍保留 ok/runnable 的，必须另走“确认复核依据”并填写说明，不能靠改别的字段静默消掉徽标。
      const stillNeedsReview = finalPerf.inspection === 'ok' || finalPerf.func_state === 'runnable' ||
        (isUninspectedInspection(finalPerf.inspection) && finalPerf.func_state !== 'unknown')
      if (!stillNeedsReview) {
        const pending = await q.get("SELECT id FROM asset_inspection_reviews WHERE asset_id = ? AND status = 'pending'", a.id)
        if (pending) {
          const resolution = `编辑属性时更正结论：质检=${ASSET_PERF.inspection.options[finalPerf.inspection] || finalPerf.inspection}，功能=${ASSET_PERF.func_state.options[finalPerf.func_state] || finalPerf.func_state}${reasonText ? '；' + reasonText : ''}`
          await q.run("UPDATE asset_inspection_reviews SET status = 'confirmed', review_note = ?, reviewed_by = ?, reviewed_at = ? WHERE asset_id = ?",
            resolution, actor, at, a.id)
        }
      }
    }
    if (changed) {
      await q.run('UPDATE assets SET updated_at = ? WHERE id = ?', at, a.id)
      await audit(user.username, 'ASSET_EDIT', 'asset', a.id, { changed })
    }
    return { changed, inspection: finalPerf.inspection, func_state: finalPerf.func_state }
  })
}

/**
 * 管理员确认历史“性能合格/可运行”确有质检依据。
 * 只写复核队列的确认记录与审计，不修改卡片的质检/功能值；若实际无依据，应先在编辑属性中改为未质检/未知。
 */
export async function reviewAssetInspection (id, body, user) {
  return withTx(async q => {
    const a = await q.get('SELECT * FROM assets WHERE id = ? FOR UPDATE', Number(id))
    if (!a) throw new ApiError('资产不存在', 404)
    const result = String(body?.result || '').trim()
    if (result !== 'confirmed') throw new ApiError('复核结果只能是 confirmed（已核对依据）')
    const note = cleanText(body?.note, 500)
    if (note.length < 2) throw new ApiError('请填写复核依据或核对说明（至少 2 个字）')
    const at = nowIso()
    const actor = actorOf(user)
    await q.run(`INSERT INTO asset_inspection_reviews (asset_id, status, review_note, reviewed_by, reviewed_at, created_at)
                 VALUES (?, 'confirmed', ?, ?, ?, ?)
                 ON CONFLICT (asset_id) DO UPDATE SET status = 'confirmed', review_note = excluded.review_note,
                   reviewed_by = excluded.reviewed_by, reviewed_at = excluded.reviewed_at`,
      Number(a.id), note, actor, at, at)
    await audit(user.username, 'ASSET_INSPECTION_REVIEW', 'asset', a.id, {
      asset_no: a.asset_no, result, inspection: a.inspection, func_state: a.func_state, note
    })
    return { ok: true, asset_id: Number(a.id), inspection_review_status: 'confirmed', reviewed_by: actor, reviewed_at_text: showTime(at) }
  })
}

async function insertLedger (q, l) {
  await q.run(
    `INSERT INTO asset_ledger (asset_id, document_id, line_id, action, qty_delta,
       from_status, to_status, from_loc_id, to_loc_id, from_holder, to_holder,
       from_custodian, to_custodian, stocktake_id, note, at, actor)
     VALUES (?,?,?,?,?, '', '', NULL, NULL, '', ?,?,?,?,?,?,?)`,
    l.assetId, l.documentId ?? null, l.lineId ?? null, l.action, l.qtyDelta ?? 0,
    l.toHolder ?? '', l.fromCustodian ?? '', l.toCustodian ?? '',
    l.stocktakeId ?? null, l.note ?? '', l.at, l.actor)
}

// ---------- ZCRK 资产入库单：新资产唯一入口，一行建一张卡 ----------
async function createAssetInbound (q, body, user) {
  const lines = Array.isArray(body.lines) ? body.lines : []
  if (!lines.length) throw new ApiError('资产入库单至少需要一行资产')
  if (lines.length > 200) throw new ApiError('单张入库单明细不能超过 200 行')
  const note = cleanText(body.note, 500)
  let supplier = null
  const pid = Number(body.partnerId || 0)
  if (pid) {
    supplier = await q.get("SELECT * FROM partners WHERE id = ? AND kind = 'supplier'", pid)
    if (!supplier) throw new ApiError('供应商不存在或不是有效供应商')
  }
  const at = nowIso()
  const actor = actorOf(user)
  const docNo = await nextAssetDocNo(q, 'ZCRK', at)
  const docRow = await q.run(
    `INSERT INTO asset_docs (doc_no, doc_type, status, partner_id, holder, dept, note,
       created_at, created_by, voided_at, voided_by, void_reason, out_reason, recipient, model_version)
     VALUES (?,?, 'confirmed', ?, '', '', ?, ?, ?, NULL, NULL, '', '', '', 2)`,
    docNo, 'ZCRK', supplier ? Number(supplier.id) : null, note, at, actor)
  const docId = Number(docRow.lastInsertRowid)
  let totalQty = 0
  for (const raw of lines) {
    const item = await q.get('SELECT * FROM asset_items WHERE id = ?', Number(raw.itemId))
    if (!item) throw new ApiError('资产名称不存在：请到「基础资料 → 资产类别」维护资产名称')
    const cat = await q.get('SELECT * FROM asset_categories WHERE id = ?', Number(item.category_id))
    if (!cat) throw new ApiError('资产类别不存在')
    if (item.active === false || cat.active === false) throw new ApiError(`「${item.name}」或其分类已不活跃，不能用于新建资产；请先启用或另选活跃名称`)
    const qty = parseIntStrict(raw.qty, '数量', { min: 1 })
    const acquiredAt = String(raw.acquiredAt || shanghaiDay(nowIso())).slice(0, 10)
    if (!validCalendarDate(acquiredAt)) throw new ApiError('购入日期格式应为 YYYY-MM-DD，且必须是真实存在的日期')
    const priceI = parseAssetPriceI(raw.priceYuan)
    const perf = resolveCreatePerf(raw)
    const remark = cleanText(raw.remark, 500)
    const assetNo = await nextAssetNo(q, cat.code, item.abbr, Number(acquiredAt.slice(0, 4)))
    const row = await q.run(
      `INSERT INTO assets (asset_no, name, category_id, item_id, model, sn, brand, spec, qty, custodian,
                           acquired_at, price_i, appearance, func_state, inspection, accessories, remark,
                           created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?, '仓库', ?, ?, ?,?,?,?,?,?,?,?)`,
      assetNo, item.name, Number(cat.id), Number(item.id),
      cleanText(raw.model, 200), cleanText(raw.sn, 200), cleanText(raw.brand, 200), cleanText(raw.spec, 500),
      qty, acquiredAt, priceI,
      perf.appearance, perf.func_state, perf.inspection, perf.accessories, remark, actor, at, at)
    const assetId = Number(row.lastInsertRowid)
    const lineRow = await q.run(
      `INSERT INTO asset_doc_lines (document_id, asset_id,
         before_status, after_status, before_loc_id, after_loc_id,
         before_holder, after_holder, before_dept, after_dept, before_partner_id, after_partner_id,
         before_appearance, after_appearance, before_func_state, after_func_state,
         before_inspection, after_inspection, before_accessories, after_accessories,
         before_qty, after_qty, before_custodian, after_custodian, split_asset_id)
       VALUES (?,?, '', '', NULL, NULL, '', '', '', '', NULL, NULL, ?,?,?,?,?,?,?,?, 0, ?, '', '仓库', NULL)`,
      docId, assetId,
      perf.appearance, perf.appearance, perf.func_state, perf.func_state,
      perf.inspection, perf.inspection, perf.accessories, perf.accessories,
      qty)
    await insertLedger(q, {
      assetId, documentId: docId, lineId: Number(lineRow.lastInsertRowid), action: 'create', qtyDelta: qty,
      toCustodian: ASSET_CUSTODIAN_WAREHOUSE, note, at, actor
    })
    await audit(user.username, 'ASSET_CREATE', 'asset', assetId, {
      asset_no: assetNo, name: item.name, qty, doc_no: docNo,
      inspection: perf.inspection, func_state: perf.func_state
    })
    totalQty += qty
  }
  await audit(user.username, 'ASSET_DOC_ZCRK', 'asset_doc', docId, { doc_no: docNo, count: lines.length, total_qty: totalQty })
  return { doc: { id: docId, doc_no: docNo, doc_type: 'ZCRK', count: lines.length, total_qty: totalQty } }
}

// ---------- ZCCK 资产出库单：卡 + 数量 + 原因 + 保管人去向；部分出库自动拆出一张新卡 ----------
async function createAssetOutbound (q, body, user) {
  const reason = cleanText(body.outReason, 20)
  if (!ASSET_OUT_REASONS.includes(reason)) throw new ApiError(`出库原因必须从「${ASSET_OUT_REASONS.join('、')}」中选择`)
  let partner = null
  let recipient = cleanText(body.recipient, 200)
  if (reason === '销售') {
    const pid = Number(body.partnerId || 0)
    if (!pid) throw new ApiError('销售出库必须选择客户')
    partner = await q.get("SELECT * FROM partners WHERE id = ? AND kind = 'customer'", pid)
    if (!partner) throw new ApiError('客户不存在或不是有效客户')
    if (!partner.active) throw new ApiError('该客户已停用，请重新选择')
    recipient = partner.name
  } else {
    if (!recipient && reason === '报废') recipient = '报废'
    if (!recipient && reason === '退供') recipient = '退供'
    if (!recipient) throw new ApiError(reason === '领用' ? '领用出库必须填写领用人' : '请填写保管人去向')
  }
  const reqLines = Array.isArray(body.lines) ? body.lines : []
  if (!reqLines.length) throw new ApiError('资产出库单至少需要一行')
  if (reqLines.length > 200) throw new ApiError('单张出库单明细不能超过 200 行')
  const parsed = reqLines.map(l => ({
    assetId: Number(l.assetId),
    qty: parseIntStrict(l.qty, '出库数量', { min: 1 })
  }))
  const ids = parsed.map(p => p.assetId)
  if (ids.some(id => !Number.isInteger(id) || id <= 0)) throw new ApiError('出库明细缺少资产')
  if (new Set(ids).size !== ids.length) throw new ApiError('同一张资产在一张出库单里只能出现一次（请合并数量）')
  const locked = new Map()
  for (const id of [...ids].sort((a, b) => a - b)) {
    const a = await q.get('SELECT * FROM assets WHERE id = ? FOR UPDATE', id)
    if (!a) throw new ApiError(`资产 #${id} 不存在`)
    locked.set(id, a)
  }
  for (const p of parsed) {
    const a = locked.get(p.assetId)
    if (a.custodian !== ASSET_CUSTODIAN_WAREHOUSE) throw new ApiError(`${a.asset_no} 当前保管人为「${a.custodian}」，不在仓库，不能出库`)
    if (Number(a.qty) < p.qty) throw new ApiError(`${a.asset_no} 库存数量只有 ${a.qty}，不能出库 ${p.qty}`)
  }
  const note = cleanText(body.note, 500)
  const at = nowIso()
  const actor = actorOf(user)
  const docNo = await nextAssetDocNo(q, 'ZCCK', at)
  const docRow = await q.run(
    `INSERT INTO asset_docs (doc_no, doc_type, status, partner_id, holder, dept, note,
       created_at, created_by, voided_at, voided_by, void_reason, out_reason, recipient, model_version)
     VALUES (?, 'ZCCK', 'confirmed', ?, ?, '', ?, ?, ?, NULL, NULL, '', ?, ?, 2)`,
    docNo, partner ? Number(partner.id) : null, recipient, note, at, actor, reason, recipient)
  const docId = Number(docRow.lastInsertRowid)
  let totalQty = 0
  for (const p of parsed) {
    const a = locked.get(p.assetId)
    const k = p.qty
    const perf = { appearance: a.appearance, func_state: a.func_state, inspection: a.inspection, accessories: a.accessories }
    totalQty += k
    if (k === Number(a.qty)) {
      // 整张卡转出：卡片仍在，保管人改为去向
      await q.run('UPDATE assets SET custodian = ?, loc_id = NULL, updated_at = ? WHERE id = ?', recipient, at, a.id)
      const lineRow = await q.run(
        `INSERT INTO asset_doc_lines (document_id, asset_id,
           before_status, after_status, before_loc_id, after_loc_id,
           before_holder, after_holder, before_dept, after_dept, before_partner_id, after_partner_id,
           before_appearance, after_appearance, before_func_state, after_func_state,
           before_inspection, after_inspection, before_accessories, after_accessories,
           before_qty, after_qty, before_custodian, after_custodian, split_asset_id)
         VALUES (?,?, '', '', NULL, NULL, '', ?, '', '', NULL, ?, ?,?,?,?,?,?,?,?, ?, ?, ?, ?, NULL)`,
        docId, a.id, recipient, partner ? Number(partner.id) : null,
        perf.appearance, perf.appearance, perf.func_state, perf.func_state,
        perf.inspection, perf.inspection, perf.accessories, perf.accessories,
        Number(a.qty), k, ASSET_CUSTODIAN_WAREHOUSE, recipient)
      await insertLedger(q, {
        assetId: a.id, documentId: docId, lineId: Number(lineRow.lastInsertRowid), action: 'out', qtyDelta: 0,
        toHolder: recipient, fromCustodian: ASSET_CUSTODIAN_WAREHOUSE, toCustodian: recipient, note, at, actor
      })
    } else {
      // 部分出库：原卡数量减少留在仓库；领出的数量拆成一张新卡，保管人=去向
      // price_i 是「单价」不是整卡原值，所以拆出卡沿用同一单价、原卡只减 qty：
      // 拆分前后 Σ(price_i × qty) 恒等；按数量比例改单价会错误地把原值拆少。SN 为普通非唯一文本，原样携带。
      await q.run('UPDATE assets SET qty = qty - ?, updated_at = ? WHERE id = ?', k, at, a.id)
      const item = await q.get('SELECT * FROM asset_items WHERE id = ?', Number(a.item_id))
      const cat = await q.get('SELECT * FROM asset_categories WHERE id = ?', Number(a.category_id))
      const year = Number(String(a.acquired_at instanceof Date ? a.acquired_at.toISOString().slice(0, 10) : a.acquired_at).slice(0, 4))
      const splitNo = await nextAssetNo(q, cat.code, item.abbr, year)
      const splitRow = await q.run(
        `INSERT INTO assets (asset_no, name, category_id, item_id, model, sn, brand, spec, qty, custodian,
                             acquired_at, price_i, appearance, func_state, inspection, accessories, remark,
                             created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?, ?, ?,?,?,?,?,?,?,?,?,?)`,
        splitNo, a.name, Number(a.category_id), Number(a.item_id), a.model, a.sn, a.brand, a.spec, k, recipient,
        a.acquired_at, Number(a.price_i), perf.appearance, perf.func_state, perf.inspection, perf.accessories,
        a.remark, actor, at, at)
      const splitId = Number(splitRow.lastInsertRowid)
      const lineRow = await q.run(
        `INSERT INTO asset_doc_lines (document_id, asset_id,
           before_status, after_status, before_loc_id, after_loc_id,
           before_holder, after_holder, before_dept, after_dept, before_partner_id, after_partner_id,
           before_appearance, after_appearance, before_func_state, after_func_state,
           before_inspection, after_inspection, before_accessories, after_accessories,
           before_qty, after_qty, before_custodian, after_custodian, split_asset_id)
         VALUES (?,?, '', '', NULL, NULL, '', ?, '', '', NULL, ?, ?,?,?,?,?,?,?,?, ?, ?, ?, ?, ?)`,
        docId, a.id, recipient, partner ? Number(partner.id) : null,
        perf.appearance, perf.appearance, perf.func_state, perf.func_state,
        perf.inspection, perf.inspection, perf.accessories, perf.accessories,
        Number(a.qty), Number(a.qty) - k, ASSET_CUSTODIAN_WAREHOUSE, ASSET_CUSTODIAN_WAREHOUSE, splitId)
      const lineId = Number(lineRow.lastInsertRowid)
      await insertLedger(q, {
        assetId: a.id, documentId: docId, lineId, action: 'out', qtyDelta: -k,
        fromCustodian: ASSET_CUSTODIAN_WAREHOUSE, toCustodian: ASSET_CUSTODIAN_WAREHOUSE, note, at, actor
      })
      await insertLedger(q, {
        assetId: splitId, documentId: docId, lineId, action: 'out_split', qtyDelta: k,
        toHolder: recipient, fromCustodian: '', toCustodian: recipient, note, at, actor
      })
    }
  }
  await audit(user.username, 'ASSET_DOC_ZCCK', 'asset_doc', docId, { doc_no: docNo, count: parsed.length, total_qty: totalQty, reason, recipient })
  return { doc: { id: docId, doc_no: docNo, doc_type: 'ZCCK', count: parsed.length, total_qty: totalQty, recipient, out_reason: reason } }
}

export async function createAssetDoc (body, user) {
  return withTx(async q => {
    const type = String(body?.docType || '')
    if (type === 'ZCRK') return createAssetInbound(q, body, user)
    if (type === 'ZCCK') return createAssetOutbound(q, body, user)
    throw new ApiError('未知资产单据类型；资产入库请用 ZCRK，资产出库请用 ZCCK')
  })
}

// ---------- 收回：已出库的卡回到仓库，保管人改回「仓库」；不新建卡、不走入库单 ----------
export async function returnAsset (body, user) {
  return withTx(async q => {
    const id = Number(body?.assetId)
    if (!Number.isInteger(id) || id <= 0) throw new ApiError('缺少资产')
    const a = await q.get('SELECT * FROM assets WHERE id = ? FOR UPDATE', id)
    if (!a) throw new ApiError('资产不存在')
    if (a.custodian === ASSET_CUSTODIAN_WAREHOUSE) throw new ApiError(`${a.asset_no} 已在仓库，无需收回`)
    if (Number(a.qty) <= 0) throw new ApiError(`${a.asset_no} 数量为 0，不能收回`)
    const at = nowIso()
    const actor = actorOf(user)
    const note = cleanText(body.note, 500)
    await q.run('UPDATE assets SET custodian = ?, loc_id = NULL, updated_at = ? WHERE id = ?', ASSET_CUSTODIAN_WAREHOUSE, at, a.id)
    await insertLedger(q, {
      assetId: a.id, action: 'return', qtyDelta: 0,
      fromCustodian: a.custodian, toCustodian: ASSET_CUSTODIAN_WAREHOUSE, note, at, actor
    })
    await audit(user.username, 'ASSET_RETURN', 'asset', a.id, { asset_no: a.asset_no, from: a.custodian, qty: Number(a.qty) })
    return { ok: true, asset_no: a.asset_no, qty: Number(a.qty) }
  })
}

// ---------- 资产盘点：范围只有全部 / 按分类（资产没有库位） ----------
export async function createAssetStocktake (body, user) {
  return withTx(async q => {
    const scopeType = String(body?.scopeType || 'all')
    if (!['all', 'category'].includes(scopeType)) throw new ApiError('盘点范围不合法：仅支持全部资产或按分类')
    let scopeId = null
    let scopeLabel = '全部资产'
    if (scopeType === 'category') {
      scopeId = Number(body.scopeId)
      const cat = await q.get('SELECT * FROM asset_categories WHERE id = ?', scopeId)
      if (!cat) throw new ApiError('盘点分类不存在')
      scopeLabel = `分类：${cat.name}`
    }
    const assets = scopeType === 'all'
      ? await q.all('SELECT * FROM assets WHERE qty > 0 ORDER BY asset_no')
      : await q.all('SELECT * FROM assets WHERE qty > 0 AND category_id = ? ORDER BY asset_no', scopeId)
    if (!assets.length) throw new ApiError('该范围内没有数量大于 0 的资产，无需盘点')
    const at = nowIso()
    const actor = actorOf(user)
    const docNo = await nextAssetDocNo(q, 'ZCPD', at)
    const note = cleanText(body?.note, 500)
    const row = await q.run(
      `INSERT INTO asset_stocktakes (doc_no, scope_type, scope_id, scope_label, status, note, created_by, created_at)
       VALUES (?,?,?,?, 'draft', ?, ?, ?)`,
      docNo, scopeType, scopeId, scopeLabel, note, actor, at)
    const id = Number(row.lastInsertRowid)
    for (const a of assets) {
      await q.run(
        `INSERT INTO asset_stocktake_lines (stocktake_id, asset_id, asset_no, name, book_qty, actual_qty, book_custodian, book_loc_id, remark)
         VALUES (?,?,?,?,?, NULL, ?, NULL, '')`,
        id, a.id, a.asset_no, a.name, Number(a.qty), a.custodian)
    }
    await audit(user.username, 'ASSET_STOCKTAKE_CREATE', 'asset_stocktake', id, { doc_no: docNo, scope: scopeLabel, lines: assets.length })
    return { stocktake: { id, doc_no: docNo, lines: assets.length } }
  })
}

export async function saveAssetStocktake (id, body, user) {
  return withTx(async q => {
    const st = await q.get('SELECT * FROM asset_stocktakes WHERE id = ? FOR UPDATE', Number(id))
    if (!st) throw new ApiError('盘点单不存在')
    if (st.status !== 'draft') throw new ApiError('盘点单已确认，不能再修改')
    if (body.note !== undefined) await q.run('UPDATE asset_stocktakes SET note = ? WHERE id = ?', cleanText(body.note, 500), st.id)
    const counts = Array.isArray(body.counts) ? body.counts : []
    const lines = await q.all('SELECT * FROM asset_stocktake_lines WHERE stocktake_id = ?', st.id)
    const byId = new Map(lines.map(l => [Number(l.id), l]))
    for (const c of counts) {
      const line = byId.get(Number(c.lineId))
      if (!line) throw new ApiError('盘点明细不属于本盘点单')
      let actual = null
      if (c.actualQty !== null && c.actualQty !== undefined && String(c.actualQty).trim() !== '') {
        actual = parseIntStrict(c.actualQty, '实盘数量', { min: 0 })
        if (actual > 1_000_000) throw new ApiError('实盘数量超出范围')
      }
      await q.run('UPDATE asset_stocktake_lines SET actual_qty = ?, remark = ? WHERE id = ?', actual, cleanText(c.remark, 300), line.id)
    }
    return { ok: true }
  })
}

export async function confirmAssetStocktake (id, user) {
  return withTx(async q => {
    const st = await q.get('SELECT * FROM asset_stocktakes WHERE id = ? FOR UPDATE', Number(id))
    if (!st) throw new ApiError('盘点单不存在')
    if (st.status !== 'draft') throw new ApiError('盘点单已确认，不能重复确认')
    const lines = await q.all('SELECT * FROM asset_stocktake_lines WHERE stocktake_id = ? ORDER BY id', st.id)
    if (!lines.length) throw new ApiError('盘点单没有明细')
    const uncounted = lines.filter(l => l.actual_qty == null)
    if (uncounted.length) throw new ApiError(`还有 ${uncounted.length} 项未填写实盘数量，请全部盘点后再确认`)
    const ids = [...new Set(lines.map(l => Number(l.asset_id)))].sort((a, b) => a - b)
    const locked = new Map()
    for (const aid of ids) {
      const a = await q.get('SELECT * FROM assets WHERE id = ? FOR UPDATE', aid)
      if (!a) throw new ApiError(`资产 #${aid} 已不存在，请重新发起盘点`)
      locked.set(aid, a)
    }
    for (const l of lines) {
      const a = locked.get(Number(l.asset_id))
      if (Number(a.qty) !== Number(l.book_qty) || a.custodian !== l.book_custodian) {
        throw new ApiError(`资产 ${a.asset_no} 在盘点期间发生了数量或保管人变动，请重新发起盘点后确认`, 409)
      }
    }
    const at = nowIso()
    const actor = actorOf(user)
    let gain = 0, loss = 0
    for (const l of lines) {
      const a = locked.get(Number(l.asset_id))
      const diff = Number(l.actual_qty) - Number(l.book_qty)
      if (diff === 0) continue
      if (diff > 0) gain += diff; else loss += -diff
      await q.run('UPDATE assets SET qty = ?, updated_at = ? WHERE id = ?', Number(l.actual_qty), at, a.id)
      await insertLedger(q, {
        assetId: a.id, action: diff > 0 ? 'stocktake_gain' : 'stocktake_loss', qtyDelta: diff,
        fromCustodian: a.custodian, toCustodian: a.custodian, stocktakeId: st.id,
        note: `盘点 ${st.doc_no}`, at, actor
      })
    }
    await q.run('UPDATE asset_stocktakes SET status = ?, confirmed_by = ?, confirmed_at = ? WHERE id = ?', 'confirmed', actor, at, st.id)
    await audit(user.username, 'ASSET_STOCKTAKE_CONFIRM', 'asset_stocktake', st.id, { doc_no: st.doc_no, lines: lines.length, gain, loss })
    return { stocktake: { id: Number(st.id), doc_no: st.doc_no, status: 'confirmed', gain, loss } }
  })
}

export async function deleteAssetStocktake (id, user) {
  return withTx(async q => {
    const st = await q.get('SELECT * FROM asset_stocktakes WHERE id = ? FOR UPDATE', Number(id))
    if (!st) throw new ApiError('盘点单不存在')
    if (st.status !== 'draft') throw new ApiError('已确认的盘点单不能删除')
    await q.run('DELETE FROM asset_stocktake_lines WHERE stocktake_id = ?', st.id)
    await q.run('DELETE FROM asset_stocktakes WHERE id = ?', st.id)
    await audit(user.username, 'ASSET_STOCKTAKE_DELETE', 'asset_stocktake', st.id, { doc_no: st.doc_no })
    return { ok: true }
  })
}

// ---------- 资产类别 / 资产名称（基础资料维护） ----------
export async function createAssetCategory (body, user) {
  return withTx(async q => {
    const code = cleanText(body.code, 4).toUpperCase()
    const name = cleanText(body.name, 100)
    if (!/^[A-Z]{2,4}$/.test(code)) throw new ApiError('分类前缀必须是 2–4 位大写字母')
    if (!name) throw new ApiError('分类名称不能为空')
    if (await q.get('SELECT id FROM asset_categories WHERE code = ?', code)) throw new ApiError(`前缀「${code}」已被占用`)
    if (await q.get('SELECT id FROM asset_categories WHERE name = ?', name)) throw new ApiError(`分类「${name}」已存在`)
    const at = nowIso()
    const row = await q.run('INSERT INTO asset_categories (code, name, sort_order, active, created_at) VALUES (?,?,?,TRUE,?)',
      code, name, Number(body.sortOrder) || 0, at)
    await audit(user.username, 'ASSET_CAT_CREATE', 'asset_category', row.lastInsertRowid, { code, name })
    return { id: Number(row.lastInsertRowid), active: 1 }
  })
}

export async function updateAssetCategory (id, body, user) {
  return withTx(async q => {
    const cat = await q.get('SELECT * FROM asset_categories WHERE id = ?', Number(id))
    if (!cat) throw new ApiError('资产类别不存在')
    if (body.code && String(body.code).toUpperCase() !== cat.code) {
      throw new ApiError('分类前缀进入资产编号，建后不可改')
    }
    if (body.name !== undefined) {
      const name = cleanText(body.name, 100)
      if (!name) throw new ApiError('分类名称不能为空')
      const dup = await q.get('SELECT id FROM asset_categories WHERE name = ? AND id <> ?', name, cat.id)
      if (dup) throw new ApiError(`分类「${name}」已存在`)
      cat.name = name
    }
    if (body.sortOrder !== undefined) cat.sort_order = Number(body.sortOrder) || 0
    if (body.active !== undefined) cat.active = !!body.active
    await q.run('UPDATE asset_categories SET name = ?, sort_order = ?, active = ? WHERE id = ?',
      cat.name, cat.sort_order, cat.active, cat.id)
    await audit(user.username, 'ASSET_CAT_UPDATE', 'asset_category', cat.id, { name: cat.name, active: cat.active })
    return { id: Number(cat.id), active: cat.active ? 1 : 0 }
  })
}

export async function createAssetItem (body, user) {
  return withTx(async q => {
    const cat = await q.get('SELECT * FROM asset_categories WHERE id = ?', Number(body.categoryId))
    if (!cat) throw new ApiError('资产名称必须挂在一个资产类别下')
    const name = cleanText(body.name, 100)
    if (!name) throw new ApiError('资产名称不能为空')
    const dup = await q.get('SELECT id FROM asset_items WHERE category_id = ? AND name = ?', cat.id, name)
    if (dup) throw new ApiError(`「${cat.name}」下已有资产名称「${name}」`)
    let abbr = cleanText(body.code, 16).toUpperCase()
    if (!abbr) abbr = abbrOfName(name)
    if (!abbr) throw new ApiError('无法生成资产名称编码：请填写 1–8 位大写字母或数字')
    if (!/^[A-Z0-9]{1,8}$/.test(abbr)) throw new ApiError('资产名称编码只能由 1–8 位大写字母或数字组成（如 SMQ、BG001）')
    const codeDup = await q.get('SELECT id FROM asset_items WHERE category_id = ? AND abbr = ?', cat.id, abbr)
    if (codeDup) throw new ApiError(`「${cat.name}」下编码「${abbr}」已被其他资产名称使用`)
    const spec = cleanText(body.spec, 500)
    const max = await q.get('SELECT COALESCE(MAX(sort_order), 0) AS m FROM asset_items WHERE category_id = ?', cat.id)
    const sortOrder = Number(max?.m || 0) + 1
    const row = await q.run('INSERT INTO asset_items (category_id, name, abbr, spec, sort_order, active, created_at) VALUES (?,?,?,?,?,TRUE,?)',
      cat.id, name, abbr, spec, sortOrder, nowIso())
    await audit(user.username, 'ASSET_ITEM_CREATE', 'asset_item', row.lastInsertRowid, { name, abbr })
    return { id: Number(row.lastInsertRowid), category_id: Number(cat.id), name, code: abbr, abbr, spec, sort_order: sortOrder, active: 1 }
  })
}

// 编辑资产名称（比照商品）：编码创建后永久锁定；名称、规格、所属类别可改，活跃状态与排序另行维护。
// 改名同步已有卡片显示名称；改类别同步已有卡片所属类别；已有卡片的资产编号终身不变。
export async function updateAssetItem (id, body, user) {
  return withTx(async q => {
    const it = await q.get('SELECT * FROM asset_items WHERE id = ? FOR UPDATE', Number(id))
    if (!it) throw new ApiError('资产名称不存在')
    const oldName = it.name
    let name = it.name
    const abbr = it.abbr
    let spec = it.spec || ''
    let active = it.active !== false
    let categoryId = Number(it.category_id)
    let sortOrder = Number(it.sort_order || 0)
    let categoryChanged = false
    if (body.code !== undefined) {
      const reqCode = cleanText(body.code, 16).toUpperCase()
      if (reqCode && reqCode !== it.abbr) throw new ApiError('资产名称编码一经创建不可更改', 409)
    }
    if (body.categoryId !== undefined) {
      const nextCat = Number(body.categoryId)
      if (!Number.isInteger(nextCat) || nextCat <= 0) throw new ApiError('请选择所属资产类别')
      if (nextCat !== categoryId) {
        const cat = await q.get('SELECT id FROM asset_categories WHERE id = ?', nextCat)
        if (!cat) throw new ApiError('所属资产类别不存在')
        categoryChanged = true
        categoryId = nextCat
      }
    }
    if (body.name !== undefined) {
      name = cleanText(body.name, 100)
      if (!name) throw new ApiError('资产名称不能为空')
    }
    if (body.spec !== undefined) spec = cleanText(body.spec, 500)
    if (categoryChanged || name !== oldName) {
      const dup = await q.get('SELECT id FROM asset_items WHERE category_id = ? AND name = ? AND id <> ?', categoryId, name, it.id)
      if (dup) throw new ApiError('同一资产类别下已有同名资产名称')
    }
    if (categoryChanged) {
      const codeDup = await q.get('SELECT id FROM asset_items WHERE category_id = ? AND abbr = ? AND id <> ?', categoryId, abbr, it.id)
      if (codeDup) throw new ApiError(`目标资产类别下编码「${abbr}」已被其他资产名称使用`)
      const max = await q.get('SELECT COALESCE(MAX(sort_order), 0) AS m FROM asset_items WHERE category_id = ?', categoryId)
      sortOrder = Number(max?.m || 0) + 1
    }
    if (body.active !== undefined) active = !!body.active
    const at = nowIso()
    await q.run('UPDATE asset_items SET category_id = ?, name = ?, spec = ?, sort_order = ?, active = ? WHERE id = ?',
      categoryId, name, spec, sortOrder, active, it.id)
    let renamedCards = 0
    let movedCards = 0
    if (name !== oldName) {
      const r = await q.run('UPDATE assets SET name = ?, updated_at = ? WHERE item_id = ?', name, at, it.id)
      renamedCards = Number(r.changes || 0)
    }
    if (categoryChanged) {
      const r = await q.run('UPDATE assets SET category_id = ?, updated_at = ? WHERE item_id = ?', categoryId, at, it.id)
      movedCards = Number(r.changes || 0)
    }
    await audit(user.username, 'ASSET_ITEM_UPDATE', 'asset_item', it.id, {
      old_name: oldName, name, code: abbr, spec, old_category_id: Number(it.category_id), category_id: categoryId,
      sort_order: sortOrder, active, renamed_cards: renamedCards, moved_cards: movedCards
    })
    return { id: Number(it.id), category_id: categoryId, name, code: abbr, abbr, spec, sort_order: sortOrder, active: active ? 1 : 0, renamed_cards: renamedCards, moved_cards: movedCards }
  })
}

// 资产名称排序（比照商品）：提交全部资产名称 id 的完整排列，按类别内的先后写入 sort_order。
export async function reorderAssetItems (body, user) {
  const ids = Array.isArray(body.ids) ? body.ids.map(Number) : []
  return withTx(async q => {
    const rows = await q.all('SELECT id, category_id, name, abbr FROM asset_items ORDER BY category_id, sort_order, id')
    const valid = new Set(rows.map(r => Number(r.id)))
    if (ids.length !== valid.size || new Set(ids).size !== ids.length || ids.some(id => !valid.has(id))) {
      throw new ApiError('资产名称顺序提交不完整：必须给出全部资产名称且不能有重复')
    }
    const byId = new Map(rows.map(r => [Number(r.id), r]))
    const counters = new Map()
    for (const id of ids) {
      const r = byId.get(id)
      const cid = Number(r.category_id)
      const next = (counters.get(cid) || 0) + 1
      counters.set(cid, next)
      await q.run('UPDATE asset_items SET sort_order = ? WHERE id = ?', next, id)
    }
    const orderText = ids.map(id => byId.get(id)?.name || '').join(' → ')
    await audit(user.username, 'ASSET_ITEM_REORDER', 'asset_item', '', { ids, order: orderText })
    return { ok: true, message: '资产名称顺序已更新', order: orderText }
  })
}

// 旧入口保留名字但不再直接建卡，避免旧客户端绕过入库单。
export async function createAsset () {
  throw new ApiError('新建资产请使用「资产入库单」：卡片初始资料与入库数量在入库单中填写', 410)
}
