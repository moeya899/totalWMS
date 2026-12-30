<#
  本机 PowerShell：自检 -> 构建 -> 打包 -> scp tar.gz 到服务器（不登录服务器）
  服务器上的解包、覆盖、重启全部由用户手动执行。
  显式指定服务器：.\deploy\upload.ps1 -ServerHost <服务器IP>
  只打包不连服务器：.\deploy\upload.ps1 -NoUpload
  SSH 非 22 端口：.\deploy\upload.ps1 -ServerHost <服务器IP> -Port 2222
#>
param(
  [string]$ServerHost = '<服务器IP>',
  [string]$User = 'root',
  [int]$Port = 22,
  [string]$Stage = '/opt/wms-upload/warehouse-cloud',
  [string]$WebBase = 'https://<你的域名>',
  [switch]$NoUpload,
  [switch]$SkipCheck
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$Target = "$User@$ServerHost"
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
function Fail ($msg) { throw $msg }
function Step ($msg) { Write-Host "`n==> $msg" }

if ([string]::IsNullOrWhiteSpace($ServerHost)) { Fail '服务器地址不能为空' }
if (-not (Test-Path (Join-Path $Repo 'server\index.js'))) { Fail "源码目录不对：$Repo" }
if (-not (Test-Path (Join-Path $Repo 'package.json'))) { Fail "找不到 package.json：$Repo" }
Write-Host "目标服务器：$Target（SSH 端口 $Port），tar.gz 传到 /tmp/wms-upload.tar.gz"
Write-Host "本脚本不会登录服务器，解包和后续操作由你在服务器上手动执行。"

Push-Location $Repo
try {
  if ($SkipCheck) {
    Step '1/4 跳过自检（-SkipCheck）'
  } else {
    Step '1/4 自检 npm run check:all（9 个脚本串行，任一失败即停）'
    & npm run check:all
    if ($LASTEXITCODE -ne 0) { Fail '自检未通过，已停止（不会上传）' }
  }
  Step '1b/4 准备安卓 APK（放进 public/downloads/，随构建进 dist，供网页左下角下载）'
  # 网页与安卓壳各自独立发版：发布名固定为「VIRTUOSA_-手机端.apk」，不带版本号，
  # 前端链接也不必跟着网页版本号漂移；装到手机上的是哪个版本，以 APK 自己的 versionName 为准。
  $apkDir = Join-Path (Split-Path $Repo -Parent) 'warehouse-cloud-android\dist'
  $apkDstDir = Join-Path $Repo 'public\downloads'
  $apkDstName = 'VIRTUOSA_-手机端.apk'
  # 取 dist 里版本号最高的产物（文件名形如 VIRTUOSA_-手机端-v1.0.79.apk）
  $apkSrc = Get-ChildItem -LiteralPath $apkDir -Filter 'VIRTUOSA_-手机端-v*.apk' -ErrorAction SilentlyContinue |
    Sort-Object -Property @{ Expression = {
      if ($_.Name -match '-v(\d+)\.(\d+)\.(\d+)\.apk$') { [version]"$($Matches[1]).$($Matches[2]).$($Matches[3])" } else { [version]'0.0.0' }
    } }, LastWriteTime -Descending |
    Select-Object -First 1
  if ($apkSrc) {
    New-Item -ItemType Directory -Force -Path $apkDstDir | Out-Null
    # 旧包一律清掉，避免历史版本跟着一起发布
    Get-ChildItem -LiteralPath $apkDstDir -Filter '*.apk' -ErrorAction SilentlyContinue | Remove-Item -Force
    Copy-Item -LiteralPath $apkSrc.FullName -Destination (Join-Path $apkDstDir $apkDstName) -Force
    Write-Host "已放入 $apkDstName（源 $($apkSrc.Name)）"
  } else {
    Write-Host "未找到 $apkDir\VIRTUOSA_-手机端-v*.apk —— 跳过（网页「安卓版下载」入口会 404，部署前请先构建安卓壳）"
  }

  Step '2/4 构建 npm run build'
  & npm run build
  if ($LASTEXITCODE -ne 0) { Fail '构建失败，已停止（不会上传）' }
} finally {
  Pop-Location
}

if (-not (Get-Command tar -ErrorAction SilentlyContinue)) {
  Fail '本机找不到 tar。请安装 Git for Windows，或加 -NoUpload 后手动打包。'
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$pkg = Join-Path $env:TEMP ("warehouse-cloud-$stamp.tar.gz")
Step "3/4 打包：$pkg"
& tar -czf $pkg -C $Repo --exclude=./node_modules --exclude=node_modules --exclude=./.git --exclude=.git --exclude=./backups --exclude=backups --exclude=./.workbuddy --exclude=.workbuddy --exclude=./docs --exclude=docs --exclude=./demo --exclude=demo --exclude=./demo-assets --exclude=demo-assets --exclude=./demo-assets-v2 --exclude=demo-assets-v2 --exclude=./demo-assets-v3 --exclude=demo-assets-v3 --exclude=*.tar.gz --exclude=./.env --exclude=.env --exclude=./.env.* --exclude=.env.* .
if ($LASTEXITCODE -ne 0) { Fail '打包失败' }

if ($NoUpload) {
  Step '4/4 只打包不上传（已指定 -NoUpload）'
  Write-Host "scp -P $Port `"$pkg`" $Target`:/tmp/wms-upload.tar.gz"
} else {
  if (-not (Get-Command scp -ErrorAction SilentlyContinue)) { Fail '找不到 scp，请安装 OpenSSH 客户端' }
  Step "4/4 上传 tar.gz 到 $Target`:/tmp/wms-upload.tar.gz（不登录服务器）"
  & scp -P $Port $pkg "${Target}:/tmp/wms-upload.tar.gz"
  if ($LASTEXITCODE -ne 0) { Fail 'scp 上传失败' }
  Write-Host "上传完成。脚本到此为止，服务器上的解包和后续操作由你手动执行。"
}

Write-Host "`n服务器 tar.gz 位置：/tmp/wms-upload.tar.gz   解包目标：$Stage"

Write-Host @'
=== 服务器上手动执行（复制粘贴即可）===
# 0) 解包（脚本只负责 scp，不登录服务器）
sudo mkdir -p /opt/wms-upload/warehouse-cloud
sudo tar -xzf /tmp/wms-upload.tar.gz -C /opt/wms-upload/warehouse-cloud
# 1) 留底：整目录复制一份（含 backups，不动原目录）
sudo mkdir -p /opt/wms-releases
sudo cp -a /opt/warehouse-cloud /opt/wms-releases/$(date +%Y%m%d-%H%M%S)
# 2) 覆盖代码：backups/ 原地保留；/etc/systemd/system/wms.service 不会被覆盖
sudo cp -a /opt/wms-upload/warehouse-cloud/. /opt/warehouse-cloud/
# 3) 【v1.0.12 必做】把数据库口令从 service 迁到 /etc/wms/env。
#    先看一眼当前 service 里写死的明文连接串，复制下来：
sudo grep '^Environment=DATABASE_URL=' /etc/systemd/system/wms.service
#    建 env 文件，把上面打印的连接串原样替换到下一行（含口令，别改错）：
sudo install -d -m 700 /etc/wms
sudo tee /etc/wms/env >/dev/null <<'EOF'
DATABASE_URL=这里粘贴上一步打印的连接串
EOF
sudo chown wms:wms /etc/wms/env && sudo chmod 600 /etc/wms/env
#    换掉 service（新模板不含密码，用 EnvironmentFile 引用 env 文件）
sudo cp /opt/warehouse-cloud/deploy/wms.service /etc/systemd/system/
sudo systemctl daemon-reload
#    如果 /etc/wms/env 已经建好（之前升过一次），上面 3) 只需 cp service + daemon-reload。
# 4) 权限 + 重启
sudo chown -R wms:wms /opt/warehouse-cloud
sudo systemctl restart wms
# 4b) 残留文件检查（覆盖式部署不会带走仓库里已删除的文件）：下面这条应输出 0 行。
#     注意两边都要去掉 ./ 前缀、并排除目录条目，否则一条都匹配不上、把全部文件都列出来（假警报）。
cd /opt/warehouse-cloud && grep -vxFf <(tar -tzf /tmp/wms-upload.tar.gz | sed 's|^\./||' | grep -v '/$' | LC_ALL=C sort) <(find . -type f -not -path './backups/*' -not -path './node_modules/*' -not -path './.git/*' | sed 's|^\./||' | LC_ALL=C sort); cd ~
#     有输出 = 服务器有而包里没有的文件，先移走不要直接删：
#     sudo mkdir -p /opt/wms-releases/stale-$(date +%Y%m%d-%H%M%S) && sudo mv <文件> /opt/wms-releases/stale-$(date +%Y%m%d-%H%M%S)/
# 5) 服务器本机验证：两条都应返回 401；日志里口令应显示为 ***
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/api/bootstrap
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/api/backup/download
sudo journalctl -u wms -n 30 --no-pager
# 6) 万一要回滚（<留底目录名> 换成第 1 步实际生成的目录名）
sudo systemctl stop wms
sudo mkdir -p /tmp/wms-backups-keep
sudo cp -a /opt/warehouse-cloud/backups/. /tmp/wms-backups-keep/
sudo mv /opt/warehouse-cloud /opt/wms-releases/failed-manual-$(date +%Y%m%d-%H%M%S)
sudo mv /opt/wms-releases/<留底目录名> /opt/warehouse-cloud
sudo mkdir -p /opt/warehouse-cloud/backups
sudo cp -a /tmp/wms-backups-keep/. /opt/warehouse-cloud/backups/
sudo chown -R wms:wms /opt/warehouse-cloud
sudo systemctl start wms
'@

Write-Host "`n=== 部署后本机验证（PowerShell，期望 401）==="
Write-Host "try { (Invoke-WebRequest -UseBasicParsing -Uri '$WebBase/api/backup/download').StatusCode } catch { `$_.Exception.Response.StatusCode.value__ }"
Write-Host "try { (Invoke-WebRequest -UseBasicParsing -Uri '$WebBase/api/bootstrap').StatusCode } catch { `$_.Exception.Response.StatusCode.value__ }"
Write-Host "`n安全提示：生产入口必须是 HTTPS 域名（$WebBase）；HTTP 裸 IP 仅可用于本机/隔离测试，禁止作为生产登录入口。"
Write-Host "HTTPS 下浏览器才会开放原生「另存为」对话框；HTTP 回退普通下载且会明文传输登录凭据。"
