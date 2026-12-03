# 邮简 AI（EmailUnion）

> 一个侧栏，读遍 QQ / 163 / 126 / 腾讯企业邮 / Gmail / Outlook —— 多邮箱 API 直连、收件箱分组整理、安全排版阅读与 AI 智能总结。

零构建、零第三方运行期依赖的 Chromium Manifest V3 侧边栏扩展（支持 Chrome / Edge / Brave 等支持 Side Panel API 的浏览器）。全量采用官方 REST API 或标准 IMAP/TLS 直连，不注入网页脚本，数据仅存储在本地浏览器中。

*A zero-build Manifest V3 Chromium side panel for multi-mailbox triage, sanitized HTML reading (with images & clickable links), and AI email summarization.*

---

## 目录

- [特性速览](#特性速览)
- [架构与邮箱接入方式](#架构与邮箱接入方式)
- [快速开始](#快速开始)
- [详细配置指南](#详细配置指南)
- [界面指南与快捷键](#界面指南与快捷键)
- [常见报错对照与排错清单](#常见报错对照与排错清单)
- [开发、目录结构与测试](#开发目录结构与测试)
- [隐私与安全](#隐私与安全)
- [已知限制](#已知限制)
- [许可证](#许可证)

---

## 特性速览

| 能力 | 说明 |
|---|---|
| **邮件整理（默认首页）** | 支持「总览」与「邮箱分组」双视图切换，接入多邮箱自动生成独立分组卡片；可自由勾选本次要拉取的邮箱 API，未勾选的邮箱沿用上次本地缓存、不向邮件服务器发送请求；「共 N 封 / 未读 / 重要/紧急 / 推广订阅」均可点击筛选；每页 `30 / 50 / 100` 封 + 「加载更多」分页；AI 批量归类 |
| **定时自动拉取** | 支持开启/关闭与自定义间隔（最小 `10` 分钟，默认 `15` 分钟，上限 `1440` 分钟，提供 `10 / 30 / 60` 分钟快捷预设），由 `chrome.alarms` 与面板定时器协同触发，静默刷新且保留当前分组与筛选状态 |
| **原文阅读** | 经 `sanitizeEmailHtml` 白名单安全清洗排版；支持显示 `http/https` 与内嵌 `cid:` / 常见格式位图图片（自动拦截 SVG、`<=2×2` 追踪像素并启用 `no-referrer`）；保留可点击 `<a href>` 与纯文本链接自动识别；支持去引用、高亮重点（日期/金额/验证码/URL）、`12px–22px` 字号、三套阅读背景（纯净白 / 护眼米黄 / 夜间深色）、正文翻译与复制纯文本 |
| **智能总结与追问** | 精简速览 / 深度拆解 / 中英互译 / 待办提取四种模式；输出核心要点（含分类与优先级徽章、支持复制总结）与可勾选待办及截止时间；支持多轮上下文追问（含「关键日期 / 起草回复 / 核查风险」快捷提问）；支持本地「归档」与服务端「邮箱归档」 |
| **归档库与跨邮件待办** | 本地归档库支持关键词检索、按分类与优先级筛选、编辑个人备注与导出 JSON；「全部待办」页自动聚合所有已归档邮件中的待办事项并持久化勾选状态 |
| **AI 双引擎与缓存** | 默认内置离线本地分析引擎（零费用、无需 API Key）；也可接流式 OpenAI 兼容 API（内置 DeepSeek、OpenAI、通义千问、Kimi、智谱 GLM、硅基流动、Ollama 本地模型与自定义端点预设）；内置最近 50 封邮件的 LRU 总结缓存 |

---

## 架构与邮箱接入方式

```
┌─────────────────────────────────────────────────────────────────────────┐
│                    Chromium Side Panel (src/sidepanel/)                 │
│          邮件整理 · 原文阅读 · 智能总结 · 多邮箱分组 · 设置抽屉           │
└──────────────────────────┬──────────────────────────┬───────────────────┘
                           │                          │
          OAuth2 (PKCE) / REST HTTPS        chrome.runtime / Native Messaging
                           ▼                          ▼
┌─────────────────────────────────┐     ┌─────────────────────────────────┐
│ Gmail REST API / MS Graph API   │     │ Service Worker (background)     │
│ - chrome.identity 授权          │     │ - chrome.alarms 定时拉取调度    │
│ - 浏览器直连换取与自动续期 Token │     │ - 复用 Native Port              │
│ - 遇 AADSTS90023 自动回退本地服务│     └────────────────┬────────────────┘
└─────────────────────────────────┘                      │ stdio 帧协议
                                                         ▼
                                        ┌─────────────────────────────────┐
                                        │ 本地 Node 托管宿主 (server/)    │
                                        │ - native-host.mjs (随浏览器启停) │
                                        │ - imap-client.mjs (TLS/证书校验)│
                                        │ - mime-parser.mjs (GBK/RFC2047) │
                                        │ - oauth-token.mjs (无 Origin)   │
                                        └────────────────┬────────────────┘
                                                         │ IMAP over TLS
                                                         ▼
                                        ┌─────────────────────────────────┐
                                        │ QQ / 163 / 126 / 企业邮 / 自建  │
                                        └─────────────────────────────────┘
```

| 邮箱类型 | 协议与鉴权 | 是否需要本地 Node 托管服务 | 说明 |
|---|---|---|---|
| **Gmail** | Gmail REST API + OAuth2 PKCE | 不需要 | 浏览器内直接完成授权、换取与 `refresh_token` 自动续期，也支持手动粘贴 Access Token |
| **Outlook** | Microsoft Graph API + OAuth2 PKCE | 按 Azure 平台类型自动适配 | 默认由浏览器直连兑换 Token；若 Azure 应用注册为「移动和桌面应用程序」并拒绝跨域兑换（`AADSTS90023`），会自动通过本地托管服务完成一次无 `Origin` 头的兑换 |
| **QQ / 163 / 126 / 腾讯企业邮 / 自定义 IMAP** | IMAP4rev1 over TLS + 邮箱授权码 | 需要一次性绑定 | 浏览器扩展沙箱无原生 TCP/TLS Socket 能力，需通过本地 Node 宿主代收并解析 MIME |

> 仅配置 Gmail 或手动 Token 方式连接 Outlook 时，设置页会自动隐藏「本地 IMAP 托管服务」状态卡片，无需运行任何 `.bat` 脚本。只有添加或编辑 IMAP 账号时才会提示绑定托管服务。

---

## 快速开始

### 环境要求

- **浏览器**：Chrome / Edge / Brave `114+`（需支持 Manifest V3 `sidePanel` 与 `identity` API）。
- **Node.js `>= 20.0.0`**（仅在使用 QQ/163/企业邮等 IMAP 邮箱、需要本地服务辅助 Outlook OAuth 兑换、执行打包或运行测试时需要；纯扩展运行期零依赖）。

### 方式一：直接加载源码目录（推荐）

1. 打开浏览器扩展管理页（`chrome://extensions` 或 `edge://extensions`），开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择**项目根目录**（包含 `manifest.json` 的目录）。
3. 点击工具栏的扩展图标、按快捷键 `Alt + Shift + M`，或在任意页面右键选择 **「打开 邮简 AI 邮件侧边栏」** 即可打开侧边栏。

### 方式二：打包便携 ZIP 分发

运行以下命令会在 `dist/` 目录下同时生成两份压缩包：

```bash
npm run pack
```

| 产物文件 | 包含内容 | 适用人群 |
|---|---|---|
| `dist/emailunion-chrome-v1.0.8.zip` | 仅扩展运行必需文件（`manifest.json`、`assets/`、`src/`），全英文路径 | 仅接入 Gmail / Outlook 或不希望压缩包内含中文文件名的用户 |
| `dist/邮简AI-完整版-含IMAP托管服务-v1.0.8.zip` | 扩展文件 + `server/` + `scripts/native-host-setup.mjs` + 启停 `.bat` + `README.md` + `package.json` | 需要同时使用 QQ / 163 / 126 / 企业邮等 IMAP 邮箱的用户 |

解压后同样在浏览器中通过「加载已解压的扩展程序」选中解压后的根目录即可使用。

---

## 详细配置指南

点击侧边栏右上角的 **设置** 按钮，即可在抽屉中配置邮箱账号、AI 引擎与定时拉取参数。

### 1. Outlook（Microsoft Graph API）一键授权

1. **（推荐提前完成）绑定本地托管服务**：若 Azure 平台选择「移动和桌面应用程序」，请先双击项目根目录的 `一键开启浏览器托管服务.bat` 完成一次绑定，以避免跨域 Token 兑换被 `AADSTS90023` 拒绝。
2. 前往 [Azure 应用注册](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) → **新注册**：
   - 「支持的账户类型」选择 **任何组织目录中的账户和个人 Microsoft 账户**（若只用个人账号且不想改应用类型，也可在扩展里将「账号类型」切换为 `consumers`）。
3. 进入新建的应用 → **身份验证** → **添加平台** → 选择 **移动和桌面应用程序**。
4. 回到扩展设置面板，点击 **「复制重定向 URI」**（格式为 `https://<扩展ID>.chromiumapp.org/`，末尾 `/` 不可省略），粘贴到重定向 URI 中并保存。
5. 在同一页面将 **「允许公共客户端流」** 设为 **是**。
6. 复制应用概览页的 **应用程序(客户端) ID** 填入扩展设置的「Azure 客户端 ID」，并在「账号类型」中选择对应租户（`common` 个人 + 工作/学校、`organizations` 仅工作/学校、`consumers` 仅个人），保存设置后点击 **「一键获取 Access Token」**。

> 扩展会先尝试由浏览器直接兑换授权码；当微软返回 `AADSTS90023`（该错误不会消耗一次性授权码）时，会自动切换至本地 Node 托管服务（`server/oauth-token.mjs`）以无 `Origin` 请求头重试一次。展开面板中的「手动粘贴 Access Token」也可直接填入外部获取的 Bearer Token。

### 2. Gmail（Gmail REST API）一键授权

1. 前往 [Google Cloud Console](https://console.cloud.google.com/) 创建或选择项目。
2. **API 和服务 → 库**：搜索并启用 **Gmail API**。
3. **OAuth 权限请求页面（同意屏幕）**：用户类型选 **外部**，并将需要授权的 Gmail 地址加入 **测试用户** 列表。
4. **凭据 → 创建凭据 → OAuth 客户端 ID**：
   - 应用类型选择 **Web 应用**。
   - 点击扩展设置里的 **「复制重定向 URI」**，粘贴到 **已获授权的重定向 URI**（请勿填入「已获授权的 JavaScript 来源」）。
   - 创建完成后记录 **客户端 ID** 与 **客户端密钥**。
5. 将客户端 ID 与客户端密钥填入扩展设置并保存，点击 **「一键获取 Access Token」** 完成登录（若出现「Google 尚未验证此应用」，点击「高级 → 继续前往」）。

> Google「Web 应用」客户端在兑换和刷新令牌时要求携带 `client_secret`，扩展仅将其保存在本地 `chrome.storage.local` 的设置项中，不会上传至任何第三方服务器。

### 3. QQ / 163 / 126 / 腾讯企业邮 / 自定义 IMAP

1. 在对应邮箱网页版设置中开启 **IMAP 服务**，生成并记录 **授权码 / 客户端专用密码**（非邮箱网页登录密码）。
2. 双击项目根目录的 **`一键开启浏览器托管服务.bat`**（或在终端执行 `npm run native:install`）：
   - 脚本会自动扫描本机 Chrome / Edge / Brave / Chromium / Vivaldi 配置目录中已加载的「邮简 AI」扩展 ID，生成启动器并写入当前用户的 `HKCU\Software\...\NativeMessagingHosts\com.maillens.imap_host` 注册表项。
   - 注册完成后**随浏览器按需自动启停**，无后台常驻进程或开机自启脚本，重启电脑后也无需再次运行。
   - 如需彻底移除注册项并终止正在运行的托管进程，双击 **`卸载浏览器托管服务.bat`**（或执行 `npm run native:uninstall`）。
3. 在设置中添加账号，选择对应邮箱预设或自定义 IMAP 服务器与端口（默认 `993`），填入邮箱与授权码，点击「测试连接」并保存。

#### IMAP TLS 证书校验与单账号信任

- 默认启用严格的 TLS 证书链与主机名校验。
- 若自建邮局或内网服务器出现证书过期、自签名或域名不匹配，侧边栏会拦截连接并弹出 **「IMAP 服务器证书不受信任」** 对话框，完整展示校验失败原因、颁发对象（Subject）、颁发者（Issuer）、到期时间与 **SHA-256 指纹**。
- 仅在核对指纹无误后选择「仍然信任并继续」；该信任决定按账号保存在「信任无效 / 自签名证书」开关中，可随时在账号编辑页取消。

### 4. AI 总结引擎与定时自动拉取

- **AI 总结引擎**：
  - 默认使用 **离线本地引擎**，无需网络与 API Key 即可生成摘要、优先级判断、分类与待办提取。
  - 切换到 **大模型流式 API** 可接入兼容 OpenAI Chat Completions 协议的服务；以本地 **Ollama** 为例，选择「Ollama (本地模型)」预设，确认 Base URL 为 `http://localhost:11434/v1`、模型名称（如 `qwen2.5:7b`），API Key 留空即可。
- **定时自动拉取**：
  - 在设置抽屉开启「定时自动重新拉取收件箱」，可自定义间隔时间（严格限制最小 `10` 分钟、最大 `1440` 分钟，默认 `15` 分钟，快捷预设 `10分 / 30分 / 60分`），也可直接从收件箱顶栏的「设置间隔」跳转调整。

---

## 界面指南与快捷键

侧边栏顶栏按顺序提供三个主标签页，**默认首页为「邮件整理」**：

| 主标签 | 包含功能 |
|---|---|
| **邮件整理** | 三个子标签：<br>1. **收件箱**：切换「总览」/「邮箱分组」视图；勾选本次要拉取的邮箱 API（支持全选/全不选，未选中邮箱使用上次缓存且不发请求）；点击「共 N 封 / 未读 / 重要/紧急 / 推广订阅」快速筛选；调整每页 `30 / 50 / 100` 封、分页加载更多与 AI 批量归类<br>2. **整理归档库**：搜索主题/发件人/摘要/备注、按分类与优先级筛选、查看或编辑备注、导出 JSON<br>3. **全部待办**：汇总已归档邮件中的所有待办并同步完成状态 |
| **原文阅读** | 字号调节（`12px–22px`）、三套护眼背景（纯净白 / 护眼米黄 / 夜间深色）、开关「去引用 / 显示图片 / 高亮重点」、点击原文中保留的链接、AI 翻译正文与一键复制纯文本 |
| **智能总结** | 四种模式切换、流式生成实时预览、查看核心要点（含分类/优先级标签与复制总结）、勾选待办与截止时间、多轮追问对话、收藏到本地「归档」或执行服务端「邮箱归档」 |

| 快捷操作 | 说明 |
|---|---|
| `Alt + Shift + M` | 打开或关闭邮简 AI 侧边栏 |
| 页面右键菜单 | 「打开 邮简 AI 邮件侧边栏」 |
| 顶栏右上角图标 | 依次为：刷新当前邮件或收件箱、切换明暗主题、打开设置抽屉 |

---

## 常见报错对照与排错清单

| 现象 / 报错代码 | 常见原因 | 处理方式 |
|---|---|---|
| `AADSTS90023` / Cross-origin token redemption | Azure 平台类型为「移动和桌面应用程序」且浏览器请求携带了 `Origin` | 先双击 `一键开启浏览器托管服务.bat` 并在扩展页刷新一次，扩展会自动改走本地托管服务重试 |
| `AADSTS9002313` | 授权窗口停留超时或授权码已被消耗 | 重新点击「一键获取 Access Token」，并在 10 分钟内完成登录确认 |
| `AADSTS50011` / `redirect_uri_mismatch` | 后台登记的重定向 URI 与扩展当前实际 URI 不一致 | 一律点击设置中的「复制重定向 URI」（含末尾 `/`），切勿手动输入 |
| `userAudience` / `/common/` endpoint | Azure 应用只选了「仅个人 Microsoft 账户」，却用 `/common/` 授权 | 将 Azure 账户类型改为「任何组织目录 + 个人账户」，或在扩展设置中将「账号类型」改为「仅个人账号」 |
| `AADSTS7000218` | Azure 应用未启用公共客户端流 | 在 Azure 应用「身份验证」页开启「允许公共客户端流」 |
| `access_denied` / Google 403 | OAuth 同意屏幕处于测试模式，当前邮箱未加入测试用户 | 前往 Google Cloud Console「OAuth 同意屏幕 → 测试用户」添加该 Gmail 账号 |
| `Gmail API has not been used` | Google Cloud 项目尚未启用 Gmail API | 在 API 库中启用 Gmail API 后等待 2–5 分钟传播，无需重新授权 |
| `invalid_client` | 客户端 ID 或 Google 客户端密钥填写有误 | 确认 Google 使用的是「Web 应用」客户端且已同时填写 ID 与密钥 |
| `401 Unauthorized` | 手动粘贴的 Access Token 已过期 | 建议使用「一键获取 Access Token」以启用 `refresh_token` 自动续期 |
| `IMAP 托管服务未连接` | 未注册本地 Native Messaging Host，或扩展被移动目录 | 在**当前浏览器实际加载的目录**内双击 `一键开启浏览器托管服务.bat`，随后在扩展管理页刷新扩展 |
| `CERT_INVALID` | IMAP 服务器使用了自签名、过期或域名不匹配的 TLS 证书 | 在弹窗中核对 SHA-256 指纹与颁发者，确认无误后再决定是否为该账号开启信任 |
| 拉取超时保护 | 单次网络卡顿或大批量拉取超时 | 单请求限制 `20s`（IMAP Socket 读写 `15s`、Native Host 转发 `25s`）、整次拉取与加载更多总保护 `180s`；遇超时按钮会自动恢复 |

### 日常使用注意事项

- **扩展 ID 会随目录路径变化**：未打包扩展的 ID 由所在文件夹绝对路径决定。每次移动目录或重新解压后，都需要重新登记 OAuth 重定向 URI，并在新目录下重新运行一次 `一键开启浏览器托管服务.bat`。
- **Gmail 批量拉取建议设为 30 或 50 封**：Gmail 列表接口不直接返回发件人与主题，扩展按并发上限 `8` 逐封拉取元数据（单封损坏不会阻断整页），拉取 100 封时首屏等待时间会明显长于 Outlook 与 IMAP。
- **OAuth 诊断信息**：授权失败后，设置面板下方会展示最近一次各兑换通道的原始错误摘要，并支持「复制诊断信息」一键复制排查。

---

## 开发、目录结构与测试

### npm 脚本命令

| 命令 | 作用 |
|---|---|
| `npm test` | 使用 Node 内置测试运行器执行 `tests/*.test.mjs` 全部单元测试（需 Node `>= 20.0.0`） |
| `npm run pack` | 在 `dist/` 生成精简纯扩展 ZIP 与含 IMAP 托管服务的完整便携 ZIP |
| `npm run native:install` | 注册浏览器 Native Messaging 托管服务（等价于双击 `一键开启浏览器托管服务.bat`） |
| `npm run native:uninstall` | 注销托管服务并终止正在运行的宿主进程（等价于双击 `卸载浏览器托管服务.bat`） |
| `npm run bridge` | 启动本地 HTTP 调试桥接服务（默认监听 `http://127.0.0.1:19527`） |
| `npm run icons` | 重新生成 `assets/` 下的 `icon16.png`、`icon48.png`、`icon128.png` |

### 目录结构

```text
.
├── manifest.json                         # MV3 扩展清单（sidePanel / storage / alarms / nativeMessaging / identity）
├── package.json                          # npm 脚本配置（engines: node >= 20.0.0，零第三方依赖）
├── LICENSE                               # 邮简 AI 源码可见许可协议 v1.0
├── README.md                             # 项目说明文档
├── 一键开启浏览器托管服务.bat             # Windows 一键绑定浏览器 Native Messaging 宿主
├── 卸载浏览器托管服务.bat                 # Windows 一键卸载并清理运行中宿主进程
├── assets/                               # 扩展图标（16 / 48 / 128 px PNG）
├── scripts/
│   ├── generate-icons.mjs                # 图标生成脚本
│   ├── native-host-setup.mjs             # 浏览器扩展 ID 扫描、注册表配置与旧进程清理
│   └── package-zip.mjs                   # 零依赖 ZIP 打包脚本（输出 dist/ 双包）
├── server/
│   ├── native-host.mjs                   # Chrome Native Messaging 宿主入口（stdio 帧通信）
│   ├── native-protocol.mjs               # Native Messaging 帧编码与 1MB 消息大小保护
│   ├── imap-client.mjs                   # 纯 Node TLS IMAP4rev1 客户端与证书校验
│   ├── mime-parser.mjs                   # RFC 2047 / Base64 / QP / GBK/GB18030 / cid 内嵌图解析
│   ├── oauth-token.mjs                   # Node 侧 OAuth Token 兑换与刷新代理（限官方端点白名单）
│   └── imap-bridge.mjs                   # 可选本地 HTTP 调试桥接服务（127.0.0.1:19527）
├── src/
│   ├── background/
│   │   └── service-worker.js             # 侧边栏行为、右键菜单、alarms 定时调度、Native 端口复用
│   ├── shared/                           # 可直接运行于浏览器与 Node 单测的纯 ESM 逻辑层
│   │   ├── ai-client.js                  # OpenAI 兼容流式请求与结构化总结解析
│   │   ├── constants.js                  # AI 预设、邮箱分类、优先级、OAuth 端点、定时阈值与默认设置
│   │   ├── inbox-sync.js                 # 选择性邮箱 API 同步拆分、缓存快照合并与分页游标过滤
│   │   ├── inbox-view.js                 # 收件箱分组聚合、统计与交互筛选逻辑
│   │   ├── local-analyzer.js             # 离线本地规则分析引擎（摘要 / 分类 / 优先级 / 待办）
│   │   ├── mail-api-client.js            # Gmail / MS Graph / IMAP 统一客户端、超时与并发控制
│   │   ├── oauth.js                      # OAuth2 PKCE、双通道 Token 兑换、自动续期与错误翻译
│   │   ├── sanitizer.js                  # 邮件文本清洗、HTML 白名单过滤、图片/链接安全校验与重点高亮
│   │   └── storage.js                    # chrome.storage.local 封装（配置 / 归档 / 缓存 / 独立 OAuth Token 库）
│   └── sidepanel/
│       ├── index.html                    # 侧边栏界面骨架
│       ├── app.js                        # 侧边栏交互状态管理、分组渲染、阅读器与设置抽屉逻辑
│       └── styles.css                    # 明暗主题与阅读主题样式表
└── tests/                                # 14 个测试文件（共 126 项 node:test 用例）
    ├── ai-client.test.mjs
    ├── imap-cert.test.mjs
    ├── inbox-sync.test.mjs
    ├── inbox-view.test.mjs
    ├── local-analyzer.test.mjs
    ├── mail-api-client.test.mjs
    ├── mime-parser.test.mjs
    ├── native-host.test.mjs
    ├── oauth-token.test.mjs
    ├── oauth.test.mjs
    ├── sanitizer.test.mjs
    ├── storage.test.mjs
    ├── ui-wiring.test.mjs
    └── ui.test.mjs
```

### 测试覆盖

运行 `npm test` 将执行全部 **14 个测试文件共 126 项单元测试**，覆盖：
- MIME 解码与 GBK/GB18030 中文编码还原
- HTML 白名单过滤、XSS 防护、内嵌/远程图片与安全链接保留
- 离线本地分析引擎与流式 AI 结构化输出解析
- Gmail / Microsoft Graph / IMAP 统一客户端行为（超时、并发上限、单封容错与服务端归档）
- OAuth2 PKCE、浏览器/本地双通道自动切换、`refresh_token` 并发去重续期及错误映射
- Node 侧 OAuth Token 端点白名单校验、Native Messaging 协议帧上限与安装卸载逻辑
- IMAP TLS 证书校验失败拦截与单账号信任状态流转
- 收件箱邮箱分组与筛选逻辑、`chrome.storage.local` 读写及 UI DOM 接线静态校验

---

## 隐私与安全

- **全本地存储**：邮箱账号信息、密码/授权码、AI API Key、本地归档库与总结缓存仅保存在本机浏览器的 `chrome.storage.local` 中，项目不包含任何遥测统计或远程业务后端。
- **OAuth 令牌隔离**：OAuth `access_token` 与 `refresh_token` 保存在独立存储键（`maillens_oauth_tokens_v1`），与设置表单隔离，避免保存普通设置时意外覆盖刷新令牌。
- **纯净 HTML 白名单渲染**：原文阅读器强制剔除 `<script>`、`<style>`、`<iframe>`、`<svg>`、表单元素、隐藏元素与追踪像素（宽高 `<=2px`），仅保留 `http/https`、`mailto:` 安全链接及常见位图图片，并启用 `referrerpolicy="no-referrer"` 与 `rel="noopener noreferrer"`。
- **AI 数据边界**：使用离线本地引擎时邮件正文完全不出本机；仅当你主动启用第三方大模型 API 并触发总结/翻译/追问时，相关文本才会直接发送至你自己配置的 API 端点。
- **本地宿主最小权限**：Native Messaging 清单严格通过 `allowed_origins` 限定仅允许本扩展 ID 调用，`oauth-token.mjs` 仅代理请求官方 Microsoft / Google Token 端点白名单；托管进程由浏览器拉起并在关闭时自动退出。

---

## 已知限制

- 仅支持具备 Manifest V3 `sidePanel` 与 `identity` API 的 Chromium 内核浏览器（Chrome / Edge / Brave `114+`），暂不支持 Firefox 或 Safari。
- 一键绑定脚本（`.bat`）面向 Windows 平台（写入 `HKCU` 注册表）；macOS / Linux 环境下如需使用 IMAP 托管服务，需手动参考 `scripts/native-host-setup.mjs` 注册 Native Messaging 清单，或直接运行 `npm run bridge` 启用本地 HTTP 调试桥接。
- 扩展聚焦于收件箱同步、阅读、总结与归档整理，暂不提供邮件撰写发送、跨文件夹浏览或附件二进制下载功能；IMAP 服务端「邮箱归档」会将邮件复制到 `Archive` 文件夹并从 `INBOX` 标记删除及 `EXPUNGE`。
- 当前界面文案以简体中文为主，未提供完整多语言界面切换。

---

## 许可证

本项目采用自定义的 **邮简 AI（EmailUnion）源码可见许可协议 v1.0**（非 OSI 定义的开源许可证），完整条款请参阅 [LICENSE](LICENSE)。

- **允许**：非商业目的的获取、阅读、本地运行、修改与非商业再分发。
- **要求**：二次分发或其衍生作品必须继续完整适用本协议、在显著位置保留原始作者（Copyright © 2026 CregChain）与仓库署名，并公开完整对应的源代码。
- **禁止**：未经版权人事先书面授权，禁止将本软件或其衍生作品用于任何商业用途（包括销售、集成至收费产品、对外托管/SaaS 服务或营利组织内部生产经营活动）。
- **保留权利**：本协议不授予任何专利许可或商标权。
