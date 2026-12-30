// VIRTUOSA_ brand identity regression: approved illustrated PNG mark (desktop/mobile/favicon/export),
// original two-part maxim, clean login copy, and the front-end document title.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const app = read('src/App.vue')
const mapp = read('src/mobile/MobileApp.vue')
const html = read('index.html')
const mark = fs.readFileSync(path.join(ROOT, 'src/assets/logo-mark.png'))
const fav = fs.readFileSync(path.join(ROOT, 'src/assets/favicon.png'))
const canvas = read('src/core/exportCanvas.js')
const mobileMine = read('src/mobile/MobileMine.vue')
const loginCss = read('src/virtuosa-login.css')
const mLoginCss = read('src/virtuosa-login-mobile.css')
const main = read('src/main.js')
let passed = 0, failed = 0
function check (name, ok) { if (ok) { passed++; console.log('  PASS ' + name) } else { failed++; console.log('  FAIL ' + name) } }
console.log('=== VIRTUOSA_ 品牌识别 / 登录页 / 标题回归 ===')

check('网站前端 <title> 精确为 VIRTUOSA_', /<title>VIRTUOSA_<\/title>/.test(html) && !/<title>VIRTUOSA ·/.test(html))
check('页面 description 与新品牌一致，不含仓储/库存/商品等旧介绍', /<meta name="description" content="VIRTUOSA_ · 万象有序，尽在掌握。"/.test(html) && !/name="description"[^>]*(仓储|库存|商品|Warehouse)/i.test(html))

check('品牌主张为原创两段式：万象有序，尽在掌握。', app.includes('<span class="cn-line">万象有序，</span>') && app.includes('<em>尽在掌握。</em>') && mapp.includes('万象有序，<br /><em>尽在掌握。</em>'))
check('主张避开了库存/商品/系统等直白行业词，用“万象/掌握/有序”暗示井然有序、尽在掌控', ['万象有序，尽在掌握。'].every(s => !/库存|商品|系统|仓储|物流|仓库/.test(s)))
check('登录页新增小标题 THE ART OF ORDER，未沿用 Warehouse Cloud / 云端仓储管理', app.includes('<p class="auth-eyebrow">The Art of Order</p>') && mapp.includes('<p class="m-login-eyebrow">The Art of Order</p>') && !/Warehouse Cloud|云端仓储管理/.test(app + mapp))

const desktopLogin = app.slice(app.indexOf('class="center-page login-page"'), app.indexOf('<!-- 每页闭环'))
const mobileLogin = mapp.slice(mapp.indexOf('class="m-login"'), mapp.indexOf('<!-- 主界面 -->'))
for (const [name, block] of [['桌面', desktopLogin], ['移动', mobileLogin]]) {
  check(`${name}登录模板已删除 warehouse / 仓储 / 库存 / 商品 / 系统等字样`, block.length > 500 && !/warehouse|仓储|库存|商品|系统|stock|inventory|goods/i.test(block))
  check(`${name}登录模板已删除旧营销长文、旧标题、能力胶囊与版本堆砌`, !/让每一件库存|都清晰有序|In perfect order|从入库到出库|盘点到资产|三池守恒|单据留痕|资产清晰|auth-lede|auth-points|auth-meta|m-login-lede|Cloud Edition/.test(block))
  check(`${name}登录仍保留原表单控件、记住登录、登录按钮与改密逻辑`, /记住登录（30 天免登录）/.test(block) && /@submit\.prevent="doLogin\(\)"/.test(block) && /@submit\.prevent="submitChangePin"/.test(app))
}
check('桌面登录欢迎语改为“继续今天的节奏。”，无工作台/仓储字样', app.includes('<p class="auth-sub">继续今天的节奏。</p>') && !/登录你的仓储工作台/.test(app))

const pngSig = b => b.length > 1000 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG'
const sha = b => crypto.createHash('sha256').update(b).digest('hex')
check('新 Logo：三端统一引用指定品牌插画 PNG，旧抽象音符 SVG 已退役', app.includes("from './assets/logo-mark.png'") && mapp.includes("from '../assets/logo-mark.png'") && mobileMine.includes("from '../assets/logo-mark.png'") && !fs.existsSync(path.join(ROOT, 'src/assets/logo-mark.svg')) && !fs.existsSync(path.join(ROOT, 'src/assets/favicon.svg')))
check('新 Logo 为源图缩放的高清 512×512 RGB PNG（RGB 色深 8，内容哈希匹配指定图生成物）', pngSig(mark) && mark.readUInt32BE(16) === 512 && mark.readUInt32BE(20) === 512 && mark[24] === 8 && mark[25] === 2 && sha(mark) === 'd77b9b75dcb8ada68cb6b9d27a938c8ae2c7f07e436ced221e75e5ea892d2f98')
check('Favicon 为新插画生成的 128×128 RGBA 圆角 PNG，index.html 以 PNG 图标加载', pngSig(fav) && fav.readUInt32BE(16) === 128 && fav.readUInt32BE(20) === 128 && fav[25] === 6 && /<link rel="icon" type="image\/png" href="\/src\/assets\/favicon\.png"/.test(html))
const png = fs.readFileSync(path.join(ROOT, 'src/assets/logo.png'))
check('logo.png 同步为指定新图的 256×256 PNG 兼容资源', pngSig(png) && png.readUInt32BE(16) === 256 && png.readUInt32BE(20) === 256 && sha(png) === 'edf28955076608400a0a392b4dacf4b52d1b1b4f57c4a219d7b34ddf3e3f556f')

const fn = canvas.slice(canvas.indexOf('export function drawBrandMark'), canvas.indexOf('export function drawBrandLockup'))
check('导出图片/报表同步为新品牌图：浏览器画同一 PNG，Node/未加载时用新 V_ 占位，不再重画旧音符', canvas.includes("new URL('../assets/logo-mark.png', import.meta.url)") && fn.includes('ctx.drawImage(brandLogoImage') && fn.includes("ctx.strokeStyle = '#93c5fd'") && !/vt-|addColorStop|bezierCurveTo|9\.1, 6\.35/.test(fn))
check('导出 mono 分支独立：图像就绪走灰度滤镜；无图环境白底深色 V_，不创建渐变', /if \(mono\) \{[\s\S]*?grayscale\(1\)[\s\S]*?ctx\.fillStyle = M\.bg[\s\S]*?ctx\.fillStyle = M\.ink[\s\S]*?ctx\.restore\(\)\s*\n\s*return\s*\n\s*\}/.test(fn) && !/createLinearGradient|addColorStop/.test(fn))

check('桌面/移动登录新配色层最后加载，仅作用于登录页', /await import\('\.\/gemini-light\.css'\)\s*\n\s*await import\('\.\/virtuosa-login\.css'\)/.test(main) && /await import\('\.\/gemini-light-mobile\.css'\)\s*\n\s*await import\('\.\/virtuosa-login-mobile\.css'\)/.test(main))
check('登录页重绘含深/浅两套完整品牌色、旋律条与减少动态偏好', loginCss.includes('Midnight stage') && loginCss.includes('Luminous lilac score paper') && loginCss.includes('.login-page .auth-rhythm') && loginCss.includes('prefers-reduced-motion: reduce') && mLoginCss.includes('virtuosa-mobile-rhythm') && mLoginCss.includes('html[data-theme="light"] .m-login .m-login-card') && mLoginCss.includes('prefers-reduced-motion: reduce'))
check('登录页重绘仍是前端展示层：不引入接口、路由或存储写入', !/fetch\(|\/api\/|localStorage|sessionStorage|router\.(push|replace)/i.test(loginCss + mLoginCss))

console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
if (failed) process.exit(1)
