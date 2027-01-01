#!/usr/bin/env bash
# ============================================================
# 运维辅助：安全读取 /etc/wms/env（与 backup.sh 相同的逐行 KEY=VALUE 解析，不 source、不执行 shell），
# 然后以服务目录为工作目录执行给定命令。避免手输含密钥的 env 命令，也避免 . /etc/wms/env 把 JSON 值里的引号吃掉。
# 用法：sudo -u wms /opt/warehouse-cloud/deploy/run-with-env.sh node deploy/backup-restore-drill.mjs --latest
# 可选：WMS_ENV_FILE（默认 /etc/wms/env）、WMS_APP_DIR（默认 /opt/warehouse-cloud）
# ============================================================
set -Eeuo pipefail

ENV_FILE="${WMS_ENV_FILE:-/etc/wms/env}"
APP_DIR="${WMS_APP_DIR:-/opt/warehouse-cloud}"

if [ -r "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|'#'*) continue;; esac
    [[ "$line" == *=* ]] || continue
    k="${line%%=*}"
    v="${line#*=}"
    [[ "$k" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    # 只补充尚未设置的变量，命令行前缀可用 env VAR=... 临时覆盖
    if [ -z "${!k+x}" ]; then
      # 仅剥离成对的首尾引号（与 systemd EnvironmentFile 习惯一致）；JSON 数组值以 [ 开头不会被误剥
      if [ "${#v}" -ge 2 ] && [[ "$v" == \"*\" && "$v" == *\" ]]; then v="${v:1:${#v}-2}"; fi
      if [ "${#v}" -ge 2 ] && [[ "$v" == \'*\' && "$v" == *\' ]]; then v="${v:1:${#v}-2}"; fi
      export "$k=$v"
    fi
  done < "$ENV_FILE"
fi

[ -d "$APP_DIR" ] && cd "$APP_DIR"
exec "$@"
