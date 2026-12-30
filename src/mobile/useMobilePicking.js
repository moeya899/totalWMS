// ============================================================
// 手机端拣货本地状态（跨 MobileDocs / MobilePickMode 共用）
//   · v2 命名空间：服务器 origin + 服务端 data_epoch + 当前账号 id
//   · 每次重建/打开前淘汰与当前任务指纹不符的旧项并归档；值改回也不复活
//   · 所有标记操作同步落盘后才更新界面，不包含任何网络调用
// ============================================================
import { reactive } from 'vue'
import { state } from '../stores/useApp.js'
import {
  emptyPickState, loadPickState, savePickState, activatePickSession, markPickItem,
  clearActivePickSession, resetPickSession, namespaceOf, pickNamespaceKey, newPickRoundId, archiveRecord
} from '../core/mobilePickStore.js'
import { buildPickSession } from '../core/mobilePicking.js'

export const pickingStore = reactive({
  loaded: false,
  data: emptyPickState(),
  backend: ''
})

function ensureLoaded () {
  if (pickingStore.loaded) return
  pickingStore.data = loadPickState()
  pickingStore.loaded = true
}

function contextOf (override = {}) {
  let origin = ''
  try { origin = globalThis.location?.origin || '' } catch {}
  return {
    documents: override.documents ?? state.documents ?? [],
    skus: override.skus ?? state.skus ?? [],
    locations: override.locations ?? state.locations ?? [],
    categories: override.categories ?? state.categories ?? [],
    combos: override.combos ?? state.combos ?? [],
    namespace: override.namespace ?? pickNamespaceKey({
      serverKey: override.serverKey ?? origin,
      dataEpoch: override.dataEpoch ?? state.data_epoch,
      userId: override.userId ?? state.user?.id
    })
  }
}

function buildFromMeta (meta, ctx) {
  return buildPickSession({
    docIds: meta.docIds,
    targetId: meta.targetId,
    documents: ctx.documents,
    skus: ctx.skus,
    locations: ctx.locations,
    categories: ctx.categories,
    combos: ctx.combos
  })
}

function entryOf (session, item, namespace) {
  const key = session?.key
  const items = key && namespace ? namespaceOf(pickingStore.data, namespace).sessions?.[key]?.items : null
  return items && item ? (items[String(item.key)] || null) : null
}

/** 完成判定只认当前命名空间且指纹/数量完全相同的项。 */
export function itemDoneIn (data, namespace, session, item) {
  const key = session?.key
  const entry = key && namespace ? namespaceOf(data, namespace).sessions?.[key]?.items?.[String(item.key)] : null
  return !!entry && entry.sig === item.sig && Number(entry.qtyI) === Number(item.qtyI)
}

function progressWith (data, namespace, session) {
  const done = []
  const pending = []
  for (const item of session?.items || []) {
    if (itemDoneIn(data, namespace, session, item)) done.push(item)
    else pending.push(item)
  }
  return { done, pending, total: (session?.items || []).length }
}

export function useMobilePicking () {
  ensureLoaded()

  const entryOfCurrent = (session, item) => entryOf(session, item, contextOf().namespace)
  const itemDone = (session, item) => itemDoneIn(pickingStore.data, contextOf().namespace, session, item)
  const progressOf = session => progressWith(pickingStore.data, contextOf().namespace, session)

  function commit (nextState) {
    const result = savePickState(nextState)
    if (!result.ok) return result
    pickingStore.data = result.state
    pickingStore.backend = result.backend || ''
    return result
  }

  /**
   * 以当前服务端快照对账本机进度：
   *   - 单据已作废/悬置/删除/不再可拣 → 整个会话归档并从本机活动状态移除；
   *   - 任务指纹（版本、库位分摊、数量、单位、包装口径）不匹配 → 对应旧项归档并删除，绝不等待“值改回”后复活。
   */
  function reconcile (override = {}) {
    ensureLoaded()
    const ctx = contextOf(override)
    if (!ctx.namespace) return false
    const next = JSON.parse(JSON.stringify(pickingStore.data))
    if (!next.namespaces?.[ctx.namespace]) return false
    const ns = next.namespaces[ctx.namespace]
    let changed = false
    const now = new Date().toISOString()
    for (const [key, meta] of Object.entries(ns.sessions || {})) {
      const session = buildFromMeta(meta, ctx)
      if (!session || session.key !== key) {
        archiveRecord(next, 'namespaces', { at: now, namespace: ctx.namespace, key, reason: '单据不再可拣、已作废/悬置/删除或会话键失效', session: meta })
        delete ns.sessions[key]
        if (ns.activeKey === key) ns.activeKey = null
        changed = true
        continue
      }
      const itemMap = new Map(session.items.map(x => [String(x.key), x]))
      const dropped = []
      for (const [skuKey, entry] of Object.entries(meta.items || {})) {
        const current = itemMap.get(String(skuKey))
        if (!current || entry.sig !== current.sig || Number(entry.qtyI) !== Number(current.qtyI)) {
          dropped.push({ skuKey, old: entry, currentExpected: current ? { sig: current.sig, qtyI: current.qtyI } : null })
          delete meta.items[skuKey]
          changed = true
        }
      }
      if (dropped.length) archiveRecord(next, 'stale', { at: now, namespace: ctx.namespace, key, reason: '任务版本/库位分摊/数量/包装口径已变化，旧进度淘汰', roundId: meta.roundId || '', dropped })
      if (dropped.length && !Object.keys(meta.items || {}).length) {
        archiveRecord(next, 'namespaces', { at: now, namespace: ctx.namespace, key: key, reason: '旧项全部失效，清理空会话', session: meta })
        delete ns.sessions[key]
        if (ns.activeKey === key) ns.activeKey = null
      }
    }
    if (!changed) return false
    const result = commit(next)
    return result.ok
  }

  /** 打开会话：立即登记为本机 activeKey；reset=true 表示用户确认开始新一轮，旧项归档清空。 */
  function activate (session, { reset = false } = {}) {
    const ctx = contextOf()
    if (!ctx.namespace) return { ok: false, error: '拣货进度缺少服务器或数据代际，不能保存' }
    reconcile(ctx)
    const next = activatePickSession(pickingStore.data, {
      namespace: ctx.namespace,
      key: session.key,
      docIds: session.docIds,
      targetId: session.targetId,
      reset,
      roundId: reset ? newPickRoundId() : '',
      allDone: progressWith(pickingStore.data, ctx.namespace, session).pending.length === 0,
      now: new Date().toISOString()
    })
    return commit(next)
  }

  /** 标记拣货完成：同步写本机成功后才更新 reactive 状态，界面立即变蓝。 */
  function markDone (session, item, allDone = false) {
    const ctx = contextOf()
    if (!ctx.namespace) return { ok: false, error: '拣货进度缺少服务器或数据代际' }
    const now = new Date().toISOString()
    const entry = { qtyI: Number(item.qtyI), sig: String(item.sig), pickedAt: now }
    const next = markPickItem(pickingStore.data, { namespace: ctx.namespace, key: session.key, itemKey: item.key, entry, allDone, now })
    const result = commit(next)
    return result.ok ? { ...result, entry } : result
  }

  function clearActive () {
    return commit(clearActivePickSession(pickingStore.data, contextOf().namespace))
  }

  function resetSession (session) {
    const ctx = contextOf()
    if (!ctx.namespace) return { ok: false, error: '拣货进度缺少服务器或数据代际' }
    return commit(resetPickSession(pickingStore.data, { namespace: ctx.namespace, key: session.key, roundId: newPickRoundId(), now: new Date().toISOString() }))
  }

  /** 当前命名空间的活动恢复入口元数据（v2 不再暴露无命名空间的 activeKey/sessions）。 */
  function activeSessionMeta () {
    const ctx = contextOf()
    if (!ctx.namespace) return null
    const ns = namespaceOf(pickingStore.data, ctx.namespace)
    if (!ns.activeKey) return null
    const meta = ns.sessions?.[ns.activeKey]
    return meta ? { ...meta, namespace: ctx.namespace } : null
  }

  /** 本机当前命名空间哪些单据有进度；合并会话按任务项实际完成情况汇总。 */
  function pickedDocs (override = {}) {
    const ctx = contextOf(override)
    if (!ctx.namespace) return new Map()
    const map = new Map()
    const ns = namespaceOf(pickingStore.data, ctx.namespace)
    const better = (a, b) => {
      if (!b) return true
      if (a.allDone !== b.allDone) return a.allDone
      if (a.done !== b.done) return a.done > b.done
      return a.total < b.total
    }
    for (const [key, meta] of Object.entries(ns.sessions || {})) {
      const session = buildFromMeta(meta, ctx)
      if (!session || session.key !== key) continue
      const progress = progressWith(pickingStore.data, ctx.namespace, session)
      const done = progress.done.length
      if (!done) continue
      const pending = progress.pending.length
      const info = { done, pending, total: progress.total, allDone: pending === 0 }
      for (const docId of session.docIds) {
        const id = Number(docId)
        if (better(info, map.get(id))) map.set(id, info)
      }
    }
    return map
  }

  /** 仅诊断：v1 隔离归档条数，不参与完成判定。 */
  function legacyArchiveCount () {
    return Array.isArray(pickingStore.data.archive?.legacy) ? pickingStore.data.archive.legacy.length : 0
  }

  return {
    pickStore: pickingStore, entryOf: entryOfCurrent, itemDone, progressOf,
    activate, markDone, clearActive, resetSession, reconcile, activeSessionMeta, pickedDocs, legacyArchiveCount
  }
}
