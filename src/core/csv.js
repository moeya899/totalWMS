// CSV 单元格编码：RFC 4180 引号转义之外，先阻断表格软件把用户文本当公式执行。
// 除了 = + - @，还要处理前导空白后再跟公式、以及 Tab/CR/LF 开头的单元格。
export function csvCell (v) {
  let s = String(v ?? '')
  if (/^\s*[=+\-@]/.test(s) || /^[\t\r\n]/.test(s)) s = "'" + s
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

export function ledgerRowsToCsv (header, rows) {
  return '\ufeff' + [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n')
}
