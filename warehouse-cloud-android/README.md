# VIRTUOSA_ Android · 仓储系统手机端 WebView 壳

`warehouse-cloud-android` 是本仓库中 [warehouse-cloud 云端版](../README.md) 的配套 Android 客户端，位于主仓库的 `warehouse-cloud-android/` 子目录。它刻意保持轻量：**不依赖 Gradle**，使用 `aapt2 + javac + d8 + zipalign + apksigner` 直接把一个 Java WebView 壳打成可安装的 APK，加载你自己部署的 HTTPS 站点。

> 本仓库采用 [MIT License](./LICENSE)。默认包名 `com.warehousecloud.wms`，默认站点是不可解析的示例域名 `wms.example.com`，不包含任何真实生产环境地址、签名密钥、口令或用户数据。

## 1. 能力

- 全屏 WebView 加载移动版仓储页面，支持深浅主题切换时同步状态栏/导航栏图标颜色与 edge-to-edge 安全区。
- HTTPS-only、受信主机白名单校验；拦截非受信域名跳转。
- 原生 JavaScript 桥 `WmsAndroid`：处理页面内的 `blob:` / `data:` 下载与系统文件选择上传。
- 拣货进度通过 `PickingStore` 以「临时文件 → fsync → 原子重命名 → 目录 fsync」持久化到应用私有目录，异常退出后仍能恢复最近一次完整进度。
- 支持 Android 返回键、系统下载目录保存、运行时文件/相机权限请求。

## 2. 目录结构

```text
warehouse-cloud-android/
├─ app/src/main/
│  ├─ AndroidManifest.xml
│  ├─ java/com/warehousecloud/wms/
│  │  ├─ MainActivity.java    # WebView 配置、JS 桥、下载/上传、系统栏
│  │  └─ PickingStore.java    # 拣货状态原子写入
│  └─ res/                    # 字符串、颜色、主题、启动图标
├─ build.sh                   # 无 Gradle 构建/签名脚本
├─ .gitignore
├─ README.md
└─ LICENSE
```

## 3. 部署前配置

### 3.1 设置你的站点域名

`MainActivity` 从构建时生成的 `BuildConfig` 读取站点配置。源码默认仍是不可解析的 `wms.example.com`，真实生产地址只在构建命令中通过环境变量注入，不写回仓库：

```bash
export WMS_TRUSTED_HOST="wms.example.com"                 # 证书覆盖的实际 HTTPS 主机名
export WMS_HOST_SUFFIX="example.com"                      # 下载/站内跳转受信根域
export WMS_START_URL="https://${WMS_TRUSTED_HOST}/?mobile=1&v=1.0.80"  # 必须 HTTPS 且匹配受信主机
```

- `WMS_TRUSTED_HOST`：WebView 实际访问的主机名，必须能被系统证书校验、可正常 HTTPS 访问。
- `WMS_HOST_SUFFIX`：下载链接、站内跳转的域名白名单后缀；要能匹配你的站点及其子域。
- `WMS_START_URL`：完整移动入口；未设置时按版本自动生成 `https://${WMS_TRUSTED_HOST}/?mobile=1&v=${WMS_VERSION_NAME}`。
- 仓库默认的 `example.com` 是保留示例域，不会连接任何真实业务系统；请勿把真实生产地址写回仓库提交。
- 构建脚本校验主机名/URL 字符并生成到临时 `build/gen/.../BuildConfig.java`，该文件不入库；`v=` 随壳版本变化，用于让旧 WebView 缓存失效。

### 3.2 修改包名（可选）

默认包名为 `com.warehousecloud.wms`。如果改成自己的反向域名（例如 `com.example.warehouse`），需要同时修改：

1. `app/src/main/AndroidManifest.xml` 的 `package="..."`；
2. `app/src/main/java/com/warehousecloud/wms/MainActivity.java` 与 `PickingStore.java` 的 `package` 声明；
3. 将源码目录 `app/src/main/java/com/warehousecloud/wms/` 移到与包名对应的新目录。

应用名称 `VIRTUOSA_` 在 `app/src/main/res/values/strings.xml`；启动图标位于 `app/src/main/res/mipmap-*/`，自适应背景为白色、前景使用同一品牌插画。

## 4. 构建

### 4.1 前置依赖

| 依赖 | 版本/说明 |
| --- | --- |
| JDK | 17 或更高；导出 `JAVA_HOME` |
| Android SDK | 导出 `ANDROID_SDK_ROOT` 或 `ANDROID_HOME`；脚本不会去猜本机路径 |
| Platform | `android-36`（`ANDROID_PLATFORM` 可覆盖） |
| Build-Tools | `37.0.0`，需含 `aapt2`、`d8`、`zipalign`、`apksigner`、`core-lambda-stubs.jar`（`ANDROID_BUILD_TOOLS_VERSION` 可覆盖） |
| Python | 3.x，用于把 `classes.dex` 压入 APK 容器（可用 `PYTHON` 指定解释器） |
| Bash | Linux/macOS 原生 bash，或 Windows 的 Git Bash；脚本自动识别 Windows 可执行后缀 |

安装 Android SDK Platform 与 Build-Tools 的常见方式是 Android Studio SDK Manager 或 `sdkmanager "platforms;android-36" "build-tools;37.0.0"`。

### 4.2 准备发布签名（只放在工程目录之外）

首次发布自行生成并离线备份 keystore，例如：

```bash
mkdir -p "$HOME/.wms-signing"
keytool -genkeypair \
  -keystore "$HOME/.wms-signing/wms-cloud.keystore" \
  -alias wms-cloud -keyalg RSA -keysize 2048 -validity 3650
chmod 600 "$HOME/.wms-signing/wms-cloud.keystore"

# 口令文件方式（二选一）；也可只在当前 shell 导出 WMS_KS_PASS
printf '%s' 'YOUR_KEYSTORE_PASSWORD' > "$HOME/.wms-signing/ks.pass"
chmod 600 "$HOME/.wms-signing/ks.pass"
```

请替换示例口令并妥善保管。**不要把 keystore、`.pass`、`.jks`、`.p12`、私钥或口令写进本仓库或其 Git 历史。** `build.sh` 发现缺少签名材料会直接报错退出，不会自动生成新密钥换锁。

签名相关环境变量：

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `WMS_SIGN_DIR` | 签名材料目录 | `$HOME/.wms-signing` |
| `WMS_KS` | keystore 文件 | `$WMS_SIGN_DIR/wms-cloud.keystore` |
| `WMS_KS_ALIAS` | 密钥别名 | `wms-cloud` |
| `WMS_KS_PASS` | keystore/key 口令（两个口令需相同，如脚本默认行为） | 未设置时读取口令文件 |
| `WMS_KS_PASS_FILE` | 口令文件路径 | `$WMS_SIGN_DIR/ks.pass` |

### 4.3 执行构建

Linux/macOS 示例：

```bash
export JAVA_HOME=/path/to/jdk-17
export ANDROID_SDK_ROOT=/path/to/android-sdk
bash build.sh
```

Windows Git Bash 示例（路径改成自己的安装位置）：

```bash
export JAVA_HOME="/c/Program Files/Eclipse Adoptium/jdk-17"
export ANDROID_SDK_ROOT="/c/Users/<you>/AppData/Local/Android/Sdk"
bash build.sh
```

可选版本变量：`WMS_VERSION_CODE`（默认 `12`）、`WMS_VERSION_NAME`（默认 `1.0.80`）。

构建流程：`aapt2 compile` → `aapt2 link` → `javac` → `d8` → 写入 `classes.dex` → `zipalign` → `apksigner sign` → 验证。产物为：

```text
dist/VIRTUOSA_-手机端-v<WMS_VERSION_NAME>.apk
```

`build/`、`dist/`、`*.apk`、`*.idsig` 都是可再生构建产物，已被 `.gitignore` 排除，请勿提交。

## 5. 安装与使用

```bash
adb install -r "dist/VIRTUOSA_-手机端-v1.0.80.apk"
```

1. 确保手机能通过 HTTPS 访问你配置的 `TRUSTED_HOST`，且证书受系统信任。
2. 打开应用，使用云端仓储系统的账号登录；管理员与观察者权限由后端控制，壳不做额外鉴权。
3. 页面内的拣货、下载、导出图片/Excel、上传附件通过原生桥完成；导出文件写入系统下载目录。
4. 拣货进度只保存在本应用私有目录，与 Web 端账号数据分离；卸载应用或清除应用数据会移除本机离线进度，请及时完成拣货并确认提交到服务器。
5. 发布新网站版本不需要重装 APK；只有原生代码、域名或壳版本变化时才需要重新构建安装。升级必须使用同一套签名密钥，否则 Android 会拒绝覆盖安装。

## 6. 安全说明

- 默认 `usesCleartextTraffic="false"`，且 WebView 禁用混合内容与文件访问；生产站点必须配置有效 HTTPS。
- 修改域名、包名或原生桥逻辑后，请自行审计 `MainActivity.java` 的 `shouldOverrideUrlLoading` 与 `@JavascriptInterface` 暴露面。
- 如果曾在旧提交或旧 APK 中暴露真实域名、签名密钥或口令，请轮换密钥/口令并从历史移除；删除当前文件并不能清除旧提交或已分发 APK 里的内容。
- 本仓库只包含合成的图标/测试资源，不包含客户真实数据、设备序列号或个人信息。

## 7. 许可证

[MIT License](./LICENSE) © 2026 Warehouse Cloud Contributors
