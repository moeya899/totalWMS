import { ApiError } from './domain.js'

/**
 * 口令强度：全系统唯一口径。
 * 改密（changePin）、管理员设置他人（setUserPin）、应急脚本（deploy/reset-pin.mjs）必须同一套规则。
 * v1.0.75 起新增账号 / 重置观察者口令也必须由管理员手动指定密码，系统不再生成任何初始/临时口令。
 */
export function assertPinStrength (pin, username = '') {
  const p = String(pin ?? '')
  if (p.length < 8) throw new ApiError('口令至少 8 位')
  if (/^(.)\1+$/.test(p)) throw new ApiError('口令不能是同一个字符重复')
  if (username && p.toLowerCase() === String(username).trim().toLowerCase()) {
    throw new ApiError('口令不能与账号名相同')
  }
}

/**
 * 管理员发放的初始/重置密码：只是临时口令，允许简单好记（例如 000000），
 * 但账号首次登录时必须先改成满足 assertPinStrength 的新密码。
 * 这里只限制长度 6–64 位，不做复杂度限制。
 */
export function assertInitialPin (pin) {
  const p = String(pin ?? '')
  if (p.length < 6) throw new ApiError('初始密码至少 6 位')
  if (p.length > 64) throw new ApiError('初始密码不能超过 64 位')
}

/** 判断已校验通过的明文口令是否满足现行强度规则（用于识别历史弱口令并强制改密）。 */
export function isPinStrong (pin, username = '') {
  try {
    assertPinStrength(pin, username)
    return true
  } catch {
    return false
  }
}
