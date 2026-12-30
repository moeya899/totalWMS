<script setup>
import { computed, ref } from 'vue'
import { state, actions } from '../stores/useApp'
import { businessDateKey } from '../core/time.js'
import MobileThanks from './MobileThanks.vue'
import logoUrl from '../assets/logo-mark.png'

const roleText = computed(() => state.user?.role === 'admin' ? '管理员' : '观察者')
const periodText = computed(() => state.period ? `第 ${state.period.seq} 期` : '无激活期间')
const periodRange = computed(() => {
  const p = state.period
  if (!p) return ''
  return `${businessDateKey(p.start_at)} ~ ${p.end_at ? businessDateKey(p.end_at) : '至今'}`
})
// 感谢弹层：全屏只读页，数据与电脑端感谢页同源（core/ossCredits.js）
const showThanks = ref(false)
</script>

<template>
  <div>
    <div class="m-card m-mine-brand">
      <img :src="logoUrl" alt="" />
      <div>
        <h3>VIRTUOSA<span class="brand-underscore">_</span></h3>
        <div class="sub">仓储云 · 让每一件库存都清晰有序</div>
      </div>
    </div>

    <div class="m-sec-title">账号</div>
    <div class="m-card">
      <dl class="m-kv">
        <dt>昵称</dt><dd>{{ state.user?.display_name }}</dd>
        <dt>账号</dt><dd>{{ state.user?.username }}</dd>
        <dt>角色</dt><dd>{{ roleText }}</dd>
      </dl>
    </div>

    <div class="m-sec-title">所在期间</div>
    <div class="m-card">
      <div class="m-row">
        <span class="m-tag" :class="state.period ? 'green' : 'gray'">{{ periodText }}</span>
        <span v-if="periodRange" class="sub">{{ periodRange }}</span>
      </div>
      <div v-if="state.frozen_loc_ids.length || state.negative_count" class="m-row" style="margin-top:10px">
        <span v-if="state.frozen_loc_ids.length" class="m-tag amber">{{ state.frozen_loc_ids.length }} 库位冻结</span>
        <span v-if="state.negative_count" class="m-tag red">{{ state.negative_count }} 条负库存</span>
      </div>
    </div>

    <div class="m-sec-title">关于</div>
    <button class="m-btn wide" @click="showThanks = true">感谢</button>

    <button class="m-btn danger wide" style="margin-top:22px" @click="actions.confirmLogout()">退出登录</button>

    <MobileThanks v-if="showThanks" @close="showThanks = false" />
  </div>
</template>
