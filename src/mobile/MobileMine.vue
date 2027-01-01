<script setup>
import { computed } from 'vue'
import { state, actions } from '../stores/useApp'
import { businessDateKey } from '../core/time.js'

const roleText = computed(() => state.user?.role === 'admin' ? '管理员' : '观察者')
const periodText = computed(() => state.period ? `第 ${state.period.seq} 期` : '无激活期间')
const periodRange = computed(() => {
  const p = state.period
  if (!p) return ''
  return `${businessDateKey(p.start_at)} ~ ${p.end_at ? businessDateKey(p.end_at) : '至今'}`
})
</script>

<template>
  <div class="m-mine">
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

<button class="m-btn danger wide m-mine-logout" @click="actions.confirmLogout()">退出登录</button>
</div>
</template>
