// P1-05 历史资产性能结论只读复核清单。
// 用法（只执行 SELECT，不建表、不 UPDATE/DELETE，不启动正式服务）：
//   $env:DATABASE_URL = 'postgresql://<user>:<password>@<host>:5432/<db>'
//   node deploy/report-asset-perf.mjs          # 终端可读清单
//   node deploy/report-asset-perf.mjs --json   # JSON 原始行，便于导出给业务复核
// 连接层强制 default_transaction_read_only=on，即使脚本被误改也无法写库。
import pg from 'pg'
import { reportAssetPerfLegacy, formatAssetPerfLegacyReport, ASSET_PERF_LEGACY_REVIEW_SQL } from '../server/asset-schema.js'

const printSql = process.argv.includes('--sql')
if (printSql) {
  console.log(ASSET_PERF_LEGACY_REVIEW_SQL.trim())
  process.exit(0)
}

const connectionString = process.env.DATABASE_URL || ''
if (!connectionString) {
  console.error('缺少 DATABASE_URL。示例：$env:DATABASE_URL = \'postgresql://<user>:<password>@<host>:5432/<db>\'')
  process.exit(1)
}

const pool = new pg.Pool({
  connectionString,
  max: 1,
  options: '-c default_transaction_read_only=on',
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 5000
})
pool.on('error', e => console.error('[report-asset-perf] ' + (e?.message || e)))

try {
  const rows = await reportAssetPerfLegacy(pool)
  if (process.argv.includes('--json')) console.log(JSON.stringify(rows, null, 2))
  else console.log(formatAssetPerfLegacyReport(rows))
} catch (e) {
  console.error('[report-asset-perf] 只读报告失败：' + (e?.message || e))
  process.exitCode = 1
} finally {
  await pool.end().catch(() => {})
}
