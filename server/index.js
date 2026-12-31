import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleApi, preflightAuth, sessionAlive, sessionCanEnterWms, SESSION_TTL_MS } from './api.js'
import { ROOT, DB_PATH, initDb, closeDb } from './db.js'
import { initBackup, cleanupExpiredBackups, RETENTION_DAYS } from './backup.js'
import { ApiError } from './domain.js'
import { redactUrl } from './redact.js'
import {
  resolveStaticPath, cookieToken, bearerToken, buildSessionCookie, buildClearSessionCookie
} from './http-guard.js'
import { buildAllowedOrigins } from './cors.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIST = path.join(ROOT, 'dist')
const PORT = Number(process.env.PORT || 8787)
// 监听地址可由环境变量覆盖：wms.service 里设 HOST=127.0.0.1，端口只对本机 Nginx 开放。
// 不设时保持 0.0.0.0（本机开发 / 旧部署不受影响）。
const HOST = process.env.HOST || '0.0.0.0'
// 生产 wms.service 设 NODE_ENV=production：不默认放行任何本地调试端口；跨源需求走显式白名单。
const ALLOWED_ORIGINS = buildAllowedOrigins(process.env, PORT)

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.map': 'application/json'
}

function sendJson (res, status, payload) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store'
  })
  res.end(buf)
}

async function serveStatic (res, rawPath, req) {
  // 先解码、规范化再判受保护路径：编码斜杠/反斜杠与非法编码直接 400。
  const target = resolveStaticPath(rawPath)
  if (!target.ok) {
    res.writeHead(target.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    return res.end('Bad Request')
  }
  // 未登录访问受保护静态页：一律弹回登录页，不泄露「这个地址存在」。
  if (target.protected) {
    const token = cookieToken(req)
    if (!(await sessionAlive(token))) {
      res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' })
      return res.end()
    }
    // tier2 只进中转页：安卓安装包属于 WMS 资源，按接口口径回 404（不回 403，不告诉对方「这里有资源」）。
    if (target.wmsOnly && !(await sessionCanEnterWms(token))) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end('Not Found')
    }
    // /downloads/ 下只放行实际存在的 .apk / .idsig：其它扩展名（哪怕文件存在）一律 404。
    if (target.wmsOnly && !['.apk', '.idsig'].includes(path.extname(target.rel).toLowerCase())) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end('Not Found')
    }
  }
  if (!fs.existsSync(DIST)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(`<!doctype html><meta charset="utf-8"><div style="font:16px/1.8 system-ui;padding:40px;max-width:680px">
      <h2>前端尚未构建</h2><p>在项目目录执行：</p><pre style="background:#f4f4f5;padding:16px;border-radius:8px">npm install\nnpm run build\nnpm start</pre>
      <p>后端 API 已经可用，可直接访问 <a href="/api/bootstrap">/api/bootstrap</a>（需登录）。</p></div>`)
  }
  const base = path.resolve(DIST)
  let file = path.resolve(base, '.' + target.rel)
  // 越界判定用 path.relative 而不是字符串 startsWith：
  // "C:\x\dist-evil" 也 startsWith("C:\x\dist")，前者挡不住。
  const inside = path.relative(base, file)
  if (inside.startsWith('..') || path.isAbsolute(inside)) { res.writeHead(403); return res.end('Forbidden') }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // P1-3：缺失的静态资源不再回退成 200 的 index.html。
    // 只有「无扩展名或 .html」的页面路径才走 SPA 回退；受保护前缀（/downloads/、/showcase/）下的缺失文件一律 404。
    const ext = path.extname(file).toLowerCase()
    const isPage = !ext || ext === '.html'
    if (target.protected || !isPage) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end('Not Found')
    }
    file = path.join(base, 'index.html') // SPA fallback
  }
  const buf = fs.readFileSync(file)
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' })
  res.end(buf)
}

function readBody (req) {
  return new Promise((resolve, reject) => {
    // 用 chunks 收集，避免 raw += c 的 O(n²) 字符串拼接。
    // 超限后 resume() 丢弃后续数据（不占内存），由上层正常回 413；
    // 绝不能在这里 destroy()——socket 一断，413 就发不出去，客户端只会看到 000。
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', c => {
      if (settled) return
      size += c.length
      if (size > 1_000_000) {
        settled = true
        req.resume()
        reject(new ApiError('请求体过大', 413))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      if (!size) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new ApiError('请求体不是合法 JSON', 400)) }
    })
    req.on('error', e => { if (!settled) { settled = true; reject(e) } })
  })
}

async function handleRequest (req, res) {
  // v0.29：只放行同源请求。旧版 '*' 让任意网页都能读本地 127.0.0.1 接口的数据。
  // 前端与 API 同源，本来就不需要 CORS；仅开发期 Vite(5173) 例外。
  const origin = req.headers.origin
  if (origin) {
    if (ALLOWED_ORIGINS.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
      res.setHeader('Vary', 'Origin')
    }
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  if (!url.pathname.startsWith('/api/')) {
    // 用未经 URL 解析器改写的原始路径做规范化与拒绝判断（保留 %XX 以便识别编码斜杠）
    const rawPath = String(req.url || '/').split(/[?#]/)[0] || '/'
    return serveStatic(res, rawPath, req)
  }

  try {
    // 旧的备份上传/载入路由与 readRawBody / UPLOAD_PATHS 已整体下线；
    // 现在所有请求体一律走 readBody 的 1MB 上限，不存在更大的内存入口。
    // P1-1：写请求先做只读预检（preflightAuth 不 touch 会话，15 秒探针口径不变），通过后才读 body。
    // 未认证客户端不再能先把最多 1MB 请求体塞进 Node 内存；登录接口本身要读 body，跳过预检。
    // DELETE 也可能带 JSON body（库存监控取消需传 sku_id/loc_id），一并解析；
    // 旧接口 DELETE /api/documents/:id 只走 URL 参数，空 body 仍解析为 {}，行为不变。
    const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE']
    if (WRITE_METHODS.includes(req.method) && url.pathname !== '/api/login') {
      const pre = await preflightAuth(req.headers)
      if (!pre.ok) throw new ApiError(pre.error, 401, pre.extra)
    }
    const body = WRITE_METHODS.includes(req.method) ? await readBody(req) : {}
    const out = await handleApi(req, url, body)
    if (out && out.__streamFile) {
      const cleanup = typeof out.__cleanup === 'function' ? out.__cleanup : () => {}
      let cleaned = false
      const done = () => { if (!cleaned) { cleaned = true; cleanup() } }
      res.writeHead(200, { ...out.__headers, 'Content-Length': out.__size })
      const stream = fs.createReadStream(out.__streamFile)
      stream.on('error', e => {
        done()
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: '备份文件发送失败' })
        else res.destroy(e)
      })
      res.on('close', done)
      res.on('finish', done)
      return stream.pipe(res)
    }
    if (out && out.__raw) {
      const buf = Buffer.isBuffer(out.__raw) ? out.__raw : Buffer.from(out.__raw, 'utf8')
      res.writeHead(200, { ...out.__headers, 'Content-Length': buf.length })
      return res.end(buf)
    }
    // 登录成功即下发会话 Cookie：只用于「静态页登录门禁」，接口鉴权仍只认 Bearer。
    // HttpOnly + SameSite=Lax：脚本读不到、第三方站点带不走；HTTPS 下再加 Secure。
    // 必须带 Max-Age（与会话 TTL 一致：普通 30 分钟、记住登录 30 天）：纯会话 Cookie 在浏览器重启后丢失，
    // tier2 会被 /portal.html → / 循环弹回；session-status 也按剩余 TTL 重发续上。
    if (out?.token) {
      const maxAgeSec = Math.floor((Number(out.ttl_ms) || SESSION_TTL_MS) / 1000)
      res.setHeader('Set-Cookie', buildSessionCookie(req, out.token, out.remember ? maxAgeSec : null))
    } else if (url.pathname === '/api/auth/logout') {
      res.setHeader('Set-Cookie', buildClearSessionCookie(req))
    } else if (url.pathname === '/api/auth/session-status' && out?.ok && Number.isFinite(Number(out.remaining_ms))) {
      const token = bearerToken(req.headers)
      if (token) res.setHeader('Set-Cookie', buildSessionCookie(req, token, out.remember ? Number(out.remaining_ms) / 1000 : null))
    }
    return sendJson(res, 200, out)
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.extra?.retry_after_ms > 0) res.setHeader('Retry-After', String(Math.ceil(e.extra.retry_after_ms / 1000)))
      sendJson(res, e.status, { error: e.message, ...e.extra })
      // 请求体超限：响应发完就断连接，避免客户端继续推数据占着 socket。
      // 注意顺序——必须 finish 之后才 destroy，否则错误响应发不出去（实测 000）。
      if (e.status === 413) res.once('finish', () => req.socket.destroy())
      return
    }
    // PostgreSQL 时限/锁冲突：给可重试的稳定语义，而不是把所有 DB 异常笼统丢成 500。
    if (e?.code === '57014' || /Query read timeout/i.test(String(e?.message || ''))) {
      return sendJson(res, 503, { error: '数据库操作超过服务端时限，已中止；请稍后重试或缩小批量', code: 'DB_TIMEOUT', retryable: true })
    }
    if (e?.code === '55P03' || e?.code === '40001' || e?.code === '40P01') {
      return sendJson(res, 409, { error: '数据正被其他操作占用/并发冲突，本次未完成，请稍后重试', code: 'DB_RETRYABLE_CONFLICT', retryable: true })
    }
    if (e?.code === '23505') {
      return sendJson(res, 409, { error: '数据已存在或与现有记录唯一性冲突，本次操作已整体回滚', code: 'UNIQUE_VIOLATION' })
    }
    if (e?.code === '57P01' || e?.code === '57P02' || e?.code === '57P03') {
      return sendJson(res, 503, { error: '数据库暂不可用或正在维护，请稍后重试', code: 'DB_UNAVAILABLE', retryable: true })
    }
    // 内部异常原文只进日志：PG 报错带表名/列名/约束名，会随 500 一起回给客户端。
    console.error('[server error]', req.method, url.pathname, e)
    return sendJson(res, 500, { error: '服务端异常，请稍后重试或联系管理员' })
  }
}

// 顶层兜底：任何从 handleRequest 逃出来的 rejection 都在这里收口。
// 以前 http.createServer 直接挂 async 回调，一个未捕获异常（例如畸形 URL 的 URIError）
// 就是 unhandledRejection → Node 20+ 进程退出 → 全员掉线。
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(e => {
    console.error('[uncaught handler error]', e)
    if (!res.headersSent) {
      try { sendJson(res, 500, { error: '服务端异常，请稍后重试或联系管理员' }) } catch {}
    } else {
      try { res.destroy() } catch {}
    }
  })
})

// 云端：默认监听 0.0.0.0（由 Nginx 反向代理 + HTTPS 对外，不直接暴露端口）；
// 生产 service 里用 HOST=127.0.0.1 收紧到只允许本机反代访问。
// 先验证 PG 连接与 schema，失败则拒绝启动，避免带病运行。
initDb().then(() => {
  // 启动即执行一次留存清理：长期没人登录也不会让 backups/ 无限膨胀
  const cleaned = initBackup()
  server.listen(PORT, HOST, () => {
    console.log('')
    console.log('  仓储管理系统 · 云端版')
    console.log('  -------------------------------------------')
    console.log(`  监听:    ${HOST}:${PORT}（经 Nginx 反向代理对外）`)
    console.log(`  接口:    /api/bootstrap`)
    console.log(`  数据库:  PostgreSQL（${redactUrl(DB_PATH)}）`)
    console.log(`  备份:    ${RETENTION_DAYS} 天留存${cleaned.removed.length ? `（本次清理 ${cleaned.removed.length} 个过期文件）` : ''}`)
    console.log('')
  })
  // 每 6 小时扫一次留存：45 天到期即删，不依赖「有没有人登录」。
  // unref() 让定时器不拖住进程退出（SIGTERM 优雅关闭时能立刻结束）。
  const retainTimer = setInterval(() => {
    try { cleanupExpiredBackups() } catch (e) { console.error('[backup cleanup failed]', e?.message || e) }
  }, 6 * 3600 * 1000)
  retainTimer.unref?.()
}).catch(e => {
  console.error('[启动失败]', e?.message || e)
  process.exit(1)
})

// 优雅退出：释放连接池
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    try { await closeDb() } catch {}
    process.exit(0)
  })
}

// 进程级兜底：
// · unhandledRejection 只记日志——单次漏 catch 不该拖垮在线服务，正常请求仍能继续；
// · uncaughtException 之后进程状态不可信（可能停在半写事务、事件循环已乱），
//   记日志后让 systemd Restart=always 拉起一个干净进程，比带病继续跑安全。
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e))
process.on('uncaughtException', e => {
  console.error('[uncaughtException]', e)
  process.exit(1)
})
