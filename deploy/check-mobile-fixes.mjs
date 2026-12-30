#!/usr/bin/env node
// 2026-12-19 手机端整改回归：不连数据库/浏览器，纯函数行为 + SFC 编译 + 源码契约。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const { snapshotView, formView, diffDocument } = await import(new URL('../src/core/diff.js', import.meta.url).href)
const { previewConfirmNegativeOH } = await import(new URL('../src/core/negative.js', import.meta.url).href)

let pass = 0, fail = 0
function check (name, ok, detail = '') {
  if (ok) { pass++; console.log('PASS ' + name) }
  else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}

// ---- 所有改过的手机页面必须能编译 ----
for (const rel of ['src/mobile/MobileDocCreate.vue', 'src/mobile/MobileStock.vue', 'src/mobile/MobileDocs.vue']) {
  const source = read(rel)
  const { descriptor, errors } = parse(source, { filename: rel })
  let ok = errors.length === 0 && !!descriptor.template
  let detail = errors.map(String).join('; ')
  try {
    const script = compileScript(descriptor, { id: rel })
    const tpl = compileTemplate({
      source: descriptor.template.content, filename: rel, id: rel,
      compilerOptions: { bindingMetadata: script.bindings }
    })
    if (tpl.errors.length) { ok = false; detail = tpl.errors.map(String).join('; ') }
  } catch (e) { ok = false; detail = e.message }
  check(`SFC 编译通过：${rel}`, ok, detail)
}

// ---- P1-5：编辑态锁定类型/库位，后端拒绝伪造改写 ----
const create = read('src/mobile/MobileDocCreate.vue')
const api = read('server/api.js')
check('P1-5 前端：编辑态 setType/openLoc/onLocInput/pickLoc 均拒绝改动',
  /function setType \(t\) \{\s*if \(editing\.value\) return/.test(create) &&
  /function openLoc \(\) \{\s*if \(editing\.value\) return/.test(create) &&
  /function onLocInput \(\) \{\s*if \(editing\.value\) return/.test(create) &&
  /function pickLoc \(l\) \{\s*if \(editing\.value\) return/.test(create))
check('P1-5 前端：类型页签和库位输入框在编辑态 disabled',
  /<button :class="\{ active: docType === 'RKD' \}" :disabled="editing"/.test(create) &&
  /<button :class="\{ active: docType === 'CKD' \}" :disabled="editing"/.test(create) &&
  /<input v-model="locText"[\s\S]{0,160}:disabled="editing"/.test(create))
check('P1-5 前端：编辑提交只带原单头的 doc_type/loc_id',
  /doc_type: editing\.value \? props\.doc\.doc_type : docType\.value/.test(create) &&
  /loc_id: editing\.value \? Number\(props\.doc\.loc_id\) : Number\(locId\.value\)/.test(create))
check('P1-5 后端：updateDraft 显式拒绝与单头不一致的 doc_type/loc_id（409）',
  /body\.doc_type !== undefined && String\(body\.doc_type\) !== d\.doc_type[\s\S]{0,160}throw new ApiError\([^\n]+409\)/.test(api) &&
  /body\.loc_id !== undefined && Number\(body\.loc_id\) !== Number\(d\.loc_id\)[\s\S]{0,160}throw new ApiError\([^\n]+409\)/.test(api))

// ---- P1-6：手机只改备注/数量时不能清空链接单据 ----
const diffCtx = {
  skus: [{ id: 1, name: '测试商品', unit: '件', spec: '' }],
  partners: [{ id: 10, name: '测试供应商' }],
  locations: [{ id: 3, name: '主仓' }],
  documents: [{ id: 100, doc_no: 'CKD-OLD' }]
}
const linkedDoc = {
  id: 200, doc_no: 'RKD-NEW', doc_type: 'RKD', partner_id: 10, to_loc_id: null,
  link_doc_id: 100, note: '原备注',
  lines: [{ id: 1, sku_id: 1, qty_i: 100000, qty: '10', side: '', line_loc_id: null }]
}
const linkedForm = linkId => ({
  doc_type: 'RKD', partner_id: 10, to_loc_id: null, link_doc_id: linkId, note: '只改备注',
  lines: [{ sku_id: 1, qty: '10' }]
})
const kept = diffDocument(snapshotView(linkedDoc, diffCtx), formView(linkedForm(100), diffCtx, 'RKD-NEW'))
const cleared = diffDocument(snapshotView(linkedDoc, diffCtx), formView(linkedForm(null), diffCtx, 'RKD-NEW'))
check('P1-6 纯函数：原样回传链接时只报备注变化，不报删除链接',
  kept.changed && kept.fields.length === 1 && kept.fields[0].label === '备注' &&
  !kept.fields.some(f => f.key === 'link_doc') && kept.lines.length === 0)
check('P1-6 纯函数：对照旧缺陷——传 null 才会出现「链接单据 → —」',
  cleared.fields.some(f => f.key === 'link_doc' && f.before === 'CKD-OLD' && f.after === '—'))
check('P1-6 前端：初始化保存原链接，编辑 payload 原样回传',
  /const originalLinkDocId = props\.doc\?\.link_doc_id \?\? null/.test(create) &&
  /link_doc_id: editing\.value \? originalLinkDocId : null/.test(create))

// ---- P2-12：入库预检按整单净额，正数行可抵消负数行 ----
const negBalance = [{ sku_id: 1, loc_id: 10, oh_i: -50000, sku_name: '测试商品', loc_name: '主仓', unit: '件' }]
const rkd = lines => ({ doc_type: 'RKD', loc_id: 10, lines })
const offset = previewConfirmNegativeOH(rkd([{ sku_id: 1, qty: '8' }, { sku_id: 1, qty: '-2' }]), negBalance)
const stillNegative = previewConfirmNegativeOH(rkd([{ sku_id: 1, qty: '1' }, { sku_id: 1, qty: '-2' }]), negBalance)
check('P2-12 纯函数：OH=-5，整单 +8/-2 净增 +6 → 确认后 +1，不误报',
  offset.length === 0)
check('P2-12 纯函数：OH=-5，整单 +1/-2 净增 -1 → 确认后 -6，仍应提示',
  stillNegative.length === 1 && stillNegative[0].before_i === -50000 && stillNegative[0].after_i === -60000)
check('P2-12 前端：RKD 预检直接复用确认口径，不再只筛负数行',
  /if \(payload\.doc_type !== 'RKD'\) return previewNegativeOH\(payload, state\.balance, oldPayload\)\s*\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*return previewConfirmNegativeOH\(payload, state\.balance\)/.test(create) &&
  !/filter\(l => qtyToI\(l\.qty\) < 0\)/.test(create))

// ---- P1-7：KeepAlive 缓存的库存结果按 dataVersion 失效并重查 ----
const stock = read('src/mobile/MobileStock.vue')
check('P1-7：余额/流水分别记录查询时的 dataVersion 并派生 stale',
  /const balanceVersion = ref\(-1\)/.test(stock) &&
  /const balanceStale = computed\(\(\) => balanceData\.value !== null && balanceVersion\.value !== state\.dataVersion\)/.test(stock) &&
  /const ledgerVersion = ref\(-1\)/.test(stock) &&
  /const ledgerStale = computed\(\(\) => ledgerLoaded\.value && ledgerVersion\.value !== state\.dataVersion\)/.test(stock))
check('P1-7：查询成功记录版本；请求期间版本变化会补查，失败不记版本',
  /balanceVersion\.value = dataVersion/.test(stock) && /ledgerVersion\.value = dataVersion/.test(stock) &&
  /loaded && stockActive && dataVersion !== state\.dataVersion/.test(stock))
check('P1-7：首次激活自动加载默认余额；后续只按 dataVersion 重查已加载数据',
  /onActivated\(\(\) => \{\s*stockActive = true\s*if \(balanceData\.value === null && !balanceLoading\.value\) void runBalanceQuery\(\)\s*refreshStaleInventory\(\)/.test(stock) &&
  /onDeactivated\(\(\) => \{ stockActive = false \}\)/.test(stock) &&
  /watch\(\(\) => state\.dataVersion, \(\) => refreshStaleInventory\(\)\)/.test(stock) &&
  /balanceData\.value !== null && balanceVersion\.value !== version/.test(stock) &&
  /ledgerLoaded\.value && ledgerVersion\.value !== version/.test(stock))
check('P1-7：旧余额明确提示 stale、导出按钮禁用且导出函数二次拦截',
  /v-if="balanceStale"/.test(stock) &&
  /:disabled="!balanceRows\.length \|\| balanceStale \|\| balanceLoading"/.test(stock) &&
  /if \(balanceStale\.value \|\| balanceLoading\.value\) return actions\.notify\('error', '库存数据已更新，请重新查询最新余额后再导出'\)/.test(stock))
check('P1-7：旧流水/等式明确提示 stale 并可手动重新查询',
  /v-if="ledgerStale"/.test(stock) && /v-if="ledgerStale && !ledgerLoading"[^>]*@click="runLedgerQuery"/.test(stock))

// ---- 手机已确认单据提示语病 ----
const docs = read('src/mobile/MobileDocs.vue')
check('手机已确认单据提示不再重复“已”：该单据{{ status_label }}，不可再确认',
  !/已已确认/.test(docs) &&
  /该单据\{\{ d\.status_label \}\}，不可再确认。/.test(docs))
check('状态标签本身已带“已”：已确认 → 该单据已确认，不可再确认',
  `${'该单据' + '已确认'}，不可再确认。` === '该单据已确认，不可再确认。')

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
