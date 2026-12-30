<script setup>
// 基础资料批量导入面板（v0.12）：五类资料共用，kind 由父级按当前二级菜单传入。
// 下载模板 / 导出 / 上传 / 粘贴 / 预览 / 确认导入 都在本组件内闭环。
import { ref, computed, onBeforeUnmount } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import { downloadBytes, readFileBytes } from '../api/index.js'
import { businessNowIso, businessDateKey } from '../core/time.js'
import {
  MASTER_IMPORT_DEFS, buildMasterWorkbook, masterMatrixToRows,
  normalizeMasterImport, workbookToBytes, textToMatrix
} from '../core/excel.js'
// 外部上传的工作簿：主线程只做大小预检与文件读取，原始字节 transfer 给 Worker，
// 由 Worker 内的 SheetJS 解析并规范化；主线程收到的只有纯字符串矩阵。
import { parseMasterImportFile, EXCEL_IMPORT_MAX_MB } from '../core/excelImport.js'
import InfoTip from './InfoTip.vue'

const props = defineProps({ kind: { type: String, required: true } })
const def = computed(() => MASTER_IMPORT_DEFS[props.kind] || { label: props.kind, sheet: '导入' })

const rows = ref([])
const source = ref('')
const pasted = ref('')
const busyFile = ref(false)
const result = ref(null)
const fileEl = ref(null)
// 每次选择文件 / 清空 / 卸载都会推进序号并中止上一次解析，确保迟到的 Worker 结果不会写回界面
let importSeq = 0
let importAbort = null

const parsed = computed(() => normalizeMasterImport(props.kind, rows.value, state))
const canSubmit = computed(() => isAdmin.value && rows.value.length > 0 && parsed.value.errors.length === 0 && !state.busy)

async function downloadTemplate () {
  try {
    const wb = buildMasterWorkbook(props.kind, state)
    await downloadBytes(workbookToBytes(wb), `${def.value.label}导入模板.xlsx`)
    actions.notify('ok', `${def.value.label}模板已下载：含填写说明、${def.value.sheet}页与现有对照页`)
  } catch (e) {
    actions.notify('error', `下载模板失败：${e?.message || '未知错误'}`)
  }
}
async function exportAll () {
  try {
    const generatedAt = businessNowIso()
    const wb = buildMasterWorkbook(props.kind, state, { exported: true, generatedAt })
    const stamp = businessDateKey(generatedAt)
    await downloadBytes(workbookToBytes(wb), `${def.value.label}导出-${stamp}.xlsx`)
    actions.notify('ok', `已导出 ${def.value.label}（填写说明 / 导入页 / 现有对照页；导入页保持空白可填写）`)
  } catch (e) {
    actions.notify('error', `导出失败：${e?.message || '未知错误'}`)
  }
}

function setMatrix (matrix, src) {
  const { headers, rows: rr } = matrixToRowsWithCheck(matrix)
  if (!rr) return
  rows.value = rr
  source.value = src
  result.value = null
  actions.notify('ok', `已解析 ${rr.length} 行${def.value.label}，来自：${src}`)
}
function matrixToRowsWithCheck (matrix) {
  const defCols = def.value
  const hi = matrix.findIndex(r => String(r[0] ?? '').trim() === '编码' && String(r[1] ?? '').trim() === '名称')
  const headers = hi >= 0 ? matrix[hi].map(x => String(x ?? '').trim()) : []
  if (!headers.includes('编码') || !headers.includes('名称')) {
    actions.notify('error', `未找到「编码 / 名称」表头，请用「${defCols.sheet}」页或连同表头一起粘贴`)
    return { rows: null }
  }
  const parsedRows = masterMatrixToRows(matrix, props.kind)
  if (!parsedRows.rows.length) { actions.notify('error', '没有解析到数据行（# 开头的示例行会被跳过）'); return { rows: null } }
  return { rows: parsedRows.rows }
}
function parsePaste () { setMatrix(textToMatrix(pasted.value), '复制粘贴') }
function cancelPendingImport () {
  importSeq++
  if (importAbort) {
    const ctrl = importAbort
    importAbort = null
    ctrl.abort()
  }
}
async function onFile (e) {
  const input = e.target
  const f = input?.files?.[0]
  if (!f) return
  cancelPendingImport()
  const seq = importSeq
  const ctrl = new AbortController()
  importAbort = ctrl
  busyFile.value = true
  try {
    // 大小上限在 readFileBytes 之前检查；解析在独立 Worker 中执行，超时 / 取消即 terminate
    const matrix = await parseMasterImportFile(f, props.kind, { readBytes: readFileBytes, signal: ctrl.signal })
    if (seq !== importSeq) return
    setMatrix(matrix, f.name)
  } catch (err) {
    if (seq === importSeq && err?.code !== 'ABORTED') actions.notify('error', '文件解析失败：' + (err?.message || String(err)))
  } finally {
    if (seq === importSeq) {
      importAbort = null
      busyFile.value = false
      if (input) input.value = ''
    }
  }
}
function clearAll () {
  cancelPendingImport()
  busyFile.value = false
  if (fileEl.value) fileEl.value.value = ''
  rows.value = []; source.value = ''; result.value = null; pasted.value = ''
}
onBeforeUnmount(cancelPendingImport)

async function doImport () {
  if (!canSubmit.value) return
  const yes = await actions.confirmDialog({
    title: `确认导入 ${rows.value.length} 条${def.value.label}？`, danger: true,
    message: '编码和名称均不能与系统现有资料冲突；所有行在一个事务里写入，任一行不合法则整批回滚。导入只新增，不修改、不删除现有资料。',
    detail: [
      `${rows.value.length} 行全部通过校验：编码 / 名称均无占用、批内无重复`,
      '类别 / 商品默认排在末尾，导入后可在列表里按住行首手柄拖动调整顺序',
      '导入只允许管理员操作，动作会写入审计日志'
    ],
    confirmText: '确认导入', cancelText: '返回检查'
  })
  if (!yes) return
  const out = await actions.importMasters(props.kind, parsed.value.items)
  if (out) {
    result.value = out
    rows.value = []; source.value = ''; pasted.value = ''
  }
}
</script>

<template>
  <div class="master-import">
    <div class="row" style="flex-wrap:wrap;gap:8px">
      <button class="btn small" @click="downloadTemplate">下载导入模板</button>
      <button class="btn small" @click="exportAll">导出{{ def.label }}</button>
      <InfoTip place="right" :width="360">模板含填写说明与现有对照页；仅管理员可导入。</InfoTip>
    </div>

    <div class="grid two" style="margin-top:12px">
      <div class="card">
        <div class="card-head"><h4>上传 Excel<InfoTip place="left" :width="360">按「{{ def.sheet }}」页格式填写；系统按表头定位，找不到时回退到第一张工作表。</InfoTip></h4><span class="sub">.xlsx / .xls / .csv · 单个文件 ≤ {{ EXCEL_IMPORT_MAX_MB }} MB</span></div>
        <div class="card-body">
          <input ref="fileEl" type="file" accept=".xlsx,.xls,.csv" @change="onFile" :disabled="busyFile" style="max-width:100%" />
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h4>复制粘贴</h4><span class="sub">从 Excel 连同表头一起复制</span></div>
        <div class="card-body">
          <div class="paste-area"><textarea v-model="pasted" :placeholder="def.headers.join('\t')"></textarea></div>
          <div class="row" style="margin-top:8px">
            <button class="btn primary small" @click="parsePaste">解析粘贴内容</button>
            <button class="btn small" @click="clearAll">清空</button>
          </div>
        </div>
      </div>
    </div>

    <div class="card" style="margin-top:10px">
      <div class="card-head"><h4>预览与校验</h4><span class="sub">{{ rows.length ? `来源：${source}` : '尚未载入数据' }}</span></div>
      <div class="card-body" v-if="rows.length">
        <div class="row" style="margin-bottom:10px;flex-wrap:wrap;gap:8px">
          <span class="tag tag-blue">{{ rows.length }} 行</span>
          <span :class="['tag', parsed.errors.length ? 'tag-red' : 'tag-green']">{{ parsed.errors.length }} 处问题</span>
          <span class="spacer"></span>
          <button class="btn primary small" :disabled="!canSubmit" @click="doImport">确认导入（单事务）</button>
        </div>
        <div v-if="parsed.errors.length" class="notice error">
          以下问题必须修正后重新解析（不会写入数据库）：
          <ul class="checklist" style="margin-top:6px"><li v-for="(er, i) in parsed.errors.slice(0, 20)" :key="i">第 {{ er.row }} 行：{{ er.msg }}</li></ul>
          <span v-if="parsed.errors.length > 20">…还有 {{ parsed.errors.length - 20 }} 处</span>
        </div>
        <div class="scroll" style="max-height:320px">
          <table>
            <thead><tr><th>行</th><th v-for="h in def.headers" :key="h">{{ h }}</th><th>校验</th></tr></thead>
            <tbody>
              <tr v-for="(r, i) in rows" :key="i">
                <td class="muted">{{ r.__row }}</td>
                <td v-for="h in def.headers" :key="h">{{ r[h] || '—' }}</td>
                <td><span :class="parsed.status[i].ok ? 'preview-ok' : 'preview-bad'">{{ parsed.status[i].msg }}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="card-body" v-else><div class="empty">载入数据后这里逐行显示校验结果；只有全部通过才允许导入。</div></div>
    </div>

    <div class="card" v-if="result" style="margin-top:10px">
      <div class="card-head"><h4>导入结果<InfoTip place="left">整批一次事务完成：任一行非法则整批回滚。</InfoTip></h4></div>
      <div class="card-body">
        <div class="notice info" style="margin:0">{{ result.message }}</div>
        <div class="pill-row" style="margin-top:8px">
          <span class="pill" v-for="x in result.created" :key="x.id">{{ x.code }} {{ x.name }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.master-import h4 { margin: 0; font-size: 14px; }
.paste-area textarea { width: 100%; min-height: 72px; font-family: ui-monospace, monospace; font-size: 12px; }
</style>
