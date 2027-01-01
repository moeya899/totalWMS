# Warehouse Cloud · 仓储管理系统（云端版）

面向小型仓储团队的开源仓储管理系统：**Vue 3 + Vite 前端、Node.js 单体后端、PostgreSQL 数据库**，一个进程同时提供 API 与构建后的静态页面，可直接部署在 Nginx + HTTPS 之后。仓库同时提供桌面浏览器与移动端 Web 界面，并配套一个独立的 Android WebView 壳工程（见文末）。

> 当前版本：`1.0.86`（以 `package.json` 为准）。采用 [MIT License](./LICENSE)。

## 部署方式速览

| 场景 | 做法 | 详见 |
| --- | --- | --- |
| 本地开发 / 试用 | Node.js 20+ 与 PostgreSQL 16（也可用 Docker 起一个），`npm ci` → 初始化空库 → `npm run build` → `npm start` | 第 3 节 |
| 云服务器生产部署 | Ubuntu/Debian + systemd + Nginx + HTTPS，Node 只监听 `127.0.0.1:8787`，不暴露公网 | 第 4 节 |
| 空库初始化 | `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/init-empty-db.sql`（建表 + 索引 + 结果校验，幂等可重复执行；不写入任何业务数据与账号） | 3.2 / 4.4 |

---

## 1. 功能概览

| 模块 | 能力 |
| --- | --- |
| 工作台 / 库存监控 | 库存汇总、负库存预警、最低库存阈值提醒 |
| 库存查询 | 当前余额、历史时点余额、变动流水；支持导出 |
| 单据 | 入库、出库、调货、盘点调整等单据的草稿、确认、作废与查询；草稿可编辑，已确认单据不可修改 |
| 合并拣货 | 多张出库单按客户/商品汇总，生成拣货作业视图与拣货单导出 |
| 盘点与期间 | 库位盘点冻结、差异调整、期间开立与关期、期初冻结 |
| 基础资料 | 商品类别、商品（SKU）、资产类别（独立模块：前缀/类别名称/排序、活跃切换、资产数统计）、资产名称（比照商品：按类别分组、类别内拖动排序、弹窗新增/编辑、编码建后锁定、规格、多张图片、活跃切换）、供应商、客户、库位、司机、多单位换算与拖动排序 |
| 资产管理 | 资产卡片（数量＋保管人＋外观/功能/质检/配件四维，可随时编辑，编号形如 BG-SMQ-26-0001；资产没有库位，所在地一律用保管人表达）；资产入库单作为新资产唯一入口（仅可选活跃资产类别与活跃资产名称；资产名称的规格可自动带入）；资产出库单按数量转出并记录原因（销售/领用/报废/退供/其他）与保管人去向，部分出库自动拆卡，数量一律以正数＋业务类型展示；单据确认后只追加、不可作废；资产单据支持关键词/单据类型/出库原因/往来单位/制单人/日期范围组合筛选；资产盘点单按全部/类别盘点并支持盘盈盘亏调整；资产流水账只保留入库/出库/收回/盘盈/盘亏，支持关键词/业务类型/资产类别/保管人/操作人/日期范围组合筛选、分页、单据与卡片下钻及 Excel、CSV 导出（导出遵循当前筛选）；旧版单据、旧流水与作废逻辑已移除 |
| 每日报告 | 桌面/手机生成并导出当日出货、待发货、库存告警图片 |
| 账号与审计 | 管理员/观察者角色、组别、只读 UID、账号新增/编辑对话框、会话管理、登录锁定、审计日志；高级功能对观察者开放：账号模块仅显示本人且只能修改本人密码，账号/显示名/权限组/组别/状态等只读；结账开期与数据库备份/快照/下载/恢复仍为管理员专属，观察者不触发任何自动备份 |
| 备份与恢复 | `pg_dump` 逻辑备份、完整性校验、恢复前留底、定时清理 |
| 手机端 | 响应式移动 Web（`/?mobile=1`），支持现场拣货与离线进度保存 |

详细交互规范见 [`spec/提示与警告交互规范.md`](./spec/提示与警告交互规范.md)。

---

## 2. 技术栈与目录

- **运行时**：Node.js ≥ 20（推荐 22 LTS），ES Modules。
- **数据库**：PostgreSQL 16（服务端与 `pg_dump` / `pg_restore` 客户端需同一大版本）。
- **前端**：Vue 3、Vite 7，无 UI 框架；Excel 处理使用 `xlsx`，图片打包使用 `fflate`。
- **生产入口**：Nginx 终止 TLS 并反向代理到仅监听 `127.0.0.1:8787` 的 Node 进程。

```text
warehouse-cloud/
├─ src/                 # Vue 3 桌面端、移动端界面与业务纯函数
│  ├─ views/            # 桌面页面
│  ├─ mobile/           # 移动页面
│  ├─ components/       # 公共组件
│  ├─ core/             # 数量/时间/库存/导出/拣货规则（前后端共用部分纯函数）
│  ├─ composables/      # 组合式逻辑
│  ├─ api/              # 浏览器传输层
│  └─ stores/           # 应用状态
├─ server/              # Node API、数据库访问、备份恢复、资产模块
├─ public/              # 登录后可见的静态页面与资源（展示页、项目导航页等）
├─ deploy/              # Nginx、systemd、备份、运维脚本与自检脚本（含空库初始化 init-empty-db.sql）
├─ spec/                # 交互规范文档
├─ index.html
├─ package.json
└─ vite.config.js
```

> 内部评审记录与真实界面截图（原 `docs/` 目录）属于内部资料，已被 `.gitignore` 整目录排除，不随仓库发布。
>
> tier2 组别登录后进入的中转页 `public/portal.html`，其项目清单存在数据库 `portal_items` 里，代码不写死链接。中转页指向的自选内容页（如 `public/j10.html`、`public/hoshi.html`、`public/photo.html`）属于部署方自己的内容，**不入库**：`.gitignore` 已排除它们；`deploy/upload.ps1` 打包的是工作目录，所以仍会随部署上传到服务器。`server/http-guard.js` 与 `deploy/nginx.conf` 保留了这些路径的登录门禁条目，缺少文件时只是 404。

---

## 3. 本地开发

### 3.1 准备环境

1. 安装 Node.js 20+、npm 与 PostgreSQL 16。
2. 准备一个空的 PostgreSQL 数据库和业务账号，例如：

```sql
CREATE ROLE wms LOGIN PASSWORD 'YOUR_STRONG_DB_PASSWORD';
CREATE DATABASE wms OWNER wms ENCODING 'UTF8';
```

生产密码请自行使用高强度随机值。若密码含 `@ : / ? # %` 等字符，写入连接串前要做 URL 百分号编码。

没有本机 PostgreSQL 时，可以用 Docker 起一个（端口只监听本机，数据卷持久化；镜像会自动建好上面的角色与库，可跳过第 2 步）：

```bash
docker run -d --name wms-pg \
  -e POSTGRES_USER=wms -e POSTGRES_PASSWORD='YOUR_STRONG_DB_PASSWORD' \
  -e POSTGRES_DB=wms -p 127.0.0.1:5432:5432 \
  -v wms-pgdata:/var/lib/postgresql/data postgres:16
```

### 3.2 安装依赖、建表、构建

```bash
npm ci

# 用业务账号初始化空库：建表 + 索引 + 结果校验；幂等，可重复执行
export DATABASE_URL='postgresql://wms:YOUR_URL_ENCODED_PASSWORD@127.0.0.1:5432/wms'
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/init-empty-db.sql
# 等价于只执行 DDL：psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f server/schema.postgres.sql

npm run build
```

> 项目**不会自动读取 `.env`**。请通过 shell、进程管理器或 systemd 注入环境变量；`.gitignore` 已排除 `.env*`、密钥、证书、数据库转储及本地运行目录，切勿把这些文件改为强制跟踪。

### 3.3 启动

```bash
# 可选：首次空库初始化口令；不设置时启动日志会打印一次性随机口令
export WMS_BOOTSTRAP_PIN='YOUR_STRONG_INITIAL_PIN'
export HOST=127.0.0.1
export PORT=8787
npm start
```

打开 <http://127.0.0.1:8787>。首次启动时，若库中尚无管理员，后端会在空库中创建：

- 管理员账号 `admin`
- 只读观察者账号 `viewer`
- 两者共用一个初始口令（`WMS_BOOTSTRAP_PIN`，未设置则随机生成并只在日志中显示一次）
- 首个激活期间

管理员新建账号或为他人重置密码时设置的是**临时初始密码**（6–64 位，可简单如 `000000`）；对方首次登录必须先改成至少 8 位、不能是重复字符且不能与账号名相同的新密码，改完需用新密码重新登录。空库引导种子账号（`WMS_BOOTSTRAP_PIN`）不在此列，建议管理员登录后自行修改。

前端开发可另开终端执行 `npm run dev`，访问 Vite 输出的 `http://127.0.0.1:5173`；`/api` 已代理到 `127.0.0.1:8787`。

---

## 4. 生产部署（云服务器：Linux + systemd + Nginx + HTTPS）

以下以 Ubuntu/Debian 风格路径为例，部署目录固定为 `/opt/warehouse-cloud`（与 `deploy/wms.service`、`deploy/nginx.conf` 和 `deploy/backup.sh` 的默认值一致）。请把示例域名、密码、路径替换为你自己的值。

**步骤总览**：① 系统依赖与运行用户（4.1）→ ② 初始化 PostgreSQL 角色与空库（4.2）→ ③ 注入配置 `/etc/wms/env`（4.3）→ ④ 安装依赖、初始化空库、构建（4.4）→ ⑤ 安装 systemd 服务（4.5）→ ⑥ Nginx + 域名 + HTTPS（4.6）→ ⑦ 备份与定时任务（4.7）。云服务器安全组只需放行 `22/80/443`，Node 的 `8787` 不要暴露公网；Node 与 PostgreSQL 同机时建议规格不低于 2 vCPU / 2 GB 内存。

### 4.1 系统依赖与运行用户

```bash
sudo apt update
sudo apt install -y postgresql-16 postgresql-client-16 nginx curl ca-certificates build-essential python3
# Node.js 请安装 20 或 22 LTS，确保 /usr/bin/node 可用
sudo useradd --system --home-dir /opt/warehouse-cloud --shell /usr/sbin/nologin wms
sudo mkdir -p /opt/warehouse-cloud
```

把项目文件（不含 `node_modules`、`.git`、本地备份）放入 `/opt/warehouse-cloud`，或直接在该目录拉取你的仓库副本。

### 4.2 初始化 PostgreSQL

```bash
sudo -u postgres psql <<'SQL'
CREATE ROLE wms LOGIN PASSWORD 'YOUR_STRONG_DB_PASSWORD';
CREATE DATABASE wms OWNER wms ENCODING 'UTF8';
SQL
```

应用账号只需要自己的库权限；不要使用 `postgres` 超级用户作为运行账号。

**数据库只支持 PostgreSQL。**旧的 SQLite（U盘版）DDL、SQLite→PostgreSQL 迁移脚本及 `npm run migrate` 已全部删除；升级/搬迁统一使用 PostgreSQL `.dump` 备份→恢复流程，或对空库执行 `deploy/init-empty-db.sql`（内部即 `server/schema.postgres.sql`），不存在 SQLite 回退入口。

### 4.3 注入配置：`/etc/wms/env`

口令只放在权限收紧的环境文件中，**不要写进 systemd 单元、源码或前端构建变量**。

```bash
sudo install -d -m 750 -o root -g wms /etc/wms
sudo tee /etc/wms/env >/dev/null <<'EOF'
DATABASE_URL=postgresql://wms:YOUR_URL_ENCODED_PASSWORD@127.0.0.1:5432/wms
BACKUP_DIR=/opt/warehouse-cloud/backups
BACKUP_RETENTION_DAYS=45
PG_POOL_MAX=10
# 可选：交互业务 SQL 的硬时限（毫秒）；恢复/备份外部进程另用长时策略
PG_STATEMENT_TIMEOUT_MS=30000
PG_LOCK_TIMEOUT_MS=5000
PG_IDLE_TX_TIMEOUT_MS=60000
# 可选：备份/恢复外部进程长时上限（毫秒）
WMS_BACKUP_TIMEOUT_MS=900000
WMS_RESTORE_TIMEOUT_MS=1800000
# 可选：备份变更闸门（默认开启；每 30 分钟核对，无写入则跳过；每天 03:00 强制一份）
# WMS_BACKUP_CHANGE_GATE=1
# WMS_BACKUP_FORCE_HOUR=3
# WMS_BACKUP_FORCE_MAX_AGE_HOURS=24
# 可选：关闭对百度/腾讯 HTTPS 的校时外呼，只保留本地时间倒退检测
WMS_CLOCK_CHECK=off
# 可选：仅当确有跨源前端需要直接调用 API 时配置，逗号分隔精确 Origin
# WMS_CORS_ORIGINS=https://wms.example.com
# 可选：空库初始口令（≥8 位）。不设则随机生成；两者都不再强制首次登录改密
# WMS_BOOTSTRAP_PIN=YOUR_STRONG_INITIAL_PIN
EOF
sudo chown wms:wms /etc/wms/env
sudo chmod 600 /etc/wms/env
```

`deploy/wms.service` 通过 `EnvironmentFile=/etc/wms/env` 读取以上配置；`deploy/backup.sh` 也只从该文件提取 `DATABASE_URL`，不会把口令放到命令行参数里。

### 4.4 安装依赖、建表、构建

```bash
cd /opt/warehouse-cloud
sudo npm ci
sudo chown -R wms:wms /opt/warehouse-cloud

# 以 wms 身份读取仅自己可读的 env 文件并初始化空库（建表 + 索引 + 校验，幂等）
sudo -u wms bash -c 'set -a; . /etc/wms/env; set +a; psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/init-empty-db.sql'

sudo npm run build
sudo install -d -m 750 -o wms -g wms /opt/warehouse-cloud/backups
sudo chown -R wms:wms /opt/warehouse-cloud
```

> `. /etc/wms/env` 仅适用于由你控制、只有简单 `KEY=value` 行的文件；若值含 shell 元字符请改用 systemd 或 `sudo -u wms env DATABASE_URL=... psql ...`。前端需要显示真实 ICP/公安备案信息时，在执行 `npm run build` 前设置 `VITE_ICP_NUMBER`、`VITE_MPS_RECORD`、`VITE_MPS_CODE`（均为可选项，默认不显示，仓库不带任何真实备案号）。这些 `VITE_*` 会进入公开前端资源，只能放公开的备案信息，绝不能放密钥。

### 4.5 安装 systemd 服务

```bash
sudo cp /opt/warehouse-cloud/deploy/wms.service /etc/systemd/system/wms.service
sudo systemctl daemon-reload
sudo systemctl enable --now wms
sudo systemctl status wms --no-pager
sudo journalctl -u wms -n 80 --no-pager
```

服务默认以 `wms` 用户运行，监听 `127.0.0.1:8787`，`WorkingDirectory=/opt/warehouse-cloud`，`ExecStart=/usr/bin/node server/index.js`。若你的 Node 或 PostgreSQL 客户端不在默认路径，请修改 `deploy/wms.service` 的 `ExecStart` 与 `PATH`（模板按 PostgreSQL 16 写为 `/usr/lib/postgresql/16/bin`）。

空库首次启动后，在日志中找到随机生成的初始口令；若设置了 `WMS_BOOTSTRAP_PIN` 则使用你配置的值。**初始口令只在日志中显示这一次，请妥善保存；种子账号为系统引导账号（不强制首次改密），建议管理员登录后尽快自行修改。**

### 4.6 Nginx、域名与 HTTPS

1. 编辑 `deploy/nginx.conf`：把 `your-domain.com` 全部替换为你的真实域名，将 `ssl_certificate` / `ssl_certificate_key` 指向你的证书（示例为 Let's Encrypt 默认路径）。
2. 安装站点并检查：

```bash
sudo cp /opt/warehouse-cloud/deploy/nginx.conf /etc/nginx/sites-available/wms
sudo ln -sf /etc/nginx/sites-available/wms /etc/nginx/sites-enabled/wms
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

3. 申请证书可使用 certbot（例如先以 DNS-01 或临时 HTTP-01 方式签发，再启用仓库中的 443 配置）；证书就绪后重启或重载 Nginx。
4. 防火墙只放行 `22/80/443` 等必要端口；**不要**把 `8787` 暴露到公网。Nginx 已配置 TLS、HSTS、CSP、反代真实客户端 IP，并禁止编码路径绕过。
5. 浏览器访问 `https://YOUR_DOMAIN`，应进入登录页。生产环境请只使用 HTTPS，避免口令明文传输。

### 4.7 备份与定时任务

- 应用在管理员首次登录、手动点击「备份到服务器」、恢复前会自动生成逻辑备份，默认保留 45 天并永远保留最新一份；界面支持完整性校验与一键恢复。
- 定时任务分两条通道（cron 可由 root 启动；`flock -w 300` 串行化避免重叠；命令以 `wms` 用户运行，输出追加到日志）：

```cron
0 3 * * * flock -w 300 /run/lock/wms-backup.lock sudo -u wms -H /opt/warehouse-cloud/deploy/run-with-env.sh node deploy/backup-daily.mjs >> /var/log/wms-backup.log 2>&1
5,35 * * * * flock -w 300 /run/lock/wms-backup.lock sudo -u wms -H /opt/warehouse-cloud/deploy/run-with-env.sh node deploy/backup-intraday.mjs >> /var/log/wms-backup.log 2>&1
10 4 1,16 * * sudo -u wms -H /opt/warehouse-cloud/deploy/run-with-env.sh node deploy/backup-restore-drill.mjs --latest >> /var/log/wms-drill.log 2>&1
```

- **每天 03:00 本地备份**：`deploy/backup-daily.mjs` 调 `backup.sh`，本地 `backups/` 生成 `.dump` 保留 45 天（永不删最新一份），同时流式 AES-256-GCM 加密上传 OSS；随后写当天 OSS 备份日报并刷新 OSS 占用。
- **每 30 分钟 OSS-only 通道**：`deploy/backup-intraday.mjs` 用临时 `BACKUP_DIR`（系统临时目录，上传确认后立即删除）调 `backup.sh`。先经变更闸门：**业务数据自上次成功备份以来没有写入就跳过（不 dump、不上传）**；有写入才 `pg_dump` → 全量校验 → 加密上传 OSS → 记录指纹 → 立即删除本地明文。本地不保留 45 天副本；本地加密暂存由 `WMS_OFFSITE_RETENTION_DAYS` 控制（建议 2–3 天，长期留存只在 OSS 生命周期）。闸门按业务范围统计：业务表（排除 `sessions`、`audit_log`、`meta`）的 `pg_stat_user_tables` 增删改计数、业务表 `relfilenode`、`meta` 业务配置内容（排除 `last_seen_at`、`last_auto_backup_date`）与 `stats_reset`。只读查询、checkpoint、autovacuum 不触发；登录会话续期（`sessions.last_active_at`）、登录/退出/日报确认审计（`audit_log`）与访问心跳（`meta.last_seen_at`）不算业务写入；业务表 INSERT/UPDATE/DELETE/DDL、TRUNCATE/表重写、业务配置变更会触发。任何核对异常、状态缺失、备份/上传失败都按「照常备份」处理；界面「备份到服务器」与恢复前留底不受闸门影响。状态文件（`.backup-change-gate*.json` 等）在实例状态目录，不写进 OSS。可调环境变量：`WMS_BACKUP_CHANGE_GATE=0` 关闭；`WMS_BACKUP_FORCE_HOUR`（默认 3）；`WMS_BACKUP_FORCE_MAX_AGE_HOURS`（默认 24）。
- **OSS 备份日报 / 工作台通知 / 恢复演练**：每次备份检查都会记录 `.oss-daily/<日期>.json`（成功/无改动跳过/失败原因）；工作台展示未确认的每日 OSS 备份情况（即使无改动跳过也展示），管理员点「确认」后消失（当天出现更严重错误会重新出现）。`.oss-usage.json` 在每次备份检查后由 `ossutil api list-objects-v2` 刷新（最新备份时间 / OSS 已有备份份数 / 对象数与总大小），「日志与备份」页的「OSS 对象存储备份」区展示。恢复演练每半月（1 日、16 日 04:10）自动执行并写 `.last-restore-drill.json`；工作台在缺失、失败或临近/超过演练周期时提醒。

- 脚本会自动挑选可执行的最新版 `pg_dump`/`pg_restore`；机器上装有多版本 PostgreSQL 时建议显式设置 `WMS_PG_BIN=/usr/lib/postgresql/16/bin`。
- 备份在同目录隐藏 `.part` 生成，SHA-256 与全量结构校验通过后原子发布为 `.dump` 并写旁挂结论；运行中/损坏件不会出现在可恢复列表，下载与恢复都拒绝未通过校验的文件。
- 恢复前先在实例状态目录（默认 `BACKUP_DIR`，也可设 `WMS_INSTANCE_STATE_DIR`）写 `.restore-in-progress.json` 并轮换 `.data-epoch`；恢复期间拒绝新请求、排空在途 API、以 PostgreSQL advisory gate 等待库存写在途事务结束，再生成 pre-restore 留底。进程中断后启动会清旧会话并完成收尾。请勿手工编辑/删除 `.data-epoch`，否则手机本机拣货进度会按新代际隔离。
- 备份文件包含真实业务数据与口令哈希，**严禁提交到 Git、放进 `public/`、`dist/` 或发送到不可信位置**。

#### 加密异地副本、巡检与恢复演练

1. 生成离线密钥（恰好32字节随机 raw，拒绝覆盖；POSIX 0600；Windows 用 NTFS ACL）：

```bash
sudo -u wms node deploy/backup-offsite-keygen.mjs /etc/wms/offsite.key
```

2. 在 `/etc/wms/env` 配置（`WMS_OFFSITE_DIR` 必须指向**已真实挂载的异地盘/NAS/同步目录**，脚本不会自动创建它，防止掉挂时误写本机；也可用 `WMS_OFFSITE_UPLOAD_CMD` 在上传后调用可信对象存储 CLI）：

```bash
WMS_OFFSITE_DIR=/mnt/offsite-warehouse/backups
WMS_OFFSITE_KEY_FILE=/etc/wms/offsite.key
WMS_OFFSITE_RETENTION_DAYS=90
WMS_BACKUP_MAX_AGE_HOURS=36
WMS_OFFSITE_MAX_AGE_HOURS=36
WMS_DRILL_MAX_AGE_DAYS=30
```

3. cron（每 30 分钟）的 `deploy/backup.sh` 在变更闸门判定需要备份时会自动：本地校验发布 → `node deploy/backup-offsite.mjs --latest` 流式 AES-256-GCM 加密复制到 `WMS_OFFSITE_DIR/objects/<backup>.offsite/{payload.wmsenc,manifest.json}` → `node deploy/backup-health.mjs`。异地目录不保存明文 dump、密钥或明文临时件；重复执行幂等，过期清理始终保留最新有效密文。也可手动执行 `npm run backup:offsite` / `npm run backup:health`。
4. 恢复演练使用**独立管理连接** `WMS_DRILL_ADMIN_URL`（需 CREATEDB，建议指同实例 `postgres` 维护库或独立演练实例；脚本拒绝它指向业务 `DATABASE_URL` 同库）。完整演练从异地密文流式解密、校验 GCM/密文SHA/明文SHA，创建随机 `drill_*` 临时库真实 `pg_restore`，逐表计数对账，最后强制删除临时库与明文；结果写实例状态目录 `.last-restore-drill.json`。仅做解密/TOC 检查用 `node deploy/backup-restore-drill.mjs --latest --verify-only`，该模式不写完整演练状态。
5. `backup-health.mjs` 返回 `0 healthy / 1 warning / 2 critical`：检查新鲜有效本地备份、invalid/验证失败数、磁盘可用空间/比例、最近 API 恢复耗时 `.last-restore.json`、最近加密异地复制及密文SHA、最近完整恢复演练时长。健康检查本身不做 GCM 解密（不需要密钥）；完整加解密在复制与演练时验证。建议另用监控系统采集该退出码/`--json` 输出并对非0告警。

---

## 5. 使用说明

1. **登录**：桌面或手机浏览器打开站点，输入账号与口令。管理员可维护资料、建单、确认、盘点、关期、恢复备份；观察者为只读。
2. **初始化基础资料**：在「基础资料」维护类别、商品（最小销售单元、可选作业单元与换算比例）、供应商、客户、库位、司机等。商品编码一经创建不可修改。
3. **日常作业**：
   - 入库：新建入库单 → 保存草稿 → 核对 → 确认，库存增加。
   - 出库：新建出库单（选择客户与主库位）→ 确认；系统支持负库存提示与分配口径。
   - 调货：选择源/目标库位与商品数量，保存并确认。
   - 拣货：在「合并拣货」选择出库单，按客户/商品合并，导出拣货单；手机端可进入拣货模式并离线保存进度。
4. **盘点与期间**：盘点单保存后冻结对应库位，录入实盘并确认生成调整；当期业务完成后按工作台提示关期。
5. **查询与导出**：库存查询、单据列表、拣货单、每日报告均支持导出；导出中包含的数据属于业务敏感数据，由部署方自行保管。
6. **账号安全**：登录按来源 IP 限制尝试频率，并对同一“来源 IP × 账号”的连续错口令做指数退避（从 1 分钟起、最长 15 分钟），其他来源不会因攻击者错试而被连带全局锁死；同一账号跨多个 IP 的异常失败会写入 `LOGIN_BURST_ALERT` 审计告警。管理员可在「账号」点「新增账号」创建管理员或观察者（手动指定账号、显示名、权限组、组别与临时初始密码），点每行最右侧的「编辑」修改账号 / 显示名 / 组别、为管理员更改密码或停用账号、为观察者手动重置密码或禁用账号。每个账号的 UID 由数据库主键提供、系统生成且不可更改；管理员新增账号或为他人重置密码时设置的是临时密码（6–64 位，可简单如 `000000`），对方首次登录必须先改为至少 8 位强密码，改完需重新登录；历史仍在使用 `000000` 的账号升级后也会被自动强制改密并注销旧会话。在「日志与备份」查看审计并管理备份。
7. **忘记管理员口令**：在服务器上以具备数据库权限的身份执行 `node deploy/reset-pin.mjs`（读取 `DATABASE_URL` 或 `/etc/wms/env`），脚本会交互式要求输入符合强度规则的新口令并作废旧会话；不要把口令写进命令历史或提交到仓库。

移动 Web 入口为 `https://YOUR_DOMAIN/?mobile=1`（桌面宽度自动适配，手机浏览器直接打开也会进入移动布局）。

---

## 6. 配置项速查

| 变量 | 作用 | 默认 / 建议 |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL 连接串 | 必填；密码需 URL 编码；只经环境或 `/etc/wms/env` 注入 |
| `HOST` / `PORT` | Node 监听地址/端口 | `0.0.0.0` / `8787`；生产服务模板为 `127.0.0.1` / `8787` |
| `NODE_ENV` | 运行环境；`production` 时不默认放行本地 Vite 开发端口 | 生产服务模板已设为 `production` |
| `WMS_CORS_ORIGINS` | 额外允许跨源读取 API 的精确 Origin，逗号分隔（不启用 Cookie 凭据跨域） | 默认空；同源部署无需配置 |
| `WMS_CLOCK_CHECK` | 是否允许 bootstrap 外呼百度/腾讯读取 HTTP Date 校时 | 默认开启；设 `off` / `false` / `0` 只保留本地时间倒退检测 |
| `WMS_BOOTSTRAP_PIN` | 空库初始口令 | 可选；≥8 位；不设则随机生成初始口令（不再强制首次登录改密） |
| `BACKUP_DIR` | 服务端备份目录 | `<项目根>/backups`；模板为 `/opt/warehouse-cloud/backups` |
| `BACKUP_RETENTION_DAYS` | 备份留存天数 | `45` |
| `PG_POOL_MAX` | 连接池上限 | `10` |
| `PG_STATEMENT_TIMEOUT_MS` / `PG_LOCK_TIMEOUT_MS` / `PG_IDLE_TX_TIMEOUT_MS` | 普通业务 SQL、锁等待、事务空闲的服务端时限 | `30000` / `5000` / `60000` 毫秒；超时映射为可重试的 503/409 |
| `WMS_BACKUP_TIMEOUT_MS` / `WMS_RESTORE_TIMEOUT_MS` | `pg_dump` / `pg_restore` 独立运维长时上限 | `900000` / `1800000` 毫秒 |
| `WMS_INSTANCE_STATE_DIR` | 恢复代际/恢复中 marker 的实例状态目录（须持久、与 `BACKUP_DIR` 同权限） | 默认 `BACKUP_DIR` |
| `WMS_SNAPSHOT_MAX_BYTES` | JSON 归档流式输出硬上限；照片只导出元数据，完整图片用 `.dump` | `268435456` 字节 |
| `BOOTSTRAP_DOC_LIMIT` | 首次快照返回的单据上限（性能调优） | 使用代码内置默认值 |
| `WMS_PG_BIN` | `backup.sh` 优先使用的 PostgreSQL 客户端目录 | 自动探测 `/usr/lib/postgresql/*/bin` |
| `WMS_OFFSITE_DIR` / `WMS_OFFSITE_KEY_FILE` | 已挂载异地目录与32字节密钥文件；配好后 backup.sh 自动加密复制 | 异地目录必须真实存在；密钥建议放 `/etc/wms/offsite.key`，两者严禁放同一机器可丢失位置 |
| `WMS_OFFSITE_RETENTION_DAYS` | 异地密文留存天数 | `90`，始终保留最新有效副本 |
| `WMS_OFFSITE_UPLOAD_ARGV_JSON` | **推荐**上传钩子：JSON 字符串数组，第1项可执行文件、其后参数；直接 spawn，不经过 shell，超时按进程树终止 | 例：`["/usr/local/bin/ossutil","cp","--force"]`，仅配置可信程序 |
| `WMS_OFFSITE_UPLOAD_CMD` / `WMS_OFFSITE_UPLOAD_TIMEOUT_MS` | 兼容旧版 shell 命令串与上传超时；同时配置时 argv 优先 | 默认空 / `600000` 毫秒，仅配置可信命令 |
| `WMS_DRILL_ADMIN_URL` / `WMS_DRILL_REQUIRED` | 恢复演练独立管理连接；是否将缺少/过期演练升为 critical | 必须与业务库不同；`WMS_DRILL_REQUIRED=1` 可作严格上线门禁 |
| `WMS_BACKUP_MAX_AGE_HOURS` / `WMS_OFFSITE_MAX_AGE_HOURS` / `WMS_DRILL_MAX_AGE_DAYS` | 本地/异地/演练时效阈值 | `36` / `36` / `30` |
| `WMS_BACKUP_MIN_FREE_MB` / `WMS_BACKUP_MIN_FREE_PERCENT` | 备份卷磁盘下限 | `1024` MB / `5%`，任一不足 critical |
| `VITE_ICP_NUMBER` | 页脚 ICP 备案号（构建时注入，可空） | 空 |
| `VITE_MPS_RECORD` / `VITE_MPS_CODE` | 页脚公安备案展示文本 / 查询编码（构建时注入，可空） | 空 |

---

## 7. 自检与测试

```bash
npm run build          # 前端生产构建
npm run check          # 主契约、业务规则与静态回归自检
npm run check:all      # 全量脚本化回归（部分历史界面断言可能随版本演进失效）
```

端到端接口测试需要**隔离的测试数据库**（脚本会写入测试数据并触发登录自动备份；`server/schema.postgres.sql` 只含 `CREATE ... IF NOT EXISTS`，不会清空既有数据，但仍切勿指向生产库——脚本自带保护：库名不含 `e2e` / `test` 会拒绝执行，除非显式加 `--force`）：

```bash
E2E_DATABASE_URL='postgresql://wms:YOUR_URL_ENCODED_PASSWORD@127.0.0.1:5432/wms_e2e' npm test
```

其他 `check:*` 脚本见 `package.json`。测试中的口令、手机号、姓名、车牌等均为合成的测试夹具，不对应任何真实主体或生产账号。

---

## 8. Android WebView 壳（本仓库 `warehouse-cloud-android/` 子目录）

Android 工程是配套的轻量原生壳（不依赖 Gradle）：Java + Android SDK 命令包，将手机 Web 体验打包为 APK，支持 HTTPS 域名限制、文件上传/下载桥、系统栏颜色同步与原生原子化保存拣货进度。源码位于本仓库 `warehouse-cloud-android/` 子目录（完整保留独立仓库历史，一次 clone/pull 即可同时取得云端版与安卓壳）；第 8 节命令如无特别说明均在该子目录执行（`cd warehouse-cloud-android`）。

### 8.1 配置站点

站点地址不写进仓库：构建时由 `build.sh` 把环境变量注入临时生成的 `BuildConfig`（`build/gen/`，不入库、不打印口令）：

```bash
export WMS_TRUSTED_HOST="wms.example.com"                 # WebView 实际访问的 HTTPS 主机（证书必须覆盖）
export WMS_HOST_SUFFIX="example.com"                      # 可选：站内跳转/下载链接的受信后缀；不设时派生为 TRUSTED_HOST 本身
export WMS_START_URL="https://${WMS_TRUSTED_HOST}/?mobile=1&v=1.0.80"   # 可选：默认按版本自动生成
```

`WMS_TRUSTED_HOST` 必须等于 `WMS_HOST_SUFFIX` 或以 `.${WMS_HOST_SUFFIX}` 结尾（与 `MainActivity.isInternalHost` 同口径），否则 `build.sh` 直接构建失败。未设任何变量时回退到不可解析的示例域名 `wms.example.com`，不会连接任何真实站点。仓库中的 `MainActivity` 只引用 `BuildConfig` 常量。包名 `com.warehousecloud.wms` 可按需改为自己的反向域名；若修改请同步移动 `app/src/main/java/...` 目录、更新 `AndroidManifest.xml` 与两处 `package` 声明。

### 8.2 构建环境

- JDK 17+（设置 `JAVA_HOME`）
- Android SDK：Platform `android-36`、Build-Tools `37.0.0`（设置 `ANDROID_SDK_ROOT` 或 `ANDROID_HOME`；可用 `ANDROID_PLATFORM`、`ANDROID_BUILD_TOOLS_VERSION` 覆盖）
- Python 3（用于把 `classes.dex` 写入 APK 容器）
- Bash；Windows 可用 Git Bash（脚本自动识别 `.exe`/`.bat` 后缀）

### 8.3 发布签名（自行生成并妥善保管）

签名材料必须放在工程目录之外，仓库和构建脚本都不会生成或保存正式密钥。首次发布可自行创建：

```bash
mkdir -p "$HOME/.wms-signing"
keytool -genkeypair -keystore "$HOME/.wms-signing/wms-cloud.keystore" \
  -alias wms-cloud -keyalg RSA -keysize 2048 -validity 3650
chmod 600 "$HOME/.wms-signing/wms-cloud.keystore"
# 把签名口令写入仅当前用户可读的文件，或通过 WMS_KS_PASS 环境变量提供
printf '%s' 'YOUR_KEYSTORE_PASSWORD' > "$HOME/.wms-signing/ks.pass"
chmod 600 "$HOME/.wms-signing/ks.pass"
```

请使用自己的强口令并离线备份 keystore 与口令；丢失签名密钥将无法覆盖升级已安装的 APK。

### 8.4 构建

```bash
cd warehouse-cloud-android
export JAVA_HOME="/path/to/jdk-17"
export ANDROID_SDK_ROOT="/path/to/android-sdk"
# 可选：export ANDROID_BUILD_TOOLS_VERSION=37.0.0 ANDROID_PLATFORM=android-36
# 可选：export WMS_SIGN_DIR="$HOME/.wms-signing" WMS_KS="$WMS_SIGN_DIR/wms-cloud.keystore" WMS_KS_ALIAS=wms-cloud
# 可选：export WMS_VERSION_CODE=12 WMS_VERSION_NAME=1.0.80   # 不设则用 build.sh 默认值（安卓壳版本号独立于网页版本，两端各自发版）
bash build.sh
```

脚本读取签名的优先级：`WMS_KS_PASS` 环境变量，或 `WMS_KS_PASS_FILE`（默认 `$WMS_SIGN_DIR/ks.pass`）。产物输出到 `dist/VIRTUOSA_-手机端-v<版本>.apk`，并在最后调用 `apksigner verify` 与 `aapt2 dump badging`。`build/`、`dist/`、`*.apk`、签名材料、口令文件均已由 `.gitignore` 排除。

### 8.5 安装与升级

```bash
# 产物名以 build.sh 实际输出为准：dist/VIRTUOSA_-手机端-v<版本>.apk
adb install -r "warehouse-cloud-android/dist/VIRTUOSA_-手机端-v1.0.80.apk"
```

**让用户从服务器下载**：网页左下角侧栏有「安卓版下载」入口，指向固定路径 `/downloads/VIRTUOSA_-手机端.apk`——**不带版本号**：网页与安卓壳各自独立发版，链接不随网页版本漂移；装到手机上的是哪个版本，以 APK 自己的 `versionName` 为准（系统「应用信息」可见）。把构建好的 APK 放进网页仓库的 `public/downloads/` 并命名为 `VIRTUOSA_-手机端.apk` 即可（`deploy/upload.ps1` 会自动取 `warehouse-cloud-android/dist/` 里版本号最高的产物拷进去，并清掉该目录下的旧包），构建后随 `dist/` 一起发布。`*.apk` 已在 `.gitignore` 中，不会入库。

**下载必须先登录，且 tier2 不可下载**：`/downloads/` 与 `/showcase/` 同属受保护静态路径——`server/http-guard.js` 校验会话 Cookie，未登录一律 302 弹回登录页；`/downloads/` 额外要求组别为 tier1，tier2（只进中转页）访问一律 404，与「tier2 访问 WMS 接口一律 404」的口径一致，不回 403。`deploy/nginx.conf` 必须把 `location /downloads/` 反代给 Node（不能走 `try_files`，否则 Nginx 会直接把文件发出去，登录门禁形同虚设）。

安装后在应用内登录你的站点。壳版本号只影响 WebView 缓存入口；站点内容更新无需重装 APK 即可通过 Web 发布生效。应用仅允许访问配置的 HTTPS 主机，不启用明文流量；导出文件保存在系统下载目录，拣货离线状态只保存在应用私有目录。

---

## 9. 合规与安全提示

- 本仓库不包含任何真实客户数据、生产数据库备份、密钥、签名文件、服务器 IP、个人手机号或真实备案号。示例域名 `wms.example.com`、`your-domain.com`，示例密码与测试账号均为占位/合成数据。
- 内部评审记录与真实界面截图（原 `docs/` 目录）属于内部资料，已被 `.gitignore` 整目录排除，不随仓库发布；如果你 fork 后要补充截图或报告，请先脱敏再提交。
- `.gitignore` 只是防误提交，**不能清除已经被提交的内容**。发布前请用 `git status --ignored` 与密钥扫描工具复核；如果曾把真实口令、私钥或客户数据推到任何远程，请立即在源头轮换/吊销并清理所有历史副本与缓存。
- 生产环境请保持 PostgreSQL、Node.js、Nginx 的官方安全更新；授予数据库与备份目录最小权限；定期演练恢复。管理员账号的用户名与口令应使用独立强凭据，不要复用其他系统口令。
- MIT 许可证适用于本仓库原创代码与文档；第三方依赖、字体及外部素材仍遵循其各自许可（见 9.1）。

### 9.1 第三方依赖与素材许可

| 组件 | 用途 | 许可 |
| --- | --- | --- |
| `vue` | 前端框架 | MIT |
| `vite`、`@vitejs/plugin-vue` | 构建与 Vue 插件（开发期） | MIT |
| `pg`（node-postgres） | PostgreSQL 驱动 | MIT |
| `xlsx`（SheetJS 0.20.3） | Excel 导入导出 | Apache-2.0 |
| `fflate` | 图片打包（zip） | MIT |
| `@fontsource/*`（Inter、Instrument Serif、JetBrains Mono、Noto Serif SC） | 界面字体 | OFL-1.1 |
| `public/fonts/` 下的 Google Sans Flex | 界面字体 | SIL OFL 1.1（随附 `GoogleSansFlex-OFL.txt`） |
| `public/showcase/*.jpg`（13 张：12 张特性配图 + `hero.jpg`） | 展示页配图 | AI 生成的示意图（右下角带「AI生成」水印，展示页内亦已注明；无人物、无真实数据） |
| PostgreSQL / Nginx / Node.js | 数据库 / 反向代理 / 运行时 | PostgreSQL License / BSD-2-Clause / MIT |

各依赖的授权协议以上表及对应项目仓库中的 LICENSE 为准；升级依赖时请同步核对。

仓库内其余图片（`src/assets/` 下的项目标识与登录页背景、安卓壳的 `ic_launcher*.png`）由维护者自行维护；如需再分发，请自行确认其来源与授权。

### 9.2 报告安全问题

发现安全漏洞请不要在公开 Issue 中披露细节，也不要粘贴口令、密钥或生产数据；请使用托管平台的私密漏洞报告功能（如 GitHub Security Advisories）或直接联系维护者。

### 9.3 贡献须知

- 提交前执行 `npm run build` 与 `npm run check`；涉及数据库结构的改动请同步 `server/schema.postgres.sql`。
- 不要提交真实业务数据、真实账号与手机号、真实界面截图、备份文件（`*.dump`）与任何密钥；示例值请使用 `example.com`、`YOUR_*` 之类占位符。
- 需要入库的文档请放在 `spec/`；`docs/` 已被 `.gitignore` 排除，放进去的内容不会进入版本库。

---

## 10. 许可证

[MIT License](./LICENSE) © 2026 Warehouse Cloud Contributors
