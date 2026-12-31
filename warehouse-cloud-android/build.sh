#!/usr/bin/env bash
# 云端手机版 WebView 壳 APK 打包（不依赖 Gradle）：aapt2 + javac + d8 + zipalign + apksigner
# 依赖通过环境变量提供，不写死任何开发者本机路径：
#   JAVA_HOME                      JDK 17+
#   ANDROID_SDK_ROOT / ANDROID_HOME Android SDK 根目录
#   ANDROID_BUILD_TOOLS_VERSION    可选，默认 37.0.0
#   ANDROID_PLATFORM               可选，默认 android-36
#   WMS_TRUSTED_HOST / WMS_HOST_SUFFIX / WMS_START_URL  可选，构建时注入受信 HTTPS 站点（默认 example.com）
#     · 只设 WMS_TRUSTED_HOST 时，HOST_SUFFIX 自动派生为该主机本身；显式设 WMS_HOST_SUFFIX 时必须覆盖 TRUSTED_HOST，否则构建失败
#   WMS_VERSION_CODE / WMS_VERSION_NAME  可选，默认 12 / 1.0.80（安卓壳版本号独立于网页版本，两端各自发版）
#   WMS_SIGN_DIR / WMS_KS / WMS_KS_ALIAS / WMS_KS_PASS / WMS_KS_PASS_FILE 发布签名配置
set -euo pipefail
cd "$(dirname "$0")"

if [ -z "${JAVA_HOME:-}" ]; then
  echo "错误：请设置 JAVA_HOME 指向 JDK 17 或更高版本。" >&2
  exit 1
fi
SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
if [ -z "$SDK" ]; then
  echo "错误：请设置 ANDROID_SDK_ROOT（或 ANDROID_HOME）指向 Android SDK。" >&2
  exit 1
fi
BT_VERSION="${ANDROID_BUILD_TOOLS_VERSION:-37.0.0}"
PLATFORM="${ANDROID_PLATFORM:-android-36}"
BT="${SDK%/}/build-tools/$BT_VERSION"
AJ="${SDK%/}/platforms/$PLATFORM/android.jar"

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) EXE=".exe"; BAT=".bat"; PATHSEP=";" ;;
  *)                     EXE="";    BAT="";    PATHSEP=":" ;;
esac
AAPT2="$BT/aapt2$EXE"
ZIPALIGN="$BT/zipalign$EXE"
D8="$BT/d8$BAT"
APKSIGNER="$BT/apksigner$BAT"
JAVAC="$JAVA_HOME/bin/javac$EXE"

for tool in "$AAPT2" "$ZIPALIGN" "$D8" "$APKSIGNER" "$JAVAC"; do
  if [ ! -e "$tool" ]; then
    echo "错误：找不到构建工具 $tool。请检查 JAVA_HOME、Android SDK 与构建工具版本。" >&2
    exit 1
  fi
done
if [ ! -f "$AJ" ]; then
  echo "错误：找不到 Android 平台库 $AJ。可用 ANDROID_PLATFORM 指定已安装的平台。" >&2
  exit 1
fi

if [ -n "${PYTHON:-}" ]; then
  PYTHON_BIN="$PYTHON"
elif command -v python3 >/dev/null 2>&1; then
  PYTHON_BIN="python3"
elif command -v python >/dev/null 2>&1; then
  PYTHON_BIN="python"
else
  echo "错误：需要 Python 3 用于把 classes.dex 写入 APK 容器。" >&2
  exit 1
fi

APP="app/src/main"
OUT="build"
DIST="dist"
SIGN_DIR="${WMS_SIGN_DIR:-$HOME/.wms-signing}"
KS="${WMS_KS:-$SIGN_DIR/wms-cloud.keystore}"
KS_ALIAS="${WMS_KS_ALIAS:-wms-cloud}"
VERSION_CODE="${WMS_VERSION_CODE:-12}"
VERSION_NAME="${WMS_VERSION_NAME:-1.0.80}"
OUT_APK="$DIST/VIRTUOSA_-手机端-v${VERSION_NAME}.apk"
TRUSTED_HOST="${WMS_TRUSTED_HOST:-wms.example.com}"
# P1-4：只给一个业务主机时，后缀默认派生为该主机本身（只信这一个主机）；显式给了后缀则下方校验必须覆盖业务主机。
if [ -n "${WMS_HOST_SUFFIX:-}" ]; then
  HOST_SUFFIX="${WMS_HOST_SUFFIX}"
else
  HOST_SUFFIX="${TRUSTED_HOST}"
fi
START_URL="${WMS_START_URL:-https://${TRUSTED_HOST}/?mobile=1&v=${VERSION_NAME}}"

if ! printf '%s' "$TRUSTED_HOST" | grep -Eq '^[A-Za-z0-9.-]+$' || ! printf '%s' "$HOST_SUFFIX" | grep -Eq '^[A-Za-z0-9.-]+$'; then
  echo "错误：WMS_TRUSTED_HOST / WMS_HOST_SUFFIX 只能是 ASCII 主机名或 IP。" >&2
  exit 1
fi
# P1-4：TRUSTED_HOST 必须命中 HOST_SUFFIX 规则（等于后缀，或以 .后缀 结尾），与 MainActivity.isInternalHost 同口径；
# 不一致直接构建失败，避免「App 能开但站内跳转被甩到外部浏览器 / 保存导出被静默拒绝」。
TRUSTED_HOST_LC="$(printf '%s' "$TRUSTED_HOST" | tr 'A-Z' 'a-z')"
HOST_SUFFIX_LC="$(printf '%s' "$HOST_SUFFIX" | tr 'A-Z' 'a-z')"
case "$TRUSTED_HOST_LC" in
  "$HOST_SUFFIX_LC"|*."$HOST_SUFFIX_LC") ;;
  *) echo "错误：WMS_TRUSTED_HOST=$TRUSTED_HOST 未命中 WMS_HOST_SUFFIX=$HOST_SUFFIX 的受信规则（须等于后缀或以 .后缀 结尾）。" >&2; exit 1 ;;
esac
if ! printf '%s' "$START_URL" | grep -Eq '^https://[^[:space:]"\\]+$'; then
  echo "错误：WMS_START_URL 必须是 HTTPS，且不能包含空白、引号或反斜杠。" >&2
  exit 1
fi
case "$START_URL" in
  "https://${TRUSTED_HOST}/"*) ;;
  *) echo "错误：WMS_START_URL 必须与 WMS_TRUSTED_HOST 匹配并以 / 开头路径。" >&2; exit 1 ;;
esac

# 发布签名材料只从工程目录之外读取；缺失时直接失败，绝不自动生成新密钥换锁。
# 口令优先取环境变量 WMS_KS_PASS，其次取签名目录下的 ks.pass（仅当前用户可读）。
if [ ! -f "$KS" ]; then
  echo "错误：未找到发布签名 keystore：$KS" >&2
  echo "请将原签名材料放到 $SIGN_DIR（或用 WMS_KS / WMS_SIGN_DIR 指定），脚本不会自动生成新密钥。" >&2
  exit 1
fi
if [ -z "${WMS_KS_PASS:-}" ]; then
  PASS_FILE="${WMS_KS_PASS_FILE:-$SIGN_DIR/ks.pass}"
  if [ ! -s "$PASS_FILE" ]; then
    echo "错误：未提供签名口令。请设置 WMS_KS_PASS，或在 $PASS_FILE 放置仅当前用户可读的口令文件。" >&2
    exit 1
  fi
  WMS_KS_PASS="$(tr -d '\r\n' < "$PASS_FILE")"
fi
export WMS_KS_PASS
if [ -z "$WMS_KS_PASS" ]; then
  echo "错误：签名口令为空。" >&2
  exit 1
fi
if command -v cygpath >/dev/null 2>&1; then
  KS_NATIVE="$(cygpath -m "$KS")"
else
  KS_NATIVE="$KS"
fi

rm -rf "$OUT"
mkdir -p "$OUT/res" "$OUT/gen" "$OUT/classes" "$OUT/dex" "$DIST"

# 生产站点地址只在构建时注入临时 BuildConfig.java，生成在 build/gen（不入库、不打印口令）。
mkdir -p "$OUT/gen/com/warehousecloud/wms"
cat > "$OUT/gen/com/warehousecloud/wms/BuildConfig.java" <<EOF
package com.warehousecloud.wms;

final class BuildConfig {
    static final String TRUSTED_HOST = "$TRUSTED_HOST";
    static final String HOST_SUFFIX = "$HOST_SUFFIX";
    static final String START_URL = "$START_URL";
    private BuildConfig() {}
}
EOF
echo "==> build config host=$TRUSTED_HOST versionCode=$VERSION_CODE versionName=$VERSION_NAME"

echo "==> aapt2 compile"
"$AAPT2" compile --dir "$APP/res" -o "$OUT/res/res.zip"

echo "==> aapt2 link"
"$AAPT2" link \
  -o "$OUT/app-unsigned.apk" \
  -I "$AJ" \
  --manifest "$APP/AndroidManifest.xml" \
  -R "$OUT/res/res.zip" \
  --auto-add-overlay \
  --java "$OUT/gen" \
  --min-sdk-version 24 \
  --target-sdk-version 36 \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME"

echo "==> javac"
"$JAVAC" -encoding UTF-8 -source 8 -target 8 -Xlint:-options \
  -bootclasspath "$AJ$PATHSEP$BT/core-lambda-stubs.jar" \
  -classpath "$AJ$PATHSEP$BT/core-lambda-stubs.jar" \
  -d "$OUT/classes" \
  $(find "$OUT/gen" "$APP/java" -name '*.java')

echo "==> d8"
"$D8" --release --min-api 24 --lib "$AJ" --output "$OUT/dex" \
  $(find "$OUT/classes" -name '*.class')

echo "==> package dex"
"$PYTHON_BIN" - "$OUT/app-unsigned.apk" "$OUT/dex/classes.dex" <<'PY'
import sys, zipfile
apk, dex = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(apk, "a", zipfile.ZIP_DEFLATED) as z:
    z.write(dex, "classes.dex")
PY

echo "==> zipalign"
"$ZIPALIGN" -f -p 4 "$OUT/app-unsigned.apk" "$OUT/app-aligned.apk"

echo "==> apksigner"
"$APKSIGNER" sign \
  --ks "$KS_NATIVE" --ks-key-alias "$KS_ALIAS" \
  --ks-pass env:WMS_KS_PASS --key-pass env:WMS_KS_PASS \
  --out "$OUT_APK" "$OUT/app-aligned.apk"

echo "==> verify"
"$APKSIGNER" verify --print-certs "$OUT_APK" | head -4
"$AAPT2" dump badging "$OUT_APK" | head -8
ls -lh "$OUT_APK"
