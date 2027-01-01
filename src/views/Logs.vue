<script setup>
import { ref, onMounted } from 'vue'
import { state, actions, isAdmin } from '../stores/useApp.js'
import DocNoLink from '../components/DocNoLink.vue'
import { qtyClass, POOL_LABEL } from '../core/format.js'
import { businessDateTime } from '../core/time.js'
import InfoTip from '../components/InfoTip.vue'

const backups = ref([])
const loadingBackups = ref(false)
const ossStatus = ref(null)
const loadingOss = ref(false)
const verifying = ref({})
// 列表默认只渲染前 100 条；「展开全部」也只到 bootstrap 下发的 120 条上限。
// 全量流水/审计的导出走上面的「下载 JSON 快照」，不受这里切片影响。
const VISIBLE_LIMIT = 100
const showAllAudit = ref(false)
const showAllLedger = ref(false)
const auditExpanded = ref(false)
const ledgerExpanded = ref(false)
function toggleAuditExpanded () {
  auditExpanded.value = !auditExpanded.value
  if (auditExpanded.value) showAllAudit.value = true
}
function toggleLedgerExpanded () {
  ledgerExpanded.value = !ledgerExpanded.value
  if (ledgerExpanded.value) showAllLedger.value = true
}
const visibleAudit = () => showAllAudit.value ? state.audit : state.audit.slice(0, VISIBLE_LIMIT)
const visibleLedger = () => showAllLedger.value ? state.ledger : state.ledger.slice(0, VISIBLE_LIMIT)

async function refreshBackups () {
  loadingBackups.value = true
  backups.value = await actions.backupList()
  loadingBackups.value = false
}
async function refreshOssStatus () {
  loadingOss.value = true
  try {
    const out = await actions.ossBackupStatus()
    if (out && out.ok) ossStatus.value = out
  } finally {
    loadingOss.value = false
  }
}
onMounted(() => {
  refreshBackups()
  refreshOssStatus()
})

async function doBackup () {
  const out = await actions.backupToLocal()
  if (out) await refreshBackups()
}

async function doBackupServer () {
  const out = await actions.backupCreate()
  if (out) await refreshBackups()
}

async function doRestore (b) {
  if (!isAdmin.value) return
  if (!b.valid) return actions.notify('error', '该备份文件未通过结构校验，不能用于恢复')
  // 有结论且失败 → 直接拦；没有结论 → 放行，后端恢复前会强制全量校验并 409
  if (b.verify && !b.verify.ok) return actions.notify('error', '该备份未通过全量校验，不能用于恢复')
  const one = await actions.confirmDialog({
    step: '第 1 / 3 次确认', title: '从备份恢复整库？', danger: true,
    message: `将用「${b.name}」覆盖当前全部数据：单据、库存流水、期间、基础资料都会回到备份时点。`,
    confirmText: '继续', cancelText: '取消'
  })
  if (!one) return
  const two = await actions.confirmDialog({
    step: '第 2 / 3 次确认', title: '当前未备份的改动会丢失', danger: true,
    message: `恢复前的当前库会自动留一份物理快照（无需手动操作）。请确认你不再需要当前库里这份备份之后的改动。`,
    confirmText: '我已知晓', cancelText: '取消'
  })
  if (!two) return
  const three = await actions.confirmDialog({
    step: '第 3 / 3 次确认 · 最后一步', title: '确认覆盖并重启数据库连接', danger: true,
    message: '此操作不可撤销。恢复后所有账号都会被强制退出，账号、密码和权限都回到备份时点的状态，需用当时的密码重新登录。',
    confirmText: '确认恢复', cancelText: '我再想想'
  })
  if (!three) return
  const out = await actions.backupRestore(b.name)
  // 成功后会话已被后端作废、页面回登录页，这里不再刷新备份列表（token 已失效，刷新只会 401）
  void out
}

async function doVerify (b) {
  if (!isAdmin.value || verifying.value[b.name]) return
  verifying.value = { ...verifying.value, [b.name]: true }
  const out = await actions.backupVerify(b.name)
  await refreshBackups()
  verifying.value = { ...verifying.value, [b.name]: false }
  void out
}

function verifyTip (b) {
  const v = b.verify
  if (!v) return '尚未做全量校验'
  const lines = [`校验时间：${fmtTime(v.checked_at)}`]
  if (v.ok) lines.push(`全量通过：${v.tables} 张表 / ${fmtNum(v.total_rows)} 行`)
  else lines.push(`失败原因：${(v.problems || []).join('；') || '未知'}`)
  if (v.missing?.length) lines.push(`归档缺表：${v.missing.join('、')}`)
  if (v.no_data?.length) lines.push(`只导了结构：${v.no_data.join('、')}`)
  return lines.join('\n')
}

function fmtNum (n) {
  return Number(n || 0).toLocaleString('zh-CN')
}

function fmtSize (n) {
  if (!n && n !== 0) return '—'
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
  return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : (n / 1024).toFixed(1) + ' KB'
}
function fmtTime (s) {
  if (!s) return '—'
  return businessDateTime(s) || String(s)
}

// 流水行的 pool 存的是 'PO'/'OH'/'SO'（后端与历史数据都没改），
// 展示时一律翻译成新术语，界面上不出现英文缩写（v1.0.31 需求方 2026-12-08）。
const poolLabelOf = p => POOL_LABEL[String(p || '').toLowerCase()] || p || '—'

const reasonLabel = {
  doc_create: '录入', doc_confirm: '确认', suspend_reverse: '悬置冲回', transfer_reapply: '转期重施',
  void_reverse: '作废冲回', draft_edit_reverse: '编辑冲回', draft_edit_apply: '编辑重施'
}
// 备份类型徽标配色：三种正式类型各一色，历史文件走灰
const KIND_CLASS = {
  'first-login': 'tag-blue',
  manual: 'tag-green',
  'pre-restore': 'tag-amber'
}
const kindClass = k => KIND_CLASS[k] || 'tag-gray'
const actionLabel = {
  LOGIN: '登录', LOGIN_BURST_ALERT: '登录异常告警', DOC_CREATE: '录入单据', DOC_CONFIRM: '确认单据', DOC_EDIT: '修改草稿',
  DOC_SUSPEND: '悬置单据', DOC_TRANSFER: '转期', DOC_VOID: '作废',
  LOGIN_LOCKED: '登录被锁定', USER_RESET_PIN: '重置口令', USER_RESET_PIN_CLI: '重置口令（应急）',
  USER_CREATE: '新增账号', USER_SET_PIN: '更改密码', USER_RENAME_BY_ADMIN: '修改账号名',
  USER_SET_DISPLAY_NAME: '修改显示名', USER_SET_TIER: '修改组别',
  USER_BAN: '停用/禁用账号', USER_UNBAN: '启用/解除禁用账号',
  STOCKTAKE_CONFIRM: '确认盘点', STOCKTAKE_DELETE: '删除盘点草稿',
  SKU_CREATE: '新增商品', LOC_CREATE: '新增库位', PERIOD_CLOSE_OPEN: '结账开新期',
  SKU_UPDATE: '修改商品', SKU_IMPORT: '导入商品', SKU_ACTIVE: '启用/停用商品', SKU_REORDER: '调整商品排序',
  CATEGORY_IMPORT: '导入类别', CATEGORY_ACTIVE: '启用/停用类别', LOC_IMPORT: '导入库位', LOC_ACTIVE: '启用/停用库位',
  PARTNER_IMPORT: '导入往来单位', PARTNER_ACTIVE: '启用/停用往来单位', DRIVER_ACTIVE: '启用/停用司机',
  DOC_IMPORT: '导入单据', SKU_PHOTO_UPLOAD: '上传商品图片', SKU_PHOTO_DELETE: '删除商品图片',
  ASSET_PHOTO_UPLOAD: '上传资产照片', ASSET_PHOTO_DELETE: '删除资产照片',
  BACKUP_EXPORT: '导出 JSON 快照', BACKUP_CREATE: '备份到服务器', BACKUP_LOCAL: '备份到本地',
  BACKUP_FIRST_LOGIN: '登录自动备份', BACKUP_RESTORE: '从备份恢复', BACKUP_VERIFY: '校验备份',
  BACKUP_UPLOAD: '上传备份文件', BACKUP_DOWNLOAD: '下载备份文件', OPENING_IMPORT: '期初开账',
  OSS_DAILY_ACK: '确认 OSS 备份日报'
}
const DETAIL_LABELS = {
  name: '文件', filename: '文件', size: '大小', sha256: '校验摘要', remember: '记住登录',
  username: '账号', role: '角色', sessions_revoked: '注销会话', count: '数量', tables: '表数',
  total_rows: '总行数', kind: '类型', reason: '原因', target: '对象', period: '期间'
}
function parseDetail (d) {
  if (!d) return null
  if (typeof d === 'object') return d
  try {
    const o = JSON.parse(d)
    return o && typeof o === 'object' ? o : null
  } catch { return null }
}
function displayValue (key, value) {
  if (typeof value === 'boolean') {
    if (key === 'remember') return value ? '30 天免登录' : '仅本次会话'
    return value ? '是' : '否'
  }
  if (key === 'sha256' && typeof value === 'string' && value.length > 16) return `${value.slice(0, 8)}…（已缩短）`
  if (key === 'size' && Number.isFinite(Number(value))) return fmtSize(Number(value))
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}
function prettyDetail (a) {
  const o = parseDetail(a.detail)
  if (!o) return a.detail ? String(a.detail) : '无附加字段'
  return Object.entries(o).map(([k, v]) => `${DETAIL_LABELS[k] || k}：${typeof v === 'boolean' ? (v ? '是' : '否') : typeof v === 'object' ? JSON.stringify(v, null, 2) : v}`).join('\n')
}
function hasTechDetail (a) {
  return !!a.detail && a.detail !== '{}'
}
function auditSummary (a) {
  const o = parseDetail(a.detail)
  if (a.action === 'BACKUP_FIRST_LOGIN' || a.action === 'BACKUP_CREATE' || a.action === 'BACKUP_LOCAL') {
    const bits = []
    if (a.action === 'BACKUP_FIRST_LOGIN') bits.push('生成今日登录自动备份')
    if (o?.size != null) bits.push(fmtSize(Number(o.size)))
    if (a.action === 'BACKUP_FIRST_LOGIN') bits.push('完整校验已通过')
    if (bits.length) return bits.join(' · ')
  }
  if (a.action === 'LOGIN') {
    if (o?.remember === true) return '登录成功 · 已选择 30 天免登录'
    if (o?.remember === false) return '登录成功 · 仅本次会话'
    return '登录成功'
  }
  if (a.action === 'USER_RESET_PIN_CLI' || a.action === 'USER_RESET_PIN') {
    const bits = []
    if (o?.username) bits.push(`账号 ${o.username}`)
    if (o?.sessions_revoked != null) bits.push(`注销 ${o.sessions_revoked} 个旧会话`)
    return bits.length ? `重置登录口令 · ${bits.join(' · ')}` : '重置登录口令'
  }
  if (!o) return a.detail ? String(a.detail).slice(0, 160) : '—'
  const keys = Object.keys(o)
  if (!keys.length) return '—'
  return keys.slice(0, 5).map(k => `${DETAIL_LABELS[k] || k}：${displayValue(k, o[k])}`).join(' · ')
}
function entityText (a) {
  const id = a.entity_id ?? ''
  if (a.entity === 'backup') {
    const suffix = String(id).replace(/^wms-\d{8}-\d{6}-\d+-/, '')
    return suffix ? `备份文件 · ${suffix}` : '备份文件'
  }
  if (a.entity === 'session') return `登录会话 #${id}`
  if (a.entity === 'user') return `账号 #${id}`
  const labels = { document: '单据', doc: '单据', sku: '商品', asset: '资产', period: '期间', category: '类别', location: '库位', partner: '往来单位' }
  return `${labels[a.entity] || a.entity || '对象'}${id ? ` #${id}` : ''}`
}
function detailText (d) {
  try {
    const o = JSON.parse(d)
    const keys = Object.keys(o)
    if (!keys.length) return '—'
    return keys.slice(0, 4).map(k => `${k}: ${String(o[k]).slice(0, 60)}`).join('  ·  ')
  } catch { return d }
}
</script>

<template>
  <div class="logs-page">
    <div class="page-head">
      <div><h2>日志与备份 <InfoTip place="right">库存流水只追加不改写，所有库存变动须挂单据；审计日志记录操作人、时刻、对象与改前改后要点。</InfoTip></h2></div>
      <div class="row">
        <button class="btn primary" :disabled="!isAdmin" @click="doBackup">备份到本地</button>
        <button class="btn ghost" :disabled="!isAdmin" @click="doBackupServer">备份到服务器</button>
        <button class="btn ghost" :disabled="!isAdmin" @click="actions.backup()">下载 JSON 快照</button>
      </div>
    </div>

    <div v-if="!isAdmin" class="notice" style="margin-bottom:12px">观察者只读：可查看服务器备份列表与库存流水，不能查看审计日志，也不能备份到本地、不能向服务器新增备份、不能下载 JSON 快照或下载服务器备份，也不能校验 / 恢复；登录不会自动生成备份。</div>

    <div class="card">
      <div class="card-head">
        <h3>服务器备份 <InfoTip place="left" :width="410">仅管理员可生成备份：管理员每日首次登录自动备份每自然日至多一份且跨设备共享；手动备份由「备份到服务器」或本地备份后同步生成；恢复前留底在每次恢复前自动生成。服务器备份统一保留 45 天，到期自动删除但始终保留最新一份。观察者可查看备份列表与库存流水，但无权查看审计日志，不会触发登录自动备份，也不能备份到本地 / 服务器、下载 JSON 快照或服务器备份、校验、恢复；这些接口在服务端按角色拒绝或仅允许管理员调用。</InfoTip></h3>
        <div class="row">
          <button class="btn small ghost" :disabled="loadingBackups" @click="refreshBackups">刷新列表</button>
          <span class="sub">{{ backups.length }} 份</span>
        </div>
      </div>
      <div class="card-body tight scroll" style="max-height:300px">
        <table>
          <thead><tr><th>备份文件</th><th>类型</th><th>生成时刻</th><th>大小</th><th>校验</th><th class="num">操作</th></tr></thead>
          <tbody>
            <tr v-for="b in backups" :key="b.name">
              <td><code>{{ b.name }}</code></td>
              <td><span class="tag" :class="kindClass(b.kind)">{{ b.kind_label || '未知类型' }}</span></td>
              <td class="muted">{{ fmtTime(b.mtime) }}</td>
              <td class="muted">{{ fmtSize(b.size) }}</td>
              <td>
                <template v-if="b.verify && b.verify.ok">
                  <span class="tag tag-green" :title="verifyTip(b)">全量通过 · {{ b.verify.tables }} 表 / {{ fmtNum(b.verify.total_rows) }} 行</span>
                </template>
                <template v-else-if="b.verify">
                  <span class="tag tag-red" :title="verifyTip(b)">全量失败</span>
                  <button class="btn small ghost" :disabled="!isAdmin || verifying[b.name]" @click="doVerify(b)">{{ verifying[b.name] ? '校验中…' : '重校' }}</button>
                </template>
                <template v-else-if="b.valid">
                  <span class="tag" title="仅做过结构自检（pg_restore -l 能读），还没核对是否全量">未校验</span>
                  <button class="btn small ghost" :disabled="!isAdmin || verifying[b.name]" @click="doVerify(b)">{{ verifying[b.name] ? '校验中…' : '校验' }}</button>
                </template>
                <span v-else class="tag tag-red" :title="b.error">文件无效</span>
              </td>
              <td class="num">
                <button class="btn small ghost" :disabled="!isAdmin" @click="actions.backupDownload(b.name)">下载</button>
                <button class="btn small danger" :disabled="!isAdmin || !b.valid || (b.verify && !b.verify.ok)" @click="doRestore(b)">恢复</button>
              </td>
            </tr>
            <tr v-if="!backups.length"><td colspan="6" class="empty">{{ isAdmin ? '还没有服务器备份。点右上「备份到服务器」生成第一份。' : '暂无服务器备份。' }}</td></tr>
          </tbody>
        </table>
      </div>
      <div class="card-body" style="border-top:1px solid var(--line)">
        <InfoTip place="left" :width="400">恢复是<b>用 pg_restore 覆盖整库并重开连接</b>，因此自增序列、库存余额、审计链都原样还原。每次恢复前系统会<b>自动再留一份当前库的快照</b>（类型：恢复前留底备份），避免恢复错了回不去。</InfoTip>
      </div>
    </div>

    <div class="card" id="oss-backup-card">
      <div class="card-head">
        <h3>OSS 对象存储备份 <InfoTip place="left" :width="460">每半小时按变更闸门检查：数据库自上次备份以来有改动才加密上传 OSS；无改动不备份。每日 03:00 仍在本机保留一份 45 天备份。占用情况在每次备份检查后通过 OSS 列表查询刷新；查询不改变 OSS 数据，也不产生存储费用。</InfoTip></h3>
        <div class="row">
          <button class="btn small ghost" :disabled="loadingOss" @click="refreshOssStatus">{{ loadingOss ? '刷新中…' : '刷新 OSS 状态' }}</button>
        </div>
      </div>
      <div class="card-body">
        <template v-if="ossStatus">
          <div v-if="!ossStatus.usage" class="notice info" style="margin-bottom:0">尚无 OSS 占用记录：下一次备份检查（约每 30 分钟一次）成功后会自动更新。</div>
          <template v-else>
            <div v-if="ossStatus.usage.ok === false" class="notice error" style="margin-bottom:12px">
              OSS 占用查询失败：{{ ossStatus.usage.error || '未知原因' }}。{{ ossStatus.usage.lastSuccessAt ? `下面显示的是上次成功查询（${fmtTime(ossStatus.usage.lastSuccessAt)}）的数据。` : '' }}
            </div>
            <table>
              <thead><tr><th>最新备份时间</th><th>OSS 已有备份数量</th><th>OSS 已有备份大小</th><th>占用更新时间</th></tr></thead>
              <tbody>
                <tr>
                  <td>{{ ossStatus.usage.latestBackupAt ? fmtTime(ossStatus.usage.latestBackupAt) : '—' }}</td>
                  <td>
                    <template v-if="ossStatus.usage.backupCount != null"><strong>{{ fmtNum(ossStatus.usage.backupCount) }}</strong> 份 <span class="muted">（共 {{ fmtNum(ossStatus.usage.objectCount || 0) }} 个对象）</span></template>
                    <template v-else>—</template>
                  </td>
                  <td><strong>{{ ossStatus.usage.totalBytes != null ? fmtSize(Number(ossStatus.usage.totalBytes)) : '—' }}</strong></td>
                  <td class="muted">{{ ossStatus.usage.updatedAt ? fmtTime(ossStatus.usage.updatedAt) : '—' }}</td>
                </tr>
              </tbody>
            </table>
            <div class="sub" style="margin-top:10px">
              Bucket：<code>{{ ossStatus.usage.bucket || '—' }}</code> · 前缀：<code>{{ ossStatus.usage.prefix || '—' }}</code> · 只统计当前版本对象（不含已过期/历史版本）；对象按 OSS 生命周期自动清理。
            </div>
          </template>
        </template>
        <div v-else class="notice info" style="margin-bottom:0">{{ loadingOss ? '正在读取 OSS 备份状态…' : 'OSS 备份状态暂不可用，请稍后点击「刷新 OSS 状态」。' }}</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h3>审计日志</h3>
        <div v-if="state.audit_restricted" class="row"><span class="sub">无权限查看</span></div>
        <div v-else class="row">
          <span class="sub">最近 {{ visibleAudit().length }} / {{ state.audit.length }} 条</span>
          <button class="btn small ghost" @click="showAllAudit = !showAllAudit">{{ showAllAudit ? '收起' : '展开全部' }}</button>
          <button class="btn small ghost" @click="toggleAuditExpanded">{{ auditExpanded ? '收起整页' : '整页展开' }}</button>
        </div>
      </div>
      <div class="card-body tight" :class="{ scroll: !auditExpanded }" :style="auditExpanded ? null : { maxHeight: '360px' }">
        <table class="audit-table">
          <thead><tr><th>时刻</th><th>操作人</th><th>动作</th><th>对象</th><th>要点</th></tr></thead>
          <tbody>
            <tr v-if="state.audit_restricted"><td colspan="5" class="empty">观察者无权查看审计日志，仅可查看服务器备份列表与库存流水。</td></tr>
            <tr v-for="a in visibleAudit()" :key="a.id">
              <td class="muted">{{ a.at_text }}</td><td>{{ a.actor }}</td>
              <td>{{ actionLabel[a.action] || a.action }}</td>
              <td class="audit-entity" :title="`${a.entity || ''} ${a.entity_id ?? ''}`">{{ entityText(a) }}</td>
              <td style="max-width:420px">
                <div class="audit-summary">{{ auditSummary(a) }}</div>
                <details v-if="hasTechDetail(a)" class="audit-tech">
                  <summary>技术详情</summary>
                  <code>{{ prettyDetail(a) }}</code>
                </details>
              </td>
            </tr>
            <tr v-if="!state.audit_restricted && !state.audit.length"><td colspan="5" class="empty">暂无日志</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h3>库存流水</h3>
        <div class="row">
          <span class="sub">最近 {{ visibleLedger().length }} / {{ state.ledger.length }} 条</span>
          <button class="btn small ghost" @click="showAllLedger = !showAllLedger">{{ showAllLedger ? '收起' : '展开全部' }}</button>
          <button class="btn small ghost" @click="toggleLedgerExpanded">{{ ledgerExpanded ? '收起整页' : '整页展开' }}</button>
        </div>
      </div>
      <div class="card-body tight" :class="{ scroll: !ledgerExpanded }" :style="ledgerExpanded ? null : { maxHeight: '420px' }">
        <table class="sticky-table">
          <thead><tr><th>时刻</th><th>单据</th><th>池</th><th>动作</th><th class="num">变动</th><th>操作人</th></tr></thead>
          <tbody>
            <tr v-for="l in visibleLedger()" :key="l.id">
              <td class="muted">{{ l.at_text }}</td><td><DocNoLink :no="l.doc_no" /></td>
              <td><span class="tag" :class="l.pool === 'OH' ? 'tag-blue' : 'tag-gray'">{{ poolLabelOf(l.pool) }}</span></td>
              <td class="muted">{{ reasonLabel[l.reason] || l.reason }}</td>
              <td :class="['num', qtyClass(l.delta)]"><strong>{{ l.delta }}</strong></td>
              <td class="muted">{{ l.actor }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="card-body" style="border-top:1px solid var(--line)">
        <InfoTip place="left" :width="400">悬置、作废、草稿编辑都不是「删流水」，而是写一条<b>反向流水</b>，因此审计链完整、余额与流水视图永远对得上。<b>备份不等于能恢复</b>：上云后每季度要拿最近一份 dump 在本地临时库还原演练一次。</InfoTip>
      </div>
    </div>
  </div>
</template>
