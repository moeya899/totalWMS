#!/usr/bin/env node
// 移动单据页筛选纯规则回归（无数据库/浏览器依赖）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MOBILE_DOC_STATUS_OPTIONS, MOBILE_DOC_PICK_OPTIONS, MOBILE_DOC_TYPE_OPTIONS,
  filterMobileDocs, isUnfinishedDraftOutbound, pendingOutboundFilter, clearedDocFilter
} from '../src/core/mobileDocumentFilters.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let passed = 0, failed = 0
function check (name, ok, detail = '') {
  if (ok) { passed++; console.log('PASS ' + name) }
  else { failed++; console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')); process.exitCode = 1 }
}
const doc = (id, doc_type, status, extra = {}) => ({ id, doc_type, status, doc_no: `${doc_type}${String(id).padStart(4, '0')}`, partner_name: extra.partner || `客户${id}`, type_label: { RKD: '入库单', CKD: '出库单', DHD: '调货单', PDD: '盘点单' }[doc_type] || doc_type, ...extra })
const docs = [
  doc(1, 'RKD', 'confirmed', { partner: '供应商甲' }),
  doc(2, 'RKD', 'draft', { partner: '供应商甲' }),
  doc(3, 'CKD', 'draft', { partner: '验货超市', allDoneForTest: true }),
  doc(4, 'CKD', 'draft', { partner: '验货超市' }),
  doc(5, 'CKD', 'draft', { partner: '另一家店' }),
  doc(6, 'CKD', 'confirmed', { partner: '验货超市' }),
  doc(7, 'CKD', 'confirmed', { partner: '已确认已拣店' }),
  doc(8, 'CKD', 'suspended', { partner: '悬置店' }),
  doc(9, 'DHD', 'draft', { partner: '调货对象' })
]
// 3=草稿且全部拣完；4=未开始；5=只拣了一部分；6=已确认未拣；7=已确认已全部拣完；8悬置/非CKD无资格
const pickedInfo = new Map([
  [3, { done: 1, pending: 0, total: 1, allDone: true }],
  [5, { done: 1, pending: 1, total: 2, allDone: false }],
  [7, { done: 2, pending: 0, total: 2, allDone: true }]
])
const ids = result => result.map(d => d.id)

check('选项：状态三项、拣货进度已拣货→未拣货相邻且没有“全部”状态', MOBILE_DOC_STATUS_OPTIONS.map(x => x.label).join(',') === '待确认,已确认,悬置' && MOBILE_DOC_PICK_OPTIONS.map(x => x.label).join(',') === '已拣货,未拣货')
check('选项：类型六项完整且出库单=CKD', MOBILE_DOC_TYPE_OPTIONS.map(x => x.label).join(',') === '入库单,出库单,盘点单,盘点调整单,调货单,转换单' && MOBILE_DOC_TYPE_OPTIONS.find(x => x.key === 'CKD')?.label === '出库单')

const cleared = clearedDocFilter()
check('清除返回全空，而不是默认待确认', cleared.status === null && cleared.pick === null && cleared.type === null && cleared.keyword === '')
check('清除后无筛选：全部单据按id倒序，含各状态、各类型', JSON.stringify(ids(filterMobileDocs(docs, { ...cleared, pickedInfo }))) === JSON.stringify([9, 8, 7, 6, 5, 4, 3, 2, 1]))
check('只选已拣货：仅可拣CKD且allDone=true（草稿已拣3、确认已拣7）', JSON.stringify(ids(filterMobileDocs(docs, { pick: 'picked', pickedInfo }))) === JSON.stringify([7, 3]))
check('只选未拣货：可拣CKD中未全部完成（未开始4、部分5、确认未拣6），不把非CKD/悬置叫未拣货，也不含已拣完3/7', JSON.stringify(ids(filterMobileDocs(docs, { pick: 'unpicked', pickedInfo }))) === JSON.stringify([6, 5, 4]))
check('类型筛选：出库单仅CKD全部状态', JSON.stringify(ids(filterMobileDocs(docs, { type: 'CKD', pickedInfo }))) === JSON.stringify([8, 7, 6, 5, 4, 3]))
check('类型筛选与拣货维度正交：已拣货+出库单同picked结果', JSON.stringify(ids(filterMobileDocs(docs, { type: 'CKD', pick: 'picked', pickedInfo }))) === JSON.stringify([7, 3]))
check('待确认+未拣货+出库单=首页未拣完提示口径：4、5；排除已确认/已拣完/悬置/RKD/DHD', JSON.stringify(ids(filterMobileDocs(docs, { ...pendingOutboundFilter(), pickedInfo }))) === JSON.stringify([5, 4]))
check('首页提示计数同口径：草稿CKD未全部完成=3（含部分），已拣完/已确认/悬置均不算', docs.filter(d => isUnfinishedDraftOutbound(d, pickedInfo)).map(d => d.id).join(',') === '4,5' && docs.filter(d => isUnfinishedDraftOutbound(d, new Map())).map(d => d.id).join(',') === '3,4,5')
check('已确认+未拣货：仅已确认未拣6（排除草稿4/5、已拣完7、悬置8）', JSON.stringify(ids(filterMobileDocs(docs, { status: 'confirmed', pick: 'unpicked', pickedInfo }))) === JSON.stringify([6]))
check('仅状态待确认：所有类型草稿', JSON.stringify(ids(filterMobileDocs(docs, { status: 'draft', pickedInfo }))) === JSON.stringify([9, 5, 4, 3, 2]))
check('仅状态已确认/悬置：分别返回正确单据', ids(filterMobileDocs(docs, { status: 'confirmed', pickedInfo })).join(',') === '7,6,1' && ids(filterMobileDocs(docs, { status: 'suspended', pickedInfo })).join(',') === '8')
check('关键字按单号/往来单位/类型名匹配，可与状态/拣货/类型组合', JSON.stringify(ids(filterMobileDocs(docs, { keyword: '另一家', pickedInfo }))) === '[5]' && JSON.stringify(ids(filterMobileDocs(docs, { keyword: 'ckd0006', pickedInfo }))) === '[6]' && JSON.stringify(ids(filterMobileDocs(docs, { keyword: '入库单', pickedInfo }))) === '[2,1]')
const rawSnapshot = JSON.stringify(docs)
const resultObject = filterMobileDocs(docs, { pick: 'picked', pickedInfo: Object.fromEntries(pickedInfo) })
check('对象形态的拣货Map可用且不原地修改源数组', ids(resultObject).join(',') === '7,3' && JSON.stringify(docs) === rawSnapshot)

// 源码契约：DOM 与样式必须体现新交互，避免纯函数通过但页面仍是旧实现。
const mobileDocs = fs.readFileSync(path.join(ROOT, 'src/mobile/MobileDocs.vue'), 'utf8')
const overview = fs.readFileSync(path.join(ROOT, 'src/mobile/MobileOverview.vue'), 'utf8')
const css = fs.readFileSync(path.join(ROOT, 'src/mobile-picking.css'), 'utf8')
check('页面不再出现“全部”筛选按钮/旧内联展开模板', !/>全部<\/button>/.test(mobileDocs) && !/expandedId === d\.id/.test(mobileDocs))
check('清除绑定三维度与关键字；再次点击已选拣货/类型可取消', /const cleared = clearedDocFilter\(\)/.test(mobileDocs) && /pickFilter\.value === key \? null : key/.test(mobileDocs) && /typeFilter\.value === key \? null : key/.test(mobileDocs))
check('单据类型筛选行位于状态/拣货筛选行之后、搜索框之前', mobileDocs.indexOf('aria-label="单据状态与拣货筛选"') < mobileDocs.indexOf('aria-label="单据类型筛选"') && mobileDocs.indexOf('aria-label="单据类型筛选"') < mobileDocs.indexOf('m-doc-search-row'))
check('首页按钮只跳转并带 pendingOutbound，不再 nav 单号', /nav\('docs', \{ pendingOutbound: true \}\)/.test(overview) && !/goUnfinishedOutbound[\s\S]{0,220}goDoc/.test(overview))
check('列表卡片点击只调用openDetail进入独立弹卡；所有详情在dialog内', /@click="openDetail\(d\)"/.test(mobileDocs) && /data-doc-detail-dialog/.test(mobileDocs) && /aria-modal="true"/.test(mobileDocs) && /class="m-doc-detail-scroll"[\s\S]*class="m-doc-detail-foot"/.test(mobileDocs))
check('弹卡样式固定居中浮层、内部可滚动、底部关闭按钮，不改全局桌面样式', /\.m-sheet\.m-doc-detail\s*\{[\s\S]{0,260}display: flex;[\s\S]{0,180}overflow: hidden;/.test(css) && /\.m-doc-detail-scroll\s*\{[\s\S]{0,180}overflow-y: auto;/.test(css) && /\.m-doc-detail-foot\s*\{/.test(css) && /m-doc-type-filters/.test(css))

console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
if (failed) process.exit(1)
