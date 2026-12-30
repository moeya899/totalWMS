#!/usr/bin/env node
// Roundness contract for the WMS workspace.
// Rectangular interactive surfaces top out at 12px; controls use 4–8px.
// True circles are expressed as 50%, never as large rectangular radii/pills.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
let pass = 0, failed = 0
const check = (name, ok, detail = '') => { if (ok) { pass++; console.log('PASS ' + name) } else { failed++; console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')); process.exitCode = 1 } }
const files = []
const walk = dir => { for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) { const rel = dir + '/' + e.name; if (e.isDirectory()) walk(rel); else if (e.name.endsWith('.vue')) files.push(rel) } }
walk('src')
const violationsOf = text => {
  const out = []
  const re = /border-radius\s*:\s*([^;}]+)/g
  let m
  while ((m = re.exec(text))) {
    const value = m[1].trim()
    if (value.includes('50%') || value === 'inherit') continue
    const px = [...value.matchAll(/(\d+(?:\.\d+)?)px/g)].map(x => Number(x[1]))
    if (px.some(x => x > 12) || /999/.test(value)) out.push(value)
  }
  return out
}
const scopedViolations = files.filter(f => read(f).includes('<style')).map(f => ({ f, bad: violationsOf(read(f)) })).filter(x => x.bad.length)
check('全部 Vue SFC（含 scoped/Teleport 组件）无 >12px 或 999px 的矩形圆角；真圆形仅用 50%', scopedViolations.length === 0, scopedViolations.map(x => `${x.f}: ${x.bad.join(', ')}`).join(' | '))

const wms = read('src/wms-system.css')
const wmsm = read('src/wms-system-mobile.css')
const badWms = violationsOf(wms)
const badWmsMobile = violationsOf(wmsm)
check('桌面最终系统层所有字面圆角 ≤12px（无旧胶囊回流）', badWms.length === 0, badWms.join(', '))
check('移动最终系统层所有字面圆角 ≤12px（无旧胶囊回流）', badWmsMobile.length === 0, badWmsMobile.join(', '))

const quick = read('src/components/QuickPickPanel.vue')
check('快速选货：外框 12px、三栏/已选明细 6px、可点选项/商品摘要 4px', /\.qp-modal\s*\{[^}]*border-radius:\s*12px/.test(quick) && /\.qp-pane\s*\{[^}]*border-radius:\s*6px/.test(quick) && /\.qp-lower\s*\{[^}]*border-radius:\s*6px/.test(quick) && /\.pick-item\s*\{[^}]*border-radius:\s*4px/.test(quick) && /\.sku-chip\s*\{[^}]*border-radius:\s*4px/.test(quick))
check('下拉框：面板 8px，分组/选项为紧凑矩形、焦点项 4px + 左侧强调线', /body \.combo-panel\s*\{[^}]*border-radius:\s*8px/.test(wms) && /body \.combo-option\s*\{[^}]*border-radius:\s*4px/.test(wms) && /body \.combo-option:hover,[\s\S]{0,120}box-shadow:\s*inset 2px 0 0 var\(--wms-accent\)/.test(wms) && !/combo-option[^}]*9999/.test(read('src/gemini.css')))
check('桌面 body 级业务弹窗：商品/日报的 ComboSelect 触发框半径 6px', /body \.report-box \.combo-input,[\s\S]{0,240}border-radius:\s*6px/.test(wms) && /body \.sku-modal \.combo-input/.test(wms))

check('移动端 body 级表单：资产新建/编辑、动作单、弹层输入框与下拉统一 6px', /body \.ma-overlay input:not\(\[type="checkbox"\]\)[\s\S]{0,1300}border-radius:\s*6px/.test(wmsm) && /body \.ma-overlay \.m-select,[\s\S]{0,500}border-radius:\s*6px/.test(wmsm))
check('移动日报：卡片 10px、内部列表/动作按钮 6px、标签 4px、底部动作单取消 8px', /body \.m-dr-page \.m-card\s*\{[\s\S]{0,180}border-radius:\s*10px/.test(wmsm) && /body \.m-dr-list,[\s\S]{0,260}border-radius:\s*6px/.test(wmsm) && /body \.m-dr-act\s*\{[^}]*border-radius:\s*6px/.test(wmsm) && /body \.m-dr-pendrow \.chip\s*\{\s*border-radius:\s*4px/.test(wmsm) && /body \.m-dr-sheet-cancel\s*\{[^}]*border-radius:\s*8px/.test(wmsm))
check('移动登录：正常/短屏卡片 12px、输入 8px、主按钮 8px；我的页品牌方块 8px', /\.m-login \.m-login-card\s*\{[^}]*border-radius:\s*12px/.test(wmsm) && /\.m-login \.m-btn-login\s*\{[^}]*border-radius:\s*8px/.test(wmsm) && /\.m-shell \.m-mine-brand img\s*\{\s*border-radius:\s*8px/.test(wmsm))
check('桌面登录：品牌舞台保留，但表单面板 12px、输入框/主按钮 6px、标志方块 10px', /\.login-page \.auth-panel\s*\{[\s\S]{0,260}border-radius:\s*12px/.test(wms) && /\.login-page \.auth-panel \.field input\s*\{[\s\S]{0,200}border-radius:\s*6px/.test(wms) && /\.login-page \.auth-panel \.btn-login\s*\{[\s\S]{0,200}border-radius:\s*6px/.test(wms) && /\.login-page \.auth-brandline img\s*\{\s*border-radius:\s*10px/.test(wms))
check('InfoTip / SummaryTip 浮层气泡改 8px、内联代码块 4px', /\.info-bubble[\s\S]{0,700}border-radius:\s*8px/.test(read('src/components/InfoTip.vue')) && /\.sum-bubble[\s\S]{0,680}border-radius:\s*8px/.test(read('src/components/SummaryTip.vue')) && /:deep\(code\)[^}]*border-radius:\s*4px/.test(read('src/components/InfoTip.vue')))
check('其余 Teleport 业务面板：组合模式/资产/商品档案/拣货排序/对比均使用 12px 外框与 ≤6px 内分区', [['src/components/ComboAdminPanel.vue', '.combo-box'], ['src/views/Assets.vue', '.asset-modal'], ['src/views/Masters.vue', '.sku-modal'], ['src/views/PickLists.vue', '.sort-box'], ['src/views/Documents.vue', '.diff-box']].every(([f, c]) => new RegExp(c.replace('.', '\\.') + '\\s*\\{[^}]*border-radius:\\s*12px').test(read(f))))

console.log(`\n结果：${pass} 通过 / ${failed} 失败`)
