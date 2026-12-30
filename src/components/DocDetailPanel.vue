<script setup>
// 全局只读详情浮层：任何页面点击单号都能立即看到这张单据。
// 单据页不挂本组件 —— 那里用 Documents.vue 自带的带操作详情抽屉。
//
// v1.0.32：抬头与明细表与抽屉共用 DocDetailHead / DocDetailLines，
// 两处只保留「外壳」差异（这里是居中浮层 + 跳转按钮，那边是右侧抽屉 + 操作按钮）。
import { computed } from 'vue'
import { state, actions } from '../stores/useApp.js'
import DocDetailHead from './DocDetailHead.vue'
import DocDetailLines from './DocDetailLines.vue'

const props = defineProps({ no: { type: String, default: '' } })
const doc = computed(() => state.documents.find(d => d.doc_no === props.no) || null)
</script>

<template>
  <div class="detail-overlay">
    <div class="mask detail-mask" @click="actions.closeDocDetail()"></div>
    <div class="detail-modal" role="dialog" aria-modal="true">
      <template v-if="doc">
        <!-- v1.0.35：抬头搬进 .detail-body 随内容滚动，冻结的只有明细表表头
             （以前冻住整个抬头，滚动时占掉半屏）。关闭按钮因此单独固定在右上角。 -->
        <button class="x dd-close-fixed" @click="actions.closeDocDetail()" title="关闭">×</button>
        <div class="detail-body">
          <DocDetailHead :doc="doc" />
          <DocDetailLines :doc="doc" />
        </div>
        <div class="detail-foot">
          <button class="btn" @click="actions.closeDocDetail()">关闭</button>
          <button class="btn primary" @click="actions.go('documents')">到单据页查看 / 操作 →</button>
        </div>
      </template>

      <template v-else>
        <div class="detail-head">
          <h3 class="muted" style="font-size:15px">未找到单据</h3>
          <button class="x" @click="actions.closeDocDetail()">×</button>
        </div>
        <div class="detail-body">
          <div class="notice error">未找到单号「{{ no }}」对应的单据。可能尚未加载、单号已变更，或该单据不在当前数据库中。</div>
        </div>
        <div class="detail-foot">
          <button class="btn" @click="actions.closeDocDetail()">关闭</button>
        </div>
      </template>
    </div>
  </div>
</template>
