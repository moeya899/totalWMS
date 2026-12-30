// 说明文字收敛回归：规则帮助只放在就近的 InfoTip（或必要的即时机密/格式提示），
// 不再重新塞回下拉弹层、常显说明条或已废弃的 HintBar。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const exists = rel => fs.existsSync(path.join(ROOT, rel))
let passed = 0, failed = 0
function check (name, ok) {
  if (ok) { passed++; console.log('  PASS ' + name) } else { failed++; console.log('  FAIL ' + name) }
}
function walk (dir, out = []) {
  for (const ent of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = dir + '/' + ent.name
    if (ent.isDirectory()) walk(rel, out)
    else if (ent.name.endsWith('.vue')) out.push(rel)
  }
  return out
}

const vueFiles = walk('src')
const allVue = vueFiles.map(read).join('\n')
const combo = read('src/components/ComboSelect.vue')
const infoTip = read('src/components/InfoTip.vue')
const docs = read('src/views/Documents.vue')
const styles = read('src/styles.css') + '\n' + read('src/mistral.css')

console.log('=== 说明文字收敛回归 ===')
check('下拉组件不再提供 tip 属性或弹层说明区',
  !/tip\s*:\s*\{\s*type:\s*String/.test(combo) && !/combo-tip|按「\$\{query\}」联想/.test(combo))
check('全站没有遗留的 tip / :tip 下拉说明属性', !/\s:?tip="/.test(allVue))
check('全站没有 combo-tip 帮助条或 notice-dismiss 可关闭说明条',
  !/combo-tip|notice-dismiss/.test(styles) && !/combo-tip|notice-dismiss/.test(allVue))
check('旧 HintBar 组件及其引用已移除', !exists('src/components/HintBar.vue') && !/HintBar/.test(allVue))

check('新建单据「商品名称」表头旁有 i 提示，承载原跨类别联想规则',
  /<th[^>]*>商品名称<InfoTip[^>]*>不输入时只列所选类别的商品；直接输入编码 \/ 名称可跨类别联想。<\/InfoTip><\/th>/.test(docs))
check('下拉仍按输入切换检索范围：空输入用类别候选，输入后用跨类别全集',
  /const base = q \? \(props\.searchOptions \|\| props\.options\) : props\.options/.test(combo))
check('下拉只保留选项 / 分组 / 空态，不再渲染说明行',
  /class="combo-list"/.test(combo) && /class="combo-empty"/.test(combo) && !/class="combo-tip"/.test(combo))

check('InfoTip 触屏可点按固定，并有放大的可点区域',
  /@click\.stop="toggle"/.test(infoTip) && /@media \(hover: none\) and \(pointer: coarse\)/.test(infoTip) && /touch-action: manipulation/.test(infoTip))
check('InfoTip 气泡使用 role=tooltip，并通过 aria-describedby 关联触发点',
  /role="tooltip"/.test(infoTip) && /:aria-describedby="visible \? bubbleId : undefined"/.test(infoTip) && /aria-expanded/.test(infoTip))

// 规则必须继续可查：改成 i 不等于删掉业务口径。
const ruleChecks = [
  ['Dashboard.vue', '可支配量 = 可用库存 + 待入库数量'],
  ['Dashboard.vue', '补货入库确认后自动转正'],
  ['StockMonitor.vue', '监控阈值是配置，不是库存'],
  ['Stocktakes.vue', '调整后可用库存 = 实盘数'],
  ['Stocktakes.vue', '已在盘点单上的商品不会出现在候选中'],
  ['Assets.vue', '卡片只记一条资产'],
  ['Masters.vue', '父级本身也能再有父'],
  ['Periods.vue', '期初冻结后不再改写'],
  ['Logs.vue', '始终保留最新一份'],
  ['DailyReportDialog.vue', '合并后日期取该客户最早的单据'],
  ['MobileDailyReport.vue', '默认同客户合并'],
  ['MobileAssets.vue', '数量均为正数，方向看业务类型'],
  ['App.vue', '不能为重复字符或账号名']
]
for (const [file, phrase] of ruleChecks) {
  const src = vueFiles.map(f => [f, read(f)]).find(([f]) => f.endsWith('/' + file))?.[1] || ''
  check(`${file} 保留规则：${phrase}`, src.includes(phrase))
}

// 必须常显的短反馈不能被误收进气泡。
check('保留观察者只读的即时提示', /当前为观察者账号/.test(read('src/mobile/MobileDocs.vue')))
check('保留冻结库位的提交前错误提示', /已生成盘点单并冻结/.test(docs))
check('保留盘点粘贴的即时格式指示', /从 Excel 复制两列/.test(read('src/views/Stocktakes.vue')))
check('保留改密时「当前账号仍在使用初始或重置密码」的拦截原因', /当前账号仍在使用初始或重置密码/.test(read('src/App.vue')))

// 旧的常显口号式/重复说明不能回归。
const removed = [
  ['src/views/Documents.vue', 'tip="不输入时只列所选类别'],
  ['src/views/Assets.vue', '合并行不渲染操作按钮'],
  ['src/views/Periods.vue', '因此<b>不提供补录</b>'],
  ['src/components/QuickPickPanel.vue', '全程点击 + 少量输入'],
  ['src/components/DocDetailPanel.vue', '此处为只读速览'],
  ['src/components/DailyReportDialog.vue', '已经准备好货品'],
  ['src/mobile/MobileStock.vue', '按需从服务器获取最新库存余额']
]
for (const [file, phrase] of removed) check(`${file} 不再常显：${phrase}`, !read(file).includes(phrase))

console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
if (failed) process.exit(1)
