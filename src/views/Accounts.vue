<script setup>
import { computed, onMounted, ref } from 'vue'
import { actions, isAdmin, state } from '../stores/useApp.js'
import { api } from '../api/index.js'
import InfoTip from '../components/InfoTip.vue'
import { checkNewPin } from '../core/pinPolicy.js'

const rows = ref([])
const loading = ref(false)
const busy = ref(false)

// 对话框：mode = 'create'（新增账号）| 'edit'（编辑账号）
// form 同时承载两个模式：新增只用 username/display_name/role/tier/pin/confirm_pin；
// 编辑只用 username/display_name/tier/banned/pin/confirm_pin（role 只读展示，UID 不可编辑）。
const dlg = ref(null)
const dlgBusy = ref(false)
// 观察者专用：仅修改本人密码。走 /api/auth/change-pin（只识别当前会话本人），不经过账号编辑接口。
const selfPinDlg = ref(null)
const selfPinBusy = ref(false)

const TIER_HELP = 'tier1路由至WMS，tier2路由至静态网页展示页面'

// 管理员看到全部账号；观察者即使接口被篡改也只在本地渲染自己这一行（服务端已先做行级限制）。
const displayRows = computed(() => isAdmin.value ? rows.value : rows.value.filter(u => isSelf(u)))
const adminCount = computed(() => displayRows.value.filter(u => u.role === 'admin').length)
const viewerCount = computed(() => displayRows.value.filter(u => u.role === 'viewer').length)
const bannedCount = computed(() => displayRows.value.filter(u => u.banned).length)
// 已激活 = 管理员且未被停用。「停用后不得少于 2 个」这条规则要看的就是它。
const activeAdminCount = computed(() => displayRows.value.filter(u => u.role === 'admin' && !u.banned).length)

function isSelf (u) { return Number(state.user?.id) === Number(u.id) }
function roleLabel (role) { return role === 'admin' ? '管理员' : '观察者' }

async function refresh () {
  loading.value = true
  try {
    const out = await api.listUsers()
    // 列表始终按 UID 升序排列（UID 即数据库主键 id）；前端再兜底排序一次，避免任何旧缓存顺序影响展示。
    rows.value = (out.users || []).slice().sort((a, b) => Number(a.uid) - Number(b.uid))
  } catch (e) {
    actions.notify('error', e.message || '读取账号列表失败')
  } finally {
    loading.value = false
  }
}

onMounted(refresh)

// 状态只剩三种：正常 / 已停用（管理员）/ 已禁用（观察者）；新建与手动重置密码后都直接为正常。
function statusLabel (u) {
  if (!u.banned) return '正常'
  return u.role === 'admin' ? '已停用' : '已禁用'
}
function statusClass (u) {
  return u.banned ? 'tag-red' : 'tag-green'
}

// 停用管理员：不能停自己，也不能把已激活管理员压到 2 个以下；已停用的随时可以启用。
function canSuspend (u) {
  if (u.banned) return true
  if (u.role !== 'admin') return true
  if (isSelf(u)) return false
  return activeAdminCount.value > 2
}
function suspendHint (u) {
  if (u.banned || u.role !== 'admin') return ''
  if (isSelf(u)) return '不能停用当前登录的管理员账号'
  if (activeAdminCount.value <= 2) return '已激活管理员只有 2 个，停用后将少于 2 个'
  return ''
}

function pinProblem (pin, username, label) {
  if (!pin) return `请输入${label}`
  if (pin.length < 8) return `${label}至少 8 位`
  if (/^(.)\1+$/.test(pin)) return '密码不能是同一个字符重复'
  if (username && pin.toLowerCase() === String(username).toLowerCase()) return '密码不能与账号名相同'
  return ''
}
// 管理员发放给别人的临时初始/重置密码：允许简单口令（如 000000），首次登录必须修改。
function tempPinProblem (pin, label) {
  if (!pin) return `请输入${label}`
  if (pin.length < 6) return `${label}至少 6 位`
  if (pin.length > 64) return `${label}不能超过 64 位`
  return ''
}

function openSelfPin () {
  if (isAdmin.value) return
  selfPinDlg.value = { old_pin: '', new_pin: '', confirm_pin: '', error: '' }
}
function closeSelfPin () {
  if (selfPinBusy.value) return
  selfPinDlg.value = null
}
async function submitSelfPin () {
  const d = selfPinDlg.value
  if (!d || selfPinBusy.value) return
  d.error = ''
  if (!d.old_pin) { d.error = '请输入当前密码'; return }
  const ruleErr = checkNewPin(d.new_pin, state.user?.username || '')
  if (ruleErr) { d.error = ruleErr; return }
  if (d.new_pin === d.old_pin) { d.error = '新密码不能与当前密码相同'; return }
  if (d.new_pin !== d.confirm_pin) { d.error = '两次输入的新密码不一致'; return }
  selfPinBusy.value = true
  try {
    // 成功后后端吊销全部会话，actions 负责清本机会话并回登录页；失败时在对话框内显示原因。
    await actions.changePinAndRelogin(d.new_pin, d.old_pin, d.confirm_pin, { onError: msg => { if (selfPinDlg.value) selfPinDlg.value.error = msg } })
  } finally {
    selfPinBusy.value = false
  }
}

function openCreate () {
  if (!isAdmin.value) return actions.notify('error', '仅管理员可新增账号')
  dlg.value = {
    mode: 'create',
    form: { username: '', display_name: '', role: 'viewer', tier: 'tier1', banned: false, pin: '', confirm_pin: '' },
    current_pin: '',
    error: ''
  }
}

function openEdit (u) {
  if (!isAdmin.value) return actions.notify('error', '仅管理员可编辑账号')
  dlg.value = {
    mode: 'edit',
    user: u,
    form: {
      username: u.username,
      display_name: u.display_name || '',
      role: u.role,
      tier: u.tier === 'tier2' ? 'tier2' : 'tier1',
      banned: !!u.banned,
      pin: '',
      confirm_pin: ''
    },
    current_pin: '',
    error: ''
  }
}

function closeDlg () {
  if (dlgBusy.value) return
  dlg.value = null
}

// 修改管理员账号名或密码时必须再次校验当前登录管理员的密码（与后端规则一致）。
function needsOperatorPin (d) {
  if (!d || d.mode !== 'edit' || d.user.role !== 'admin') return false
  const nameChanged = String(d.form.username || '').trim() !== d.user.username
  return nameChanged || String(d.form.pin || '') !== ''
}

async function submitDlg () {
  const d = dlg.value
  if (!d || dlgBusy.value) return
  d.error = ''
  const f = d.form
  const username = String(f.username || '').trim()
  const displayName = String(f.display_name || '').trim()
  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) {
    d.error = '账号需 2–32 位，只能用字母、数字、下划线、点、短横'
    return
  }
  if (displayName.length > 40) { d.error = '显示名不能超过 40 个字符'; return }

  if (d.mode === 'create') {
    if (f.role !== 'admin' && f.role !== 'viewer') { d.error = '请选择权限组'; return }
    if (f.tier !== 'tier1' && f.tier !== 'tier2') { d.error = '请选择组别'; return }
    const pin = String(f.pin || '')
    const problem = tempPinProblem(pin, '初始密码')
    if (problem) { d.error = problem; return }
    if (pin !== String(f.confirm_pin || '')) { d.error = '两次输入的初始密码不一致'; return }
    // 创建管理员是高风险操作：必须连续通过两次提醒确认，任何一次取消都停留在当前对话框、不创建账号。
    if (f.role === 'admin') {
      const first = await actions.confirmDialog({
        title: '创建管理员账户',
        message: '真的要创建管理员账户吗？管理员拥有最高权限。',
        confirmText: '继续',
        cancelText: '取消',
        danger: true
      })
      if (!first) return
      const second = await actions.confirmDialog({
        title: '再次确认创建管理员账户',
        message: '如果可以的话，请考虑复用之前的管理员账户。真的要重新创建吗？',
        confirmText: '仍要创建',
        cancelText: '取消',
        danger: true
      })
      if (!second) return
    }
    dlgBusy.value = true
    try {
      const out = await api.createUser({
        username, display_name: displayName, role: f.role, tier: f.tier, pin, confirm_pin: pin
      })
      dlg.value = null
      actions.notify('ok', out.message || `已新增账号「${username}」`)
      await refresh()
    } catch (e) {
      d.error = e.message || '新增账号失败'
    } finally {
      dlgBusy.value = false
    }
    return
  }

  // ---- 编辑账号：只提交真正变动的字段，未填写的密码保持原样 ----
  const u = d.user
  const payload = {}
  if (username !== u.username) payload.username = username
  const nextDisplay = displayName || username
  if (nextDisplay !== (u.display_name || '')) payload.display_name = nextDisplay
  if ((f.tier === 'tier1' || f.tier === 'tier2') && f.tier !== u.tier) payload.tier = f.tier
  if (!!f.banned !== !!u.banned) payload.banned = !!f.banned
  const pin = String(f.pin || '')
  if (pin) {
    const problem = isSelf(u) ? pinProblem(pin, username, '新密码') : tempPinProblem(pin, '临时密码')
    if (problem) { d.error = problem; return }
    if (pin !== String(f.confirm_pin || '')) { d.error = '两次输入的新密码不一致'; return }
    payload.new_pin = pin
    payload.confirm_pin = pin
  }
  if (!Object.keys(payload).length) { d.error = '没有需要保存的修改'; return }
  if (needsOperatorPin(d)) {
    if (!String(d.current_pin || '').trim()) {
      d.error = '修改管理员账号名或密码，请输入当前登录账号的密码'
      return
    }
    payload.current_pin = d.current_pin
  }
  dlgBusy.value = true
  try {
    const out = await api.updateUser(u.id, payload)
    dlg.value = null
    // 改的是当前登录的管理员，且服务端已作废会话 → 回登录页，用新账号名/新密码重新登录
    if (isSelf(u) && out.relogin_required) {
      await actions.finishPinChange(out.username || username, out.message || '账号信息已修改，请重新登录')
      return
    }
    // 只改了自己的显示名：会话保留，顶栏的显示名同步刷新
    if (isSelf(u) && state.user) state.user.display_name = nextDisplay
    actions.notify('ok', out.message || '已保存')
    await refresh()
  } catch (e) {
    d.error = e.message || '保存账号失败'
  } finally {
    dlgBusy.value = false
  }
}
</script>

<template>
  <div class="accounts-page">
    <div class="page-head">
      <div>
        <h2>账号 <InfoTip place="right" :width="460">管理员可查看并管理全部账号：修改账号、显示名、组别、密码与状态。观察者只能看到自己的账号，并且只能修改本人密码（需验证当前密码，修改成功后需用新密码重新登录）；账号、显示名、权限组、组别、状态等其他内容全部只读，服务端同样拒绝修改。权限组只有管理员与观察者两种；组别 tier1 进入 WMS，tier2 进入静态展示页。UID 由系统生成，任何角色都不可修改。</InfoTip></h2>
      </div>
      <button v-if="isAdmin" type="button" class="btn primary add-account-btn" :disabled="busy" @click="openCreate">新增账号</button>
    </div>

    <div class="card" style="margin-bottom:16px">
      <div class="card-head">
        <h3>{{ isAdmin ? '已注册账号' : '我的账号' }}</h3>
        <span v-if="isAdmin" class="sub">共 {{ displayRows.length }} 个 · 管理员 {{ adminCount }} 个（已激活 {{ activeAdminCount }}） · 观察者 {{ viewerCount }} 个<span v-if="bannedCount"> · 已停用/禁用 {{ bannedCount }} 个</span></span>
        <span v-else class="sub">仅显示当前登录账号 · 可修改本人密码</span>
      </div>
      <div class="card-body tight">
        <table class="account-table accounts-table">
          <colgroup><col style="width:8%" /><col style="width:20%" /><col style="width:23%" /><col style="width:11%" /><col style="width:9%" /><col style="width:13%" /><col style="width:16%" /></colgroup>
          <thead>
            <tr>
              <th class="uid-head">UID</th>
              <th>账号</th>
              <th>显示名</th>
              <th>权限组</th>
              <th>组别</th>
              <th>状态</th>
              <th class="ops-head">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="u in displayRows" :key="u.id">
              <td class="uid-cell"><span class="uid-value">{{ u.uid }}</span></td>
              <td>
                <strong>{{ u.username }}</strong>
                <span v-if="isSelf(u)" class="self-tag">当前登录</span>
              </td>
              <td>{{ u.display_name || '—' }}</td>
              <td><span class="tag" :class="u.role === 'admin' ? 'tag-blue' : 'tag-gray'">{{ roleLabel(u.role) }}</span></td>
              <td><span class="tier-value" :class="u.tier === 'tier2' ? 'is-tier2' : 'is-tier1'">{{ u.tier }}</span></td>
              <td><span class="tag" :class="statusClass(u)">{{ statusLabel(u) }}</span></td>
              <td class="ops-cell">
                <button v-if="isAdmin" type="button" class="btn small edit-btn" :disabled="busy" @click="openEdit(u)">编辑</button>
                <button v-else-if="isSelf(u)" type="button" class="btn small edit-btn" :disabled="busy" @click="openSelfPin">修改密码</button>
                <span v-else class="muted">—</span>
              </td>
            </tr>
            <tr v-if="!displayRows.length">
              <td colspan="7" class="muted">{{ loading ? '正在读取账号…' : '暂无账号' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card" v-if="!isAdmin">
      <div class="card-body"><div class="notice" style="margin:0">观察者账号仅可查看本人资料与修改本人密码；账号、显示名、权限组、组别、状态等其余内容均不可修改。</div></div>
    </div>

    <!-- 新增 / 编辑账号对话框：Teleport 到 body，避免被 .card 的 overflow:hidden 裁掉 -->
    <Teleport to="body">
      <div v-if="dlg" class="mask dialog-mask acc-mask" @click.self="closeDlg"></div>
      <div v-if="dlg" class="confirm-box acc-dialog" role="dialog" aria-modal="true" :aria-label="dlg.mode === 'create' ? '新增账号' : '编辑账号'">
        <div class="confirm-head">
          <h3>{{ dlg.mode === 'create' ? '新增账号' : '编辑账号' }}</h3>
        </div>
        <div class="confirm-body">
          <p v-if="dlg.mode === 'edit'" class="acc-uid-row">
            <span>UID</span><strong class="acc-uid-value">{{ dlg.user.uid }}</strong>
            <span class="acc-uid-hint">系统生成，不可更改</span>
          </p>

          <div class="login-field">
            <label>账号</label>
            <input v-model="dlg.form.username" maxlength="32" autocomplete="off" placeholder="2–32 位字母、数字、_ . -" @keyup.enter="submitDlg" />
          </div>
          <div class="login-field">
            <label>显示名</label>
            <input v-model="dlg.form.display_name" maxlength="40" autocomplete="off" placeholder="留空则与账号相同" @keyup.enter="submitDlg" />
          </div>
          <div class="login-field">
            <label>权限组</label>
            <select v-if="dlg.mode === 'create'" v-model="dlg.form.role" class="acc-select">
              <option value="admin">管理员</option>
              <option value="viewer">观察者</option>
            </select>
            <div v-else class="acc-readonly">
              <span class="tag" :class="dlg.user.role === 'admin' ? 'tag-blue' : 'tag-gray'">{{ roleLabel(dlg.user.role) }}</span>
              <span class="hint">权限组创建后不可修改</span>
            </div>
          </div>
          <div class="login-field">
            <label>组别 <InfoTip place="left" :width="310">{{ TIER_HELP }}</InfoTip></label>
            <select v-model="dlg.form.tier" class="acc-select">
              <option value="tier1">tier1</option>
              <option value="tier2">tier2</option>
            </select>
          </div>

          <!-- 新增账号：管理员手动指定临时初始密码（可简单），对方首次登录强制改密 -->
          <template v-if="dlg.mode === 'create'">
            <div class="login-field">
              <label>初始密码</label>
              <input v-model="dlg.form.pin" type="password" autocomplete="new-password" placeholder="6–64 位临时密码（如 000000），必须手动输入" @keyup.enter="submitDlg" />
            </div>
            <div class="login-field">
              <label>确认初始密码</label>
              <input v-model="dlg.form.confirm_pin" type="password" autocomplete="new-password" placeholder="再输入一次" @keyup.enter="submitDlg" />
            </div>
            <p class="hint">初始密码仅作临时口令，可设为 6–64 位（如 000000）。对方首次登录必须先改成至少 8 位、不能是重复字符且不能与账号名相同的新密码，才能进入系统。</p>
          </template>

          <!-- 编辑账号：管理员可更改密码 / 停用账号；观察者可重置密码 / 禁用账号 -->
          <template v-else>
            <label class="acc-check" :class="{ 'is-disabled': !canSuspend(dlg.user) }">
              <input type="checkbox" v-model="dlg.form.banned" :disabled="!canSuspend(dlg.user)" />
              <span>{{ dlg.user.role === 'admin' ? '停用账号' : '禁用账号' }}</span>
            </label>
            <p v-if="suspendHint(dlg.user)" class="hint acc-check-hint">{{ suspendHint(dlg.user) }}</p>

            <div class="acc-section-title">{{ dlg.user.role === 'admin' ? '更改密码（仅限管理员账号）' : '重置密码' }}</div>
            <p v-if="dlg.user.role !== 'admin'" class="hint acc-pin-hint">给观察者设置的是临时密码（6–64 位），对方首次登录必须修改后才能进入系统。</p>
            <div class="login-field">
              <label>{{ dlg.user.role === 'admin' ? '新密码' : '手动指定的新密码' }}</label>
              <input v-model="dlg.form.pin" type="password" autocomplete="new-password" :placeholder="(dlg.user.role === 'admin' && isSelf(dlg.user)) ? '不修改请留空；至少 8 位' : '不修改请留空；临时密码至少 6 位'" @keyup.enter="submitDlg" />
            </div>
            <div class="login-field">
              <label>确认新密码</label>
              <input v-model="dlg.form.confirm_pin" type="password" autocomplete="new-password" placeholder="不修改请留空" @keyup.enter="submitDlg" />
            </div>
            <div v-if="dlg.user.role === 'admin'" class="login-field">
              <label>当前登录账号的密码<span v-if="needsOperatorPin(dlg)" class="acc-required">*</span></label>
              <input v-model="dlg.current_pin" type="password" autocomplete="current-password" :placeholder="needsOperatorPin(dlg) ? '修改管理员账号名或密码需校验操作者身份' : '仅修改管理员账号名或密码时需要填写'" @keyup.enter="submitDlg" />
            </div>
            <p v-if="dlg.user.role === 'admin' && isSelf(dlg.user)" class="hint">给自己改密：新密码至少 8 位，不能是重复字符或与账号名相同。修改账号名、密码或组别后，该账号需重新登录。</p>
            <p v-else class="hint">给他人设置的临时密码至少 6 位（可简单如 000000），对方首次登录必须改成至少 8 位的新密码后才能进入系统。修改账号名、密码或组别后，该账号需重新登录。</p>
          </template>

          <p v-if="dlg.error" class="acc-dlg-error" role="alert">{{ dlg.error }}</p>
        </div>
        <div class="confirm-foot">
          <button type="button" class="btn" :disabled="dlgBusy" @click="closeDlg">取消</button>
          <button type="button" class="btn primary" :disabled="dlgBusy" @click="submitDlg">{{ dlgBusy ? '提交中…' : dlg.mode === 'create' ? '确认新增' : '保存修改' }}</button>
        </div>
      </div>
    </Teleport>

    <!-- 观察者修改本人密码：只读展示账号信息，只提供当前密码 / 新密码 / 确认新密码三个输入框 -->
    <Teleport to="body">
      <template v-if="selfPinDlg">
        <div class="mask dialog-mask acc-mask" @click.self="closeSelfPin"></div>
        <div class="confirm-box acc-dialog" role="dialog" aria-modal="true" aria-label="修改密码">
          <div class="confirm-head">
            <h3>修改密码</h3>
          </div>
          <div class="confirm-body">
            <p class="acc-uid-row">当前账号 <strong>{{ state.user?.username }}</strong><span class="acc-uid-hint">仅可修改本人密码，其他账号资料只读</span></p>
            <div class="login-field">
              <label>当前密码 <span class="acc-required">*</span></label>
              <input v-model="selfPinDlg.old_pin" type="password" autocomplete="current-password" placeholder="请输入当前登录密码" @keyup.enter="submitSelfPin" />
            </div>
            <div class="login-field">
              <label>新密码 <span class="acc-required">*</span></label>
              <input v-model="selfPinDlg.new_pin" type="password" autocomplete="new-password" placeholder="至少 8 位，不能是重复字符或与账号名相同" @keyup.enter="submitSelfPin" />
            </div>
            <div class="login-field">
              <label>确认新密码 <span class="acc-required">*</span></label>
              <input v-model="selfPinDlg.confirm_pin" type="password" autocomplete="new-password" placeholder="再输入一次新密码" @keyup.enter="submitSelfPin" />
            </div>
            <p class="hint">密码至少 8 位，不能是重复字符或与账号名相同。修改成功后该账号的全部会话会退出，请用新密码重新登录。</p>
            <p v-if="selfPinDlg.error" class="acc-dlg-error" role="alert">{{ selfPinDlg.error }}</p>
          </div>
          <div class="confirm-foot">
            <button type="button" class="btn" :disabled="selfPinBusy" @click="closeSelfPin">取消</button>
            <button type="button" class="btn primary" :disabled="selfPinBusy" @click="submitSelfPin">{{ selfPinBusy ? '提交中…' : '确认修改' }}</button>
          </div>
        </div>
      </template>
    </Teleport>
  </div>
</template>

<style scoped>
.page-head { align-items: center; }
.add-account-btn { flex: 0 0 auto; }
.uid-head, .uid-cell { width: 88px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.uid-value { display: inline-block; min-width: 30px; padding: 1px 8px; border-radius: 4px; background: var(--gem-surface-chip, var(--accent-soft, #f2f0f0)); color: var(--gem-ink-muted, var(--muted, #444)); font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 12.5px; font-weight: 600; text-align: center; }
.ops-head, .ops-cell { width: 92px; text-align: right; white-space: nowrap; }
.edit-btn { min-width: 56px; }
.self-tag { margin-left: 6px; font-size: 11px; color: var(--gem-link, #0b57d0); }
.tier-value { display: inline-block; padding: 1px 8px; border-radius: 4px; font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
.tier-value.is-tier1 { background: var(--gem-surface-chip, #f2f0f0); color: var(--gem-ink-muted, #444); }
.tier-value.is-tier2 { background: var(--amber-soft, #fdf0d5); color: var(--amber, #8a5a00); }
/* 账号编辑对话框是 Teleport 到 body 的，和后挂的“创建管理员二次确认”弹窗同为 .confirm-box。
   这里把账号对话框压到全局确认弹窗（--z-toast + 1 / + 2）之下，确认框才会真正显示在最上层。 */
.acc-mask { z-index: calc(var(--z-toast) - 2); }
.acc-dialog { width: min(520px, 94vw); z-index: calc(var(--z-toast) - 1); }
.acc-dialog .confirm-body { max-height: calc(100vh - 170px); overflow-y: auto; padding-top: 8px; }
.acc-dialog .login-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
.acc-dialog .login-field > label { display: flex; align-items: center; font-size: 12.5px; font-weight: 600; color: var(--wms-text-2, var(--text, #333)); line-height: 18px; }
.acc-dialog .login-field input { width: 100%; box-sizing: border-box; }
.acc-select { width: 100%; min-height: 36px; padding: 6px 10px; border: 1px solid var(--wms-border-strong, var(--line, #d8d0c5)); border-radius: 6px; background: var(--wms-input-bg, var(--surface, #fff)); color: var(--wms-text, var(--text, #222)); font-family: inherit; font-size: 13.5px; line-height: 20px; }
.acc-select:focus { outline: none; border-color: var(--wms-accent, var(--accent, #5e7a45)); box-shadow: 0 0 0 3px var(--wms-focus-ring, rgba(94, 122, 69, .16)); }
.acc-readonly { display: flex; align-items: center; gap: 8px; min-height: 34px; }
.acc-uid-row { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 13px; color: var(--wms-text-2, var(--muted, #666)); }
.acc-uid-value { display: inline-block; min-width: 28px; padding: 1px 8px; border-radius: 4px; background: var(--wms-surface-chip, var(--gem-surface-chip, #f2f0f0)); color: var(--wms-text, var(--text, #222)); font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-weight: 600; text-align: center; }
.acc-uid-hint { font-size: 12px; color: var(--wms-text-3, var(--muted, #888)); }
.acc-check { display: flex; align-items: center; gap: 8px; margin: 2px 0 2px; padding: 9px 11px; border: 1px solid var(--wms-border, var(--line, #ddd)); border-radius: 6px; background: var(--wms-surface-2, rgba(127, 127, 127, .06)); color: var(--wms-text, var(--text, #222)); font-size: 13px; font-weight: 500; cursor: pointer; }
.acc-check.is-disabled { opacity: .55; cursor: not-allowed; }
.acc-section-title { margin: 14px 0 8px; padding-top: 12px; border-top: 1px dashed var(--wms-border, var(--line, #ddd)); font-size: 13px; font-weight: 600; color: var(--wms-text, var(--text, #222)); }
.acc-dialog .hint { margin: 4px 0 0; font-size: 12px; line-height: 1.55; color: var(--wms-text-3, var(--muted, #777)); }
.acc-dialog .acc-pin-hint { margin: 0 0 10px; }
.acc-dialog .acc-check-hint { margin: 2px 0 0 2px; }
.acc-required { margin-left: 3px; color: var(--wms-danger, var(--red, #c0392b)); }
.acc-dlg-error { margin: 10px 0 0; font-size: 12.5px; color: var(--wms-danger, var(--red, #c0392b)); }
</style>
