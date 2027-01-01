#!/usr/bin/env node
// 手动刷新 OSS 占用状态（.oss-usage.json）：备份通道每次运行后会自动调用；此 CLI 供排查/人工刷新。
import { refreshOssUsage } from '../server/oss-backup-status.js'

refreshOssUsage({ env: process.env }).then(r => {
  console.log(JSON.stringify(r, null, 2))
  process.exitCode = r.ok ? 0 : 1
}).catch(e => {
  console.error(`刷新 OSS 占用失败：${e?.message || e}`)
  process.exitCode = 1
})
