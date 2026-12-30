// 资产名称缩写：前后端共用一份实现。
// 以前 server/asset.js 的 abbrOfName 与 Assets.vue / MobileAssets.vue 的 abbrPreview 各抄一份拼音区间表，
// 改一处漏两处，前端预览的缩写就会和后端真实生成的资产编号对不上。
// 口径（与演示站一致）：取名称前 3 个字符；英文字母转大写、数字原样、汉字取拼音首字母（Intl 拼音区间法）。
const PY_BOUNDS = [
  ['a', '阿'], ['b', '八'], ['c', '擦'], ['d', '搭'], ['e', '蛾'], ['f', '发'], ['g', '旮'],
  ['h', '哈'], ['j', '击'], ['k', '喀'], ['l', '垃'], ['m', '妈'], ['n', '拿'], ['o', '哦'],
  ['p', '啪'], ['q', '七'], ['r', '然'], ['s', '撒'], ['t', '塌'], ['w', '挖'], ['x', '夕'],
  ['y', '丫'], ['z', '匝']
]

let pyCollator = null
function getCollator () {
  if (pyCollator === null) {
    try {
      pyCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { sensitivity: 'base' })
    } catch {
      // 极少数无 ICU 拼音数据的运行环境：不抛错，缩写退化为空串
      pyCollator = false
    }
  }
  return pyCollator || null
}

export function abbrOfName (name) {
  const coll = getCollator()
  if (!coll) return ''
  return [...String(name || '').trim()].slice(0, 3).map(ch => {
    if (/[A-Za-z]/.test(ch)) return ch.toUpperCase()
    if (/[0-9]/.test(ch)) return ch
    let letter = ''
    for (const [l, anchor] of PY_BOUNDS) {
      if (coll.compare(anchor, ch) <= 0) letter = l
      else break
    }
    return letter ? letter.toUpperCase() : ''
  }).join('')
}