// 资产 UI 字典唯一来源：桌面与移动端只决定布局/是否显示色调，不再各写一份状态值。
export const ASSET_WAREHOUSE = '仓库'
export const ASSET_OUT_REASONS = Object.freeze(['销售', '领用', '报废', '退供', '其他'])
export const ASSET_DOC_TYPE_UI = Object.freeze({
  ZCRK: { label: '资产入库单', cls: 'tag-blue' },
  ZCCK: { label: '资产出库单', cls: 'tag-amber' },
  ZCPD: { label: '资产盘点单', cls: 'tag-purple' }
})
// options: value -> [显示文案, 色调 class]
export const ASSET_PERF_UI = Object.freeze({
  appearance: {
    label: '外观成色', mobileLabel: '外观',
    options: { intact: ['外观完好', 'tag-green'], minor: ['轻微破损', 'tag-amber'], damaged: ['破损', 'tag-red'], severe: ['完全破损', 'tag-red'] }
  },
  func_state: {
    label: '功能状态', mobileLabel: '功能',
    options: { runnable: ['可运行', 'tag-green'], partial: ['部分功能异常', 'tag-amber'], down: ['故障停机', 'tag-red'], unknown: ['未知', 'tag-gray'] }
  },
  inspection: {
    label: '质检', mobileLabel: '质检',
    options: { power: ['仅通电测试', 'tag-amber'], ok: ['性能合格', 'tag-green'], unchecked: ['未质检', 'tag-gray'], unable: ['无法质检', 'tag-red'] }
  },
  accessories: {
    label: '配件', mobileLabel: '配件',
    options: { complete: ['配件完好', 'tag-green'], missing: ['缺失配件', 'tag-amber'] }
  }
})
export const ASSET_PERF_KEYS = Object.freeze(Object.keys(ASSET_PERF_UI))

export function assetPerfLabel (key, value) {
  return (ASSET_PERF_UI[key]?.options[value] || [value || '—'])[0]
}

export function assetPerfTone (key, value) {
  return (ASSET_PERF_UI[key]?.options[value] || ['', 'tag-gray'])[1]
}

// 兼容 <select> 遍历的 { value: label } 形式（移动端复用）
export const ASSET_PERF_VALUES = Object.freeze(Object.fromEntries(ASSET_PERF_KEYS.map(k => [
  k, Object.fromEntries(Object.entries(ASSET_PERF_UI[k].options).map(([v, o]) => [v, o[0]]))
])))
