// ==========================================================================
// 导出图片统一视觉主题 · VIRTUOSA / Mistral editorial
// 所有 Canvas 导出（每日报告 / 库存余额 / 合并拣货单 / 盘点核对表）共用这一份
// 字体栈、色彩与几何常量。热敏纸之外的所有 PNG 都必须从这里取色。
// ==========================================================================
export const EXPORT_FONT = '"Inter Variable", "Inter", "PingFang SC", "Microsoft YaHei", sans-serif'
export const EXPORT_DISPLAY_FONT = '"Instrument Serif", "Noto Serif SC", "Songti SC", "STSong", Georgia, serif'
export const EXPORT_MONO_FONT = '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace'

export const EXPORT_COLORS = Object.freeze({
  // Surfaces: warm paper + white cards + cream headers.
  bg: '#fffaeb',
  surface: '#ffffff',
  surfaceWarm: '#fffdf7',
  cream: '#fff8e0',
  creamLight: '#fffaeb',
  creamDeep: '#fff0c2',
  head: '#fff0c2',
  soft: '#fffdf7',
  // Ink & secondary text.
  ink: '#1f1f1f',
  text: '#1f1f1f',
  textSoft: '#3d352c',
  muted: '#69645b',
  mutedWarm: '#69543b',
  zero: '#9b958a',
  // Brand accent & semantic warm colours.
  accent: '#fa520f',
  accentDeep: '#cc3a05',
  sunshine: '#ffb83e',
  sunshineLight: '#ffd06a',
  yellow: '#ffd900',
  red: '#b93210',
  redSoft: '#ffe9dc',
  // Hairlines.
  line: '#e6d5a8',
  grid: '#e1d0a4',
  lineSoft: '#f1e8d2',
  // Badges.
  badgeDark: '#1f1f1f',
  badgeCream: '#fff0c2',
  badgeOrange: '#fa520f'
})

// 落日渐变识别带：与网页 .sunset-stripe 一致，红橙 → 琥珀 → 亮黄 → 奶油。
export const SUNSET_STOPS = Object.freeze([
  [0, '#fa520f'],
  [0.22, '#ff8105'],
  [0.42, '#ffa110'],
  [0.60, '#ffb83e'],
  [0.76, '#ffd900'],
  [0.89, '#ffe295'],
  [1, '#fff8e0']
])

// 暖金主视觉天空：主标题落在奶油 / 芥末黄区域，右侧以琥珀橙收束。
export const MASTHEAD_STOPS = Object.freeze([
  [0, '#fff0c2'],
  [0.34, '#ffe295'],
  [0.63, '#ffd06a'],
  [0.85, '#ffb83e'],
  [1, '#ffa110']
])

// 黑白导出模式（全站所有导出图片统一使用）：只用白底、黑字、中性灰细线，不出现任何彩色或渐变。
// 兼容旧渲染器读取的语义别名（cream/head/red/accent…），全部映射到同一套中性灰阶。
export const EXPORT_MONO = Object.freeze({
  bg: '#ffffff',
  surface: '#ffffff',
  surfaceWarm: '#ffffff',
  cream: '#ffffff',
  creamLight: '#ffffff',
  creamDeep: '#ffffff',
  head: '#ffffff',
  soft: '#ffffff',
  ink: '#111111',
  text: '#111111',
  textSoft: '#222222',
  muted: '#333333',
  mutedWarm: '#222222',
  zero: '#666666',
  accent: '#111111',
  accentDeep: '#111111',
  sunshine: '#555555',
  sunshineLight: '#666666',
  yellow: '#555555',
  red: '#111111',
  redSoft: '#ffffff',
  line: '#222222',
  grid: '#333333',
  lineSoft: '#888888',
  badgeDark: '#111111',
  badgeCream: '#ffffff',
  badgeOrange: '#111111'
})

export const EXPORT_RADIUS = Object.freeze({ button: 8, card: 12, badge: 6, pill: 999 })

/**
 * Canvas 字体串。weight 接受数字或 'bold'；'display' 用编辑感衬线，
 * 'displayItalic' 用 Instrument Serif 斜体，'mono' 用等宽，其余用 Inter。
 */
export function exportFont (size, weight = 400, family = 'sans') {
  const stack = family === 'display' || family === 'displayItalic'
    ? EXPORT_DISPLAY_FONT
    : family === 'mono'
      ? EXPORT_MONO_FONT
      : EXPORT_FONT
  const italic = family === 'displayItalic' ? 'italic ' : ''
  let w = weight
  if (w === true || w === 'bold' || Number(w) >= 700) w = 'bold'
  else if (w === false || w == null || w === '' || Number(w) === 400) w = ''
  else w = String(w)
  return `${italic}${w ? w + ' ' : ''}${size}px ${stack}`
}

// Canvas 不会等待 WebFont 自动下载：首次绘制前显式预热导出用到的字重与字样。
const FONT_SAMPLE = [
  'VIRTUOSA_ WAREHOUSE CLOUD DAILY REPORT Stock Balance Stocktake Checklist Shipment Details INVENTORY BALANCE',
  '每日报告今日出货详情导出时间年月日星期一二三四五六日',
  '一、今日出货详情二、待发货三、库存不足提示四、成品库存日常点数',
  '共家单张项含已隐藏为零件商品未找到模式与库位请在生成窗口里重新选择',
  '暂无已录入未确认的出库单调拨该范围内没有',
  '名称开单日期可用数规格库存已分配数量总库存储存备注类别合计',
  '上块组合内下块其余合并拣货单打印时间模式单独列示全部',
  '库存余额库存池手机导出版本盘点核对表其中成品仓可用数量待入库',
  '冷链饮片果汁箱瓶托袋罐盒 0123456789 ·：，。、（）—…'
].join(' ')

/** 等待导出所需的 Inter / Instrument Serif / Noto Serif SC 字样就绪；动态商品名可放进 extra 一并预热。 */
export async function ensureExportFonts (extra = '') {
  if (typeof document === 'undefined' || !document.fonts?.load) return
  const sample = `${FONT_SAMPLE} ${String(extra || '')}`
  const specs = [
    '400 32px "Instrument Serif"',
    'italic 400 36px "Instrument Serif"',
    '400 40px "Noto Serif SC"',
    '600 23px "Noto Serif SC"',
    '400 13px "Inter Variable"',
    '450 13px "Inter Variable"',
    '500 13px "Inter Variable"',
    '600 13px "Inter Variable"',
    '700 13px "Inter Variable"'
  ]
  try {
    await Promise.all(specs.map(spec => document.fonts.load(spec, sample)))
    await document.fonts.ready
  } catch {}
}
