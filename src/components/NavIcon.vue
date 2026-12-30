<script setup>
// 线性图标：统一 1.6px 描边、圆角端点、无填充（与配色无关，换肤时不动）。
// 集中在一个组件里，改风格时只动这一处，不必逐页翻 Unicode 符号。
defineProps({
  name: { type: String, required: true },
  // inline：与文字同一行时使用（警示、闪电等小图标）
  inline: { type: Boolean, default: false }
})
</script>

<template>
  <svg class="nav-svg" :class="{ 'is-inline': inline }" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <template v-if="name === 'grid'">
      <rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" />
    </template>
    <template v-else-if="name === 'file'">
      <path d="M6 3h8l4 4v14H6z" /><path d="M14 3v4h4" /><path d="M9 12h6M9 16h5" />
    </template>
    <template v-else-if="name === 'list'">
      <path d="M4 5h16M4 12h16M4 19h16" /><circle cx="7" cy="5" r="1" fill="currentColor" stroke="none" />
      <circle cx="7" cy="12" r="1" fill="currentColor" stroke="none" /><circle cx="7" cy="19" r="1" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'search'">
      <circle cx="10.5" cy="10.5" r="6.5" /><path d="M15.5 15.5L21 21" />
    </template>
    <template v-else-if="name === 'flag'">
      <path d="M5 21V4" /><path d="M5 5h11l-2 3.5L16 12H5" />
    </template>
    <template v-else-if="name === 'clipboard'">
      <rect x="5" y="4" width="14" height="17" rx="2" /><path d="M9 4V2h6v2" /><path d="M9 11h6M9 15h6" />
    </template>
    <template v-else-if="name === 'transfer'">
      <path d="M8 4v16M8 4L5 7M8 4l3 3" /><path d="M16 20V4M16 20l-3-3M16 20l3-3" />
    </template>
    <template v-else-if="name === 'clock'">
      <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.5 2" />
    </template>
    <template v-else-if="name === 'layers'">
      <path d="M12 3L21 8l-9 5-9-5 9-5z" /><path d="M3 13l9 5 9-5" />
    </template>
    <template v-else-if="name === 'logs'">
      <path d="M4 6h16M4 11h16M4 16h11M4 21h8" />
    </template>
    <template v-else-if="name === 'info'">
      <circle cx="12" cy="12" r="9" /><path d="M12 11v6" /><circle cx="12" cy="7.5" r=".8" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'users'">
      <circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6" />
      <circle cx="17" cy="9.5" r="2.5" /><path d="M15.2 15c3.2 0 5.8 2.1 5.8 5" />
    </template>
    <template v-else-if="name === 'warning'">
      <path d="M12 4 2.6 20h18.8L12 4z" /><path d="M12 10v4.4" /><circle cx="12" cy="17.2" r=".9" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'bolt'">
      <path d="M13 2 4.5 13.5H11l-1 8.5L19.5 10H13l0-8z" />
    </template>
    <template v-else-if="name === 'box'">
      <rect x="3" y="4" width="18" height="5" rx="1" /><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9" /><path d="M10 13h4" />
    </template>
    <template v-else-if="name === 'book'">
      <path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H20v17H7.5A2.5 2.5 0 0 0 5 21.5z" /><path d="M5 19a2.5 2.5 0 0 1 2.5-2.5H20" />
    </template>
    <template v-else-if="name === 'sliders'">
      <path d="M4 7h10M18 7h2M4 12h2M10 12h10M4 17h7M15 17h5" /><circle cx="16" cy="7" r="2" /><circle cx="8" cy="12" r="2" /><circle cx="13" cy="17" r="2" />
    </template>
    <template v-else-if="name === 'chevron-down'">
      <path d="m6 9.5 6 6 6-6" />
    </template>
    <template v-else-if="name === 'chevron-right'">
      <path d="m9.5 6 6 6-6 6" />
    </template>
    <template v-else-if="name === 'lock'">
      <rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 018 0v3" />
    </template>
    <template v-else-if="name === 'heart'">
      <path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21.2l7.8-7.7 1-1.1a5.5 5.5 0 0 0 0-7.8z" />
    </template>
    <template v-else>
      <circle cx="12" cy="12" r="8" />
    </template>
  </svg>
</template>

<style scoped>
.nav-svg { width: 17px; height: 17px; display: block; flex: 0 0 17px; }
/* 与文字同行：inline-block 才能跟随文字基线，不会被挤到上一行 */
.nav-svg.is-inline { display: inline-block; width: 14px; height: 14px; flex: 0 0 auto; vertical-align: -2px; }
</style>
