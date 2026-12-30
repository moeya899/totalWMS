// ============================================================
// 每日报告的编辑状态与数据装配 —— 电脑弹窗、手机页面共用同一份。
// 这里只管「规则」，不管「怎么点」：
//   · 出货详情名单：从客户资料添加 / 手输添加 / 移除 / 改派司机 / 组内排序 / 改名，
//     同一客户名全表只允许出现一次（所以分到 A 司机后，B 司机那边就选不到他）；
//   · 司机分组：每个客户带一个 driver_id，分组由 core/dailyReport.js 的 groupByDriver 派生，
//     编号在每组内各自从 1 开始；
//   · 切换报告日期 = 重新识别当日客户（手工调整与司机分配随之重置）；
//   · 第三段范围：默认按名称定位「日常点数」×「成品仓」，找不到时由界面让用户手选；
//   · 打开时先拉一次最新数据，再读库存余额；预览图与导出图共用同一份 report。
// 司机分配只存在于这份内存状态里：需求方明确「司机和客户没有稳定的映射关系」，
// 所以每次出报告重新分，不写回客户资料，报告依然是纯只读。
// 两端都支持「按住拖动手柄拖拽 + ↑↓ 微调」；差别在联想下拉 / 底部动作单与交付方式。
// ============================================================
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { state, actions } from '../stores/useApp.js'
import {
  shipmentCustomers, buildDailyReport, resolveDailyScope,
  groupByDriver, pendingShipments, UNASSIGNED_DRIVER
} from '../core/dailyReport.js'
import { dailyReportDataUrl, dailyReportBlob, DESKTOP_CANVAS_LIMITS } from '../core/dailyReportImage.js'
import { ensureExportFonts } from '../core/exportTheme.js'
import { businessNowIso, currentBusinessDateKey } from '../core/time.js'

export function useDailyReport (opts = {}) {
  // 预览倍率与画布限值可按端覆盖（手机浏览器画布上限低得多）
  const previewOpts = opts.preview || null

  // 「今天」由服务端对齐的单调时钟推进；读取 server_time 只是为了在每次 refresh 后触发重算。
  const today = computed(() => {
    void state.server_time
    return currentBusinessDateKey(state.server_time || undefined)
  })
  const date = ref(today.value)
  // 用户亲手改过日期后，即使跨零点也不再自动跟随今天；自动换日也不能反过来把手选标成手动。
  let dateManuallyChosen = false
  let applyingDefaultDate = false
  const phase = ref('loading') // loading | ready | error
  const balanceRows = ref([])

  // ---- ① 出货详情：客户名单（每项带 driver_id，null = 未分配） ----
  const customers = ref([])
  // 新加客户的默认归属：v1.0.30 去掉了「先选司机」，所以恒为 null（= 未指定司机），
  // 加进来之后再在行内下拉里改派。保留这个 ref 是因为 addCustom / onPickCustomer 还要读它。
  const activeDriverId = ref(null)
  const customName = ref('')

  // ---- ② 待发货（需求方 2026-12-08）：未确认出库单，可调序、可同客户合并、可逐单隐藏 ----
  // 顺序只存在这份内存状态里（doc_id 数组 / 合并后的客户组 key 数组），
  // 不写回任何单据——报告全程只读，调序只是「这张图上先写谁」。
  const pendingDocOrder = ref([])
  const pendingGroupOrder = ref([])
  const pendingMerge = ref(false)
  // v1.0.29：点 X 剔出报告的单据（doc_id 集合）。只影响这张图，不动单据本身。
  // 用 Set 而不是数组：重复点同一张单不会叠出多条，判断也是 O(1)。
  const pendingHidden = ref(new Set())
  // 刚录入的新单会以「追加」姿态出现（不在 order 里就排末尾），不需要重置顺序。

  // 界面上的待发货行：与图片第二段完全同一份（report.pending）
  const pendingRows = computed(() => report.value.pending || [])

  /** 当前显示顺序的 key 列表（未合并 = doc_id，合并 = 客户组 key） */
  function pendingKeys () {
    return pendingMerge.value
      ? pendingRows.value.map(g => g.key)
      : pendingRows.value.map(r => r.doc_id)
  }
  /** 上移 / 下移一行（或一组）。越界静默返回，界面按钮也会禁用 */
  function movePending (i, delta) {
    const keys = pendingKeys()
    const j = i + delta
    if (i < 0 || j < 0 || j >= keys.length) return
    ;[keys[i], keys[j]] = [keys[j], keys[i]]
    if (pendingMerge.value) pendingGroupOrder.value = keys
    else pendingDocOrder.value = keys
  }
  /** 拖动排序：移动到目标行之后（向下拖）或之前（向上拖）；合并 / 未合并两种 key 空间各自生效 */
  function reorderPendingByKey (sourceKey, targetKey) {
    // DOM 行 key 是展示键（r.key，如 d:340 / 客户组 key）；pendingKeys() 在未合并时是 doc_id 数字。
    // 先按展示行 key 找到在 pendingRows 里的位置，再对真正的顺序数组做插入式移动。
    const rows = pendingRows.value
    const from = rows.findIndex(r => String(r.key) === String(sourceKey))
    const to = rows.findIndex(r => String(r.key) === String(targetKey))
    if (from < 0 || to < 0 || from === to) return
    const keys = pendingKeys().slice()
    if (from >= keys.length || to >= keys.length) return
    const moved = keys.splice(from, 1)[0]
    keys.splice(to, 0, moved)
    if (pendingMerge.value) pendingGroupOrder.value = keys
    else pendingDocOrder.value = keys
  }
  /** 恢复默认顺序：按开单时刻从早到晚（积压最久的在前） */
  function resetPendingOrder () {
    pendingDocOrder.value = []
    pendingGroupOrder.value = []
  }
  /** 切换合并：两种视图的 key 空间不同，各自记各自的顺序 */
  function togglePendingMerge () {
    pendingMerge.value = !pendingMerge.value
  }

  /**
   * 隐藏一单（行尾 X 按钮，需求方 2026-12-08）：
   * 该单从待发货里消失，导出的 PNG 也少这一行。只影响这张报告，不动单据。
   *
   * 合并模式下这一行可能是「同客户 N 张单」，此时把组内所有单一起隐藏——
   * 用户在图上看到的是一整行，点它旁边的 X 就该整行消失，不能留半行。
   */
  function hidePending (i) {
    const row = pendingRows.value[i]
    if (!row) return
    const ids = row.docs && row.docs.length ? row.docs.map(d => Number(d.doc_id)) : [Number(row.doc_id)]
    const next = new Set(pendingHidden.value)
    for (const id of ids) if (Number.isFinite(id)) next.add(id)
    pendingHidden.value = next   // 换新 Set 才会触发 computed 重算
    // 顺序里残留的 id 不用清：被隐藏的行已经不参与排序，恢复自动识别会一并清掉
  }

  /**
   * 恢复自动识别：重新拉一次最新单据，然后把「顺序 / 合并 / 隐藏」全部清空，
   * 让待发货回到「系统自动认出来的全部已录入未确认出库单」原样（需求方 2026-12-08）。
   *
   * 与 resetPendingOrder 的区别：那个只还原顺序，不动隐藏与合并。
   * 这里必须先 refresh，否则刚在别的端新建的单不会出现——「重新拉取」是这个按钮的语义。
   */
  async function resetPendingAuto () {
    await actions.refresh()
    pendingDocOrder.value = []
    pendingGroupOrder.value = []
    pendingHidden.value = new Set()
    pendingMerge.value = false
  }

  const pendingDirty = computed(() =>
    pendingDocOrder.value.length > 0 || pendingGroupOrder.value.length > 0 ||
    pendingHidden.value.size > 0 || pendingMerge.value)

  // ---- ③ 范围：默认按名称自动定位「日常点数」×「成品仓」 ----
  const initScope = resolveDailyScope(state.combos, state.locations)
  const comboId = ref(initScope.combo ? initScope.combo.id : '')
  const locId = ref(initScope.loc ? initScope.loc.id : '')
  const hideZero = ref(false)

  // ---- 预览与导出 ----
  const previewUrl = ref('')
  const previewError = ref('')
  const downloading = ref(false)
  // 预览哪一份：'all' 整份日报 / 'ship' 仅出货详情。导出时也按同一个选择给默认值。
  const previewSection = ref('all')

  // 「在用」口径与单据录入页一致：没写 active 字段、或 active 为真，才算在用
  const isActive = p => p.active === undefined || p.active === true || Number(p.active) === 1

  const allDrivers = computed(() => state.drivers || [])
  // 可选司机：只列在用的（需求方要求：不活跃的不能在下拉框里选到）
  const driverOptions = computed(() => allDrivers.value
    .filter(isActive)
    .map(d => ({
      value: d.id, label: d.name,
      sub: [d.plate_no, d.phone].filter(Boolean).join(' · '),
      keywords: `${d.name} ${d.plate_no || ''} ${d.phone || ''}`
    })))

  // 分组时用的司机全集 = 在用司机 ∪ 名单里被引用到的司机。
  // 后者很重要：司机被设为不活跃之后，当天已经排给他的客户不能变成「未指定」，
  // 否则报告会悄悄把送货责任抹掉。顺序沿用资料里的顺序（id），保证每次导出一致。
  const groupDrivers = computed(() => {
    const usedIds = new Set(customers.value.map(c => c.driver_id).filter(v => v != null).map(Number))
    return allDrivers.value
      .filter(d => isActive(d) || usedIds.has(Number(d.id)))
      .map(d => ({ id: Number(d.id), name: d.name, plate_no: d.plate_no || '', phone: d.phone || '' }))
  })

  // 派生分组：组顺序 = 司机资料顺序，未指定司机的那组恒排最后
  // 每项客户都带上 flatIndex（在 customers 里的下标），界面改派 / 移除直接用它，
  // 不再用 indexOf 找——客户名可能重复，对象引用也可能被拷贝，下标才是唯一可靠定位。
  const groups = computed(() => groupByDriver(
    customers.value.map((c, i) => ({ ...c, flatIndex: i })),
    groupDrivers.value
  ))
  const unassignedCount = computed(() => customers.value.filter(c => c.driver_id == null).length)

  // 客户名 → 已分到哪个司机（用于联想列表标「已在 X 司机」、以及拦截重复添加）
  const takenMap = computed(() => {
    const m = new Map()
    const nameById = new Map(allDrivers.value.map(d => [Number(d.id), d.name]))
    for (const c of customers.value) {
      m.set(c.name, c.driver_id == null ? '' : (nameById.get(Number(c.driver_id)) || ''))
    }
    return m
  })
  const nameSet = computed(() => new Set(customers.value.map(c => c.name)))

  // ---- 发自文识别：只认已确认出库单，按首次确认先后排 ----
  const autoCustomers = computed(() => shipmentCustomers(state.documents, date.value))
  // 名单与「某一天的自动识别结果」不一致（增 / 删 / 排序 / 改名 / 分司机）即为手工调整过
  const dirtyAgainst = (list, dateKey) => {
    const b = shipmentCustomers(state.documents, dateKey)
    return list.length !== b.length ||
      list.some((c, i) => c.key !== b[i].key || c.name !== b[i].name || c.driver_id != null)
  }
  const isDirty = computed(() => dirtyAgainst(customers.value, date.value))

  function resetCustomers () {
    // 必须拷贝：customers 会被 push / splice 原地修改，直接引用 computed 缓存的那份数组会把
    // 「自动识别结果」一起改掉，isDirty 永远判成「没调整过」。
    // 恢复自动识别 = 清空所有手工司机分配（司机映射本来就不持久，重置是预期行为）。
    customers.value = autoCustomers.value.map(c => ({ ...c, driver_id: null }))
    activeDriverId.value = null
  }

  /**
   * 「重新识别客户」（v1.0.30，需求方 2026-12-08 报的问题）：
   * 旧实现直接调 resetCustomers，只按**本地已有快照**重算，别的端刚确认的出库单根本看不到；
   * 而且按钮绑了 :disabled="!customers.length"，把名单里的客户全打叉后就灰掉了，
   * 恰恰「全删光了想重新拉一遍」这个最需要它的场景用不了。
   *
   * 现在：① 先 refresh 拉服务端最新单据；② 再按报告日期（右上角那个日期）重新识别；
   *      ③ 语义是「补齐」而不是「重置」——
   *         · 已在名单里的客户：保留原位置与司机分配，只刷新「自动 · N 单」；
   *         · 被用户打叉删掉的自动客户：重新补回；
   *         · 手工输入添加的客户：原样保留在末尾（不该被重新识别抹掉）。
   * 返回新补回的家数，供界面提示。
   */
  async function rerecognizeCustomers () {
    await actions.refresh()
    const autoList = shipmentCustomers(state.documents, date.value)
    const autoNames = new Set(autoList.map(c => c.name))
    const exist = new Map(customers.value.map(c => [c.name, c]))
    const out = []
    for (const a of autoList) {
      const old = exist.get(a.name)
      if (old) {
        // 已在名单里：只更新自动标记与单数，司机分配和位置一律不动
        old.auto = true
        old.doc_count = a.doc_count
        out.push(old)
      } else {
        out.push({ ...a, driver_id: null })
      }
    }
    // 手工添加的客户（不在自动识别结果里）原样保留，排在后面
    for (const c of customers.value) if (!autoNames.has(c.name)) out.push(c)
    const added = out.length - customers.value.length
    customers.value = out
    if (opts.onRerecognize) opts.onRerecognize({ added, total: autoList.length, date: date.value })
    return added
  }
  // 切日期 = 换了一天的单据，名单按新日期重新识别；原手工调整保不住，通知界面提示一句。
  // v-model 直接改 date，因此用同步监听区分「用户手选」与 load() 的自动换日。
  watch(date, (nv, ov) => {
    if (applyingDefaultDate || nv === ov) return
    dateManuallyChosen = true
    const hadManual = dirtyAgainst(customers.value, ov)
    resetCustomers()
    if (opts.onDateChange) opts.onDateChange({ hadManual })
  }, { flush: 'sync' })

  // 可从资料里添加的客户：只列在用的。停用的客户不再出货，列出来只会挡在联想结果前面
  //（需求方 2026-12-05：默认不显示已经停用、不活跃的客户）。
  const customerOptions = computed(() => state.partners
    .filter(p => p.kind === 'customer' && !p.deleted_at && isActive(p))
    .map(p => {
      const taken = takenMap.value.get(p.name)
      return {
        value: p.id, label: p.name, sub: p.code, keywords: `${p.code} ${p.name}`,
        // 已在名单里（不论分给谁都不可再选）：需求方要求一个客户只能属于一个司机
        disabled: nameSet.value.has(p.name),
        tag: nameSet.value.has(p.name) ? (taken ? `已在${taken}` : '已在名单') : ''
      }
    }))

  // ---- 输入联想（手机端用；电脑端由 ComboSelect 自己按同样的规则筛） ----
  // 规则与 ComboSelect 一致：关键字按空格拆词，每个词都要出现在「编码 名称」里（不分大小写）。
  const matchOptions = (list, q) => {
    const tokens = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!tokens.length) return []
    return list.filter(o => {
      const h = [o.label, o.sub, o.keywords].filter(v => v != null && v !== false).join(' ').toLowerCase()
      return tokens.every(t => h.includes(t))
    })
  }
  // 手机端把「从资料联想」和「手输名称」合成一个输入框：
  //   输入时下面浮出匹配的在用客户，点一条即加入（归「未指定司机」，v1.0.30 起没有预选司机）；
  //   不点、直接回车或点「添加」：名称或编码与某个在用客户完全一致就按资料添加，否则当手输名称。
  const pickText = ref('')
  const pickFocus = ref(false)
  const PICK_SUGGEST = 8
  const customerMatches = computed(() => matchOptions(customerOptions.value, pickText.value).slice(0, PICK_SUGGEST))
  function commitPick (o = null) {
    // 点了候选项：直接按资料添加
    if (o) {
      pickText.value = ''
      onPickCustomer(o)
      return true
    }
    const raw = String(pickText.value || '').trim()
    if (!raw) { actions.notify('error', '请输入客户名称'); return false }
    const lower = raw.toLowerCase()
    const hit = customerOptions.value.find(o => !o.disabled && (o.label === raw || String(o.sub || '').toLowerCase() === lower))
    pickText.value = ''
    // hit 已排除「已在名单中」的，这里一定能加进去
    if (hit) { onPickCustomer(hit); return true }
    customName.value = raw
    return addCustom()
  }
  const comboOptions = computed(() => (state.combos || []).map(c => ({ value: c.id, label: c.name, sub: `${(c.sku_ids || []).length} 个商品` })))
  const locOptions = computed(() => (state.locations || []).map(l => ({ value: l.id, label: l.name, sub: l.code, keywords: `${l.code} ${l.name}` })))

  /** 当前分组目标的司机（对象，不是 id），供界面提示「正在往谁名下加」 */
  const activeDriver = computed(() => allDrivers.value.find(d => Number(d.id) === Number(activeDriverId.value)) || null)

  function onPickCustomer (o) {
    if (!o || o.value === '' || o.value == null) return
    const taken = takenMap.value.get(o.label)
    if (nameSet.value.has(o.label)) {
      actions.notify('error', taken ? `「${o.label}」已分给${taken}` : `「${o.label}」已在出货名单中`)
      return
    }
    customers.value.push({
      key: `id:${o.value}`, name: o.label, partner_id: Number(o.value),
      doc_count: 0, auto: false, driver_id: activeDriverId.value == null ? null : Number(activeDriverId.value)
    })
  }
  function addCustom () {
    const name = String(customName.value || '').trim()
    if (!name) { actions.notify('error', '请输入客户名称'); return false }
    const taken = takenMap.value.get(name)
    if (nameSet.value.has(name)) {
      actions.notify('error', taken ? `「${name}」已分给${taken}` : `「${name}」已在出货名单中`)
      return false
    }
    customers.value.push({
      key: `name:${name}`, name, partner_id: null,
      doc_count: 0, auto: false, driver_id: activeDriverId.value == null ? null : Number(activeDriverId.value)
    })
    customName.value = ''
    return true
  }
  function removeCustomer (i) {
    customers.value.splice(i, 1)
  }

  /** 改派：把某一行的客户换到另一个司机（null = 未指定）。这是需求里「A 的不能给 B」的正向操作 */
  function setCustomerDriver (i, driverId) {
    const c = customers.value[i]
    if (!c) return
    c.driver_id = driverId == null || driverId === '' ? null : Number(driverId)
  }

  // ---- 组内排序 ----
  // 上下移只在「同一个司机」的相邻客户之间交换，不会把客户悄悄挪到别的司机名下。
  function moveCustomer (i, delta) {
    const list = customers.value
    const cur = list[i]
    if (!cur) return
    const sameDriver = v => (v.driver_id ?? null) === (cur.driver_id ?? null)
    let j = i + delta
    while (j >= 0 && j < list.length && !sameDriver(list[j])) j += delta
    if (j < 0 || j >= list.length) return
    ;[list[i], list[j]] = [list[j], list[i]]
  }
  /** 拖动排序：只允许同一司机组内移动，不改变司机归属；移动后在组内保持目标相对位置 */
  function reorderCustomerByKey (sourceKey, targetKey) {
    const list = customers.value
    const from = list.findIndex(c => c.key === sourceKey)
    const to = list.findIndex(c => c.key === targetKey)
    if (from < 0 || to < 0 || from === to) return
    if ((list[from].driver_id ?? null) !== (list[to].driver_id ?? null)) return
    const moved = list.splice(from, 1)[0]
    const at = list.findIndex(c => c.key === targetKey)
    list.splice(from < to ? at + 1 : at, 0, moved)
  }

  // ---- 报告数据：界面预览与导出图片共用同一份 ----
  const report = computed(() => buildDailyReport({
    dateKey: date.value,
    documents: state.documents,
    monitorRows: state.monitor_rows,
    balanceRows: balanceRows.value,
    skus: state.skus,
    combos: state.combos,
    locations: state.locations,
    customers: customers.value.map(c => ({
      key: c.key, name: c.name, doc_count: c.doc_count, auto: c.auto, driver_id: c.driver_id
    })),
    drivers: groupDrivers.value,
    comboId: comboId.value,
    locId: locId.value,
    hideZero: hideZero.value,
    period: state.period,
    // 待发货：手工顺序 / 合并开关 / 隐藏集合 / 「距今天数」基准日（恒取今天，不跟报告日期走）
    pendingOrder: pendingDocOrder.value,
    pendingMerge: pendingMerge.value,
    pendingGroupOrder: pendingGroupOrder.value,
    pendingHidden: pendingHidden.value,
    todayKey: today.value,
    // 图上导出时刻同样取服务端对齐时钟，而不是浏览器本地时钟。
    generatedAt: businessNowIso()
  }))

  let previewTimer = null
  let previewSeq = 0
  watch([report, phase, previewSection], () => {
    clearTimeout(previewTimer)
    const seq = ++previewSeq
    previewError.value = ''
    if (phase.value !== 'ready') return
    previewTimer = setTimeout(async () => {
      try {
        await ensureExportFonts(typeof document !== 'undefined' ? document.body.innerText : '')
        if (seq !== previewSeq || phase.value !== 'ready') return
        const lim = previewOpts?.limits || DESKTOP_CANVAS_LIMITS
        previewUrl.value = dailyReportDataUrl(report.value, previewOpts?.scale ?? 1, lim, previewSection.value)
      } catch (e) {
        previewUrl.value = ''
        previewError.value = '预览生成失败：' + (e?.message || '未知错误')
      }
    }, 120)
  })

  async function load () {
    const oldToday = today.value
    phase.value = 'loading'
    // 多人共用一个云端库：先拉一次最新数据，别拿登录时的旧快照出报告
    await actions.refresh()
    const newToday = today.value
    // 未手选且日期仍停在旧的默认「今天」：随刷新后的上海业务日一起换到新今天。
    if (!dateManuallyChosen && date.value === oldToday && newToday && newToday !== date.value) {
      applyingDefaultDate = true
      try { date.value = newToday } finally { applyingDefaultDate = false }
    }
    resetCustomers()
    const out = await actions.queryBalance({})
    if (!out) { phase.value = 'error'; return }
    balanceRows.value = out.rows || []
    phase.value = 'ready'
  }

  /**
   * 生成导出用 PNG（单张 Blob）。这里不弹任何提示，成功失败都交给调用方：
   * 电脑端走下载、手机端走查看器长按保存或系统分享，提示方式不一样。
   * opts.section：'all' 整份日报（默认）/ 'ship' 仅出货详情。
   */
  async function exportPng ({ scale = 2, limits = null, section = 'all' } = {}) {
    if (downloading.value || phase.value !== 'ready') return { ok: false, error: 'not-ready' }
    downloading.value = true
    try {
      return { ok: true, ...(await dailyReportBlob(report.value, { scale, limits, section })) }
    } catch (e) {
      return { ok: false, error: e?.message || '未知错误' }
    } finally {
      downloading.value = false
    }
  }

  onMounted(load)
  onBeforeUnmount(() => clearTimeout(previewTimer))

  return {
    today, date, phase, balanceRows,
    customers, groups, activeDriverId, activeDriver, unassignedCount,
    pickId: activeDriverId, // 兼容旧命名：界面里两个下拉都可绑它
    customName,
    comboId, locId, hideZero,
    previewUrl, previewError, downloading, previewSection,
    isDirty, nameSet, takenMap, customerOptions, driverOptions, comboOptions, locOptions, report,
    pickText, pickFocus, customerMatches, commitPick, UNASSIGNED_DRIVER,
    resetCustomers, rerecognizeCustomers, onPickCustomer, addCustom, removeCustomer, moveCustomer, reorderCustomerByKey,
    setCustomerDriver,
    pendingRows, pendingMerge, pendingDirty, movePending, reorderPendingByKey, resetPendingOrder, togglePendingMerge,
    pendingHidden, hidePending, resetPendingAuto,
    load, exportPng
  }
}
