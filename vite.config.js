import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { readFileSync } from 'node:fs'

// 版本号只有一个来源：package.json。
// 界面里所有 "v1.0" 之类的硬编码都改读这里，避免出现
// package 是 1.0.9、页面还写着 v1.0、注释里又是另一个号的情况。
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8'))

// 开发期：Vite 只负责网页视图层，/api 全部代理到 Node 单体后端。
// 生产期：vite build 产出 dist/，由同一个 Node 进程托管，仍是单端口。
// 迁移 uni-app 时：仅替换视图层与此处构建配置，server/ 与 src/api、src/core、src/stores 原样保留。
export default defineConfig({
  plugins: [vue()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version)
  },
  server: {
    port: 5173,
    // 本地验收截图、浏览器配置与备份包不属于前端源码，避免 dev watcher 因临时文件锁报错。
    watch: {
      ignored: ['**/.workbuddy/**', '**/backups/**', '**/demo/**', '**/demo-assets*/**', '**/release-artifacts/**'],
      usePolling: true,
      interval: 500
    },
    proxy: {
      '/api': 'http://127.0.0.1:8787'
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
})
