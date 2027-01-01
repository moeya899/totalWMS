#!/bin/bash
# 云端定时备份：变更闸门核对（无写入则跳过；每天 03:00 强制一份）→ pg_dump 逻辑备份 → 可选 AES-256-GCM 加密异地副本 → 健康检查。
# 用法：crontab -e 加入  */30 * * * * flock -n /run/lock/wms-backup.lock /opt/warehouse-cloud/deploy/backup.sh >> /var/log/wms-backup.log 2>&1
#
# 注意：应用本身已内置 45 天留存清理（createBackup 成功后就执行一次，启动时也执行一次），
# 所以本脚本不再自己做 find -delete——两套天数写在不同地方，早晚会打架。
set -euo pipefail

# cron 条目可仍由 root 启动，但备份文件必须与 wms 服务同属主可读。
# 在 root 下立刻自降权为服务用户（默认 wms，可用 WMS_RUN_USER 覆盖）；不再以 root 创建 root:root 0600 dump。
if [ "$(id -u)" -eq 0 ]; then
  RUN_USER="${WMS_RUN_USER:-wms}"
  if ! id "$RUN_USER" >/dev/null 2>&1; then
    echo "拒绝以 root 写备份：系统用户 $RUN_USER 不存在（可用 WMS_RUN_USER 指定服务用户）" >&2
    exit 1
  fi
  exec runuser -u "$RUN_USER" -- "$0" "$@"
fi

# sudo/cron 的 PATH 可能与 wms.service 不同：本机同时装了 PostgreSQL 14 与 16，
# 默认 /usr/bin 指向 14，无法读取服务使用的 16 生成的归档（version 1.15）。
# 优先使用同一目录下成对的 pg_dump/pg_restore；显式设置 WMS_PG_BIN 时以该目录为准。
if [ -z "${WMS_PG_BIN:-}" ]; then
  for d in /usr/lib/postgresql/*/bin; do
    if [ -x "$d/pg_dump" ] && [ -x "$d/pg_restore" ]; then
      WMS_PG_BIN="$d"
    fi
  done
fi
if [ -n "${WMS_PG_BIN:-}" ]; then
  if [ ! -x "$WMS_PG_BIN/pg_dump" ] || [ ! -x "$WMS_PG_BIN/pg_restore" ]; then
    echo "WMS_PG_BIN=$WMS_PG_BIN 缺少可执行的 pg_dump/pg_restore" >&2
    exit 1
  fi
  export PATH="$WMS_PG_BIN:$PATH"
fi

# cron 环境很干净，不继承 wms.service 的 EnvironmentFile；口令只存在 /etc/wms/env 一份。
# 用 awk 取值而不是 source：env 文件里即使有 shell 元字符也不会被当作命令执行。
# 绝不能在这里写默认 CHANGE_ME 假密码（否则每天备份静默失败，日志还全是错）。
ENV_FILE=/etc/wms/env
env_value() {
  [ -r "$ENV_FILE" ] || return 0
  awk -F= -v k="$1" '$1 == k { sub(/^[^=]*=[[:space:]]*/, ""); gsub(/^[\047\042]|[\047\042]$/, ""); print; exit }' "$ENV_FILE"
}
if [ -z "${DATABASE_URL:-}" ] && [ -r "$ENV_FILE" ]; then
  DATABASE_URL=$(env_value DATABASE_URL)
fi
if [ -z "${DATABASE_URL:-}" ] || echo "$DATABASE_URL" | grep -q CHANGE_ME; then
  echo "无法从 $ENV_FILE 读取有效 DATABASE_URL，备份中止"
  exit 1
fi
export DATABASE_URL

APP_DIR=/opt/warehouse-cloud
BACKUP_DIR="${BACKUP_DIR:-$(env_value BACKUP_DIR)}"
BACKUP_DIR="${BACKUP_DIR:-/opt/warehouse-cloud/backups}"
# 从同一份受保护 env 文件读取运维可选配置；不 source，避免执行任意 shell。未配置项保持空。
for k in BACKUP_RETENTION_DAYS WMS_INSTANCE_STATE_DIR WMS_OFFSITE_DIR WMS_OFFSITE_KEY_FILE \
  WMS_OFFSITE_RETENTION_DAYS WMS_OFFSITE_UPLOAD_CMD WMS_OFFSITE_UPLOAD_ARGV_JSON WMS_OFFSITE_UPLOAD_TIMEOUT_MS \
  WMS_BACKUP_TIMEOUT_MS WMS_BACKUP_MAX_AGE_HOURS WMS_BACKUP_MIN_FREE_MB WMS_BACKUP_MIN_FREE_PERCENT \
  WMS_OFFSITE_MAX_AGE_HOURS WMS_DRILL_MAX_AGE_DAYS WMS_DRILL_REQUIRED \
  WMS_BACKUP_CHANGE_GATE WMS_BACKUP_FORCE_HOUR WMS_BACKUP_FORCE_MAX_AGE_HOURS; do
  if [ -z "${!k:-}" ]; then
    v=$(env_value "$k" || true)
    if [ -n "$v" ]; then export "$k=$v"; fi
  fi
done
mkdir -p "$BACKUP_DIR"
export BACKUP_DIR

cd "$APP_DIR"

# 备份「变更闸门」：先核对自上次成功备份以来数据库有没有写入。
# 只作用于本 cron 通道；界面「备份到服务器」与恢复前留底走应用接口，永不跳过。
# 退出码：0=需要备份（已写 pending 指纹），10=无改动可跳过，其余=核对异常（照常备份，宁可多备）。
GATE_STATE_DIR="${WMS_INSTANCE_STATE_DIR:-$BACKUP_DIR}"
mkdir -p "$GATE_STATE_DIR"
export WMS_BACKUP_RESULT_FILE="$GATE_STATE_DIR/.backup-change-gate.result.json"
rm -f "$WMS_BACKUP_RESULT_FILE" "$GATE_STATE_DIR/.backup-change-gate.pending.json"
set +e
node deploy/backup-change-gate.mjs check
GATE_RC=$?
set -e

if [ "$GATE_RC" -eq 10 ]; then
  echo "$(TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M:%S')（上海时间）备份任务：数据未变化，本次跳过生成备份"
else
  if [ "$GATE_RC" -ne 0 ]; then
    echo "变更核对异常（退出码 $GATE_RC），为安全起见照常备份" >&2
  fi

  # 用应用中自带的 pg_dump 逻辑备份（与界面「备份到服务器」同源）。
  # 类型记作 cron：界面里显示为「定时任务备份（旧脚本）」——正式的三类是
  # 登录自动备份 / 用户手动备份 / 恢复前留底备份，脚本这条属于历史遗留通道。
  # 留存清理由 createBackup 内部执行（45 天），这里不再重复处理。
  node -e '
import("./server/backup.js").then(async m => {
  const t = await import("./src/core/time.js");
  const fs = await import("node:fs");
  const b = await m.createBackup("cron");
  const c = m.cleanupExpiredBackups();
  if (process.env.WMS_BACKUP_RESULT_FILE) {
    fs.writeFileSync(process.env.WMS_BACKUP_RESULT_FILE, JSON.stringify({ name: b.name, size: b.size, mtime: b.mtime }), { mode: 0o600 });
  }
  console.log(t.businessDateTime(new Date()), "（上海时间）备份完成", b.name, b.size, "清理", c.removed.length);
}).catch(e => { console.error(e); process.exit(1); })
'

  # 加密异地副本：WMS_OFFSITE_DIR 必须已挂载/真实存在，WMS_OFFSITE_KEY_FILE 指向32字节密钥文件。
  # 未配置时跳过并明确提示；随后健康检查以 exit 1 warning 提醒尚未具备异地副本。
  if [ -n "${WMS_OFFSITE_DIR:-}" ]; then
    echo "加密异地副本：$(TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M:%S')"
    node deploy/backup-offsite.mjs --latest
  else
    echo "尚未配置 WMS_OFFSITE_DIR，本次未生成加密异地副本" >&2
  fi

  # 本地校验通过、且（若配置了异地）加密副本/上传标记确认成功后，才更新“无改动跳过”的指纹水位。
  # 记录失败不影响本次已成功的备份，下一轮会按旧水位重新核对（最多多备一份）。
  if ! node deploy/backup-change-gate.mjs commit; then
    echo "警告：未能更新“无改动跳过”的指纹记录；下一轮备份时会重新核对，必要时照常备份" >&2
  fi
fi

# 退出码 0 healthy / 1 warning / 2 critical；非0让 cron 日志显式暴露降级或故障。
# OSS-only 半小时通道（backup-intraday.mjs）会传 WMS_BACKUP_SKIP_HEALTH=1：它的备份在临时目录，
# 不能拿临时目录当本地备份基准做健康检查；健康检查仍由每日 03:00 通道执行。
if [ "${WMS_BACKUP_SKIP_HEALTH:-0}" = "1" ]; then
  echo "已按 WMS_BACKUP_SKIP_HEALTH=1 跳过健康检查（由专用通道统一记录日报与巡检）"
else
  echo "备份健康检查：$(TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M:%S')"
  node deploy/backup-health.mjs
fi

echo "$(TZ=Asia/Shanghai date '+%Y-%m-%d %H:%M:%S')（上海时间）备份任务完成"
