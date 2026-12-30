// P1-05 资产性能四维不变量回归：纯规则（默认/矛盾组合/非法枚举/质检依据/编辑/入库覆盖）、
// DDL 静态与列解析、asset-schema.js 幂等收口（假 queryable，不连任何数据库）、历史复核只读报告。
// 运行：node deploy/check-asset-perf.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.env.DATABASE_URL ||= 'postgresql://stub:stub@127.0.0.1:5432/stub'

let pass = 0, fail = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('PASS ' + name) }
  else { fail++; console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const throws400 = fn => { try { fn(); return false } catch (e) { return e?.status === 400 } }
const pick = p => ({ appearance: p.appearance, func_state: p.func_state, inspection: p.inspection, accessories: p.accessories })
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const srv = read('server/asset.js')
const {
  ASSET_PERF_DEFAULTS, ASSET_PERF_BASIS_FIELDS, enforcePerfRule, isUninspectedInspection,
  resolveCreatePerf, resolveOverridePerf, resolveEditPerf
} = await import('../server/asset.js')
const {
  ASSET_PERF_CHECKS, ASSET_PERF_COLUMN_DEFAULTS, ASSET_PERF_LEGACY_REVIEW_SQL,
  ensureAssetPerfSchema, reportAssetPerfLegacy, formatAssetPerfLegacyReport
} = await import('../server/asset-schema.js')
const { schemaColumnSpecs } = await import('../server/db.js')

// ============================================================ 1. 缺省与结构不变量
const DEFAULTS = { appearance: 'intact', func_state: 'unknown', inspection: 'unchecked', accessories: 'complete' }
check('缺省常量：未质检 + 未知（前后端/服务端默认口径）', eq(ASSET_PERF_DEFAULTS, DEFAULTS))
check('依据字段复用现有表单：建卡备注 remark / 编辑改动原因 reason / 入库单备注 note',
  eq(ASSET_PERF_BASIS_FIELDS, { create: 'remark', edit: 'reason', zcrk: 'note' }))
check('新建：不传四维 = 外观完好/功能未知/未质检/配件完好', eq(resolveCreatePerf({}, ''), DEFAULTS))
check('新建：显式空串/undefined 也走安全缺省，不再用 || 把空值变成 ok/runnable',
  eq(resolveCreatePerf({ appearance: '', func_state: '', inspection: '', accessories: '' }, undefined), DEFAULTS) &&
  eq(resolveCreatePerf({ appearance: undefined, func_state: undefined, inspection: undefined, accessories: undefined }, null), DEFAULTS))
check('新建：只传无关字段（型号等）不会产生任何性能结论', eq(resolveCreatePerf({ model: 'X1', priceYuan: '1', remark: '普通备注' }, '普通备注'), DEFAULTS))
check('enforcePerfRule：unchecked/unable 均强制 unknown（不是只处理 unable）',
  isUninspectedInspection('unchecked') && isUninspectedInspection('unable') && !isUninspectedInspection('ok') && !isUninspectedInspection('power') &&
  enforcePerfRule({ inspection: 'unchecked', func_state: 'runnable' }).func_state === 'unknown' &&
  enforcePerfRule({ inspection: 'unchecked', func_state: 'down' }).func_state === 'unknown' &&
  enforcePerfRule({ inspection: 'unable', func_state: 'runnable' }).func_state === 'unknown' &&
  enforcePerfRule({ inspection: 'unable', func_state: 'down' }).func_state === 'unknown' &&
  enforcePerfRule({ inspection: 'ok', func_state: 'runnable' }).func_state === 'runnable')

// ============================================================ 2. 新建入口
const contradictions = [
  ['unchecked+runnable', { inspection: 'unchecked', func_state: 'runnable' }, {}, { inspection: 'unchecked', func_state: 'unknown' }],
  ['unchecked+down', { inspection: 'unchecked', func_state: 'down' }, {}, { inspection: 'unchecked', func_state: 'unknown' }],
  ['unchecked+partial', { inspection: 'unchecked', func_state: 'partial' }, {}, { inspection: 'unchecked', func_state: 'unknown' }],
  ['unable+runnable', { inspection: 'unable', func_state: 'runnable' }, {}, { inspection: 'unable', func_state: 'unknown' }],
  ['unable+down', { inspection: 'unable', func_state: 'down' }, {}, { inspection: 'unable', func_state: 'unknown' }],
  ['unable+partial 即使带依据也未知', { inspection: 'unable', func_state: 'partial' }, { basis: '有依据' }, { inspection: 'unable', func_state: 'unknown' }],
  ['仅传 func_state=runnable（质检缺省 unchecked）→ 未知', { func_state: 'runnable' }, {}, { inspection: 'unchecked', func_state: 'unknown' }]
]
for (const [name, raw, opt, want] of contradictions) {
  const got = resolveCreatePerf(raw, opt.basis || '')
  check('新建矛盾组合：' + name, got.inspection === want.inspection && got.func_state === want.func_state, JSON.stringify(got))
}
check('新建：声明 ok+runnable 但缺少/空白质检依据 → 不承认结论，降为 unchecked+unknown（仍可正常建档）',
  pick(resolveCreatePerf({ inspection: 'ok', func_state: 'runnable' }, '')) .inspection === 'unchecked' &&
  resolveCreatePerf({ inspection: 'ok', func_state: 'runnable' }, '').func_state === 'unknown' &&
  resolveCreatePerf({ inspection: 'ok', func_state: 'runnable' }, '   \t').func_state === 'unknown')
check('新建：声明 ok 但无依据 → ok 本身也降为 unchecked；仅 ok 有依据、功能缺省为 unknown 时保留 ok/unknown',
  resolveCreatePerf({ inspection: 'ok' }, '').inspection === 'unchecked' &&
  eq(pick(resolveCreatePerf({ inspection: 'ok' }, '2026-12-27 通电自检合格')), { appearance: 'intact', func_state: 'unknown', inspection: 'ok', accessories: 'complete' }))
check('新建：ok+runnable + 明确依据（备注）→ 正常保留 ok/runnable',
  eq(pick(resolveCreatePerf({ inspection: 'ok', func_state: 'runnable' }, '2026-12-27 到场验收：通电开机自检正常')), { appearance: 'intact', func_state: 'runnable', inspection: 'ok', accessories: 'complete' }))
check('新建：仅通电测试 power 不足以支撑 runnable → unknown；power+partial/down 可如实登记',
  resolveCreatePerf({ inspection: 'power', func_state: 'runnable' }, '仅通电').func_state === 'unknown' &&
  resolveCreatePerf({ inspection: 'power', func_state: 'partial' }, '').func_state === 'partial' &&
  resolveCreatePerf({ inspection: 'power', func_state: 'down' }, '').func_state === 'down')
check('新建：合法枚举与其它维度取值照常保存',
  eq(pick(resolveCreatePerf({ appearance: 'minor', inspection: 'power', func_state: 'partial', accessories: 'missing' }, '')), { appearance: 'minor', func_state: 'partial', inspection: 'power', accessories: 'missing' }))
{
  const bads = [
    ['inspection=bogus', { inspection: 'bogus' }], ['func_state=bogus', { func_state: 'bogus' }],
    ['appearance=bogus', { appearance: 'bogus' }], ['accessories=bogus', { accessories: 'bogus' }],
    ['unable+bogus（先校验原始枚举，矛盾组合也不能掩盖非法值）', { inspection: 'unable', func_state: 'bogus' }],
    ['unchecked+bogus', { inspection: 'unchecked', func_state: 'bogus' }],
    ['null', { inspection: null }], ['0', { inspection: 0 }], ['false', { func_state: false }], ['数字状态', { func_state: 1 }]
  ]
  check('新建：非法枚举（含矛盾组合里的非法 func_state、null/0/false）一律 400', bads.every(([, raw]) => throws400(() => resolveCreatePerf(raw, '有依据'))),
    bads.filter(([, raw]) => !throws400(() => resolveCreatePerf(raw, '有依据'))).map(([n]) => n).join(','))
}

// ============================================================ 3. 入库单 ZCRK 覆盖
const baseOK = { appearance: 'intact', func_state: 'runnable', inspection: 'ok', accessories: 'complete' }
const baseDone = { appearance: 'minor', func_state: 'partial', inspection: 'power', accessories: 'missing' }
check('ZCRK：本次不提交任何性能字段 → 旧记录原样保留（包括历史 ok/runnable，不重新审查、不静默改写）',
  eq(resolveOverridePerf(baseOK, {}, ''), baseOK) && eq(resolveOverridePerf(baseDone, {}, ''), baseDone))
check('ZCRK：旧记录本身不一致（unchecked/unable + 非 unknown）→ 本次写库后强制 unknown',
  resolveOverridePerf({ ...baseOK, inspection: 'unchecked' }, {}, '').func_state === 'unknown' &&
  resolveOverridePerf({ ...baseOK, inspection: 'unable' }, {}, '备注').func_state === 'unknown')
check('ZCRK：未质检/无法质检覆盖时，即使请求传 runnable/down/partial 也一律 unknown',
  resolveOverridePerf(baseOK, { inspection: 'unchecked', func_state: 'runnable' }, '依据').func_state === 'unknown' &&
  resolveOverridePerf(baseOK, { inspection: 'unchecked', func_state: 'down' }, '依据').func_state === 'unknown' &&
  resolveOverridePerf(baseOK, { inspection: 'unable', func_state: 'down' }, '依据').func_state === 'unknown' &&
  resolveOverridePerf(baseOK, { inspection: 'unable', func_state: 'runnable' }, '依据').func_state === 'unknown')
check('ZCRK：本次声明 ok+runnable 但单据备注为空 → 降为 unchecked+unknown',
  eq(pick(resolveOverridePerf(baseDone, { inspection: 'ok', func_state: 'runnable' }, '   ')), { appearance: 'minor', func_state: 'unknown', inspection: 'unchecked', accessories: 'missing' }))
check('ZCRK：本次声明 ok+runnable 且有单据备注依据 → 保留 ok/runnable',
  eq(pick(resolveOverridePerf(baseDone, { inspection: 'ok', func_state: 'runnable' }, '巡检收回：通电开机运行正常')), { appearance: 'minor', func_state: 'runnable', inspection: 'ok', accessories: 'missing' }))
check('ZCRK：仅通电 power 即使有依据也不支撑 runnable；power+partial 可如实登记',
  resolveOverridePerf(baseOK, { inspection: 'power', func_state: 'runnable' }, '有依据').func_state === 'unknown' &&
  resolveOverridePerf(baseDone, { func_state: 'partial' }, '').func_state === 'partial')
check('ZCRK：仅改质检为 power/unchecked → 原有 runnable 失去 ok 依据，强制 unknown',
  resolveOverridePerf(baseOK, { inspection: 'power' }, '有依据').func_state === 'unknown' &&
  resolveOverridePerf(baseOK, { inspection: 'unchecked' }, '有依据').func_state === 'unknown')
check('ZCRK：旧 ok/unknown 只把功能改为 runnable → 需本次依据；有依据后 ok/runnable 成立',
  resolveOverridePerf({ ...baseOK, func_state: 'unknown' }, { func_state: 'runnable' }, '').func_state === 'unknown' &&
  resolveOverridePerf({ ...baseOK, func_state: 'unknown' }, { func_state: 'runnable' }, '复检合格').func_state === 'runnable')
check('ZCRK：非法枚举（含 unable+bogus）仍 400',
  throws400(() => resolveOverridePerf(baseOK, { func_state: 'bogus' }, '依据')) &&
  throws400(() => resolveOverridePerf(baseOK, { inspection: 'unable', func_state: 'bogus' }, '依据')) &&
  throws400(() => resolveOverridePerf(baseOK, { appearance: 'bogus' }, '依据')))

// ============================================================ 4. 编辑入口
const baseNew = { ...DEFAULTS }
check('编辑：unchecked+未知 上同时新声明 ok+runnable，无改动原因 → 不承认结论（unchecked/unknown）',
  eq(pick(resolveEditPerf(baseNew, { inspection: 'ok', func_state: 'runnable' }, '')), { appearance: 'intact', func_state: 'unknown', inspection: 'unchecked', accessories: 'complete' }))
check('编辑：有改动原因作为质检依据 → 可正常升级为 ok/runnable',
  eq(pick(resolveEditPerf(baseNew, { inspection: 'ok', func_state: 'runnable' }, '2026-12-27 复检：通电运行 10 分钟正常')), { appearance: 'intact', func_state: 'runnable', inspection: 'ok', accessories: 'complete' }))
check('编辑：只声明 runnable（质检仍 unchecked）即使有原因也 → unknown',
  resolveEditPerf(baseNew, { func_state: 'runnable' }, '有原因').func_state === 'unknown')
check('编辑：unchecked/unable 下改 func_state 为 runnable/down/partial 一律 unknown',
  resolveEditPerf(baseNew, { func_state: 'runnable' }, '依据').func_state === 'unknown' &&
  resolveEditPerf(baseNew, { func_state: 'down' }, '').func_state === 'unknown' &&
  resolveEditPerf({ ...baseNew, inspection: 'unable' }, { func_state: 'partial' }, '依据').func_state === 'unknown')
check('编辑：已存在 ok/runnable 的旧资产整表单原样回传（无原因）不被重写；只改品牌也保留历史结论',
  eq(pick(resolveEditPerf(baseOK, { inspection: 'ok', func_state: 'runnable' }, '')), { appearance: 'intact', func_state: 'runnable', inspection: 'ok', accessories: 'complete' }) &&
  eq(pick(resolveEditPerf(baseOK, {}, '')), { appearance: 'intact', func_state: 'runnable', inspection: 'ok', accessories: 'complete' }))
check('编辑：旧 ok 资产将功能新改为 runnable → 无本次原因不承认；有原因才可 runnable',
  resolveEditPerf({ ...baseOK, func_state: 'down' }, { func_state: 'runnable' }, '').func_state === 'unknown' &&
  resolveEditPerf({ ...baseOK, func_state: 'down' }, { func_state: 'runnable' }, '复检：运行正常').func_state === 'runnable')
check('编辑：ok/runnable 改为 unchecked/unable/power → runnable 同步 unknown',
  eq(pick(resolveEditPerf(baseOK, { inspection: 'unchecked' }, '')), { appearance: 'intact', func_state: 'unknown', inspection: 'unchecked', accessories: 'complete' }) &&
  eq(pick(resolveEditPerf(baseOK, { inspection: 'unable' }, '')), { appearance: 'intact', func_state: 'unknown', inspection: 'unable', accessories: 'complete' }) &&
  eq(pick(resolveEditPerf(baseOK, { inspection: 'power' }, '有依据')), { appearance: 'intact', func_state: 'unknown', inspection: 'power', accessories: 'complete' }))
check('编辑：ok/runnable 改为非 runnable（partial/down/unknown）不需要依据，ok 可暂时保留',
  resolveEditPerf(baseOK, { func_state: 'down' }, '').func_state === 'down' &&
  resolveEditPerf(baseOK, { func_state: 'partial' }, '').inspection === 'ok')
check('编辑：旧不一致记录（unable+down / unchecked+runnable）即使只回传原值或只改品牌，也被强制 func_state=unknown',
  resolveEditPerf({ appearance: 'intact', func_state: 'down', inspection: 'unable', accessories: 'complete' }, { inspection: 'unable', func_state: 'down' }, '').func_state === 'unknown' &&
  resolveEditPerf({ appearance: 'intact', func_state: 'runnable', inspection: 'unchecked', accessories: 'complete' }, { inspection: 'unchecked', func_state: 'runnable' }, '').func_state === 'unknown' &&
  resolveEditPerf({ appearance: 'intact', func_state: 'down', inspection: 'unable', accessories: 'complete' }, {}, '').func_state === 'unknown')
check('编辑：旧 power+partial 等合法组合不因回传被改；旧 power+runnable 在未改性能字段时保留',
  eq(pick(resolveEditPerf(baseDone, { inspection: 'power', func_state: 'partial' }, '')), { appearance: 'minor', func_state: 'partial', inspection: 'power', accessories: 'missing' }) &&
  resolveEditPerf({ ...baseOK, inspection: 'power', func_state: 'runnable' }, {}, '').func_state === 'runnable')
check('编辑：非法枚举（含空串、unable+bogus）仍 400',
  throws400(() => resolveEditPerf(baseOK, { func_state: 'bogus' }, '有原因')) &&
  throws400(() => resolveEditPerf(baseOK, { inspection: '' }, '有原因')) &&
  throws400(() => resolveEditPerf(baseOK, { inspection: 'unable', func_state: 'bogus' }, '有原因')) &&
  throws400(() => resolveEditPerf(baseOK, { appearance: 'bogus' }, '有原因')))

// ============================================================ 5. 服务端入口接线静态检查
check('asset.js：仅保留既有三处相对导入（不引入新依赖，兼容既有打桩回归脚本）',
  (srv.match(/^import .* from '\.\//gm) || []).length === 2 && !/asset-schema\.js/.test(srv))
check('asset.js：createAsset / editAsset / ZCRK 都经纯函数归一化，ZCCK/ZCZT 与作废回滚也做结构兜底',
  /const perf = resolveCreatePerf\(body, remark\)/.test(srv) && /const finalPerf = resolveEditPerf\(/.test(srv) &&
  /resolveOverridePerf\(beforePerf, body, zcrkBasis\)/.test(srv) && /enforcePerfRule\(\{ \.\.\.beforePerf \}\)/.test(srv) &&
  /enforcePerfRule\(\{ \.\.\.rawAfter \}\)/.test(srv) && /const restoredPerf = enforcePerfRule\(\{/.test(srv) &&
  /const implicitPerfKeys = PERF_KEYS\.filter\(k => !hasOwn\(wanted, k\) && finalPerf\[k\] !== String\(a\[k\] \?\? ''\)\)/.test(srv) &&
  (srv.match(/enforcePerfRule\(/g) || []).length >= 6)
check('asset.js：INSERT 四维来自归一化结果，remark 真实落库；不再有 || 默认成 ok/runnable',
  /perf\.appearance, perf\.func_state, perf\.inspection, perf\.accessories, remark, actor, at, at\)/.test(srv) &&
  !/body\.appearance \|\| 'intact'/.test(srv) && !/body\.func_state \|\| 'runnable'/.test(srv) && !/body\.inspection \|\| 'ok'/.test(srv) && !/body\.accessories \|\| 'complete'/.test(srv))
check('asset.js：校验先于归一化（resolveCreatePerf/resolveOverridePerf 内部先 checkPerf），edit 在计划更新前算 finalPerf',
  srv.indexOf('const perf = resolveCreatePerf(body, remark)') < srv.indexOf('INSERT INTO assets (asset_no') &&
  srv.indexOf('const finalPerf = resolveEditPerf(') < srv.indexOf('const implicitPerfKeys = PERF_KEYS.filter') &&
  /resolveOverridePerf\(beforePerf, body, zcrkBasis\)/.test(srv))

// ============================================================ 6. DDL 静态 + db.js 列解析兼容
const schemaSql = read('server/schema.postgres.sql')
const schemaNoComments = schemaSql.replace(/--[^\n]*/g, '')
const start = schemaNoComments.indexOf('CREATE TABLE IF NOT EXISTS assets (')
const end = schemaNoComments.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS assets_sn_uniq', start)
const assetsDdl = schemaNoComments.slice(start, end).replace(/\s+/g, ' ')
check('DDL：assets 默认 inspection=unchecked、func_state=unknown（新库 CREATE TABLE 即安全）',
  /func_state TEXT NOT NULL DEFAULT 'unknown'/.test(assetsDdl) && /inspection TEXT NOT NULL DEFAULT 'unchecked'/.test(assetsDdl) &&
  !/DEFAULT 'runnable'/.test(assetsDdl) && !/DEFAULT 'ok'/.test(assetsDdl))
check('DDL：assets 带 4 个具名枚举 CHECK + 具名组合 CHECK，且与 asset-schema.js 常量逐字一致',
  ASSET_PERF_CHECKS.length === 5 && ASSET_PERF_CHECKS.every(c => assetsDdl.includes(`CONSTRAINT ${c.name} ${c.sql.replace(/\s+/g, ' ')}`)) &&
  ASSET_PERF_CHECKS.map(c => c.name).join(',') === 'assets_appearance_check,assets_func_state_check,assets_inspection_check,assets_accessories_check,assets_func_unknown_when_uninspected_check')
check('DDL：组合 CHECK 同口径覆盖 unchecked 与 unable，且只约束 unknown',
  /CHECK \(inspection NOT IN \('unchecked','unable'\) OR func_state = 'unknown'\)/.test(assetsDdl) &&
  ASSET_PERF_CHECKS.find(c => c.name === 'assets_func_unknown_when_uninspected_check').sql.includes("NOT IN ('unchecked','unable') OR func_state = 'unknown'"))
check('DDL：db.js 的 canonicalDdl 按分号切分后 assets 建表语句完整、可被 migrateCompat 安全执行（无 DO 块/无字符串内分号）',
  (() => {
    const stmts = schemaNoComments.split(';').map(x => x.trim()).filter(Boolean)
    const create = stmts.find(s => /^CREATE TABLE IF NOT EXISTS assets\s*\(/i.test(s))
    return !!create && ASSET_PERF_CHECKS.every(c => create.includes(c.name)) && !/DO \$\$/i.test(schemaNoComments)
  })())
{
  const specs = schemaColumnSpecs()
  const a = specs.get('assets')
  check('DDL：db.js schemaColumnSpecs 仍正确解析 assets 列（表级具名 CHECK 不被误当列/不会破坏 reconcileSchemaColumns）',
    !!a && a.has('appearance') && a.has('func_state') && a.has('inspection') && a.has('accessories') &&
    !a.has('CONSTRAINT') && ![...a.keys()].some(k => /^assets_|^check\b/i.test(k)) &&
    /DEFAULT 'unknown'/.test(a.get('func_state')) && /DEFAULT 'unchecked'/.test(a.get('inspection')) && /DEFAULT 'intact'/.test(a.get('appearance')) && /DEFAULT 'complete'/.test(a.get('accessories')))
}

// ============================================================ 7. ensureAssetPerfSchema 幂等（假 queryable，不连库）
const fakeDb = ({ hasAssets = true, existing = [], duplicateFirstAdd = false } = {}) => {
  const constraints = new Set(existing)
  const calls = []
  let addAttempts = 0
  return {
    constraints,
    calls,
    async query (text, params = []) {
      const sql = String(text).trim()
      calls.push({ sql, params: [...params] })
      if (/^SELECT to_regclass\('public\.assets'\) AS oid$/i.test(sql)) return { rows: [{ oid: hasAssets ? '16385' : null }] }
      if (/^ALTER TABLE assets ALTER COLUMN (inspection|func_state) SET DEFAULT '(unchecked|unknown)'$/.test(sql)) return { rows: [], rowCount: 0 }
      if (/^SELECT 1 FROM pg_constraint WHERE conrelid = 'public\.assets'::regclass AND conname = \$1$/.test(sql)) return { rows: constraints.has(params[0]) ? [{ '?column?': 1 }] : [] }
      const m = /^ALTER TABLE assets ADD CONSTRAINT "([^"]+)" (CHECK \([\s\S]+\)) NOT VALID$/.exec(sql)
      if (m) {
        addAttempts++
        if (duplicateFirstAdd && addAttempts === 1) { constraints.add(m[1]); const e = new Error('constraint already exists'); e.code = '42710'; throw e }
        if (constraints.has(m[1])) { const e = new Error('constraint already exists'); e.code = '42710'; throw e }
        constraints.add(m[1]); return { rows: [], rowCount: 0 }
      }
      throw new Error('ensureAssetPerfSchema 发出了未预期的 SQL: ' + sql)
    }
  }
}
{
  const db1 = fakeDb()
  const first = await ensureAssetPerfSchema(db1)
  const firstCalls = db1.calls.slice()
  const second = await ensureAssetPerfSchema(db1)
  const names = ASSET_PERF_CHECKS.map(c => c.name)
  check('ensureAssetPerfSchema：旧库首次调用改 2 个默认值并补全 5 条具名 CHECK（NOT VALID）',
    first.added.length === 5 && first.existing.length === 0 && first.defaults.length === 2 &&
    names.every(n => db1.constraints.has(n)) && firstCalls.filter(c => /SET DEFAULT/.test(c.sql)).length === 2 &&
    firstCalls.filter(c => /ADD CONSTRAINT/.test(c.sql)).length === 5 && firstCalls.filter(c => /ADD CONSTRAINT/.test(c.sql)).every(c => c.sql.endsWith('NOT VALID')))
  check('ensureAssetPerfSchema：第二次调用幂等（不重复加约束，只重设默认值），且从不 UPDATE/DELETE 资产行',
    second.added.length === 0 && second.existing.length === 5 && eq(second.existing, names) &&
    db1.calls.filter(c => /ADD CONSTRAINT/.test(c.sql)).length === 5 &&
    db1.calls.every(c => /^SELECT |^ALTER TABLE assets ALTER COLUMN |^ALTER TABLE assets ADD CONSTRAINT "/i.test(c.sql)) &&
    !db1.calls.some(c => /\b(UPDATE|DELETE|INSERT|DROP|TRUNCATE)\b/i.test(c.sql)))
  check('ensureAssetPerfSchema：新库（schema 已建好全量约束）调用只重设默认值并全部识别为已存在',
    await (async () => { const d = fakeDb({ existing: names }); const r = await ensureAssetPerfSchema(d); return r.added.length === 0 && r.existing.length === 5 && d.calls.filter(c => /ADD CONSTRAINT/.test(c.sql)).length === 0 })())
  check('ensureAssetPerfSchema：并发补约束撞 duplicate_object(42710) 视为已存在，不阻断启动',
    await (async () => { const d = fakeDb({ duplicateFirstAdd: true }); const r = await ensureAssetPerfSchema(d); return r.added.length === 4 && r.existing.length === 1 && d.constraints.size === 5 })())
  let missingMsg = ''
  try { await ensureAssetPerfSchema(fakeDb({ hasAssets: false })) } catch (e) { missingMsg = e.message }
  check('ensureAssetPerfSchema：assets 表不存在时明确报错（不静默跳过）', /assets 表不存在/.test(missingMsg), missingMsg)
  let typeMsg = ''
  try { await ensureAssetPerfSchema({}) } catch (e) { typeMsg = e.message }
  check('ensureAssetPerfSchema：未传入带 query 的连接时明确报类型错误', /pg\.Pool 或 client/.test(typeMsg), typeMsg)
}

// ============================================================ 8. 历史数据只读复核
{
  const rows = [
    { id: 1, asset_no: 'ZC-AQ-SB-26-0001', name: '旧默认资产', status: 'in_stock', inspection: 'ok', func_state: 'runnable', created_by: 'admin', remark: '', review_hint: '历史“性能合格 + 可运行”：请业务逐件核对实际质检依据' },
    { id: 2, asset_no: 'ZC-AQ-SB-26-0002', name: '旧不一致资产', status: 'out', inspection: 'unchecked', func_state: 'down', created_by: 'admin', remark: '旧数据', review_hint: '结构不一致' }
  ]
  const calls = []
  const got = await reportAssetPerfLegacy({ async query (sql) { calls.push(sql); return { rows } } })
  check('历史复核报告：只执行一条只读 SELECT，返回全部需人工复核的行，不改写任何资产',
    got === rows && calls.length === 1 && /^\s*SELECT\b/i.test(ASSET_PERF_LEGACY_REVIEW_SQL) &&
    !/\b(UPDATE|DELETE|INSERT|ALTER|DROP|TRUNCATE|CREATE)\b/i.test(ASSET_PERF_LEGACY_REVIEW_SQL) &&
    /a\.inspection = 'ok'/.test(ASSET_PERF_LEGACY_REVIEW_SQL) && /a\.func_state = 'runnable'/.test(ASSET_PERF_LEGACY_REVIEW_SQL) &&
    /structurally_inconsistent/.test(ASSET_PERF_LEGACY_REVIEW_SQL) && /review_hint/.test(ASSET_PERF_LEGACY_REVIEW_SQL))
  const text = formatAssetPerfLegacyReport(rows)
  check('历史复核报告：文本清单包含编号/名称/质检/功能/人工复核建议，并声明只读、不要无依据批量改',
    text.includes('ZC-AQ-SB-26-0001') && text.includes('旧默认资产') && text.includes('inspection=ok') === false &&
    text.includes('质检=ok') && text.includes('功能=runnable') && text.includes('人工复核') && text.includes('只读') && text.includes('不要无依据批量改'))
  check('历史复核报告：没有需要复核的行时明确输出“未发现”，不报错', formatAssetPerfLegacyReport([]).includes('未发现') && formatAssetPerfLegacyReport(null).includes('未发现'))
  let repType = ''
  try { await reportAssetPerfLegacy(null) } catch (e) { repType = e.message }
  check('历史复核报告：非法 queryable 明确报错', /pg\.Pool 或 client/.test(repType), repType)
}
check('数据迁移边界：asset-schema.js 不含任何对资产行的 UPDATE/DELETE/INSERT（只改 schema 元数据 + SELECT 报告）',
  await (async () => {
    const srcNoComments = read('server/asset-schema.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    return !/\b(?:UPDATE\s+assets|DELETE\s+FROM\s+assets|INSERT\s+INTO\s+assets|TRUNCATE\s+assets)\b/i.test(srcNoComments)
  })())

if (fail) process.exitCode = 1
console.log(`结果：${pass} 通过 / ${fail} 失败`)
