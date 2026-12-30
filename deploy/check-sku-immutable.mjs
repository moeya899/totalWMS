#!/usr/bin/env node
// 2026-12-25 商品资料规则回归：仅编码永久锁定；其余字段可编辑并写入更改记录；无数据库、无真实外网。
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
let pass = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('PASS ' + name) } else { console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')); process.exitCode = 1 }
}
const api = read('server/api.js')
const masters = read('src/views/Masters.vue')
const storeSrc = read('src/stores/useApp.js')
const appSrc = read('src/App.vue')
const css = read('src/mistral.css')

const fnStart = api.indexOf('async function updateSku (')
const fnEnd = api.indexOf('\n/**', fnStart)
const fn = fnStart >= 0 ? api.slice(fnStart, fnEnd < 0 ? undefined : fnEnd) : ''
const sqlStart = fn.indexOf("await run('UPDATE skus SET")
const sqlEnd = fn.indexOf('await setParentIds', sqlStart)
const updateSql = sqlStart >= 0 && sqlEnd > sqlStart ? fn.slice(sqlStart, sqlEnd) : ''

check('后端：updateSku 存在且先锁行再校验', /SELECT \* FROM skus WHERE id = \? FOR UPDATE/.test(fn) && fn.indexOf('FOR UPDATE') < fn.indexOf("has('code')"))
check('后端：只锁定编码——手改 code 409 拒绝，名称/规格/类别/单位/比例均可写',
  /if \(has\('code'\) && norm\(body\.code\) !== codeBefore\)/.test(fn) && /商品编码一经创建不可更改/.test(fn) && /,\s*409\s*\)/.test(fn) &&
  /has\('name'\) \? norm\(body\.name\)/.test(fn) && /has\('spec'\) \? norm\(body\.spec\)/.test(fn) && /has\('category_id'\)/.test(fn) &&
  !/frozenChanged/.test(fn) && !/不能修改最小销售单元、作业单元或换算比例/.test(fn) && !/EXISTS \(SELECT 1 FROM doc_lines/.test(fn))
check('后端：UPDATE 写入名称/规格/类别/单位三件套/父级，唯独不写 code',
  /UPDATE skus SET name = \?, spec = \?, category_id = \?, unit = \?, work_unit = \?, pack_ratio = \?, parent_id = \? WHERE id = \?/.test(updateSql) &&
  !/\bcode\s*=/.test(updateSql))
check('后端：名称+规格唯一性仍校验（排除自身），且实际变化才写入 sku_change_log',
  /SELECT id FROM skus WHERE name = \? AND spec = \? AND id <> \?/.test(fn) && /同名同规格商品已存在/.test(fn) &&
  /if \(changes\.length\) await recordSkuChange\(skuId, user, changes\)/.test(fn))
check('后端：更改记录含改动人 / 时间 / 激活期间 / 逐项内容，且提供管理员查询接口',
  /INSERT INTO sku_change_log \(sku_id, changed_at, actor_username, actor_name, period_id, period_seq, changes, summary\)/.test(api) &&
  /period_label: r\.period_seq == null \? '无激活期间' : `第 \$\{Number\(r\.period_seq\)\} 期`/.test(api) &&
  /adminGetPatterns = \[\/\^\\\/api\\\/masters\\\/sku\\\/\\d\+\\\/history\$\/\]/.test(api) &&
  /CREATE TABLE IF NOT EXISTS sku_change_log/.test(read('server/schema.postgres.sql')))
check('后端：父级可在任何时候修改；省略父级参数时保持原父级（不误清空）',
  /has\('parent_ids'\) \|\| has\('parent_id'\)/.test(fn) && /await parentIdsOf\(skuId\)/.test(fn) &&
  /await resolveParentIds\(body\.parent_ids \?\? body\.parent_id, skuId\)/.test(fn))
check('前端：编辑时只有编码禁用；名称/规格/类别/最小销售单元/作业单元/换算比例全部可编辑',
  /v-model="sku\.code" :disabled="editingId != null"/.test(masters) &&
  /v-model="sku\.name" placeholder="如 酸奶"/.test(masters) &&
  /v-model="sku\.spec" placeholder="如 200ml\*12盒"/.test(masters) &&
  /<ComboSelect v-model="sku\.category_id" :options="categoryOptions" placeholder="未分类"/.test(masters) &&
  /v-model="sku\.unit" placeholder=/.test(masters) && /v-model="sku\.work_unit" placeholder=/.test(masters) && /v-model="sku\.pack_ratio" placeholder=/.test(masters) &&
  !/skuUnitLocked/.test(masters) && !/v-model="sku\.(name|spec|unit|work_unit|pack_ratio)"[^>]*:disabled/.test(masters))
check('前端：saveSku 编辑分支只兜底编码，payload 提交全部可编辑字段（不含 code）',
  /商品编码一经创建不可更改；名称、规格、类别、单位等其他资料可直接编辑/.test(masters) &&
  /const payload = isEdit\s*\? \{[\s\S]{0,260}name: norm\(sku\.name\)[\s\S]{0,260}spec: norm\(sku\.spec\)[\s\S]{0,260}unit: unitVal[\s\S]{0,260}category_id: sku\.category_id[\s\S]{0,260}parent_ids: parentIds[\s\S]{0,40}\}/.test(masters) &&
  !/\.\.\.rest/.test(masters))
check('前端：编辑对话框底部有更改记录时间线（改动人 / 时间 / 期间 / 前后内容）',
  /class="sku-history"/.test(masters) && /skuHistoryLoading/.test(masters) && /h\.actor_name/.test(masters) && /h\.changed_at_text/.test(masters) && /h\.period_label/.test(masters) &&
  /sku-history-old/.test(masters) && /sku-history-new/.test(masters) && /skuHistory: id => request\('GET', `\/masters\/sku\/\$\{Number\(id\)\}\/history`\)/.test(read('src/api/index.js')))
check('前端：新增确认弹窗仍为红色强警示，文案只强调编码不可更改并说明其余字段可改留痕',
  /title: '重要提示：商品编码创建后不可更改'/.test(masters) &&
  /只有「编码」永久锁定、不可修改/.test(masters) &&
  /severity: 'warning'/.test(masters) && /red: true/.test(masters) &&
  /const ack = await actions\.confirmDialog\(\{[\s\S]{0,900}red: true[\s\S]{0,120}\}\)\s*\n\s*if \(!ack\) return\s*\n\s*const nameForMsg = payload\.name\s*\n\s*const out = await actions\.createMaster\('skus', payload\)/.test(masters))
check('前端：旧的三字段可改 / 全字段更正文案已清除',
  !/仍可修改编码、名称、规格、类别/.test(masters) && !/全字段编辑/.test(masters) &&
  !/改名后历史单据会同步显示新名称/.test(masters) && !/录入错误请用「编辑」更正/.test(masters))
check('弹窗通道：store 透传 red；App 加 red-bg 类并识别为 alertdialog；CSS 红底白字',
  /red: !!opts\.red/.test(storeSrc) && /'red-bg': state\.dialog\.red/.test(appSrc) &&
  /state\.dialog\.red \? 'alertdialog'/.test(appSrc) &&
  /\.confirm-box\.red-bg \{[^}]*background: #b42318;[^}]*color: #fff/.test(css))

// 行为契约：真实加载 store，确认 red 选项被保留且默认 false。
const { state, actions } = await import(new URL('../src/stores/useApp.js?sku-immutable=' + Date.now(), import.meta.url).href)
const pRed = actions.confirmDialog({ title: '重要提示', message: '测试', red: true, severity: 'warning' })
assert.equal(state.dialog.red, true)
assert.equal(state.dialog.severity, 'warning')
actions.resolveDialog(false)
assert.equal(await pRed, false)
const pPlain = actions.confirmDialog({ title: '普通确认' })
assert.equal(state.dialog.red, false)
assert.equal(state.dialog.severity, 'prompt')
actions.resolveDialog(true)
assert.equal(await pPlain, true)
pass++
console.log('PASS store 行为：red 选项透传且默认 false')

console.log(`\n${pass} passed, failures: ${process.exitCode ? 1 : 0}`)
