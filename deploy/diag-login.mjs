#!/usr/bin/env node
/**
 * 登录诊断（只在服务器上跑，只读，不修改任何数据）
 *
 * 用途：登录提示「账号或口令不正确」时，判断到底是
 *   ① 库里没有这个账号（改名没生效 / 输错账号）
 *   ② 账号在、但口令哈希对不上（密码没写进去 / 输错密码）
 *   ③ 账号被停用或禁用（banned=true）
 *
 * 用法（在 /opt/warehouse-cloud 下；口令只走标准输入，绝不进命令行历史/进程列表）：
 *   read -s -p '口令: ' WMS_DIAG_PIN; echo
 *   printf '%s' "$WMS_DIAG_PIN" | sudo node deploy/diag-login.mjs <账号>
 *
 * DATABASE_URL 优先取环境变量；没有则从 /etc/wms/env 读（与 wms.service 同一份）。
 * 不再读 systemd 单元：EnvironmentFile 的内容本来也不出现在 systemctl show 里，
 * 且 systemctl show 任何本地用户都能执行，不适合作为口令来源。
 * 输出里不会打印口令，也不会打印完整哈希。
 */
import fs from 'node:fs'
import pg from 'pg'

const ENV_FILE = '/etc/wms/env'

const [, , usernameArg, pinArg] = process.argv
if (!usernameArg || pinArg !== undefined) {
  console.error('用法：read -s -p \'口令: \' WMS_DIAG_PIN; echo; printf \'%s\' "$WMS_DIAG_PIN" | sudo node deploy/diag-login.mjs <账号>')
  if (pinArg !== undefined) console.error('检测到第三个命令行参数：口令不允许通过 argv 传递（会进入 shell history 与进程列表）')
  process.exit(2)
}
const username = String(usernameArg).trim()
if (process.stdin.isTTY) {
  console.error('请通过标准输入（管道）传口令，终端交互模式不接收明文参数')
  process.exit(2)
}
let pinText = ''
for await (const chunk of process.stdin) pinText += chunk.toString('utf8')
const pin = pinText.replace(/\r?\n$/, '')
if (!pin) {
  console.error('标准输入没有口令')
  process.exit(2)
}

function resolveDbUrl () {
  if (process.env.DATABASE_URL) return { url: process.env.DATABASE_URL, from: '环境变量 DATABASE_URL' }
  try {
    const text = fs.readFileSync(ENV_FILE, 'utf8')
    const m = text.match(/^\s*DATABASE_URL\s*=\s*(.+?)\s*$/m)
    if (m) return { url: m[1].replace(/^['"]|['"]$/g, ''), from: ENV_FILE }
  } catch {}
  return null
}

// 与 server/db.js 的 verifyPin 完全一致（pbkdf2$iter$saltHex$hashHex）；v1.0.62 起不再接受旧明文。
import crypto from 'node:crypto'
function verifyPin (input, stored) {
  if (!stored || !String(stored).startsWith('pbkdf2$')) return false
  const [, it, saltHex, hashHex] = String(stored).split('$')
  const iterations = Number(it)
  if (!iterations || !saltHex || !hashHex) return false
  const expected = Buffer.from(hashHex, 'hex')
  const actual = crypto.pbkdf2Sync(String(input), Buffer.from(saltHex, 'hex'), iterations, expected.length, 'sha256')
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

const src = resolveDbUrl()
if (!src) {
  console.error(`找不到 DATABASE_URL：请先 export DATABASE_URL=... 或确认 ${ENV_FILE} 存在且可读`)
  process.exit(2)
}
console.log(`数据库来源：${src.from}`)

const client = new pg.Client({ connectionString: src.url })
try {
  await client.connect()
  const { rows } = await client.query(
    'SELECT id, username, display_name, role, pin, pin_is_default, banned FROM users WHERE LOWER(username) = LOWER($1)',
    [username])
  if (!rows.length) {
    console.log(`结果：❌ 库里没有账号「${username}」——检查账号名（或改名是否真的保存了）`)
    const all = await client.query('SELECT username, role FROM users ORDER BY id')
    console.log('现有账号：' + all.rows.map(r => `${r.username}(${r.role})`).join('、'))
  } else {
    const u = rows[0]
    const ok = verifyPin(pin, u.pin)
    const hashInfo = String(u.pin).startsWith('pbkdf2$')
      ? `pbkdf2 哈希，长度 ${String(u.pin).length}`
      : '⚠️ 非 pbkdf2 旧格式：按安全策略一律校验失败，请重置口令'
    console.log(`账号：${u.username}（${u.display_name || '无显示名'}） id=${u.id} 角色=${u.role}`)
    console.log(`状态：pin_is_default=${u.pin_is_default} banned=${u.banned}`)
    console.log(`口令存储：${hashInfo}`)
    console.log(`口令校验：${ok ? '✅ 匹配（用这个口令可以登录）' : '❌ 不匹配（口令不是这个）'}`)
    if (ok && u.banned) console.log('提示：口令对，但账号已被停用/禁用，登录会返回 403')
    if (ok && u.pin_is_default) console.log('提示：pin_is_default=true 是历史字段（v1.0.75 起启动迁移会统一改为 false，不再强制改密）')
  }
} catch (e) {
  console.error('查询失败：' + (e?.message || e))
  process.exitCode = 1
} finally {
  await client.end().catch(() => {})
}
