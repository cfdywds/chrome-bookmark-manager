<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/logo-horizontal-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/readme/logo-horizontal-light.svg">
  <img src="docs/images/readme/logo-horizontal-light.svg" width="420" alt="书签管家 Bookmark Manager logo">
</picture>

**零构建的 Chrome / Edge 原生书签管理扩展 — 宽屏工作台、拼音秒搜、健康体检与隐私优先 AI 打标。**

简体中文 · [更新日志](CHANGELOG.md) · [架构设计](DESIGN.md) · [安全边界](SECURITY.md) · [同步与发布](docs/release/chrome-web-store.md) · [问题反馈](https://github.com/cfdywds/chrome-bookmark-manager/issues)

<a href="manifest.json"><img src="https://img.shields.io/badge/version-1.1.0-2563EB" alt="版本 1.1.0"></a>
<img src="https://img.shields.io/badge/browser-Chrome%20%7C%20Edge%20114%2B-0EA5E9" alt="支持 Chrome 与 Microsoft Edge 114+">
<a href="manifest.json"><img src="https://img.shields.io/badge/architecture-MV3%20%C2%B7%20Zero--Build%20JS-06B6D4" alt="Manifest V3 零构建原生 JS"></a>
<a href=".github/workflows/ci.yml"><img src="https://img.shields.io/badge/CI-GitHub%20Actions-2088ff?logo=githubactions&amp;logoColor=white" alt="CI 工作流配置"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-8B5CF6" alt="MIT 许可证"></a>

<br><br>

<a href="#快速安装"><img src="docs/images/readme/download-chrome.svg" height="56" alt="安装 Chrome 扩展"></a>
<a href="#快速安装"><img src="docs/images/readme/download-edge.svg" height="56" alt="安装 Microsoft Edge 扩展"></a>
<a href="https://github.com/cfdywds/chrome-bookmark-manager/releases"><img src="docs/images/readme/download-release.svg" height="56" alt="下载 Release ZIP 离线包"></a>

<sub>当前版本 1.1.0 · <a href="https://github.com/cfdywds/chrome-bookmark-manager/releases">全部安装包</a> · <a href="docs/images/readme/intro-30s.mp4">30 秒产品介绍视频</a> · <a href="docs/release/chrome-web-store.md#本地同步">本地同步说明</a> · <a href="CONTRIBUTING.md">参与贡献</a></sub>

</div>

<br>

<div align="center">
  <!-- GitHub 原生带声音内联播放升级提示：将 docs/images/readme/intro-30s.mp4 拖入 GitHub Issue 获取 https://github.com/user-attachments/assets/... 链接，直接粘贴一行替换下方区域即可 -->
  <a href="docs/images/readme/intro-30s.mp4" title="点击观看 30 秒带配音产品介绍视频">
    <img src="docs/images/readme/demo.gif" width="960" alt="书签管家 30 秒演示视频与交互动图：宽屏三栏工作台、拼音简拼秒搜、紧凑列表、健康体检与深色模式">
  </a>
  <br>
  <sub>🎬 <a href="docs/images/readme/intro-30s.mp4"><strong>观看 30 秒带配音完整介绍视频（1080p · 4.0 MB）</strong></a> · 点击上方演示画面或展开下方播放器即可观看</sub>
</div>

<details>
<summary>🎬 内联视频播放器（本地 Markdown / 支持 HTML5 平台直接播放）</summary>
<br>
<div align="center">
  <video src="docs/images/readme/intro-30s.mp4" controls poster="docs/images/readme/preview-light.png" width="960">
    当前平台不支持内联播放，请<a href="docs/images/readme/intro-30s.mp4">点击这里查看 30 秒介绍视频</a>。
  </video>
</div>
</details>

<details>
<summary>查看浅色 / 深色双主题高清界面静态预览</summary>
<br>
<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/preview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/readme/preview-light.png">
    <img src="docs/images/readme/preview-light.png" width="960" alt="书签管家宽屏三栏新标签页与侧边栏概览高清预览">
  </picture>
</div>
</details>

> **设计理念**
>
> 浏览器收藏夹本该是随手即得的个人知识底座，却总在层层嵌套的目录、重复链接和陈年 404 里慢慢失控。我们选择纯原生 JavaScript 与 Manifest V3 零构建架构，以统一设计 Token 雕琢浅深双主题与安静的呼吸感——把宽屏三栏工作台、免切输入法的拼音秒搜、克制防误杀的健康体检与数据留在本地的隐私边界，自然地放回每天打开的浏览器。

## 核心能力

### 🧭 宽屏工作台 & 拼音毫秒快搜

宽屏下自动展开左侧**目录树与快捷键速查**、右侧**尘封拾遗、近 12 周收藏热力图与健康概览**；支持卡片视图与 **28px 高密度紧凑列表**一键切换。内置零依赖中文拼音引擎，免切换输入法直接敲 `blbl` 即可毫秒定位，配合 `#标签` 筛选、多搜索引擎（Google / Bing / 百度 / DuckDuckGo）及全局 `Alt+S` 快捷收藏，全程支持键盘流操作。

<div align="center">
  <img src="docs/images/readme/feat-search.gif" width="840" alt="宽屏三栏工作台、拼音简拼秒搜、28px 紧凑列表与目录树直达筛选演示">
</div>

---

### 🩺 高置信健康体检 & 一站清理

内置并发限流**书签健康体检医生**，仅对确诊的 `404 / 410` 标记为失效死链，对超时、内网及海外受限站点自动隔离保护、杜绝误杀。侧边栏常驻**失效体检、精确去重、空文件夹清理、ID+URL 双键防漂移隐藏视图与 30 天可恢复回收站**，清理全程支持撤销与一键还原。

<div align="center">
  <img src="docs/images/readme/feat-health.gif" width="840" alt="高置信健康体检并发探测、重复书签去重与 30 天回收站演示">
</div>

---

### 🤖 智能标签云 & 隐私优先 AI 打标

按「域名规则 → 平台预设 → 标题/路径 → 主题关键词 → AI 补充」确定性优先管线执行，支持固定标签池收敛、同址书签标签同步与拖拽目录整理。可选接入 OpenAI、DeepSeek、Grok、Groq、Gemini、Ollama 与任意兼容服务，支持 **AI 一键初始化固定标签池** 与断点续打；请求仅发送标题与去参数路径，自动拦截登录、凭据与金融类高敏网址。

<div align="center">
  <img src="docs/images/readme/feat-ai-tags.gif" width="840" alt="多维标签云整理、文件夹视角切换与隐私优先 AI 打标配置演示">
</div>

---

### 🔄 三档模式、双主题 & 原生跨端同步

新标签页支持「**完整工作台 / 极简居中搜索 / 关闭接管**」三档自由切换，全站由单一 Design Token 驱动浅/深双主题无死角适配。可选借助 **Chrome 原生书签分片同步**跨设备同步标签、隐藏状态与规则（无需商店账号或固定扩展 ID），同时支持工业标准 **Netscape HTML 无损导入导出**（兼容 Chrome / Edge / Firefox / Safari / Arc）与紧凑 V4 JSON 备份。

<div align="center">
  <img src="docs/images/readme/feat-modes-sync.gif" width="840" alt="三档新标签页模式切换、浅深双主题适配与原生跨端同步配置演示">
</div>

## 快速安装

需要 **Chrome** 或 **Microsoft Edge 114 及以上版本**，零构建产物，下载即可加载，无需商店开发者账号。

**方式一：从 Release 下载离线包（推荐）**

前往 [GitHub Releases](https://github.com/cfdywds/chrome-bookmark-manager/releases) 下载最新 `bookmark-manager-x.y.z.zip` 并解压。

**方式二：克隆源码仓库**

```sh
git clone https://github.com/cfdywds/chrome-bookmark-manager.git
```

**加载到浏览器：**

1. 打开 `chrome://extensions/`（Edge 为 `edge://extensions/`），开启右上角「**开发者模式**」。
2. 点击「**加载已解压的扩展程序**」，选择解压目录或项目根目录。
3. 在浏览器工具栏点击「**书签管家**」图标即可唤起侧边栏，新建标签页即刻体验工作台。

> 更新版本时直接替换目录并在扩展卡片点击「重新加载」，本地数据与同步配置均会保留。项目亦提供可选的 [Native Updater](native-updater/)（多源并发竞速 + SHA-256 校验原地热更新）。

## 性能

在包含 **5,000 条中英文混合书签、50 个分类目录与空文件夹** 的合成书签库中，直接运行扩展核心引擎（`js/lib.js` + `js/analyzer.js`）测量各关键路径耗时：

| 场景 | P50 耗时 | P95 耗时 | 说明 |
| --- | ---: | ---: | --- |
| 🏷️ 标签哈希索引筛选（`#开发`） | **< 0.01 ms** | **< 0.01 ms** | `visibleTagItemsByName` 预构建索引，O(1) 直出 2,500 条 |
| 🤖 本地多级规则自动打标（单条） | **0.17 ms** | **0.42 ms** | 域名规则 + 平台预设 + 词典匹配，无网络 I/O |
| 🔍 拼音简拼全库检索（`blbl`） | **2.76 ms** | **86.13 ms** | 5,000 条中命中 417 条，远低于单帧预算 |
| 🔗 全库 URL 规范化（5,000 条） | **36.42 ms** | **61.18 ms** | 统一去锚点、规整路径用于去重与同址标签收敛 |
| ⚡ 首屏轻量分析（`light` 模式） | **64.16 ms** | **117.00 ms** | 仅提取 host/key，跳过全量正则，分片让出主线程 |
| 🌳 全量分析 + 去重 + 空夹检测 | **212.79 ms** | **457.03 ms** | 12 ms 帧预算分片执行，不阻塞 UI 交互 |

> 60 Hz 显示器单帧预算为 **16.6 ms**（120 Hz 为 **8.3 ms**）。新标签页渲染同步启用首屏快照直出与 36 张视口切片，保障千级书签下依然跟手顺滑。

<details>
<summary>测试环境与测量口径</summary>

- **运行环境**：Windows + Node.js `v22.19.0`，零第三方运行时依赖，直接通过 `vm` 沙箱加载 `js/constants.js`、`js/rules-data.js`、`js/lib.js`、`js/analyzer.js`。
- **数据集规模**：5,000 条中英文真实格式书签（含哔哩哔哩、GitHub、MDN、DeepSeek 等 12 类站点轮播），分布于 50 个分类目录 + 2 个空目录。
- **统计口径**：预热后执行 15～100 轮取 P50 / P95；仅度量核心 JS 引擎 CPU 耗时，不包含浏览器 DOM 光栅化与磁盘 I/O。

</details>

## 数据、同步与隐私边界

| 数据维度 | 存储与流向 | 安全保障 |
| --- | --- | --- |
| **本地书签与配置** | 书签、标签、隐藏状态、回收站与规则默认仅保存在本机 | 仅接受 `http(s)` URL，文本渲染全量转义防 XSS |
| **标签原生同步（可选）** | 将标签、隐藏状态、固定标签池和自定义标签规则写入 Chrome「其他书签」受保护目录，随 Google 账号书签同步 | 分片 + 头指针抗乱序；**不同步**书签标题、API Key、LLM 配置与回收站 |
| **AI 智能打标（可选）** | 仅发送书签标题及去除 `query / fragment` 后的域名与路径 | 自动拦截登录入口、凭据参数、金融与钱包高敏网址；按域名动态申请可选主机权限 |
| **备份与跨端迁移** | 支持紧凑 V4 JSON 备份与标准 Netscape HTML 双向导入导出 | **备份不包含 API Key** 与模型端点；恢复默认按完整 URL 合并标签，不静默删数据 |

详细同步排查步骤见 [本地同步说明](docs/release/chrome-web-store.md#本地同步)，完整安全边界与漏洞上报见 [SECURITY.md](SECURITY.md)。

## 开发与发布

扩展采用零构建架构，修改代码后在 `chrome://extensions/` 点击「重新加载」即刻生效。开发与 CI 环境基于 Node.js 20+：

```sh
npm install
npm test          # 运行 Vitest 单元测试套件
npm run lint      # ESLint 静态检查
npm run check:sync # 校验原生同步契约
```

发布新版本时更新 `CHANGELOG.md` 后运行 `npm run release -- <version> --push`，GitHub Actions 将自动校验版本一致性、执行测试并构建扩展 ZIP、各平台原生更新助手与 `gh-pages` 更新元数据（亦支持可选发布至 Chrome Web Store）。详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [发布说明](docs/release/chrome-web-store.md#github-release-自动发布与在线更新元数据)。

## Star History

<a href="https://www.star-history.com/?repos=cfdywds%2Fchrome-bookmark-manager&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=cfdywds/chrome-bookmark-manager&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=cfdywds/chrome-bookmark-manager&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=cfdywds/chrome-bookmark-manager&type=date&legend=top-left" />
 </picture>
</a>

## 致谢与许可证

如果你觉得「书签管家」对日常效率有帮助，欢迎点一颗 ⭐ Star 或通过 [Issues](https://github.com/cfdywds/chrome-bookmark-manager/issues) 提出建议；参与协作请查阅 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [DESIGN.md](DESIGN.md)。

本项目基于 [MIT License](LICENSE) 开源。
