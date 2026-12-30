// 备份全量校验自检：真实执行 server/backup.js 的「归档解析 + 全量判定」逻辑
// （pg 驱动换成假实现，不连库；pg_dump/pg_restore 不参与，只喂解析器真实格式文本）。
// 静态扫描查不出「归档缺一张表到底判不判失败」，这个脚本补上。
// 运行：node deploy/check-backup-verify.mjs
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-bak-'))
let pass = 0, fail = 0
const check = (n, c, d) => {
  if (c) { pass++; console.log('PASS ' + n) }
  else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')) }
}

// 把 backup.js 连同它依赖的 db.js / domain.js 复制到临时目录，只替换 pg 驱动
for (const f of ['backup.js', 'db.js', 'domain.js', 'pin-policy.js', 'schema.postgres.sql', 'instance-state.js', 'asset-schema.js']) {
  fs.copyFileSync(path.join(ROOT, 'server', f), path.join(TMP, f))
}
// 共享时间模块留在 src/core；临时副本中的相对路径改写到原模块。
const timeHref = pathToFileURL(path.join(ROOT, 'src/core/time.js')).href
for (const f of ['backup.js', 'domain.js']) {
  const dst = path.join(TMP, f)
  fs.writeFileSync(dst, fs.readFileSync(dst, 'utf8').replace("from '../src/core/time.js'", `from '${timeHref}'`))
}
const stub = path.join(TMP, 'pg-stub.mjs')
fs.writeFileSync(stub, `
const q = async () => ({ rows: [], rowCount: 0 })
export default { Pool: class {
  constructor () {}
  query () { return q() }
  on () {}
  async connect () { return { query: q, release () {} } }
  async end () {}
} }
`)
const dbFile = path.join(TMP, 'db.js')
fs.writeFileSync(dbFile, fs.readFileSync(dbFile, 'utf8')
  .replace("import pg from 'pg'", `import pg from '${pathToFileURL(stub).href}'`))

process.env.DATABASE_URL ||= 'postgresql://stub:stub@127.0.0.1:5432/stub'
const { parseTocText, createCopyCounter, judgeFullness, verifyAndStamp, REBUILDABLE_TABLES } =
  await import(pathToFileURL(path.join(TMP, 'backup.js')).href)
const { schemaTableNames } = await import(pathToFileURL(path.join(TMP, 'db.js')).href)

// ---- 1. TOC 解析：pg_restore -l 的真实输出格式 ----
const tocText = `;
; Archive created at 2026-12-06 14:46:00 CST
;     dbname: wms
;     TOC Entries: 216
;     Compression: -1
;     Dump Version: 1.14-0
;     Format: CUSTOM
;
; Selected TOC Entries:
;
3; 2615 2200 SCHEMA - public wms
216; 1259 16389 TABLE public meta wms
217; 1259 16391 TABLE public users wms
218; 1259 16393 TABLE public documents wms
3432; 0 0 TABLE DATA public meta wms
3433; 0 0 TABLE DATA public users wms
3434; 0 0 TABLE DATA public documents wms
`
const toc = parseTocText(tocText)
check('TOC 解析出 3 张表', toc.tables.size === 3, [...toc.tables].join(','))
check('TOC 解析出 3 个数据段', toc.data.size === 3)
check('TOC 命中 public.documents', toc.tables.has('public.documents') && toc.data.has('public.documents'))
check('TOC 条目数没有被注释行撑爆判断', toc.entries > 10)

// ---- 2. COPY 段行数统计 ----
const copy = createCopyCounter()
const stream = [
  'COPY public.meta (key, value) FROM stdin;',
  'period_version\t1',
  'period_anchors\t[]',
  '\\.',
  'COPY public.users (id, username) FROM stdin;',
  '\\.',                                   // 空表
  'COPY public.documents (id, note) FROM stdin;',
  '1\tfirst',
  '2\t\\\\ .',                             // 数据里带反斜杠，不能当成段结束
  '3\tlast',
  '\\.'
]
for (const line of stream) copy.push(line)
check('meta 计到 2 行', copy.rows.get('public.meta') === 2, String(copy.rows.get('public.meta')))
check('空表 users 记为 0 行且存在', copy.rows.get('public.users') === 0)
check('documents 计到 3 行', copy.rows.get('public.documents') === 3, String(copy.rows.get('public.documents')))
check('段结束后不再计入上一张表', copy.rows.get('public.meta') === 2)

// ---- 3. 全量判定 ----
const live = [
  { name: 'meta', rows: 2 },
  { name: 'users', rows: 0 },
  { name: 'documents', rows: 3 }
]
const good = judgeFullness(live, toc, copy.rows)
check('全表全数据段 → 通过', good.ok === true, good.problems.join('；'))
check('行数合计正确', good.total_rows === 5, String(good.total_rows))
check('表数正确', good.tables === 3, String(good.tables))

// 缺一张表：归档里根本没有 TABLE 条目
const tocMissing = { tables: new Set(['public.meta', 'public.users']), data: new Set(['public.meta', 'public.users']) }
const r1 = judgeFullness(live, tocMissing, copy.rows)
check('缺表 → 失败', r1.ok === false)
check('缺表被点名', r1.missing.join(',') === 'documents', r1.missing.join(','))

// 有表但只导了结构（-s / --exclude-table-data 的后果）
const tocNoData = { tables: toc.tables, data: new Set(['public.meta', 'public.users']) }
const r2 = judgeFullness(live, tocNoData, copy.rows)
check('表在但无数据段 → 失败', r2.ok === false)
check('无数据段被点名', r2.no_data.join(',') === 'documents', r2.no_data.join(','))

// 基准为空：库被恢复坏 / 连错库
const r3 = judgeFullness([], { tables: new Set(), data: new Set() }, new Map())
check('库里没有表 → 失败（不允许平凡通过）', r3.ok === false)

// 空库但归档也空：仍然是失败，不能当成"通过"
const r4 = judgeFullness([{ name: 'meta', rows: 0 }], { tables: new Set(['public.meta']), data: new Set() }, new Map())
check('只有结构 → 失败', r4.ok === false)

// 库里明明有行，归档一行都没解析出来（截断 / 解析口径不一致）→ 失败
const r5 = judgeFullness(live, toc, new Map())
check('数据段解析为空但库里有行 → 失败', r5.ok === false, r5.problems.join('；'))
check('该失败被写明原因', /没有解析到任何数据行/.test(r5.problems.join('；')))

// 全新库（所有表都为空）：结构齐、数据段齐 → 通过
const r6 = judgeFullness(
  [{ name: 'meta', rows: 0 }, { name: 'users', rows: 0 }],
  { tables: new Set(['public.meta', 'public.users']), data: new Set(['public.meta', 'public.users']) },
  new Map()
)
check('全空的新库 → 通过（空不等于残缺）', r6.ok === true, r6.problems.join('；'))

// ---- 4. schema 声明：PostgreSQL 是唯一数据库；旧 SQLite 方案整体退场 ----
// 不写「应该是 N 张表」的死数字；验证解析规则与关键业务表存在，并验证遗留入口已删除。
const declared = schemaTableNames()
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
check('PostgreSQL DDL 解析出完整表清单（非空）', declared.size >= 30, `postgres ${declared.size} 张`)
check('DDL 含复合主键表 period_opening / stock_balance / sku_parents',
  declared.has('period_opening') && declared.has('stock_balance') && declared.has('sku_parents'))
check('DDL 含 drivers、资产模块、sku_change_log 与持久化会话',
  ['drivers', 'assets', 'asset_photos', 'sku_change_log', 'sessions'].every(t => declared.has(t)))
check('DDL 不含注释里的示例表', !declared.has('example') && !declared.has('demo'))
check('旧 SQLite 迁移脚本、旧 DDL、npm migrate 入口均已删除',
  !fs.existsSync(path.join(ROOT, 'deploy/migrate-sqlite-to-pg.mjs')) &&
  !fs.existsSync(path.join(ROOT, 'server/schema.sqlite.sql')) && pkg.scripts.migrate === undefined)

// 库里少一张 DDL 表（迁移漏跑 / 建表回滚）：基准本身不完整，必须判失败
const r7 = judgeFullness(live, toc, copy.rows, new Set(['meta', 'users', 'documents', 'sessions']))
check('DDL 声明但库里缺表 → 失败', r7.ok === false, r7.problems.join('；'))
check('缺失的表被点名', /sessions/.test(r7.problems.join('；')), r7.problems.join('；'))

// 把 DDL 补齐后应恢复通过（证明失败只由缺表引起，不是别的副作用）
const r8 = judgeFullness(live, toc, copy.rows, new Set(['meta', 'users', 'documents']))
check('DDL 与库对齐 → 通过', r8.ok === true, r8.problems.join('；'))

// 库里多出一张 DDL 没声明的表（手工建表）：不该判失败，dump 里本来就带着它
const r9 = judgeFullness([...live, { name: 'tmp_import', rows: 7 }],
  { tables: new Set([...toc.tables, 'public.tmp_import']), data: new Set([...toc.data, 'public.tmp_import']) },
  copy.rows, new Set(['meta', 'users', 'documents']))
check('库里有 DDL 未声明的表 → 仍通过', r9.ok === true, r9.problems.join('；'))

// ---- 5. 历史备份缺少后来新增的表（由 migrateCompat 恢复后补建）：放行但核心表仍严格 ----
const legacyLive = [
  ...live,
  { name: 'portal_items', rows: 1 }
]
const legacyDeclared = new Set(['meta', 'users', 'documents', 'portal_items'])
const legacyToc = {
  tables: new Set(['public.meta', 'public.users', 'public.documents']),
  data: new Set(['public.meta', 'public.users', 'public.documents'])
}
const legacyOk = judgeFullness(legacyLive, legacyToc, copy.rows, legacyDeclared)
check('历史备份缺 portal_items 等可补建表 → 通过', legacyOk.ok === true, legacyOk.problems.join('；'))
check('缺失的可补建表被记录为恢复后补建', legacyOk.recreated.join(',') === 'portal_items', legacyOk.recreated.join(','))
check('历史备份缺表不再进入 missing/problems', legacyOk.missing.length === 0 && legacyOk.problems.length === 0,
  JSON.stringify({ missing: legacyOk.missing, problems: legacyOk.problems }))
const strictToc = judgeFullness(legacyLive, legacyToc, copy.rows, legacyDeclared, { strict: true })
check('新建备份严格模式：缺 portal_items → 失败', strictToc.ok === false && strictToc.missing.includes('portal_items'),
  JSON.stringify(strictToc))
const legacyMissingCore = judgeFullness(
  [...legacyLive, { name: 'categories', rows: 1 }],
  legacyToc, copy.rows, new Set([...legacyDeclared, 'categories']))
check('历史备份缺核心表（非 migrateCompat 补建）→ 仍失败',
  legacyMissingCore.ok === false && legacyMissingCore.missing.includes('categories'),
  JSON.stringify({ ok: legacyMissingCore.ok, missing: legacyMissingCore.missing }))
const legacyNoData = judgeFullness(legacyLive, {
  tables: new Set([...legacyToc.tables, 'public.portal_items']),
  data: new Set(legacyToc.data)
}, copy.rows, legacyDeclared)
check('历史备份里已存在的可选表缺数据段 → 仍失败',
  legacyNoData.ok === false && legacyNoData.no_data.includes('portal_items'),
  JSON.stringify({ ok: legacyNoData.ok, no_data: legacyNoData.no_data }))
const schemaDdl = fs.readFileSync(path.join(ROOT, 'server/schema.postgres.sql'), 'utf8')
const declaredTables = new Set([...schemaDdl.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_]+)/g)].map(m => m[1]))
const notDeclared = [...REBUILDABLE_TABLES].filter(t => !declaredTables.has(t))
check('可补建清单全部来自 canonical schema（migrateCompat 唯一 DDL 来源）',
  notDeclared.length === 0 && /canonicalDdl/.test(fs.readFileSync(path.join(ROOT, 'server/db.js'), 'utf8')),
  notDeclared.join(','))

// 校验失败时不得覆盖此前已经通过的旁挂结论（size/mtime 匹配才认旧结论）
const sidecarDump = path.join(TMP, 'legacy-sidecar-test.dump')
fs.writeFileSync(sidecarDump, Buffer.from('fake dump content'))
const st = fs.statSync(sidecarDump)
const prevSidecar = {
  name: path.basename(sidecarDump), size: st.size, mtime_ms: Math.round(st.mtimeMs),
  sha256: 'old-good', ok: true, tables: 3, total_rows: 5, rows: {}, missing: [], no_data: [], problems: []
}
fs.writeFileSync(sidecarDump + '.verify.json', JSON.stringify(prevSidecar))
const failedVerify = await verifyAndStamp(sidecarDump)
check('校验失败仍向调用方返回失败结论', failedVerify.ok === false)
const keptSidecar = JSON.parse(fs.readFileSync(sidecarDump + '.verify.json', 'utf8'))
check('校验失败不覆盖此前通过的旁挂结论',
  keptSidecar.ok === true && keptSidecar.sha256 === 'old-good', JSON.stringify(keptSidecar))

fs.rmSync(TMP, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
