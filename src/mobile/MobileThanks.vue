<script setup>
// 手机端「感谢」全屏弹层：从「我的」页的按钮弹出，内容与电脑端感谢页同源
// （core/ossCredits.js），只是把表格改成单列卡片，适合触屏纵向滚动。
// 只读：不写库、不产生流水，观察者也能看。
import { OSS_GROUPS, OSS_TOTAL, AI_TOTAL } from '../core/ossCredits.js'

const emit = defineEmits(['close'])
</script>

<template>
  <div class="m-thanks" role="dialog" aria-modal="true" aria-label="感谢">
    <header class="m-thanks-head">
      <h3>感谢</h3>
      <button type="button" class="m-btn small" @click="emit('close')">关闭</button>
    </header>

    <div class="m-thanks-body">
      <p class="m-thanks-intro">本系统由 {{ AI_TOTAL }} 个国产大模型辅助开发，并建立在 {{ OSS_TOTAL }} 个开源项目之上。AI 模型不是运行时依赖，型号为实际使用的版本。</p>

      <template v-for="g in OSS_GROUPS" :key="g.key">
        <div class="m-sec-title">{{ g.title }} <small>{{ g.items.length }} 项</small></div>
        <div v-for="it in g.items" :key="it.name" class="m-card m-thanks-item">
          <h3>
            {{ it.name }}
            <span v-if="it.version" class="m-tag gray">{{ it.version }}</span>
          </h3>
          <dl v-if="g.kind === 'ai'" class="m-kv">
            <dt>创始人</dt><dd>{{ it.founder }}</dd>
            <dt>公司名称</dt><dd>{{ it.company }}</dd>
            <dt>协议</dt><dd class="m-thanks-license">{{ it.license }}</dd>
            <dt>地址</dt>
            <dd class="m-thanks-addr">
              <span>仓库：<a :href="it.repo" target="_blank" rel="noopener noreferrer">{{ it.repo }}</a></span>
              <span v-if="it.site">官网：<a :href="it.site" target="_blank" rel="noopener noreferrer">{{ it.site }}</a></span>
              <span v-if="it.agreement">平台用户协议：<a :href="it.agreement" target="_blank" rel="noopener noreferrer">{{ it.agreement }}</a></span>
            </dd>
          </dl>
          <dl v-else class="m-kv">
            <dt>发起人</dt><dd>{{ it.initiator }}</dd>
            <dt>维护人</dt><dd>{{ it.maintainer }}</dd>
            <dt>托管</dt><dd>{{ it.org }}</dd>
            <dt>协议</dt><dd class="m-thanks-license">{{ it.license }}</dd>
            <dt>仓库</dt><dd><a :href="it.repo" target="_blank" rel="noopener noreferrer">{{ it.repo }}</a></dd>
          </dl>
        </div>
      </template>

      <p class="m-thanks-foot">本项目自身以 MIT 协议发布；各开源项目版权归其各自作者与机构所有。</p>
    </div>
  </div>
</template>

<style scoped>
.m-thanks {
  position: fixed; inset: 0; z-index: 90;
  display: flex; flex-direction: column;
  background: var(--bg); color: var(--ink);
  font-family: var(--font-sans);
}
.m-thanks-head {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: calc(12px + var(--safe-top)) 16px 12px;
  border-bottom: 1px solid var(--hairline-soft);
  background: var(--canvas);
}
.m-thanks-head h3 { margin: 0; font-family: var(--font-display); font-size: 22px; font-weight: 400; letter-spacing: -.2px; }
.m-thanks-body {
  flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch;
  padding: 14px 16px calc(28px + var(--safe-bottom));
}
.m-thanks-intro { margin: 0 2px 4px; color: var(--steel); font-size: 13px; line-height: 1.7; }
.m-thanks-item h3 { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
.m-thanks-item .m-kv { grid-template-columns: 62px 1fr; }
.m-thanks-item .m-kv dd { font-size: 13.5px; line-height: 1.6; }
/* 协议是整句中文 + 英文许可名：按词换行即可，不要像仓库地址那样任意位置断词 */
.m-thanks-item .m-kv dd.m-thanks-license { overflow-wrap: break-word; word-break: normal; }
.m-thanks-item a { color: var(--primary); text-decoration: none; overflow-wrap: anywhere; }
/* AI 组的「地址」一格里放仓库 / 官网 / 平台用户协议三行链接 */
.m-thanks-addr span { display: block; }
.m-thanks-addr span + span { margin-top: 4px; }
.m-thanks-foot { margin: 18px 2px 0; color: var(--steel); font-size: 12.5px; line-height: 1.7; }
</style>
