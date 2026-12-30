// ============================================================
// 开源致谢数据（桌面「感谢」页与手机端「感谢」弹层共用同一份）。
// 两类分组字段不同，页面按 g.kind 分支渲染，不要混用：
//   AI 模型组（kind: 'ai'）  → 创始人 / 公司名称 / 协议 / 地址（仓库 + 官网 + 平台用户协议）
//   开源项目组（无 kind）      → 发起人 / 维护人 / 托管机构 / 授权协议 / 仓库地址
// 发起人、维护人取自各项目 package.json 的 author / maintainers 字段、仓库 README
// 的 Credits 段与官网版权声明；协议取自本机 node_modules 内实际安装版本的 license
// 字段（不是 registry 上的最新版）。
// 新增或升级依赖时同步维护这里，避免页面与 package-lock.json 漂移。
// ============================================================

export const OSS_GROUPS = [
  // 放在最前：AI 模型组按「实际使用的型号」写。
  // 型号一旦升级（换版本、换 Flash 变体），协议可能整段变化，必须回到官方仓库核对 LICENSE 原文再改这里。
  {
    key: 'ai',
    kind: 'ai',
    title: 'AI 辅助开发模型',
    desc: '开发过程中实际使用的国产大模型型号；不是本系统的运行时依赖',
    items: [
      {
        name: 'DeepSeek（深度求索）',
        version: 'V4.1 Flash（1214）',
        founder: '梁文锋',
        company: '杭州深度求索人工智能基础技术研究有限公司',
        license: 'MIT；官方API/网页产品适用平台用户协议',
        repo: 'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214',
        site: 'https://www.deepseek.com',
        agreement: 'https://cdn.deepseek.com/policies/zh-CN/deepseek-open-platform-terms-of-service.html'
      },
      {
        name: 'MiniMax（稀宇科技）',
        version: 'M4',
        founder: '闫俊杰',
        company: 'MiniMax Group Inc.（上海稀宇极智科技）',
        license: '权重和许可证尚未发布，官方API/网页产品适用平台用户协议',
        repo: 'https://github.com/MiniMax-AI/MiniMax-M4',
        site: 'https://www.minimaxi.com',
        agreement: 'https://platform.minimaxi.com/protocol/user-agreement'
      },
      {
        name: 'GLM（智谱 AI / Z.ai）',
        version: '5.3',
        founder: '唐杰、张鹏、刘德兵',
        company: '北京智谱华章科技股份有限公司',
        license: '开源权重：GLM5.3 License，官方API/网页产品适用平台用户协议',
        repo: 'https://huggingface.co/zai-org/GLM-5.3',
        site: 'https://www.zhipuai.cn'
      }
    ]
  },
  {
    key: 'direct',
    title: '直接依赖',
    desc: 'package.json 里显式声明、随构建进入产物或直接被服务端 require 的项目',
    items: [
      {
        name: 'Vue 3',
        version: '3.5.45',
        initiator: '尤雨溪（Evan You）',
        maintainer: 'Vue 核心团队（npm 维护者 yyx990803、posva）',
        org: 'GitHub · vuejs（Vue.js 官方组织）',
        license: 'MIT',
        repo: 'https://github.com/vuejs/core'
      },
      {
        name: 'Vite',
        version: '7.3.8',
        initiator: '尤雨溪（Evan You）',
        maintainer: 'Vite 团队（sapphi-red 等）',
        org: 'GitHub · vitejs（VoidZero 提供商业支持）',
        license: 'MIT',
        repo: 'https://github.com/vitejs/vite'
      },
      {
        name: '@vitejs/plugin-vue',
        version: '6.0.11',
        initiator: '尤雨溪（Evan You）',
        maintainer: 'Vite 团队',
        org: 'GitHub · vitejs',
        license: 'MIT',
        repo: 'https://github.com/vitejs/vite-plugin-vue'
      },
      {
        name: 'pg（node-postgres）',
        version: '8.23.1',
        initiator: 'Brian Carlson',
        maintainer: 'node-postgres 团队',
        org: 'GitHub · brianc',
        license: 'MIT',
        repo: 'https://github.com/brianc/node-postgres'
      },
      {
        name: 'fflate',
        version: '0.8.4',
        initiator: 'Arjun Barrett（GitHub: 101arrowz）',
        maintainer: 'Arjun Barrett',
        org: 'GitHub · 101arrowz',
        license: 'MIT',
        repo: 'https://github.com/101arrowz/fflate'
      },
      {
        name: 'SheetJS（xlsx 社区版）',
        version: '0.20.3',
        initiator: 'SheetJS LLC（2012 年成立）',
        maintainer: 'SheetJS 团队（npm 账号 sheetjs）',
        org: '自建 Git 服务 git.sheetjs.com',
        license: 'Apache-2.0',
        repo: 'https://git.sheetjs.com/SheetJS/sheetjs'
      },
      {
        name: 'Fontsource（@fontsource/* 字体打包）',
        version: '5.3.x',
        initiator: 'Ayuhito',
        maintainer: 'ayuhito、lotusdevshack（DecliningLotus）、jwr1',
        org: 'GitHub · fontsource',
        license: '打包代码 MIT（字体本体各自 OFL）',
        repo: 'https://github.com/fontsource/font-files'
      }
    ]
  },
  {
    key: 'fonts',
    title: '字体',
    desc: '全部自托管，不依赖运行时外网字体服务',
    items: [
      {
        name: 'Inter（可变字体）',
        initiator: 'Rasmus Andersson（rsms）',
        maintainer: 'Rasmus Andersson',
        org: 'GitHub · rsms',
        license: 'SIL OFL 1.1',
        repo: 'https://github.com/rsms/inter'
      },
      {
        name: 'Instrument Serif',
        initiator: 'Rodrigo Fuenzalida（设计）',
        maintainer: 'Jordan Egstad、JD Hooge、Jack De Caluwé（指导）',
        org: 'GitHub · Instrument（Instrument 设计公司）',
        license: 'SIL OFL 1.1',
        repo: 'https://github.com/Instrument/instrument-serif'
      },
      {
        name: 'JetBrains Mono',
        initiator: 'Philipp Nurullin（字体设计）',
        maintainer: 'Konstantin Bulenkov（团队负责人）',
        org: 'GitHub · JetBrains',
        license: 'SIL OFL 1.1（源码 Apache-2.0）',
        repo: 'https://github.com/JetBrains/JetBrainsMono'
      },
      {
        name: 'Noto Serif SC（思源宋体）',
        initiator: 'Google 与 Adobe（主设计：西塚涼子）',
        maintainer: 'notofonts 社区',
        org: 'GitHub · notofonts',
        license: 'SIL OFL 1.1',
        repo: 'https://github.com/notofonts/noto-cjk'
      },
      {
        name: 'Google Sans Flex',
        initiator: 'Google（与 Font Bureau、Pathfinders 合作）',
        maintainer: 'Google 字体团队',
        org: 'GitHub · googlefonts',
        license: 'SIL OFL 1.1',
        repo: 'https://github.com/googlefonts/googlesans-flex'
      }
    ]
  },
  {
    key: 'transitive',
    title: '构建链与间接依赖',
    desc: '由 Vite / Vue / pg 带入，只在构建期或驱动层使用',
    items: [
      {
        name: 'esbuild',
        version: '0.28.2',
        initiator: 'Evan Wallace（evanw）',
        maintainer: 'Evan Wallace',
        org: 'GitHub · evanw',
        license: 'MIT',
        repo: 'https://github.com/evanw/esbuild'
      },
      {
        name: 'Rollup',
        version: '4.68.3',
        initiator: 'Rich Harris',
        maintainer: 'Rollup 团队（npm 维护者 rich_harris、victorystick、lukastaegert、trysound）',
        org: 'GitHub · rollup',
        license: 'MIT',
        repo: 'https://github.com/rollup/rollup'
      },
      {
        name: 'PostCSS',
        version: '8.5.33',
        initiator: 'Andrey Sitnik',
        maintainer: 'Andrey Sitnik 与 PostCSS 团队',
        org: 'GitHub · postcss',
        license: 'MIT',
        repo: 'https://github.com/postcss/postcss'
      },
      {
        name: 'nanoid',
        version: '3.3.20',
        initiator: 'Andrey Sitnik',
        maintainer: 'Andrey Sitnik',
        org: 'GitHub · ai',
        license: 'MIT',
        repo: 'https://github.com/ai/nanoid'
      },
      {
        name: 'magic-string',
        version: '0.30.21',
        initiator: 'Rich Harris',
        maintainer: 'Rich Harris',
        org: 'GitHub · Rich-Harris',
        license: 'MIT',
        repo: 'https://github.com/Rich-Harris/magic-string'
      },
      {
        name: 'estree-walker',
        version: '2.0.2',
        initiator: 'Rich Harris',
        maintainer: 'Rich Harris',
        org: 'GitHub · Rich-Harris',
        license: 'MIT',
        repo: 'https://github.com/Rich-Harris/estree-walker'
      },
      {
        name: 'Babel（@babel/parser、types 等）',
        version: '7.29.x',
        initiator: 'Babel 团队',
        maintainer: 'Babel 团队（babel.dev/team）',
        org: 'GitHub · babel',
        license: 'MIT',
        repo: 'https://github.com/babel/babel'
      },
      {
        name: '@jridgewell/sourcemap-codec',
        version: '1.6.0',
        initiator: 'Justin Ridgewell',
        maintainer: 'Justin Ridgewell',
        org: 'GitHub · jridgewell',
        license: 'MIT',
        repo: 'https://github.com/jridgewell/sourcemaps'
      },
      {
        name: 'tinyglobby',
        version: '0.2.17',
        initiator: 'Superchupu（Madeline）',
        maintainer: 'Superchupu',
        org: 'GitHub · SuperchupuDev',
        license: 'MIT',
        repo: 'https://github.com/SuperchupuDev/tinyglobby'
      },
      {
        name: 'fdir',
        version: '6.5.0',
        initiator: 'thecodrr',
        maintainer: 'thecodrr',
        org: 'GitHub · thecodrr',
        license: 'MIT',
        repo: 'https://github.com/thecodrr/fdir'
      },
      {
        name: 'picomatch',
        version: '4.0.7',
        initiator: 'Jon Schlinkert',
        maintainer: 'Jon Schlinkert',
        org: 'GitHub · micromatch',
        license: 'MIT',
        repo: 'https://github.com/micromatch/picomatch'
      },
      {
        name: 'picocolors',
        version: '1.1.1',
        initiator: 'Alexey Raspopov',
        maintainer: 'Alexey Raspopov',
        org: 'GitHub · alexeyraspopov',
        license: 'ISC',
        repo: 'https://github.com/alexeyraspopov/picocolors'
      },
      {
        name: 'source-map-js',
        version: '1.2.2',
        initiator: 'Valentin Semirulnik',
        maintainer: 'Valentin Semirulnik',
        org: 'GitHub · 7rulnik',
        license: 'BSD-3-Clause',
        repo: 'https://github.com/7rulnik/source-map-js'
      },
      {
        name: 'entities',
        version: '7.0.1',
        initiator: 'Felix Boehm',
        maintainer: 'Felix Boehm',
        org: 'GitHub · fb55',
        license: 'BSD-2-Clause',
        repo: 'https://github.com/fb55/entities'
      },
      {
        name: 'csstype',
        version: '3.2.3',
        initiator: 'Fredrik Nicol',
        maintainer: 'Fredrik Nicol',
        org: 'GitHub · frenic',
        license: 'MIT',
        repo: 'https://github.com/frenic/csstype'
      },
      {
        name: 'pg 生态子包（pg-pool / pg-protocol / pg-types / pg-cloudflare / pg-connection-string）',
        initiator: 'Brian Carlson',
        maintainer: 'Brian Carlson、Blaine Bublitz',
        org: 'GitHub · brianc',
        license: 'MIT',
        repo: 'https://github.com/brianc/node-postgres'
      },
      {
        name: 'pgpass',
        version: '1.0.5',
        initiator: 'Hannes Hörl',
        maintainer: 'Hannes Hörl',
        org: 'GitHub · hoegaarden',
        license: 'MIT',
        repo: 'https://github.com/hoegaarden/pgpass'
      },
      {
        name: 'pg-int8',
        version: '1.0.1',
        initiator: '包内未署名',
        maintainer: '包内未署名',
        org: 'GitHub · charmander',
        license: 'ISC',
        repo: 'https://github.com/charmander/pg-int8'
      },
      {
        name: 'postgres-array / -bytea / -date / -interval',
        initiator: 'Ben Drucker',
        maintainer: 'Ben Drucker',
        org: 'GitHub · bendrucker',
        license: 'MIT',
        repo: 'https://github.com/bendrucker/postgres-array'
      },
      {
        name: 'split2',
        version: '4.2.0',
        initiator: 'Matteo Collina',
        maintainer: 'Matteo Collina',
        org: 'GitHub · mcollina',
        license: 'ISC',
        repo: 'https://github.com/mcollina/split2'
      },
      {
        name: 'xtend',
        version: '4.0.2',
        initiator: 'Raynos',
        maintainer: 'Raynos',
        org: 'GitHub · Raynos',
        license: 'MIT',
        repo: 'https://github.com/Raynos/xtend'
      },
      {
        name: '@rolldown/pluginutils',
        version: '1.1.1',
        initiator: 'Rolldown 团队',
        maintainer: 'Rolldown 团队',
        org: 'GitHub · rolldown',
        license: 'MIT',
        repo: 'https://github.com/rolldown/plugins'
      },
      {
        name: '@types/estree',
        version: '1.0.10',
        initiator: 'DefinitelyTyped 社区',
        maintainer: 'DefinitelyTyped 社区',
        org: 'GitHub · DefinitelyTyped',
        license: 'MIT',
        repo: 'https://github.com/DefinitelyTyped/DefinitelyTyped'
      },
      {
        name: 'fsevents（仅 macOS 可选依赖）',
        initiator: 'Philipp Dunkel',
        maintainer: 'Philipp Dunkel、Ben Noordhuis、Elan Shankar、Miroslav Bajtoš、Paul Miller',
        org: 'GitHub · fsevents',
        license: 'MIT',
        repo: 'https://github.com/fsevents/fsevents'
      }
    ]
  },
  {
    key: 'platform',
    title: '运行环境与平台',
    desc: '不随代码分发，但生产部署与安卓打包直接依赖',
    items: [
      {
        name: 'Node.js',
        initiator: 'Ryan Dahl',
        maintainer: 'Node.js 社区',
        org: 'OpenJS Foundation / GitHub · nodejs',
        license: 'MIT',
        repo: 'https://github.com/nodejs/node'
      },
      {
        name: 'PostgreSQL',
        initiator: 'Michael Stonebraker（加州大学伯克利分校）',
        maintainer: 'PostgreSQL Global Development Group',
        org: 'GitHub · postgres（git.postgresql.org）',
        license: 'PostgreSQL License（类 BSD/MIT）',
        repo: 'https://github.com/postgres/postgres'
      },
      {
        name: 'Nginx',
        initiator: 'Igor Sysoev',
        maintainer: 'NGINX, Inc.（F5）',
        org: 'GitHub · nginx（nginx.org）',
        license: '2-clause BSD',
        repo: 'https://github.com/nginx/nginx'
      },
      {
        name: 'Android SDK build-tools 与 AOSP（aapt2 / d8 / zipalign / apksigner / android.jar）',
        initiator: 'Google',
        maintainer: 'Google 与 AOSP 社区',
        org: 'android.googlesource.com',
        license: 'Apache-2.0',
        repo: 'https://android.googlesource.com/platform/build'
      },
      {
        name: 'OpenJDK',
        initiator: 'Sun Microsystems（James Gosling 主导）',
        maintainer: 'Oracle 与 OpenJDK 社区',
        org: 'GitHub · openjdk',
        license: 'GPLv2 + Classpath Exception',
        repo: 'https://github.com/openjdk/jdk'
      },
      {
        name: 'Python',
        initiator: 'Guido van Rossum',
        maintainer: 'Python Software Foundation 与核心开发者',
        org: 'GitHub · python',
        license: 'PSF License v2',
        repo: 'https://github.com/python/cpython'
      }
    ]
  }
]

// 开源项目与 AI 模型分开计数：页面文案不能把模型服务说成「本系统依赖的开源项目」。
export const OSS_TOTAL = OSS_GROUPS.filter(g => g.kind !== 'ai').reduce((n, g) => n + g.items.length, 0)
export const AI_TOTAL = OSS_GROUPS.filter(g => g.kind === 'ai').reduce((n, g) => n + g.items.length, 0)
