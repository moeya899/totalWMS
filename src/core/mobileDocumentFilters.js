/**
 * 手机端单据列表筛选纯规则。与 Vue DOM 解耦，供页面与回归脚本共用。
 *
 * - status：单据状态；null 表示不选状态（清除后显示所有状态）。
 * - pick：本机拣货进度；只针对可拣货的 CKD（待确认/已确认）。
 *         'picked' 仅全部拣完；'unpicked' 为尚未全部拣完（未开始或正在拣货）；null 不筛选。
 * - type：单据类型（RKD/CKD/...）；null 不筛选。
 * - keyword：单号 / 往来单位 / 类型名搜索；清除时一并为空。
 */
export const MOBILE_DOC_STATUS_OPTIONS = Object.freeze([
  { key: 'draft', label: '待确认' },
  { key: 'confirmed', label: '已确认' },
  { key: 'suspended', label: '悬置' }
])

export const MOBILE_DOC_PICK_OPTIONS = Object.freeze([
  { key: 'picked', label: '已拣货' },
  { key: 'unpicked', label: '未拣货' }
])

export const MOBILE_DOC_TYPE_OPTIONS = Object.freeze([
  { key: 'RKD', label: '入库单' },
  { key: 'CKD', label: '出库单' },
  { key: 'PDD', label: '盘点单' },
  { key: 'PDTZD', label: '盘点调整单' },
  { key: 'DHD', label: '调货单' },
  { key: 'ZHD', label: '转换单' }
])

/** 总览提示同口径的未完成拣货：CKD 待确认且本机本轮不是 allDone。 */
export function isUnfinishedDraftOutbound (d, pickedInfoByDoc) {
  return d?.doc_type === 'CKD' && d?.status === 'draft' &&
    pickedInfoByDoc?.get(Number(d.id))?.allDone !== true
}

export function filterMobileDocs (source, {
  status = null,
  pick = null,
  type = null,
  keyword = '',
  pickedInfo = new Map()
} = {}) {
  const pickedMap = pickedInfo instanceof Map
    ? pickedInfo
    : new Map(Object.entries(pickedInfo || {}).map(([k, v]) => [Number(k), v]))
  const kw = String(keyword || '').trim().toLowerCase()
  return [...(source || [])].filter(d => {
    if (status && d.status !== status) return false
    const pickEligible = d.doc_type === 'CKD' && (d.status === 'draft' || d.status === 'confirmed')
    if (pick === 'picked' && (!pickEligible || pickedMap.get(Number(d.id))?.allDone !== true)) return false
    if (pick === 'unpicked' && (!pickEligible || pickedMap.get(Number(d.id))?.allDone === true)) return false
    if (type && d.doc_type !== type) return false
    if (kw && ![d.doc_no, d.partner_name, d.type_label].some(x => String(x || '').toLowerCase().includes(kw))) return false
    return true
  }).sort((a, b) => Number(b.id) - Number(a.id))
}

/** 总览点击“未拣货完成出库单”时写入单据页的筛选快照。 */
export function pendingOutboundFilter () {
  return Object.freeze({ status: 'draft', pick: 'unpicked', type: 'CKD', keyword: '' })
}

/** 清除：三个维度与关键字均回到“未选择”，不是默认选中待确认。 */
export function clearedDocFilter () {
  return Object.freeze({ status: null, pick: null, type: null, keyword: '' })
}
