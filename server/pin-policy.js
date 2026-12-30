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
