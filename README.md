# 邮简 AI · MailLens AI

> 一个侧栏，读遍 QQ / 163 / 126 / 企业邮 / Gmail / Outlook —— AI 邮件总结、原文阅读与收件箱整理。

零构建、Manifest V3 的 Chromium 侧边栏扩展（Chrome / Edge / Brave / Arc）。**多账号邮箱 API 直连**。

*A zero-build MV3 side panel for AI email summaries, plain-text reading and inbox triage.*

---

## 目录

- [特性速览](#特性速览)
- [两种接入方式](#两种接入方式)
- [快速开始](#快速开始)
- [详细配置](#详细配置)
- [界面指南](#界面指南)
- [常见报错对照](#常见报错对照)
- [踩坑清单](#踩坑清单)
- [开发](#开发)
- [隐私与安全](#隐私与安全)
- [已知限制](#已知限制)
- [许可证](#许可证)

---

## 特性速览

| 能力 | 说明 |
|---|---|
| **智能总结** | 精简速览 / 深度拆解 / 中英互译 / 待办提取；输出核心要点、带截止时间的待办、分类与优先级标签 |
| **原文阅读** | 字号 12–22px、三种护眼背景（白 / 米黄 / 深色）、去引用、关键日期金额验证码高亮、正文翻译 |
| **收件箱整理** | 总览 / 邮箱分组双视图、按「重要·紧急·未读·推广」筛选、AI 批量归类、加载更多 |
| **归档与待办** | 本地归档库可搜索/筛选/导出 JSON；跨邮件汇总待办清单，勾选即存 |
| **定时拉取** | 10 分钟 ~ 24 小时可调，浏览器闹钟触发，静默刷新 |
| **AI 双引擎** | 默认离线本地引擎（免 API Key）；也可接 DeepSeek / OpenAI / 通义千问 / Kimi / 智谱 GLM / 硅基流动 / Ollama / 任意 OpenAI 兼容端点 |

**技术特点**：零第三方依赖、无构建步骤、纯原生 JS；`src/shared/*` 与 `server/*` 全部是可被 Node 直接单测的纯 ESM 模块。

---

## 两种接入方式

```
                    ┌──────────────────────────────┐
   Gmail / Outlook  │  chrome.identity 授权 (PKCE) │
   ───────────────► │  浏览器内换取 Token          │ ──► REST API
                    └──────────────────────────────┘

                    ┌──────────────────────────────┐
   QQ / 163 / 126   │  扩展 → Service Worker       │
   企业邮 / 自建 IMAP│        ↓ nativeMessaging     │ ──► 本地 Node 宿主 ──► IMAP/TLS
                    │  本地托管服务（可选组件）      │
                    └──────────────────────────────┘
```

| 邮箱类型 | 是否需要本地服务 | 原因 |
|---|---|---|
| **Gmail / Outlook** | 不需要 | 纯 HTTPS REST API，浏览器内完成授权与令牌兑换 |
| **QQ / 163 / 126 / 企业邮 / 自建 IMAP** | 需要一次性绑定 | 浏览器沙箱**没有 TCP/TLS socket 能力**，IMAP 必须由本地进程代收 |

> 只用 Gmail / Outlook 的用户，**永远不需要碰任何 `.bat`**。设置面板也不会提示本地服务。
> 一旦选择或添加 IMAP 类型账号，面板才会出现「本地 IMAP 托管服务」卡片并提示绑定。

---

## 快速开始

1. 打开 `chrome://extensions`（或 `edge://extensions`），开启 **开发者模式**
2. 点 **加载已解压的扩展程序**，选择**项目根目录**（含 `manifest.json` 的那一层）
3. 按 `Alt + Shift + M` 或点工具栏图标打开侧边栏

然后在右上角 ⚙️ 设置里添加邮箱账号：

- **Gmail / Outlook**：选对应类型 → 填 OAuth 应用信息 → 点「一键获取 Access Token」（见下文配置）
- **QQ / 163 / 126 / 企业邮**：双击根目录的 `一键开启浏览器托管服务.bat` 绑定一次 → 填邮箱与授权码

---

## 详细配置

### Outlook 一键授权

1. [Azure 应用注册](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) → **新注册**
   - 「支持的账户类型」必须选 **任何 Entra ID 租户 + 个人 Microsoft 账户**（否则 `/common/` 报 `userAudience`）
2. 进入应用 → **身份验证** → **添加平台** → **移动和桌面应用程序**
3. 回到扩展面板点 **「复制重定向 URI」**，粘贴到该平台的「重定向 URI」（**末尾 `/` 不能少**）
4. 同一页把 **「允许公共客户端流」** 设为 **是**
5. 复制 **应用程序(客户端) ID** → 填入面板「Azure 客户端 ID」→ **保存设置**
6. 点 **「一键获取 Access Token」**，在登录页完成授权

> **令牌兑换通道**：默认由浏览器兑换；若 Azure 返回 `AADSTS90023`（注册为「移动和桌面应用程序」时的典型表现），扩展会**自动改用本地托管服务**再试一次（Node 请求不带 `Origin` 头）。
> 两条通道的原始错误都会显示在「最近一次兑换」诊断行，可一键复制。

### Gmail 一键授权

1. [Google Cloud Console](https://console.cloud.google.com/) → 新建/选择项目
2. **API 和服务 → 库** → 搜索 **Gmail API** → **启用**
3. **OAuth 同意屏幕**：用户类型选 **外部**，把要授权的 Gmail 加进 **测试用户**
4. **凭据 → 创建凭据 → OAuth 客户端 ID**
   - 应用类型 **Web 应用**
   - 在 **已获授权的重定向 URI** 粘贴扩展面板的 `https://<扩展ID>.chromiumapp.org/`
   - ⚠️ **只填这一栏**，不要填「已获授权的 JavaScript 来源」
   - 保存后复制 **客户端 ID** 与 **客户端密钥**
5. 回面板填入 ID 与密钥 → **保存设置**
6. 点 **「一键获取 Access Token」**；首次出现「Google 尚未验证此应用」时点 **高级 → 继续前往**

> Google 的「Web 应用」类型兑换时必须带 `client_secret`，所以面板要求填密钥。密钥只存本机，不上传。

### QQ / 163 / 126 / 企业邮（IMAP）

1. 在对应邮箱网页版开启 IMAP 服务，获取**授权码**（不是登录密码）
2. 双击项目根目录的 **`一键开启浏览器托管服务.bat`**（或 `npm run native:install`）
   - 只需一次：写入 `HKCU\...\NativeMessagingHosts`，重启浏览器/电脑都不用再点
   - 卸载：双击 **`卸载浏览器托管服务.bat`**（会同时结束正在运行的宿主进程）
3. 面板添加账号，填邮箱地址与授权码

**IMAP 证书校验**：默认严格校验。若服务器证书过期、自签名或域名不匹配，会弹窗列出「校验结果 / 颁发给 / 颁发者 / 有效期至 / SHA-256 指纹」，由你决定是否信任；选择按账号记住，随时可在账号编辑页取消勾选「信任无效 / 自签名证书」。

---

## 界面指南

顶栏三个标签（默认落地「邮件整理」）：

| 标签 | 内容 |
|---|---|
| **邮件整理** | 收件箱（总览 / 邮箱分组）、整理归档库、全部待办 |
| **原文阅读** | 字号、三种护眼背景、去引用 / 显示图片 / 高亮开关、正文翻译 |
| **智能总结** | 四种模式、结构化结果、追问对话框、归档 / 邮箱归档 |

底部 `Alt + Shift + M` 可随时开合侧边栏。

---

## 常见报错对照

| 报错 | 原因 | 处理 |
|---|---|---|
| `AADSTS9002313` 授权码无效/过期 | 登录窗口停留过久，或授权码被重复使用 | 重新点「一键获取」，**10 分钟内**完成授权 |
| `AADSTS90023` 跨域兑换被拒 | 应用注册类型与兑换通道不匹配 | 扩展会自动换通道重试；仍失败则检查 Azure 平台类型 |
| `AADSTS50011` / `redirect_uri ... not valid` | 回调地址登记不一致 | 逐字核对（含末尾 `/`、`https`）；换目录会改变扩展 ID |
| `userAudience` / `/common/` endpoint | 应用被设为「仅个人账户」 | 账户类型改为「任何 Entra ID 租户 + 个人 Microsoft 账户」 |
| `AADSTS65001` 未同意 | 缺少用户同意 | 授权页勾选同意，或由管理员授予 |
| Google `redirect_uri_mismatch` | 重定向 URI 未登记或抄错 | 用「复制重定向 URI」按钮，别手打 |
| Google `access_denied` / 403 | 账号不在测试用户列表 | 同意屏幕 → 目标对象 → 测试用户，添加该 Gmail |
| Google `Gmail API has not been used` | 项目未启用 Gmail API | 库 → 启用，等 2–5 分钟，**无需重新授权** |
| Google `invalid_client` | 客户端 ID/密钥不匹配 | Web 应用类型必须同时填 ID 与密钥 |
| 拉取一直转圈 | 网络卡住 | 单请求 20s、整体 180s 自动超时并恢复按钮 |

---

## 踩坑清单

- **扩展 ID 会随加载目录变化**。未打包扩展的 ID 由目录路径决定：复制项目、换目录加载、重新解压，ID 都会变，已登记的 OAuth 重定向 URI 立即失效。重定向 URI 一律用面板的「复制重定向 URI」拿到，**不要手打**。
- **32 位随机串手抄必错**。有过把 `pjg` 抄成 `jpg` 排查半小时的案例；粘贴后在字段里 `Ctrl+A → Ctrl+C` 比对首尾各 6 位。
- **绑定托管服务要在「你实际加载的那个目录」里运行**。`一键开启浏览器托管服务.bat` 按自己所在目录计算扩展 ID，从别的目录跑会绑定错 ID。
- **Gmail 三步缺一不可**：启用 Gmail API → 加测试用户 → 授权。
- **Gmail 批量拉取建议 30–50 封**。每封邮件都要单独取一次 metadata，100 封 = 101 次请求，首屏会明显偏慢。
- **改名/搬家后要重新绑定**：`scripts/native-host-setup.mjs` 里按 `manifest.name` 匹配扩展，改 `manifest.json` 的 `name` 后需重新运行绑定脚本。

---

## 开发

```bash
# 安装本地托管服务（仅 IMAP 需要）
npm run native:install
npm run native:uninstall

# 重新生成图标 / 打包 dist 压缩包
npm run icons
npm run pack

# 运行全部单元测试（Node ≥ 20）
npm test
```

> 运行期扩展本身**零依赖**；Node 只用于：本地 IMAP 宿主、图标生成、打包、单元测试。

### 项目结构

```
manifest.json               MV3 清单（sidePanel / storage / alarms / nativeMessaging / identity）
src/
  sidepanel/                侧边栏 UI（无框架，原生 JS）
  background/service-worker.js   sidePanel 行为、右键菜单、alarms、native 端口复用
  shared/                   纯逻辑层（可被 Node 直测）
    constants.js            预设、分类、优先级、OAuth provider、默认设置
    storage.js              chrome.storage 封装（含内存兜底）+ OAuth token 库
    mail-api-client.js      Gmail / Graph / IMAP 三协议统一抽象（含超时与并发控制）
    oauth.js                PKCE 授权、令牌兑换（浏览器优先 + 本地兜底）、续期、错误翻译
    ai-client.js            流式 OpenAI 兼容客户端 + 结构化解析
    local-analyzer.js       离线引擎：要点抽取、分类、优先级、待办
    sanitizer.js            邮件 HTML 白名单清洗、链接/高亮渲染
    inbox-view.js           收件箱分组与筛选
server/
  native-host.mjs           native messaging 宿主（stdio 帧协议）
  imap-client.mjs           手写 IMAP 客户端（TLS、字面量、证书校验）
  mime-parser.mjs           手写 MIME 解析（RFC2047、Base64/QP、GBK/GB18030）
  oauth-token.mjs           Node 侧令牌兑换（无 Origin 头）
  imap-bridge.mjs           可选 HTTP 桥（127.0.0.1:19527，调试用）
scripts/                    图标生成、打包、native 宿主注册
tests/                      node:test 用例（含 UI 接线与静态约束检查）
```

### 测试

`npm test` 覆盖：MIME 解析（含 GBK 乱码回归）、sanitizer（XSS / 协议白名单）、AI 流式解析、三协议邮件客户端（mock fetch）、OAuth（PKCE / 通道切换 / 超时 / 错误映射）、IMAP 证书判定、存储迁移、以及 UI 接线与静态约束（DOM id 完整性、无 emoji、批处理文件只保留两个等）。

---

## 隐私与安全

- **邮箱凭据与 Token 只保存在本机** `chrome.storage.local`，不上传任何服务器；扩展无遥测、无统计、无远程配置。
- OAuth 使用授权码 + PKCE，扩展内不内置任何应用密钥；Google 的 `client_secret` 由你自行填写，仅用于令牌兑换与续期。
- 邮件正文进入 AI 前会先经 `sanitizer.js` 清洗；仅在你配置了 AI API 时才会发送到你指定的端点，使用本地引擎时完全不出本机。
- 若启用「信任无效证书」，连接仍然加密但无法验证服务器身份，存在中间人风险；面板会记录信任时间与证书指纹。
- 本地托管服务通过 native messaging 白名单调用（`allowed_origins` 绑定扩展 ID），只随浏览器启停，不常驻、不开机自启。

---

## 已知限制

- 仅支持 Chromium 系浏览器（需要 MV3 + `sidePanel` + `identity`）。
- IMAP 需要本地 Node 宿主：浏览器无 socket 能力，这一环无法省略。
- 收件箱分页依赖各服务商接口，Gmail 首屏较慢（N+1 请求）。
- 未实现邮件发送、附件下载、搜索；归档操作对 IMAP 是「复制到 Archive + 标记删除」，具有破坏性。
- 界面为中文优先，未做 i18n。

---

## 许可证

本项目采用**自定义源码可见许可**（非商业 + 相同方式共享 + 保留专利），全文见 [LICENSE](LICENSE)。

| | |
|---|---|
| ✅ 允许 | 个人学习、研究、非商业使用、修改、非商业再分发 |
| ✅ 要求 | 二次发布必须同样采用本协议、公开完整源码、保留署名 |
| ❌ 禁止 | 任何商业用途（销售、付费服务、商业产品集成、对外托管、营利组织内部生产经营） |
| 📌 保留 | 专利权与商标权均不授予；本项目**不是** OSI 意义上的「开源软件」 |

商业授权请联系作者。Copyright © 2026 CregChain.
