// 前端新口令本地预检：与 server/pin-policy.js 同口径，最终仍由后端强校验。
export function checkNewPin (pin, username = '') {
  const p = String(pin ?? '')
  if (!p) return '请输入新密码'
  if (p.length < 8) return '新密码至少 8 位'
  if (/^(.)\1+$/.test(p)) return '新密码不能是同一个字符重复'
  if (username && p.toLowerCase() === String(username).trim().toLowerCase()) return '新密码不能与账号名相同'
  return ''
}
