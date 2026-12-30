-- ============================================================
-- 空库初始化（开箱即用）· warehouse-cloud
--
-- 用法（在仓库根目录执行；脚本内部用 \ir 相对引用 schema，DDL 只维护一份）：
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/init-empty-db.sql
--
-- 作用：
--   1) 按 server/schema.postgres.sql 建全部表与索引（IF NOT EXISTS，幂等，可重复执行）
--   2) 校验关键表是否建好，缺任意一张立即报错退出，避免"建表没成功却继续启动"
--   3) 打印 public schema 的表清单，便于核对
--
-- 不做的事：
--   · 不创建角色与数据库：请先按 README 3.1（本地）或 4.2（云服务器）建好 wms 角色与空库
--   · 不写入任何业务数据，也不创建账号：管理员 admin、观察者 viewer 与首个激活期间
--     由应用首次启动时自动创建；初始口令取环境变量 WMS_BOOTSTRAP_PIN，
--     未设置则随机生成并只在启动日志中显示一次
--
-- 幂等性：可对已有库重复执行（只补缺失对象，不改已有列与约束）；
--         结构性升级请走 migrateCompat（应用启动/恢复时自动幂等收口）。
-- ============================================================

\ir ../server/schema.postgres.sql

-- 既有数据提示：本脚本只补建缺失的表/索引，绝不清空、覆盖或重建任何已有对象
DO $$
DECLARE
  t      text;
  n      bigint;
  filled text := '';
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'periods', 'categories', 'skus', 'partners', 'locations',
    'documents', 'doc_lines', 'stock_ledger', 'stock_balance',
    'assets', 'asset_docs', 'audit_log'
  ]
  LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('SELECT count(*) FROM %I', t) INTO n;
      IF n > 0 THEN
        filled := filled || CASE WHEN filled = '' THEN '' ELSE ', ' END || t || '=' || n;
      END IF;
    END IF;
  END LOOP;

  IF filled <> '' THEN
    RAISE NOTICE '检测到既有数据（%）：本次只补建缺失对象，不会清空或覆盖任何数据。', filled;
  ELSE
    RAISE NOTICE '当前为空库：已按 schema 建表，可直接启动应用。';
  END IF;
END $$;

-- 关键表校验：缺任意一张即失败
DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(t, ', ')
    INTO missing
    FROM unnest(ARRAY[
      'meta', 'users', 'sessions', 'periods',
      'categories', 'skus', 'partners', 'locations',
      'documents', 'doc_lines', 'stock_ledger', 'stock_balance',
      'assets', 'asset_docs', 'asset_ledger', 'audit_log', 'portal_items'
    ]) AS t
   WHERE to_regclass('public.' || t) IS NULL;

  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '空库初始化失败，缺少表: %', missing;
  END IF;
END $$;

\echo '--- public schema 表清单 ---'
SELECT table_name
  FROM information_schema.tables
 WHERE table_schema = 'public'
 ORDER BY table_name;

\echo '--- 表数量 ---'
SELECT count(*) AS tables_in_public
  FROM information_schema.tables
 WHERE table_schema = 'public';

\echo '--- 初始化完成：现在可以启动应用（本地 npm start / 云服务器 systemctl start wms）---'
\echo '--- 首次启动会创建 admin / viewer 账号与首个激活期间，初始口令见启动日志或 WMS_BOOTSTRAP_PIN ---'
