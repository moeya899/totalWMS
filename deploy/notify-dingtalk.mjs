#!/usr/bin/env node
// ============================================================
// 钉钉群「自定义机器人」Webhook 通知（纯 Node，无第三方依赖，Node 18+ 的 fetch）。
//   不需要第三方转发服务：脚本在 ECS 上直接 HTTPS POST 到 oapi.dingtalk.com。
//   支持「加签」安全设置（WMS_DINGTALK_SECRET，SEC 开头）；也兼容只配 Webhook 或关键词的方式。
//
// 用法：
//   node deploy/notify-dingtalk.mjs --title "WMS 备份结果" --text "### ..."
//   node deploy/notify-dingtalk.mjs --title "WMS 备份结果" --text-file /tmp/wms-notify.txt
//   printf '...markdown...' | node deploy/notify-dingtalk.mjs --title "WMS 备份结果"
//   环境变量：WMS_DINGTALK_WEBHOOK（必填）、WMS_DINGTALK_SECRET（加签密钥，可选）、
//             WMS_DINGTALK_AT_MOBILES（逗号分隔手机号，可选）、WMS_DINGTALK_TIMEOUT_MS（默认 10000）
// 退出码：0 已送达（errcode=0）；1 发送失败；2 参数/配置错误。
// 注意：消息中不要放口令、密钥、AccessKey、连接串等敏感信息。
// ============================================================
import fs from 'node:fs'
import crypto from 'node:crypto'

const MAX_BYTES = 18000

const USAGE = `用法：node deploy/notify-dingtalk.mjs [--title <title>] (--text <markdown> | --text-file <file> | 从 stdin 读取)
环境变量：WMS_DINGTALK_WEBHOOK（必填）、WMS_DINGTALK_SECRET（加签密钥，可选）、WMS_DINGTALK_AT_MOBILES（可选，逗号分隔）
退出码：0 成功；1 发送失败；2 参数/配置错误。`

function parseArgs (argv) {
  const out = { title: '', text: '', textFile: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { out.help = true; continue }
    if (a === '--title' || a === '--text' || a === '--text-file') {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${a} 缺少参数值`)
      if (a === '--title') out.title = v
      else if (a === '--text') out.text = v
      else out.textFile = v
      continue
    }
    throw new Error(`未知参数：${a}`)
  }
  return out
}

/** 按钉钉加签规则生成最终 URL：timestamp + HMAC-SHA256(secret, `${timestamp}\n${secret}`) base64，再 URL 编码。 */
export function buildSignedUrl (webhook, secret, nowMs = Date.now()) {
  const u = new URL(webhook)
  if (secret) {
    const ts = String(nowMs)
    const sign = crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64')
    u.searchParams.set('timestamp', ts)
    u.searchParams.set('sign', sign)
  }
  return u.toString()
}

export function buildPayload ({ title, text, atMobiles = [] }) {
  return {
    msgtype: 'markdown',
    markdown: { title: String(title || 'WMS 备份通知'), text: String(text) },
    at: { atMobiles, isAtAll: false }
  }
}

function truncateUtf8 (s, maxBytes) {
  const buf = Buffer.from(s, 'utf8')
  if (buf.length <= maxBytes) return s
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/g, '') + '\n\n…（内容过长已截断，完整内容请登录服务器查看日志）'
}

async function sendWithRetry (url, body, timeoutMs) {
  let lastErr = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      })
      const raw = await res.text()
      let json = null
      try { json = JSON.parse(raw) } catch {}
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}：${String(raw).slice(0, 200)}`)
      } else if (!json || json.errcode !== 0) {
        // 钉钉业务错误（token 错、签名错、关键词不匹配、限流等）重试通常无意义，直接报错
        throw new Error(`钉钉返回错误 errcode=${json?.errcode ?? '?'} errmsg=${json?.errmsg ?? raw.slice(0, 200)}`)
      } else {
        return { ok: true, errcode: 0, errmsg: json.errmsg || 'ok' }
      }
    } catch (e) {
      // AbortSignal.timeout / 网络错误才重试一次；参数类错误（上面已 throw 的 DingTalk 错误）直接抛出
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(String(e?.message || e))) {
        lastErr = e
      } else {
        throw e
      }
    }
    if (attempt === 1) await new Promise(r => setTimeout(r, 1200))
  }
  throw lastErr || new Error('发送失败')
}

async function main () {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) {
    console.error(`参数错误：${e.message}\n\n${USAGE}`)
    return 2
  }
  if (args.help) { console.log(USAGE); return 0 }

  const webhook = String(process.env.WMS_DINGTALK_WEBHOOK || '').trim()
  if (!/^https?:\/\//i.test(webhook)) {
    console.error('缺少或非法的 WMS_DINGTALK_WEBHOOK（应为钉钉自定义机器人的 Webhook URL，放在 /etc/wms/env 中，权限 600）')
    return 2
  }
  const secret = String(process.env.WMS_DINGTALK_SECRET || '').trim()
  const atMobiles = String(process.env.WMS_DINGTALK_AT_MOBILES || '').split(',').map(s => s.trim()).filter(Boolean)
  const timeoutMs = Math.max(2000, Number(process.env.WMS_DINGTALK_TIMEOUT_MS) || 10000)

  let text = args.text
  if (args.textFile) {
    try { text = fs.readFileSync(args.textFile, 'utf8') } catch (e) {
      console.error(`读取 --text-file 失败：${e.message}`)
      return 2
    }
  } else if (!text && !process.stdin.isTTY) {
    const chunks = []
    for await (const c of process.stdin) chunks.push(c)
    text = Buffer.concat(chunks).toString('utf8')
  }
  text = String(text || '').trim()
  if (!text) { console.error(`缺少消息正文（--text / --text-file / stdin）。\n\n${USAGE}`); return 2 }
  text = truncateUtf8(text, MAX_BYTES)

  const payload = buildPayload({ title: args.title || 'WMS 备份通知', text, atMobiles })
  let url
  try { url = buildSignedUrl(webhook, secret) } catch (e) {
    console.error(`Webhook URL 非法：${e.message}`)
    return 2
  }

  try {
    const r = await sendWithRetry(url, payload, timeoutMs)
    console.log(`钉钉通知已发送：errcode=${r.errcode} errmsg=${r.errmsg}`)
    return 0
  } catch (e) {
    // 不打印完整 URL（含 access_token/sign）
    console.error(`钉钉通知发送失败：${e?.message || e}`)
    return 1
  }
}

const isDirectRun = (() => {
  try { return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)) } catch { return false }
})()
if (isDirectRun) {
  main().then(code => { process.exitCode = code }).catch(e => { console.error(`钉钉通知异常：${e?.message || e}`); process.exitCode = 1 })
}
