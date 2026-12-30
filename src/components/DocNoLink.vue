<script setup>
// 单号超链接：全站统一入口，点击即在浮层/抽屉里打开该单据详情。
import { actions } from '../stores/useApp.js'

const props = defineProps({
  no: { type: [String, Number], default: '' },
  plain: { type: Boolean, default: false }   // 表格里已有 code 样式时可用纯文本链接
})
</script>

<template>
  <a v-if="no" class="doc-no-link" :class="{ plain }" href="#documents" :title="`查看单据 ${no}`"
     @click.prevent.stop="actions.openDocDetail(no)">{{ no }}</a>
  <span v-else class="muted">—</span>
</template>
