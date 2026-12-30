// 事务行为自检：把 pg 驱动替换为假 pool，真实执行 server/db.js，
// 验证 AsyncLocalStorage 路由是否生效（事务内同一连接、异常回滚、并发隔离）。
// 静态正则查不出「事务有没有真的回滚」，这个脚本补上行为级验证。
// 运行：node deploy/check-tx.mjs
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-tx-'))
let pass = 0, fail = 0
const check = (n, c, d) => {
  if (c) { pass++; console.log('PASS ' + n) }
  else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')) }
}

const log = []
globalThis.__TXLOG__ = log
const stubPath = path.join(TMP, 'pg-stub.mjs')
fs.writeFileSync(stubPath, `
const log = globalThis.__TXLOG__
function makeClient(id){return{
  id,
  async query(sql,args){
    log.push({client:id,sql:String(sql).slice(0,200),n:(args||[]).length})
    if(/^BEGIN|^COMMIT|^ROLLBACK/.test(sql)) return {rows:[],rowCount:0}
    // 6 号用例：把 meta.allow_negative_stock 置为 '0'，逼 applyLedger 走原子防负分支
    if(/FROM meta WHERE key = 'allow_negative_stock'/.test(sql)) return {rows:[{value:'0'}],rowCount:1}
    if(/^\\s*INSERT/i.test(sql)) return {rows:[{id:999}],rowCount:1}
    return {rows:[{ok:1,tag:id}],rowCount:1}
  },
  release(){log.push({client:id,sql:'RELEASE'})}
}}
let n=1
export default {Pool:class{
  constructor(){}
  query(sql,args){return makeClient('POOL').query(sql,args)}
  async connect(){return makeClient('TX'+(n++))}
  on(){}
  async end(){}
}}
`)
let src = fs.readFileSync(path.join(ROOT, 'server/db.js'), 'utf8')
  .replace("import pg from 'pg'", `import pg from '${pathToFileURL(stubPath).href}'`)
  .replace("from './domain.js'", `from '${pathToFileURL(path.join(ROOT, 'server/domain.js')).href}'`)
  .replace("from './pin-policy.js'", `from '${pathToFileURL(path.join(ROOT, 'server/pin-policy.js')).href}'`)
  .replace("from './asset-schema.js'", `from '${pathToFileURL(path.join(ROOT, 'server/asset-schema.js')).href}'`)
  .replace("from './instance-state.js'", `from '${pathToFileURL(path.join(ROOT, 'server/instance-state.js')).href}'`)
  .replace("from '../src/core/time.js'", `from '${pathToFileURL(path.join(ROOT, 'src/core/time.js')).href}'`)
const testMod = path.join(TMP, 'db-under-test.mjs')
fs.writeFileSync(testMod, src)
const db = await import(pathToFileURL(testMod).href)

// 1. 事务内所有模块级查询落在同一连接
log.length = 0
await db.withTx(async () => {
  await db.get('SELECT * FROM skus WHERE id = ?', 1)
  await db.all('SELECT * FROM doc_lines WHERE id = ?', 2)
  await db.run('UPDATE documents SET note = ? WHERE id = ?', 'x', 3)
  await db.audit('u', 'ACT', 'doc', 4)
})
const txQueries = log.filter(x => x.sql !== 'RELEASE' && x.client !== 'POOL')
const clients = [...new Set(txQueries.map(x => x.client))]
check('事务内 4 次查询（含 audit）落在同一连接', clients.length === 1 && clients[0].startsWith('TX'), JSON.stringify(clients))
check('执行了 BEGIN/COMMIT', txQueries.some(x => /^BEGIN/.test(x.sql)) && txQueries.some(x => /^COMMIT/.test(x.sql)))
check('事务连接被释放', log.some(x => x.sql === 'RELEASE' && x.client === clients[0]))

// 2. 异常必须 ROLLBACK 且不 COMMIT
log.length = 0
let threw = false
try {
  await db.withTx(async () => {
    await db.run('UPDATE stock_balance SET oh_i = ?', 1)
    throw new Error('boom')
  })
} catch (e) { threw = /boom/.test(e.message) }
check('异常向外传播', threw)
check('异常执行 ROLLBACK 不执行 COMMIT',
  log.some(x => /^ROLLBACK/.test(x.sql)) && !log.some(x => /^COMMIT/.test(x.sql)),
  log.map(x => x.sql).join(' | '))

// 3. 事务外走池
log.length = 0
await db.get('SELECT 1')
check('事务外查询走连接池', log.length === 1 && log[0].client === 'POOL', JSON.stringify(log))

// 4. 并发不串台
log.length = 0
await Promise.all([
  db.withTx(async () => { await db.run('UPDATE a SET x=?', 'A'); await new Promise(r => setTimeout(r, 5)); await db.run('UPDATE a SET y=?', 'A2') }),
  db.withTx(async () => { await db.run('UPDATE b SET x=?', 'B'); await new Promise(r => setTimeout(r, 2)); await db.run('UPDATE b SET y=?', 'B2') })
])
const aRows = log.filter(x => /UPDATE a/.test(x.sql))
const bRows = log.filter(x => /UPDATE b/.test(x.sql))
check('并发事务各自连接不串台',
  aRows.length === 2 && bRows.length === 2 &&
  new Set(aRows.map(x => x.client)).size === 1 &&
  new Set(bRows.map(x => x.client)).size === 1 &&
  aRows[0].client !== bRows[0].client,
  JSON.stringify({ a: aRows.map(x => x.client), b: bRows.map(x => x.client) }))

// 5. applyLedger 内部查询也落事务连接
log.length = 0
await db.withTx(async () => {
  await db.applyLedger({ documentId: 1, deltas: [{ sku: 1, loc: 1, pool: 'OH', delta: 100 }], reason: 'test', at: '2026-01-01', actor: 'u' })
})
const lc = [...new Set(log.filter(x => x.client !== 'POOL' && x.sql !== 'RELEASE').map(x => x.client))]
check('applyLedger 落在事务连接', lc.length === 1 && lc[0].startsWith('TX'), JSON.stringify(lc))

// 6. 原子防负分支（allow_negative_stock='0'）：占位符 $1/$2/$3 三个，实参也必须正好三个。
// 旧代码把 delta 传了两遍，PG 报 "bind message supplies 4 parameters, but prepared statement requires 3"，
// 一旦切回防负开关，所有 OH 操作全线 500。默认允许负库存走不到这里，只能靠这条用例守住。
log.length = 0
await db.withTx(async () => {
  await db.applyLedger({ documentId: 1, deltas: [{ sku: 1, loc: 1, pool: 'OH', delta: -100 }], reason: 'test', at: '2026-01-01', actor: 'u' })
})
const guardUpd = log.find(x => /oh_i \+ \$1 >= 0/.test(x.sql))
check('防负分支被真实走到（不是被默认分支绕过）', !!guardUpd, log.map(x => x.sql).join(' | '))
if (guardUpd) {
  const maxIdx = Math.max(...[...guardUpd.sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1])))
  check('防负分支：占位符 3 个、实参 3 个（多一个 PG 就报错）', maxIdx === 3 && guardUpd.n === 3,
    JSON.stringify({ placeholders: maxIdx, args: guardUpd.n }))
}

fs.rmSync(TMP, { recursive: true, force: true })
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
