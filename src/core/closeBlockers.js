// 把关期兜底检查返回的文本阻塞项归类成可扫描、可折叠的待办分组。
// 纯展示层整理：不改变服务端校验结果，未识别的文案统一进入"其他阻塞项"。
export function groupClosingBlockers (blockers = []) {
  const groups = []
  const get = (key, title, desc, tone = 'warning', kind = 'list') => {
    let g = groups.find(x => x.key === key)
    if (!g) { g = { key, title, desc, tone, kind, items: [], action: '' }; groups.push(g) }
    return g
  }
  for (const b of blockers || []) {
    let m
    if ((m = b.match(/^库位「(.+)」缺少已确认的盘点单$/))) {
      get('missing-take', '缺少已确认的盘点单', '每库位恰好一张').items.push({ text: `库位「${m[1]}」`, locName: m[1] })
    } else if ((m = b.match(/^库位「(.+)」存在 (\d+) 张已确认盘点单，应为 1 张$/))) {
      get('multi-take', '已确认盘点单数量不符', '每库位恰好一张').items.push({ text: `库位「${m[1]}」存在 ${m[2]} 张，应为 1 张`, locName: m[1] })
    } else if ((m = b.match(/^单据 (\S+) 仍未确认或悬置$/))) {
      get('draft-docs', '业务单据未结清', '确认或悬置后结账').items.push({ docNo: m[1], text: '未确认或悬置' })
    } else if ((m = b.match(/^盘点单 (\S+) 未确认$/))) {
      get('draft-takes', '盘点单草稿未确认', '确认后方可结账').items.push({ docNo: m[1], text: '未确认' })
    } else if ((m = b.match(/^盘点单 (\S+) 冻结之后仍有 (\d+) 条业务流水，须逐单处理$/))) {
      get('late-ledger', '盘点冻结后仍有业务流水', '逐单处理至账实一致').items.push({ docNo: m[1], text: `冻结后仍有 ${m[2]} 条业务流水` })
    } else if ((m = b.match(/^仍存在待入库\/待出库库存（(.+)（([^（）]+)） @ ([^（）]+)），须先确认或悬置相关单据$/))) {
      const g = get('pools', '存在待入库 / 待出库库存', '需结清相关单据', 'warning', 'pools')
      g.items.push({ name: m[1], code: m[2], loc: m[3] })
      g.action = 'query'
    } else if (b === '无激活期间') {
      get('no-period', '当前无激活期间', '盘点须归属期间', 'info').items.push({ text: '请先确认期间状态' })
    } else {
      get('other', '其他阻塞项', '需逐项核对').items.push({ text: b })
    }
  }
  return groups
}
