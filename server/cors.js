// CORS 默认只服务于同源部署。生产不默认信任本机调试端口；
// 如确需跨源前端，必须在 WMS_CORS_ORIGINS 显式列完整 Origin（逗号分隔，协议+主机+端口精确匹配）。
export function buildAllowedOrigins (env = process.env, port = 8787) {
  const configured = String(env.WMS_CORS_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean)
  const devDefaults = env.NODE_ENV === 'production'
    ? []
    : [
        `http://127.0.0.1:${port}`, `http://localhost:${port}`,
        'http://127.0.0.1:5173', 'http://localhost:5173'
      ]
  return new Set([...configured, ...devDefaults])
}
