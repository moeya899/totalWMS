// ============================================================
// 手机端拣货进度 · 本机持久化核心（v2）
//   · 命名空间 = 规范化服务器 origin + 服务端恢复代际 data_epoch + 账号 id
//   · v1 无命名空间进度不自动套用：原样归档到 archive.legacy，等待人工诊断/重置
//   · 旧项指纹失效即淘汰并归档，禁止“值改走再改回”复活旧完成态
//   · 只写本机：Android 原生原子文件（优先） + localStorage 镜像
// ============================================================

export const PICK_STATE_VERSION = 2
export const PICK_STATE_KEY = 'wms_mobile_pick_v2'
export const LEGACY_PICK_STATE_KEY = 'wms_mobile_pick_v1'
export const MAX_PICK_STATE_BYTES = 512 * 1024
const MAX_ARCHIVE = 40

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value)
const textOf = value => typeof value === 'string' ? value : ''
// Vue reactive 代理不能直接 structuredClone（会 DataCloneError）；JSON 往返去代理，状态本身只含 JSON 数据。
const plainCopy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const revisionOf = value => {
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

function canonicalIds (value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
}

function emptyArchive () { return { legacy: [], stale: [], namespaces: [] } }

export function emptyPickState () {
  return { version: PICK_STATE_VERSION, rev: 0, savedAt: '', namespaces: {}, archive: emptyArchive() }
}

/** 规范化服务器标识：同源不同写法不拆成两个桶；失败则返回空（调用方应拒绝落盘进度）。 */
export function normalizeServerKey (raw) {
  const text = textOf(raw).trim()
  if (!text) return ''
  try {
    const u = new URL(text)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return `${u.protocol}//${u.host}`.toLowerCase()
  } catch {
    return ''
  }
}

export function pickNamespaceKey ({ serverKey, dataEpoch, userId } = {}) {
  const server = normalizeServerKey(serverKey)
  const epoch = textOf(dataEpoch).trim()
  const uid = String(userId ?? '').trim()
  if (!server || !epoch || !uid || !/^\d+$/.test(uid)) return ''
  return JSON.stringify([server, epoch, uid])
}

function normalizeSessions (rawSessions) {
  const out = {}
  if (!isObject(rawSessions)) return out
  for (const rawSession of Object.values(rawSessions)) {
    if (!isObject(rawSession)) continue
    const docIds = canonicalIds(rawSession.docIds)
    if (!docIds.length) continue
    const key = docIds.join(',')
    const previous = out[key]
    const items = previous ? { ...previous.items } : {}
    if (isObject(rawSession.items)) {
      for (const [rawItemKey, rawEntry] of Object.entries(rawSession.items)) {
        if (!/^\d+$/.test(rawItemKey) || !isObject(rawEntry)) continue
        const skuId = Number(rawItemKey)
        const qtyI = Number(rawEntry.qtyI)
        const sig = textOf(rawEntry.sig)
        if (!Number.isSafeInteger(skuId) || skuId < 0 || !Number.isFinite(qtyI) || !sig) continue
        items[String(skuId)] = { qtyI, sig, pickedAt: textOf(rawEntry.pickedAt) }
      }
    }
    const wantedTarget = Number(rawSession.targetId)
    const targetId = docIds.includes(wantedTarget) ? wantedTarget : docIds[0]
    out[key] = {
      docIds,
      targetId,
      roundId: textOf(rawSession.roundId),
      items,
      updatedAt: textOf(rawSession.updatedAt) || previous?.updatedAt || ''
    }
  }
  return out
}

function normalizeArchive (raw) {
  const out = emptyArchive()
  if (!isObject(raw)) return out
  for (const kind of ['legacy', 'stale', 'namespaces']) {
    if (!Array.isArray(raw[kind])) continue
    out[kind] = raw[kind].filter(isObject).slice(-MAX_ARCHIVE).map(x => plainCopy(x))
  }
  return out
}

function normalizeV2 (raw) {
  const out = emptyPickState()
  out.rev = revisionOf(raw.rev)
  out.savedAt = textOf(raw.savedAt)
  out.archive = normalizeArchive(raw.archive)
  if (!isObject(raw.namespaces)) return out
  for (const [ns, rawNs] of Object.entries(raw.namespaces)) {
    if (!ns || !isObject(rawNs)) continue
    const sessions = normalizeSessions(rawNs.sessions)
    const activeKey = (typeof rawNs.activeKey === 'string' && sessions[rawNs.activeKey]) ? rawNs.activeKey : null
    out.namespaces[ns] = { activeKey, sessions }
  }
  return out
}

/** v1 只有单据 ID、没有服务器/恢复代际/账号，不能安全推断归属；仅原样隔离归档。 */
function migrateLegacyV1 (raw) {
  const out = emptyPickState()
  out.rev = revisionOf(raw.rev)
  out.savedAt = textOf(raw.savedAt)
  const sessions = normalizeSessions(raw.sessions)
  if (Object.keys(sessions).length) {
    out.archive.legacy.push({
      archivedAt: out.savedAt,
      reason: 'v1 无服务器/恢复代际/账号归属，不自动套用；请重新确认拣货',
      activeKey: typeof raw.activeKey === 'string' ? raw.activeKey : null,
      sessions
    })
  }
  return out
}

/** 反序列化 / 外部输入清洗：只接受拣货进度所需最小字段，丢弃畸形数据。 */
export function normalizePickState (raw) {
  if (!isObject(raw)) return emptyPickState()
  if (Number(raw.version) === PICK_STATE_VERSION) return normalizeV2(raw)
  return emptyPickState()
}

export function parsePickState (raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw)
    if (!isObject(parsed)) return null
    if (parsed.version == null || Number(parsed.version) === 1) return migrateLegacyV1(parsed)
    if (Number(parsed.version) !== PICK_STATE_VERSION) return null
    return normalizeV2(parsed)
  } catch {
    return null
  }
}

function getLocalStorage (env) {
  if (env && env.localStorage !== undefined) return env.localStorage
  try { return globalThis.localStorage || null } catch { return null }
}

function getNativeBridge (env) {
  if (env && env.native !== undefined) return env.native
  try {
    const bridge = globalThis.WmsAndroid
    if (bridge && typeof bridge.pickingLoad === 'function' && typeof bridge.pickingSave === 'function') return bridge
  } catch {}
  return null
}

function defaultNow (env) {
  if (env && typeof env.now === 'function') return textOf(env.now())
  return new Date().toISOString()
}

function readNative (bridge) {
  if (!bridge) return null
  try { return parsePickState(bridge.pickingLoad()) } catch { return null }
}

function readLocal (storage) {
  if (!storage) return null
  try {
    const current = parsePickState(storage.getItem(PICK_STATE_KEY))
    if (current) return current
    return parsePickState(storage.getItem(LEGACY_PICK_STATE_KEY))
  } catch { return null }
}

/** 同步读取本机进度：原生文件优先，rev 更高来源优先，损坏来源自动跳过；旧 v1 仅归档不激活。 */
export function loadPickState (env = {}) {
  const fromNative = readNative(getNativeBridge(env))
  const fromLocal = readLocal(getLocalStorage(env))
  if (!fromNative) return fromLocal || emptyPickState()
  if (!fromLocal) return fromNative
  return fromLocal.rev > fromNative.rev ? fromLocal : fromNative
}

function utf8Length (text) {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xD800 && code <= 0xDBFF) { bytes += 4; i += 1 }
    else bytes += 3
  }
  return bytes
}

/** 同步写入本机。任一后端成功即持久化成功；v2 固定写入新 localStorage 键。 */
export function savePickState (state, env = {}) {
  const normalized = normalizePickState(state)
  const next = { ...normalized, rev: normalized.rev + 1, savedAt: defaultNow(env) }
  const json = JSON.stringify(next)
  if (utf8Length(json) > MAX_PICK_STATE_BYTES) {
    return { ok: false, state: normalized, backend: '', error: '拣货进度数据超过本机存储上限，请归档/重置旧进度' }
  }
  const bridge = getNativeBridge(env)
  const storage = getLocalStorage(env)
  let nativeOk = false
  let localOk = false
  if (bridge) {
    try { nativeOk = bridge.pickingSave(json) === true } catch { nativeOk = false }
  }
  if (storage) {
    try {
      storage.setItem(PICK_STATE_KEY, json)
      try { storage.removeItem(LEGACY_PICK_STATE_KEY) } catch {}
      localOk = true
    } catch { localOk = false }
  }
  if (!nativeOk && !localOk) return { ok: false, state: normalized, backend: '', error: '本机存储不可用或空间不足' }
  return { ok: true, state: next, backend: nativeOk ? 'native' : 'localStorage', mirrored: localOk }
}

export function newPickRoundId () {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  } catch {}
  return `round-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function namespaceOf (state, namespace) {
  const normalized = normalizePickState(state)
  return normalized.namespaces[namespace] || { activeKey: null, sessions: {} }
}

export function archiveRecord (state, kind, record) {
  if (!['legacy', 'stale', 'namespaces'].includes(kind)) return state
  if (!Array.isArray(state.archive[kind])) state.archive[kind] = []
  state.archive[kind].push(plainCopy(record))
  if (state.archive[kind].length > MAX_ARCHIVE) state.archive[kind] = state.archive[kind].slice(-MAX_ARCHIVE)
  return state
}

/** 打开 / 创建会话；reset=true 开启新轮并清旧项。同轮重开只保留仍匹配的旧项（由调用方先淘汰）。 */
export function activatePickSession (state, { namespace = '', key, docIds, targetId = null, allDone = false, reset = false, roundId = '', now = '' } = {}) {
  const next = normalizePickState(state)
  const ids = canonicalIds(docIds)
  const canonicalKey = ids.join(',')
  if (!namespace || !canonicalKey || key !== canonicalKey) return next
  if (!next.namespaces[namespace]) next.namespaces[namespace] = { activeKey: null, sessions: {} }
  const ns = next.namespaces[namespace]
  const previous = ns.sessions[key]
  const wantedTarget = Number(targetId)
  const normalizedTarget = ids.includes(wantedTarget) ? wantedTarget : (previous?.targetId ?? ids[0])
  const finalRound = reset ? (roundId || newPickRoundId()) : (previous?.roundId || roundId || newPickRoundId())
  ns.sessions[key] = {
    docIds: ids,
    targetId: normalizedTarget,
    roundId: finalRound,
    items: reset || previous?.roundId !== finalRound ? {} : { ...previous.items },
    updatedAt: textOf(now) || previous?.updatedAt || ''
  }
  ns.activeKey = allDone ? null : key
  return next
}

/** 将某个商品标记为已拣货；entry.sig 为 v2 任务指纹。 */
export function markPickItem (state, { namespace = '', key, itemKey, entry, allDone = false, now = '' }) {
  const next = normalizePickState(state)
  const ns = next.namespaces[namespace]
  const session = ns?.sessions[key]
  if (!session) return next
  const skuKey = String(Number(itemKey))
  if (!/^\d+$/.test(skuKey) || !entry || !entry.sig || !Number.isFinite(Number(entry.qtyI))) return next
  session.items[skuKey] = { qtyI: Number(entry.qtyI), sig: String(entry.sig), pickedAt: textOf(entry.pickedAt) || textOf(now) }
  session.updatedAt = textOf(now) || session.updatedAt
  ns.activeKey = allDone ? null : key
  return next
}

export function clearActivePickSession (state, namespace = '') {
  const next = normalizePickState(state)
  if (next.namespaces[namespace]) next.namespaces[namespace].activeKey = null
  return next
}

/** 显式开启新轮：保留会话入口但清空已完成项，roundId 必须变化。 */
export function resetPickSession (state, { namespace = '', key, roundId = '', now = '' } = {}) {
  const next = normalizePickState(state)
  const ns = next.namespaces[namespace]
  const session = ns?.sessions[key]
  if (!session) return next
  next.archive.stale = [...(next.archive.stale || []), {
    at: textOf(now), namespace, key, roundId: session.roundId, reason: '用户重置本轮', items: plainCopy(session.items || {})
  }].slice(-MAX_ARCHIVE)
  session.items = {}
  session.roundId = roundId || newPickRoundId()
  session.updatedAt = textOf(now) || session.updatedAt
  ns.activeKey = key
  return next
}
