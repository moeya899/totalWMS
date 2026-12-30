// 系统时间偏差检测（v0.29）
// 原则：只提示、绝不自动改时钟——自动校时会污染历史单据/流水的时间戳。
// 联网优先：读可信站点的 HTTP Date 头；离线兜底：与上次记录的 last_seen_at 比对是否倒退。
import https from 'node:https'
import http from 'node:http'

const SOURCES = ['https://www.baidu.com', 'https://www.qq.com']
const TIMEOUT_MS = 1800
const CACHE_MS = 10 * 60 * 1000
const WARN_MIN = 5

let netCheckedAt = 0
let netResult = null

/** 联网校时默认开启；生产无外网需求时设 WMS_CLOCK_CHECK=off/false/0。 */
function networkClockCheckEnabled () {
  const raw = String(process.env.WMS_CLOCK_CHECK ?? '').trim().toLowerCase()
  if (!raw) return true
  return !['0', 'false', 'off', 'no'].includes(raw)
}

function fetchRemoteDate (url) {
  return new Promise(resolve => {
    const mod = url.startsWith('https:') ? https : http
    const req = mod.get(url, { headers: { 'User-Agent': 'WMS-ClockCheck/1' } }, res => {
      const date = res.headers.date
      res.resume()
      resolve(date ? Date.parse(date) : NaN)
    })
    req.setTimeout(TIMEOUT_MS, () => { req.destroy(); resolve(NaN) })
    req.on('error', () => resolve(NaN))
  })
}

/**
 * @param get/run 由 db.js 注入，避免循环依赖
 * @returns null 或 { level, text, source, diff_min }
 */
export async function checkClock (get, run) {
  const now = Date.now()
  let prev = null
  // get/run 在云端是 async，必须 await 才能捕获 rejected Promise。
  // 旧写法 try { run(...) } catch {} 抓不到 async 异常，会冒泡成 unhandled rejection 直接干掉进程。
  try { prev = (await get("SELECT value FROM meta WHERE key = 'last_seen_at'"))?.value ?? null } catch {}
  try {
    await run("INSERT INTO meta (key, value) VALUES ('last_seen_at', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value", new Date(now).toISOString())
  } catch {}

  // 离线兜底：时钟被往回调超过阈值（期间归属会错乱，优先显示）
  if (prev) {
    const back = Date.parse(prev) - now
    if (back > WARN_MIN * 60 * 1000) {
      return {
        level: 'warn', source: 'offline', diff_min: -Math.round(back / 60000),
        text: `本机时间比上次使用时间早了约 ${Math.round(back / 60000)} 分钟，可能被调整过。请校准系统时间后再录单（期间归属与时间依赖单号会受影响）。`
      }
    }
  }

  // 关闭联网校时后只保留上面的本地倒退检测，不发任何外部请求，也不影响历史数据。
  if (!networkClockCheckEnabled()) return null

  // 联网结果缓存 10 分钟：无论结果是“正常(null)”还是“告警对象”都缓存。
  // 旧实现只在告警时把对象放进 netCache，正常/离线时置 null 又用 netCache !== null 判缓存，
  // 导致健康时钟每次都重新访问外部站点。检查时间与检查结果必须分开保存。
  if (netCheckedAt && Date.now() - netCheckedAt < CACHE_MS) return netResult

  let remote = NaN
  for (const url of SOURCES) {
    if (Number.isFinite(remote)) break
    remote = await fetchRemoteDate(url)
  }
  if (Number.isFinite(remote)) {
    const diffMin = Math.round((now - remote) / 60000)
    netResult = Math.abs(diffMin) >= WARN_MIN
      ? {
        level: 'warn', source: 'network', diff_min: diffMin,
        text: `本机时间与网络时间相差约 ${Math.abs(diffMin)} 分钟（本机偏${diffMin > 0 ? '快' : '慢'}）。请校准系统时间后再录单。`
      }
      : null
    netCheckedAt = Date.now()
    return netResult
  }

  // 联网不可用且没有倒退证据：不打扰用户；同样缓存本次失败，避免每个请求都等两轮超时。
  netResult = null
  netCheckedAt = Date.now()
  return null
}
