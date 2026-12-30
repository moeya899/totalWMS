// 连接串一旦进 journald / 备份日志，密码就等于泄露。所有对外输出前都过这里。
// v1.0.57：改由标准 URL 解析器判断口令位置。
// 旧版按字符猜（indexOf('/') + lastIndexOf('@')）：查询串里带 @、或密码含未编码的 / ? # 时，
// 要么整段返回原文，要么把 '?' 后面的参数吞进「口令」再漏掉真正的口令。
// 解析失败（含未编码特殊字符的非法 URL）一律不猜：只留协议头，其余整体遮掉。
export function redactUrl (url) {
  const s = String(url ?? '')
  if (!s) return s
  try {
    const u = new URL(s)
    // 只保留协议、主机（含端口）与库名路径：username/password、query、fragment 全部丢弃。
    // libpq 也支持 ?password=... / ?sslpassword=...，只替换 u.password 会漏掉查询串里的口令。
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s)
    return m ? `${m[1]}://***` : '***'
  }
}
