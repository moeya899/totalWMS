<script setup>
// 感谢页：AI 模型组列「名称 / 创始人 / 公司名称 / 协议 / 地址」，开源项目组列
// 「名称 / 发起人 / 维护人 / 托管机构 / 授权协议 / 仓库地址」，表头按 g.kind 分支。
// 数据来自 core/ossCredits.js，与手机端「我的 → 感谢」弹层共用同一份，不在这里再写一遍。
import { OSS_GROUPS, OSS_TOTAL, AI_TOTAL } from '../core/ossCredits.js'

// 版本号由 vite.config.js 注入，页面不硬编码，避免与 package.json 漂移。
const APP_VERSION = typeof __APP_VERSION__ === 'undefined' ? '' : __APP_VERSION__
</script>

<template>
  <div class="thanks-page">
    <div class="page-head">
      <div>
        <h2>感谢</h2>
        <p>本系统由 {{ AI_TOTAL }} 个国产大模型辅助开发，并建立在 {{ OSS_TOTAL }} 个开源项目之上。AI 模型单列在最前，型号为实际使用的版本，它们不是本系统的运行时依赖；开源项目按直接依赖、字体、构建链与运行环境分类列出，协议以本仓库实际安装的版本为准。</p>
      </div>
      <span class="tag tag-gray">{{ APP_VERSION ? `对应 v${APP_VERSION}` : '第三方清单' }}</span>
    </div>

    <section v-for="g in OSS_GROUPS" :key="g.key" class="card thanks-card">
      <div class="card-head">
        <h3>{{ g.title }} <span class="sub">{{ g.items.length }} 项 · {{ g.desc }}</span></h3>
      </div>
      <div class="card-body tight scroll">
        <table class="thanks-table">
          <thead>
            <!-- AI 模型组用「创始人 / 公司名称 / 协议 / 地址」；开源项目组保留「发起人 / 维护人 / 托管机构 / 授权协议 / 仓库地址」 -->
            <tr v-if="g.kind === 'ai'">
              <th>名称</th>
              <th>创始人</th>
              <th>公司名称</th>
              <th>协议</th>
              <th>地址</th>
            </tr>
            <tr v-else>
              <th>名称</th>
              <th>发起人</th>
              <th>维护人</th>
              <th>托管机构</th>
              <th>授权协议</th>
              <th>仓库地址</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="it in g.items" :key="it.name">
              <td>
                <strong>{{ it.name }}</strong>
                <span v-if="it.version" class="muted thanks-ver">{{ it.version }}</span>
              </td>

              <template v-if="g.kind === 'ai'">
                <td>{{ it.founder }}</td>
                <td>{{ it.company }}</td>
                <td>
                  <span v-if="it.license.length <= 24" class="tag tag-gray">{{ it.license }}</span>
                  <span v-else class="thanks-license">{{ it.license }}</span>
                </td>
                <td class="thanks-repo">
                  <span class="thanks-site">仓库：<a :href="it.repo" target="_blank" rel="noopener noreferrer">{{ it.repo }}</a></span>
                  <span v-if="it.site" class="thanks-site">官网：<a :href="it.site" target="_blank" rel="noopener noreferrer">{{ it.site }}</a></span>
                  <span v-if="it.agreement" class="thanks-site">平台用户协议：<a :href="it.agreement" target="_blank" rel="noopener noreferrer">{{ it.agreement }}</a></span>
                </td>
              </template>

              <template v-else>
                <td>{{ it.initiator }}</td>
                <td>{{ it.maintainer }}</td>
                <td>{{ it.org }}</td>
                <td>
                  <span v-if="it.license.length <= 24" class="tag tag-gray">{{ it.license }}</span>
                  <span v-else class="thanks-license">{{ it.license }}</span>
                </td>
                <td class="thanks-repo">
                  <a :href="it.repo" target="_blank" rel="noopener noreferrer">{{ it.repo }}</a>
                </td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <p class="thanks-foot">
      本项目自身以 MIT 协议发布。各开源项目的版权归其各自作者与机构所有，仓库地址与协议信息以各项目官方页面为准；升级依赖后请同步维护 <code>src/core/ossCredits.js</code>。
    </p>
  </div>
</template>

<style scoped>
.thanks-card { margin-bottom: 18px; }
.thanks-table { width: 100%; border-collapse: collapse; }
.thanks-table th {
  position: sticky; top: 0; z-index: 1;
  padding: 10px 12px; text-align: left; white-space: nowrap;
  background: var(--surface); color: var(--steel);
  font-size: 12px; font-weight: 600; letter-spacing: .02em;
  border-bottom: 1px solid var(--hairline);
}
.thanks-table td {
  padding: 10px 12px; vertical-align: top;
  border-bottom: 1px solid var(--hairline-soft);
  font-size: 13px; line-height: 1.6;
}
.thanks-table tbody tr:last-child td { border-bottom: none; }
.thanks-table td:first-child { min-width: 190px; }
.thanks-ver { display: block; margin-top: 2px; font-size: 12px; }
.thanks-repo { min-width: 260px; overflow-wrap: anywhere; }
.thanks-repo a { color: var(--primary); text-decoration: none; }
.thanks-repo a:hover { text-decoration: underline; }
.thanks-site { display: block; margin-top: 4px; color: var(--steel); font-size: 12px; }
.thanks-license { display: block; max-width: 320px; color: var(--ink); font-size: 12.5px; line-height: 1.65; }
.thanks-foot { margin: 6px 2px 0; color: var(--steel); font-size: 13px; line-height: 1.8; }
.thanks-foot code { padding: 1px 6px; border-radius: 4px; background: var(--surface-code); font-family: var(--font-mono); font-size: 12px; }
</style>
