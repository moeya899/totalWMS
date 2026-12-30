#!/usr/bin/env node
// 统一时间契约回归：无需数据库/浏览器，任何运行环境的本地时区下结果一致。
import {
  BUSINESS_TIME_ZONE, parseInstantStrict, isValidInstant, isValidCalendarDate,
  businessDateKey, businessDateTime, businessDateTimeIso, businessDateTimeCN,
  businessPrintTime, businessStamp, businessFileStamp, addBusinessDays, businessDayRange,
  wallTimeToInstant, instantToWallTime, currentBusinessDateKey, ServerClock
} from '../src/core/time.js'
import { makeDocNo, shanghaiStamp, shanghaiDay, showTime, showTimeIso } from '../server/domain.js'
import { localInputToIso, localInputValue } from '../src/core/format.js'

let pass = 0, fail = 0
function check (name, ok, detail = '') {
  if (ok) { pass++; console.log('PASS ' + name) } else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')) }
}
const eq = (name, actual, expected) => check(name, actual === expected, `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`)
const throws = (name, fn) => { let ok = false; try { fn() } catch { ok = true } check(name, ok) }

eq('业务时区标识 Asia/Shanghai', BUSINESS_TIME_ZONE, 'Asia/Shanghai')
eq('UTC 前一日16:30 → 上海次日00:30（日期）', businessDateKey('2026-12-17T16:30:00.000Z'), '2026-12-18')
eq('UTC 前一日16:30 → 上海次日00:30（完整）', businessDateTime('2026-12-17T16:30:00.000Z'), '2026-12-18 00:30:00')
eq('上海23:59:59.999仍是当天', businessDateTime('2026-12-18T15:59:59.999Z'), '2026-12-18 23:59:59')
eq('上海零点不出现24:00', businessDateTime('2026-12-18T16:00:00.000Z'), '2026-12-19 00:00:00')
eq('业务ISO带+08:00', businessDateTimeIso('2026-12-17T16:30:00.000Z'), '2026-12-18T00:30:00+08:00')
eq('带毫秒业务ISO', businessDateTimeIso('2026-12-18T16:00:00.123Z', { milliseconds: true }), '2026-12-19T00:00:00.123+08:00')
eq('中文展示', businessDateTimeCN('2026-12-17T16:30:00.000Z'), '2026年12月18日 00:30')
eq('拣货打印抬头沿用月日HH:mm', businessPrintTime('2026-12-17T16:30:00.000Z'), '12月18日00:30')
eq('未同步时钟时优先显式服务端快照的上海日', currentBusinessDateKey('2026-12-17T16:30:00.000Z'), '2026-12-18')
eq('单号时间片为上海日期时间', businessStamp('2026-12-18T16:30:00.000Z'), '20261219003000')
eq('单号跨日按上海日期而非UTC', makeDocNo('RKD', '2026-12-18T16:30:00.000Z', 1), 'RKD20261219003000001')
eq('资产等共用shanghaiStamp同口径', shanghaiStamp('2026-12-17T16:30:00.000Z'), '20261218003000')
eq('shanghaiDay上海自然日', shanghaiDay('2026-12-17T16:30:00.000Z'), '2026-12-18')
eq('showTime跨日', showTime('2026-12-17T16:30:00.000Z'), '2026-12-18 00:30:00')
eq('showTimeIso带+08:00', showTimeIso('2026-12-17T16:30:00.000Z'), '2026-12-18T00:30:00+08:00')
eq('备份/导出文件名时间戳上海时间', businessFileStamp('2026-12-17T16:30:00.123Z', { milliseconds: true }), '20261218-003000-123')

for (const s of ['2026-12-17T16:30:00Z', '2026-12-18T00:30:00+08:00', '2026-12-17T11:30:00.123-05:00']) check('接受合法带时区时刻 ' + s, isValidInstant(s))
for (const s of ['1', '2026', '2026-02-30', '2026-12-19T00:00:00', '2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z', '2026-12-19T24:00:00Z', 'x']) check('拒绝宽松/非法时刻 ' + s, !isValidInstant(s))
throws('严格解析非法值抛 RangeError', () => parseInstantStrict('2026-02-30T00:00:00Z'))
check('validCalendarDate闰年', isValidCalendarDate('2028-02-29') && !isValidCalendarDate('2026-02-29') && !isValidCalendarDate('2026-02-30') && !isValidCalendarDate('2026-13-01'))
eq('日期加一天跨闰日', addBusinessDays('2028-02-28', 1), '2028-02-29')
eq('日期加两天跨月', addBusinessDays('2028-02-28', 2), '2028-03-01')
eq('纯日期减法跨年', addBusinessDays('2027-01-01', -1), '2026-12-31')
check('业务日范围是上海零点半开区间', JSON.stringify(businessDayRange('2026-12-19')) === JSON.stringify({ from: '2026-12-18T16:00:00.000Z', toExclusive: '2026-12-19T16:00:00.000Z' }))
eq('严格墙上时间→UTC', wallTimeToInstant('2026-12-19T00:30'), '2026-12-18T16:30:00.000Z')
eq('等价format包装', localInputToIso('2026-12-19 07:59:59'), '2026-12-18T23:59:59.000Z')
eq('UTC→墙上时间', instantToWallTime('2026-12-17T16:30:00.000Z'), '2026-12-18T00:30:00')
eq('等价format反向包装', localInputValue('2026-12-17T16:30:00.000Z'), '2026-12-18T00:30:00')
for (const bad of ['2026-02-30T25:99', '2026-13-01T10:00', '2026-02-29T10:00', '2026-01-01T24:00', '']) eq('墙上时间拒绝非法 ' + JSON.stringify(bad), localInputToIso(bad), null)

let mono = 1000
const clock = new ServerClock({ now: () => mono })
check('时钟同步前可回落系统时间', Number.isFinite(clock.nowMs()))
clock.sync('2026-12-18T15:59:59.000Z', 1000)
eq('同步时刻对应上海23:59:59', clock.todayKey(), '2026-12-18')
mono += 1000
eq('单调时钟推进2秒后跨到上海次日', clock.todayKey(), '2026-12-19')
eq('ServerClock nowIso正确推进', clock.nowIso(), '2026-12-18T16:00:00.000Z')

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
