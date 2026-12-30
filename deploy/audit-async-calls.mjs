// 审计：项目中所有 async 函数的调用点，是否都有 await / Promise.all / return。
import fs from 'node:fs'
const file = process.argv[2]
const src = fs.readFileSync(file, 'utf8')
const lines = src.split('\n')
// 从源码提取所有 async function 名字
const names = new Set()
for (const m of src.matchAll(/async function\s+([\w$]+)\s*\(/g)) names.add(m[1])
for (const m of src.matchAll(/const\s+([\w$]+)\s*=\s*async\s*\(/g)) names.add(m[1])
const FN = new RegExp('\\b(' + [...names].join('|') + ')\\s*\\(', 'g')
const misses = []
lines.forEach((l, i) => {
  if (/^\s*(\/\/|\*|\/\*)/.test(l)) return
  if (/^\s*(export\s+)?async function\s+\w+\s*\(/.test(l)) return // 定义行
  if (/^\s*const\s+\w+\s*=\s*async\s*\(/.test(l)) return
  let m
  FN.lastIndex = 0
  while ((m = FN.exec(l))) {
    if (m.index > 0 && l[m.index - 1] === '.') continue
    const before = l.slice(0, m.index)
    if (/await\s*$/.test(before) || /return\s*$/.test(before)) continue
    if (/=>\s*$/.test(before)) continue
    // .map(asyncFnName) 形式也需 Promise.all，单独列出
    misses.push({ line: i + 1, fn: m[1], text: l.trim().slice(0, 100), map: /\.map\(/.test(before) })
  }
})
console.log(`异步函数调用未 await ${misses.length} 处`)
misses.forEach(x => console.log(`  L${x.line} [${x.fn}]${x.map ? ' (map内)' : ''} ${x.text}`))
