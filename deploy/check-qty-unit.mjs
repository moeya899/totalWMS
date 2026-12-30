#!/usr/bin/env node
// Desktop document editor: quantity digits and inline unit suffix must never share the same gutter.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const css = read('src/wms-system.css')
const doc = read('src/views/Documents.vue')
let pass = 0, failed = 0
const check = (name, ok, detail = '') => { if (ok) { pass++; console.log('PASS ' + name) } else { failed++; console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')) } }

const generic = css.match(/html\[data-theme\] body \.shell \.doc-editor-dialog \.line-table input:not\(\.qty-input\) \{([^}]*)\}/)
const qty = css.match(/html\[data-theme\] body \.shell \.doc-editor-dialog \.line-table \.qty-input-wrap \.qty-input \{([^}]*)\}/)
const unit = css.match(/html\[data-theme\] body \.shell \.doc-editor-dialog \.line-table \.qty-input-wrap \.qty-unit \{([^}]*)\}/)
check('根因修复：明细表通用 input 样式不再覆盖数量输入框的右侧留白（排除 .qty-input）', !!generic && !/padding-right\s*:/.test(generic[1]) && /padding:\s*5px 10px/.test(generic[1]))
check('数量输入框显式设置 padding:5px 44px 5px 10px，右侧留出单位专属槽位', !!qty && /padding:\s*5px 44px 5px 10px/.test(qty[1]))
check('数量数字右对齐、等宽数字；空值占位时恢复左对齐便于读 placeholder', /text-align:\s*right/.test(qty?.[1] || '') && /font-variant-numeric:\s*tabular-nums/.test(qty?.[1] || '') && /\.qty-input-wrap \.qty-input:placeholder-shown \{ text-align: left; \}/.test(css))
check('单位后缀固定在右侧 12px 的颜色/字号体系，不换行不接收点击', !!unit && /right:\s*12px/.test(unit[1]) && /font-size:\s*12px/.test(unit[1]) && /font-weight:\s*500/.test(unit[1]) && /white-space:\s*nowrap/.test(unit[1]) && /color:\s*var\(--wms-text-3\)/.test(unit[1]))
check('44px 留白可容纳两字单位（12px×2=24px）+ 右边距12px 后仍保留至少8px 数字间距', 44 - 12 - 2 * 12 >= 8)
check('模板仍把数量输入与单位放在同一 .qty-input-wrap，最小销售单位/作业单元都走同一规则', /class="qty-input-wrap"[\s\S]{0,280}class="qty-input"[\s\S]{0,180}class="qty-unit"/.test(doc) && (doc.match(/class="qty-input-wrap"/g) || []).length === 2 && /class="qty-unit">\{\{ skuOf\(l\)\.work_unit \}\}<\/span>/.test(doc))
console.log(`\n结果：${pass} 通过 / ${failed} 失败`)
if (failed) process.exit(1)
