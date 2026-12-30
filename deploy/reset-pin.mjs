#!/usr/bin/env node
/**
 * 应急重置口令（只在服务器上跑，会改数据库）
 *
 * 用途：所有管理员都进不去时，直接从服务器把指定账号的口令改掉。
 * 与界面上的「重置密码」不同，这里可以重置管理员账号（界面刻意不允许）。
 *
 * 用法（在 /opt/warehouse-cloud 下）：
 *   sudo node deploy/reset-pin.mjs <账号>              # 交互输入新口令（不回显、输两次）
 *   sudo node deploy/reset-pin.mjs <账号> --list       # 只看状态，不改
 *   printf '%s\n%s\n' '<新口令>' '<新口令>' | node deploy/reset-pin.mjs <账号>
 *
 * 口令禁止通过命令行参数传入（会进入 ps / shell history）。
 * 改完是普通口令（pin_is_default=false），不会顺手解封被封禁的账号。
 * 改密成功会在同一事务内吊销该账号全部持久化会话，旧 token 立即失效，无需重启服务。
 * DATABASE_URL 优先取环境变量，否则从 /etc/wms/env 读（与 wms.service 同一份）。
 */
import fs from 'node:fs'
import crypto from 'node:crypto'
import pg from 'pg'
import { assertPinStrength } from '../server/pin-policy.js'

const ENV_FILE = '/etc/wms/env'

const [, , usernameArg, ...rest] = process.argv
if (!usernameArg || rest.length > 1 || (rest.length === 1 && rest[0] !== '--list')) {
  console.error('用法：node deploy/reset-pin.mjs <账号>  （新口令从标准输入读取，禁止写在命令行）')
  console.error('      node deploy/reset-pin.mjs <账号> --list')
  process.exit(2)
}
const username = String(usernameArg).trim()
const listOnly = rest[0] === '--list'

function resolveDbUrl () {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  try {
    const text = fs.readFileSync(ENV_FILE, 'utf8')
    const m = text.match(/^\s*DATABASE_URL\s*=\s*(.+?)\s*$/m)
    if (m) return m[1].replace(/^['"]|['"]$/g, '')
  } catch {}
  return null
}

// 与 server/db.js hashPin 一致：pbkdf2$210000$saltHex$hashHex
function hashPin (pin) {
  const salt = crypto.randomBytes(16)
  const h = crypto.pbkdf2Sync(String(pin), salt, 210000, 32, 'sha256')
  return `pbkdf2$${210000}$${salt.toString('hex')}$${h.toString('hex')}`
}

function readSecret (prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    if (!stdin.isTTY) {
      const chunks = []
      stdin.on('data', c => chunks.push(c))
      stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').split(/\r?\n/)))
      stdin.on('error', reject)
      return
    }
    process.stdout.write(prompt)
    let value = ''
    const finish = (err, out) => {
      stdin.removeListener('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stdout.write('\n')
      if (err) reject(err); else resolve(out)
    }
    const onData = buf => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return finish(null, value)
        if (ch === '\u0003') return finish(new Error('已取消'))
        if (ch === '\u007f' || ch === '\b') { value = value.slice(0, -1); continue }
        if (ch >= ' ') value += ch
      }
    }
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on('data', onData)
  })
}

async function readNewPinFor (account) {
  if (process.stdin.isTTY) {
    const first = await readSecret('请输入新口令（不回显）：')
    const second = await readSecret('请再次输入新口令：')
    if (first !== second) throw new Error('两次输入的口令不一致')
    assertPinStrength(first, account)
    return first
  }
  const lines = await readSecret()
  if (lines.length < 2 || lines[0] !== lines[1]) throw new Error('标准输入需提供两行相同的新口令')
  assertPinStrength(lines[0], account)
  return lines[0]
}

const url = resolveDbUrl()
if (!url) {
  console.error(`找不到 DATABASE_URL：请 export DATABASE_URL=... 或确认 ${ENV_FILE} 存在且可读`)
  process.exit(2)
}

const client = new pg.Client({ connectionString: url })
try {
  await client.connect()
  const { rows } = await client.query(
    'SELECT id, username, role, pin_is_default, banned FROM users WHERE LOWER(username) = LOWER($1)', [username])
  if (!rows.length) {
    const all = await client.query('SELECT username, role FROM users ORDER BY id')
    console.error(`没有账号「${username}」。现有账号：` + all.rows.map(r => `${r.username}(${r.role})`).join('、'))
    process.exitCode = 1
  } else {
    const u = rows[0]
    if (listOnly) {
      console.log(`账号 ${u.username}（${u.role}）pin_is_default=${u.pin_is_default} banned=${u.banned} id=${u.id}`)
    } else {
      const newPin = await readNewPinFor(u.username)
      const hashed = hashPin(newPin)
      await client.query('BEGIN')
      let revokedCount = 0
      try {
        const r = await client.query(
          'UPDATE users SET pin = $1, pin_is_default = FALSE WHERE id = $2', [hashed, u.id])
        if (!r.rowCount) throw new Error('写入未命中任何行')
        // 会话已持久化到 sessions，重启不会使其失效；必须在同一事务内删除该账号全部会话，
        // 否则旧口令对应的 token 仍可继续访问，最多还能凭「记住登录」滑动续期 30 天。
        const revoked = await client.query('DELETE FROM sessions WHERE user_id = $1', [u.id])
        revokedCount = Number(revoked.rowCount || 0)
        await client.query(
          'INSERT INTO audit_log (at, actor, action, entity, entity_id, detail) VALUES ($1,$2,$3,$4,$5,$6)',
          [new Date().toISOString(), 'deploy/reset-pin', 'USER_RESET_PIN_CLI', 'user', String(u.id),
            JSON.stringify({ username: u.username, role: u.role, sessions_revoked: revokedCount })])
        await client.query('COMMIT')
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {})
        throw e
      }
      console.log(`已重置「${u.username}」（${u.role}）的口令，吊销 ${revokedCount} 个现有会话并写入审计日志；该账号未解除封禁（banned=${u.banned}）。`)
      console.log('该账号的旧登录会话已全部失效，无需重启服务；请使用新口令重新登录。')
    }
  }
} catch (e) {
  console.error('失败：' + (e?.message || e))
  process.exitCode = 1
} finally {
  await client.end().catch(() => {})
}
