#!/usr/bin/env node
// v1.0.68 弹窗居中化回归：禁止任何贴边抽屉；资产单据 ↔ 资产卡片支持嵌套置顶。无数据库、无外网。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
let pass = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('PASS ' + name) } else { console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')); process.exitCode = 1 }
}
const docs = read('src/views/Documents.vue')
const assets = read('src/views/Assets.vue')
const combo = read('src/components/ComboAdminPanel.vue')
const desktopLegacy = read('src/styles.css')
const desktop = read('src/mistral.css')
const mobileLegacy = read('src/mobile.css')
const mobileSkin = read('src/mistral-mobile.css')

// ---------- 1. 代码库内不再有贴边抽屉 ----------
const vueFiles = []
;(function walk (dir) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = dir + '/' + e.name
    if (e.isDirectory()) walk(rel)
    else if (rel.endsWith('.vue')) vueFiles.push(rel)
  }
})('src')
const drawerMarkup = []
const drawerScript = []
for (const f of vueFiles) {
  const s = read(f)
  if (/class="[^"]*\bdrawer(-\w+)?\b/.test(s)) drawerMarkup.push(f)
  if (/drawerWidth|startResize|resetDrawerWidth|wms_drawer_width|drawer-resize/.test(s)) drawerScript.push(f)
}
check('全代码库：没有任何 Vue 模板再使用 .drawer / .drawer-* 贴边抽屉类', drawerMarkup.length === 0, drawerMarkup.join(', '))
check('全代码库：单据宽度拖拽状态 / wms_drawer_width 持久化 / drawer-resize 已全部删除', drawerScript.length === 0, drawerScript.join(', '))
const edgeCss = []
for (const [name, css] of [['styles.css', desktopLegacy], ['mistral.css', desktop], ['mobile.css', mobileLegacy], ['mistral-mobile.css', mobileSkin]]) {
  if (/\.drawer(?:\b|-)/.test(css)) edgeCss.push(name + '(.drawer*)')
  for (const m of css.matchAll(/(\.m-(?:dr-)?sheet)\s*\{([^}]*)\}/g)) {
    const body = m[2]
    const centered = /position:\s*fixed/.test(body) && /top:\s*50%/.test(body) && /left:\s*50%/.test(body) && /transform:\s*translate\(-50%,\s*-50%\)/.test(body) && !/(?:^|;)\s*(?:right|bottom):\s*0\b/.test(body)
    if (!centered) edgeCss.push(name + ' ' + m[1])
  }
}
check('样式层：桌面包不再定义 .drawer*；全部移动端动作面板 .m-sheet / .m-dr-sheet 已改为 fixed + 50%/50% + translate(-50%,-50%)，无 bottom:0', edgeCss.length === 0, edgeCss.join(', '))
check('商品组合编辑弹窗底栏同步改用 .cd-foot，不再依赖已删除的 .drawer-foot', /class="cd-foot"/.test(combo) && !/class="drawer-foot"/.test(combo))

// ---------- 2. 单据：新建 / 编辑 / 详情均为居中弹窗 ----------
check('Documents：新建/编辑表单与详情均使用 .center-dialog（doc-editor-dialog / doc-detail-dialog），并带 dialog 语义',
  /<div class="center-dialog doc-editor-dialog" role="dialog" aria-modal="true"/.test(docs) &&
  /<div class="center-dialog doc-detail-dialog" role="dialog" aria-modal="true" aria-label="单据详情">/.test(docs) &&
  /class="cd-head"/.test(docs) && /class="cd-body"/.test(docs) && /class="cd-foot"/.test(docs))
check('Documents：去掉「拖动左边缘可调宽度」提示与拖拽把手', !/拖动左边缘可调宽度/.test(docs) && !/dblclick="resetDrawerWidth"/.test(docs))
check('Documents：加行自动滚动与校验定位跟随新类名 .cd-body / .center-dialog', /closest\('\.cd-body'\)/.test(docs) && /querySelector\('\.center-dialog \.invalid'\)/.test(docs))

// ---------- 3. 资产：卡片与单据详情居中 + 嵌套永远在前的层级栈 ----------
check('Assets：资产卡片与单据详情都改为 .center-dialog（asset-card-dialog / asset-doc-dialog）并带 dialog 语义',
  /<div class="center-dialog asset-card-dialog"[^>]*role="dialog" aria-modal="true" aria-label="资产卡片">/.test(assets) &&
  /<div class="center-dialog asset-doc-dialog"[^>]*role="dialog" aria-modal="true" aria-label="单据详情">/.test(assets) &&
  /class="cd-head"/.test(assets) && /class="cd-body"/.test(assets) && /class="cd-foot"/.test(assets))
check('Assets：面板与遮罩都按自身 key 是否栈顶绑定 layer-front；两个弹窗保持独立可叠加打开',
  /class="mask asset-layer-mask" :class="\{ 'layer-front': isFrontAssetLayer\('card'\) \}"/.test(assets) &&
  /class="center-dialog asset-card-dialog" :class="\{ 'layer-front': isFrontAssetLayer\('card'\) \}"/.test(assets) &&
  /class="mask asset-layer-mask" :class="\{ 'layer-front': isFrontAssetLayer\('doc'\) \}"/.test(assets) &&
  /class="center-dialog asset-doc-dialog" :class="\{ 'layer-front': isFrontAssetLayer\('doc'\) \}"/.test(assets))
const raise = assets.match(/function raiseAssetLayer \(key\) \{([\s\S]*?)\n\}/)?.[1] || ''
const drop = assets.match(/function dropAssetLayer \(key\) \{([\s\S]*?)\n\}/)?.[1] || ''
check('Assets：层级栈后进先出——打开/点击链接把 key 移到末尾（最前），关闭移除后下层自动成为最前',
  /assetLayerStack = ref\(\[\]\)/.test(assets) &&
  /\.\.\.assetLayerStack\.value\.filter\(k => k !== key\), key/.test(raise) &&
  /assetLayerStack\.value\.filter\(k => k !== key\)/.test(drop) &&
  /assetLayerStack\.value\[assetLayerStack\.value\.length - 1\] === key/.test(assets))
const openCardFn = assets.match(/function openCard \(id\) \{([\s\S]*?)\n\}/)?.[1] || ''
const openDocFn = assets.match(/function openDocDetail \(id\) \{([\s\S]*?)\n\}/)?.[1] || ''
check('Assets：openCard 抬高 card 层；openDocDetail 抬高 doc 层。单据里点资产 → 卡片在单据前；卡片里点单号 → 单据在卡片前',
  /raiseAssetLayer\('card'\)/.test(openCardFn) && /raiseAssetLayer\('doc'\)/.test(openDocFn) &&
  /dropAssetLayer\('card'\)/.test(assets.match(/function closeCard \(\) \{([^\n]*)\}/)?.[1] || '') &&
  /dropAssetLayer\('doc'\)/.test(assets.match(/function closeDocDetail \(\) \{([^\n]*)\}/)?.[1] || '') &&
  /@click="openDocDetail\(t\.docId\)"/.test(assets) && /@click="openCard\(l\.asset_id\)"/.test(assets))
const cd = desktop.match(/\.center-dialog\s*\{([^}]*)\}/)?.[1] || ''
check('样式：.center-dialog 固定屏幕正中（top/left 50% + translate -50%,-50%），不再贴右/贴左/贴底',
  /position:\s*fixed;\s*top:\s*50%;\s*left:\s*50%;\s*transform:\s*translate\(-50%,\s*-50%\)/.test(cd) &&
  !/\bright:\s*0\b/.test(cd) && !/\bbottom:\s*0\b/.test(cd) && /border-radius:\s*16px/.test(cd) && /overflow:\s*hidden/.test(cd))
check('样式：弹窗正文独立滚动（min-height:0 + overflow:auto），头尾固定，尺寸受视口限制',
  /\.cd-body\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;[^}]*overflow:\s*auto/.test(desktop) &&
  /\.cd-head\s*\{[^}]*flex:\s*0 0 auto/.test(desktop) && /\.cd-foot\s*\{[^}]*flex:\s*0 0 auto/.test(desktop) &&
  /width:\s*min\(var\(--dialog-w, 960px\), calc\(100vw - 48px\)\)/.test(cd))
check('样式：嵌套层级——前景面板 z=+3、前景遮罩 z=+2，均高于下层弹窗的 z=+1；照片查看器/全局确认窗仍在更上层',
  /\.center-dialog\.layer-front\s*\{\s*--layer-z:\s*calc\(var\(--z-modal-mask\) \+ 3\)/.test(desktop) &&
  /\.mask\.layer-front\s*\{\s*z-index:\s*calc\(var\(--z-modal-mask\) \+ 2\)/.test(desktop) &&
  /z-index:\s*var\(--layer-z,\s*calc\(var\(--z-modal-mask\) \+ 1\)\)/.test(cd) &&
  /\.photo-viewer\s*\{[^}]*z-index:\s*calc\(var\(--z-modal-mask\) \+ 6\)/.test(assets))
check('样式：单据编辑器宽 1080px 固定高度上限、详情 960px、资产卡片 760px、资产单据 820px；窄屏自适应',
  /\.doc-editor-dialog\s*\{\s*--dialog-w:\s*1080px;/.test(desktop) &&
  /\.doc-detail-dialog\s*\{\s*--dialog-w:\s*960px;/.test(desktop) &&
  /\.asset-card-dialog\s*\{\s*--dialog-w:\s*760px;/.test(desktop) &&
  /\.asset-doc-dialog\s*\{\s*--dialog-w:\s*820px;/.test(desktop))

console.log(`\n${pass} passed, failures: ${process.exitCode ? 1 : 0}`)
