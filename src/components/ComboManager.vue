<script setup>
// 商品组合模式「选择器」（v0.23）：只负责选择，不含任何新建 / 编辑 / 删除入口。
// 模式的维护统一在「基础资料 → 商品组合模式」面板里完成（ComboAdminPanel.vue）。
// 模式存在后端 product_combo 表，admin/viewer 都能选；只存商品 sku_id，不存名称快照。
import { computed } from 'vue'
import ComboSelect from './ComboSelect.vue'
import { state } from '../stores/useApp.js'
import InfoTip from './InfoTip.vue'

const props = defineProps({
  modelValue: { default: '' },
  label: { type: String, default: '商品组合模式' },
  // 紧凑模式：只渲染下拉框，不渲染标签与提示文字（用于筛选栏，避免撑高整行）
  compact: { type: Boolean, default: false }
})
const emit = defineEmits(['update:modelValue'])

const options = computed(() => [
  { value: '', label: '全部商品' },
  ...state.combos.map(c => ({ value: c.id, label: c.name, sub: `${c.sku_ids.length} 个商品`, keywords: c.name }))
])
const chosen = computed(() => state.combos.find(c => Number(c.id) === Number(props.modelValue)) || null)
</script>

<template>
  <ComboSelect v-if="compact" :modelValue="modelValue" :options="options" :searchable="false"
               placeholder="全部商品" @update:modelValue="emit('update:modelValue', $event)" />
  <div v-else class="field">
    <label>{{ label }}<InfoTip place="left" :width="360"><template v-if="chosen">当前模式：{{ chosen.name }} · {{ chosen.sku_ids.length }} 个商品。改动模式请到「基础资料 → 商品组合模式」。</template><template v-else>不选即导出 / 查询全部商品；模式在「基础资料 → 商品组合模式」中统一维护。</template></InfoTip></label>
    <ComboSelect :modelValue="modelValue" :options="options" :searchable="false"
                 placeholder="全部商品" @update:modelValue="emit('update:modelValue', $event)" />
  </div>
</template>
