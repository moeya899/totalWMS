#!/usr/bin/env bash
# ============================================================
# 阿里云 OSS 上传钩子：由 backup-offsite 在密文对象原子发布后调用（WMS_OFFSITE_UPLOAD_ARGV_JSON）
#   - 只读取系统注入的 WMS_OFFSITE_FILE / WMS_OFFSITE_MANIFEST / WMS_OFFSITE_BACKUP_NAME
#     （钩子拿不到离线加密密钥，也不需要）
#   - 从 /etc/wms/oss-hook.conf 读取非敏感的 Bucket / 前缀 / ossutil 配置路径
#   - 使用同地域内网 Endpoint 的 ossutil 配置；全部上传成功（退出 0）后，
#     backup-offsite 才会写 .upload.json，变更闸门也才会认可“异地已上传”
# 依赖：/usr/local/bin/ossutil（或 WMS_OSSUTIL_BIN 指定路径）、已配置好的 ossutil 配置文件（权限 0600）
# ============================================================
set -Eeuo pipefail

CONF="${WMS_OSS_HOOK_CONF:-/etc/wms/oss-hook.conf}"
# shellcheck disable=SC1090
[ -r "$CONF" ] && . "$CONF"

OSSUTIL="${WMS_OSSUTIL_BIN:-/usr/local/bin/ossutil}"
OSSUTIL_CONFIG="${WMS_OSSUTIL_CONFIG:-/etc/wms/ossutilconfig}"
BUCKET="${WMS_OSS_BUCKET:-}"
PREFIX="${WMS_OSS_PREFIX:-offsite/objects}"
PREFIX="${PREFIX#/}"; PREFIX="${PREFIX%/}"

: "${WMS_OFFSITE_FILE:?缺少 WMS_OFFSITE_FILE（应由 backup-offsite 注入）}"
: "${WMS_OFFSITE_MANIFEST:?缺少 WMS_OFFSITE_MANIFEST（应由 backup-offsite 注入）}"
: "${WMS_OFFSITE_BACKUP_NAME:?缺少 WMS_OFFSITE_BACKUP_NAME（应由 backup-offsite 注入）}"
: "${BUCKET:?请在 ${CONF} 配置 WMS_OSS_BUCKET}"
[ -x "$OSSUTIL" ] || { echo "ossutil 不存在或不可执行：$OSSUTIL" >&2; exit 1; }
[ -r "$OSSUTIL_CONFIG" ] || { echo "ossutil 配置文件不可读：$OSSUTIL_CONFIG" >&2; exit 1; }
[ -f "$WMS_OFFSITE_FILE" ] || { echo "密文文件不存在：$WMS_OFFSITE_FILE" >&2; exit 1; }
[ -f "$WMS_OFFSITE_MANIFEST" ] || { echo "manifest 不存在：$WMS_OFFSITE_MANIFEST" >&2; exit 1; }

# 对象键与本地对象目录同名：<prefix>/<backupName>.offsite/{payload.wmsenc,manifest.json}
DEST="oss://${BUCKET}/${PREFIX}/${WMS_OFFSITE_BACKUP_NAME}.offsite"

echo "[oss-hook] 上传密文：$DEST/payload.wmsenc（内网 Endpoint 配置文件：$OSSUTIL_CONFIG）"
"$OSSUTIL" -c "$OSSUTIL_CONFIG" cp -f "$WMS_OFFSITE_FILE" "$DEST/payload.wmsenc"
"$OSSUTIL" -c "$OSSUTIL_CONFIG" cp -f "$WMS_OFFSITE_MANIFEST" "$DEST/manifest.json"
echo "[oss-hook] 上传完成：$WMS_OFFSITE_BACKUP_NAME"
