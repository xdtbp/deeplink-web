# 大肥鱼 Web 版（deeplink-web）

本项目基于 <https://github.com/xdtbp/deeplink> 进行移植。

本项目与 <https://github.com/xdtbp/deeplink-relay-server> 配套使用，此配套项目为中继服务器，共同构成一个私人的 DS 生态。

本项目大量使用 AI：前端、服务端、脚本、文档和界面文案均包含 AI 生成或 AI 辅助修改的内容，请在使用前自行审阅与评估。

> 第三方开源项目，与 DeepSeek 官方无关。账号登录属于非公开用法，请自行评估风险。
>
> 源码：<https://github.com/xdtbp/deeplink-web>

## 功能介绍

- **对话**：流式输出、停止 / 重新生成、多版本切换、继续生成；深度思考（折叠 / 完整 / 仅最新部分）、联网搜索、多轮上下文与草稿保存。
- **刷新恢复**：进入某个对话后刷新页面，会重新打开上次的会话，而不是回到欢迎页。
- **标题跳转**：点击会话标题展开「我发过的消息」列表，点任意一条平滑滚到对应提问；移动端顶栏和桌面端标题栏都支持。
- **渲染**：Markdown、代码高亮、KaTeX 公式（含 mhchem）、Mermaid 图表；流式过程中公式显示占位条。
- **模型**：Flash / Pro、推理强度、最大输出长度；按凭证来源筛选，可指定走某台中继。Pro 自动关闭服务端工具、标题生成与 `latest_reminder`，智能搜索按钮置灰，首句截 24 字兜底标题。
- **附件**：多选上传、拖拽上传、全屏预览、缩略图删除；上传前按「无损 / 均衡 / 极限 / 自定义」压缩图片，也支持批量压缩已保存的聊天图片。
- **侧栏**：搜索、新建对话、置顶、多选批量管理、搜索命中定位、滚动位置保持、折叠 / 展开；未登录时可按本地 / 中继身份显示身份卡。
- **数据**：导入官方导出 ZIP、导出官方格式 ZIP、删除全部对话、存储占用分析。
- **同步**：多台中继、增量会话同步、实时 SSE、置顶同步、服务器优先模式、整库拉取（优先 `sync/export`，老中继自动降级逐条拉取）、离线删除补报。
- **更新**：启动时自动检查 GitHub Release，设置 → 关于软件可手动检查；支持跳过当前版本。
- **外观**：浅色 / 深色 / 跟随系统、四档字号、中英双语、朗读音色、位置设置。

## 结构

### 目录结构

```text
ds_web/
├── web/                       前端源码（React 18 + TypeScript + rspack）
│   ├── src/
│   │   ├── app/               应用外壳、主题、视口与全局布局
│   │   ├── components/        会话、消息、输入框、设置、侧栏等 UI
│   │   ├── i18n/              中英文文案
│   │   └── services/          API、聊天、同步、中继、存储、更新
│   ├── dist/                  构建产物（由 pnpm build 生成）
│   └── LICENSE                chat-demo 原始 MIT 许可证
├── server/
│   └── server.mjs             零依赖 Node 服务：静态托管 + API 代理 + OAuth + 更新检查
├── relay/                     仓库内保留的简化中继（正式使用建议配套 deeplink-relay-server）
├── start-windows.bat          Windows 前台启动
├── start-hidden.bat           无窗口启动的批处理入口
├── start-hidden.vbs           无窗口启动（推荐双击这个）
├── install-autostart.vbs      安装开机自启（无窗口）
├── uninstall-autostart.vbs    取消开机自启
├── stop.bat                   Windows 关闭脚本
├── stop.ps1                   关闭脚本的 PowerShell 实现
├── start-linux.sh             Linux 启动
├── start-mac.sh               macOS 启动
└── version.json               当前版本号（构建与更新检查共用）
```

### 程序结构

- **前端**：`web/src/app` 负责页面框架与移动端手势；`components` 只做界面；`services` 集中处理 API、IndexedDB、同步、中继、附件、更新等副作用。
- **服务端**：`server/server.mjs` 托管 `web/dist`，把 `/anthropic`、`/api` 等请求转发到上游，并处理账号 OAuth 回调与 `/api/v1/app/update`。
- **中继**：负责转发上游请求、账号 / 设备令牌、会话同步、附件归档与 WebUI；网页端只保存中继地址和 `shr_...` 密钥。
- **本地数据**：会话与附件保存在浏览器 IndexedDB；设置、身份、同步游标保存在 localStorage。
- **更新**：根目录 `version.json` 是版本唯一来源，构建时注入页面，服务端也读取同一份。

### 中继服务器参与的工作结构

```mermaid
flowchart LR
  subgraph Client["浏览器 / 移动端"]
    UI["deeplink-web 前端<br/>会话 / 设置 / 草稿"]
    IDB[("IndexedDB<br/>会话正文 / 附件")]
  end

  subgraph Local["本机 Node 服务"]
    WEB["server/server.mjs<br/>静态托管 + API 代理 + OAuth"]
  end

  subgraph Relay["deeplink-relay-server"]
    RS["中继 API<br/>请求转发 / 会话同步 / 文件归档"]
    RDB[("中继数据库<br/>会话 rev / 设备令牌 / 存储")]
    RUI["中继 WebUI<br/>账号令牌 / 用量 / 存储"]
  end

  UP["DeepSeek 官方 API"]

  UI -->|"页面、静态资源与 OAuth 回调"| WEB
  WEB -->|"直连模式：/anthropic 等反向代理"| UP
  UI --- IDB
  UI <-->|"增量索引 / 正文 / SSE 实时变更"| RS
  UI -.->|"附件上传与短期票据下载"| RS
  RS -->|"账号或 API Key"| UP
  RS --- RDB
  RUI --- RDB
```

直连模式下只走「浏览器 → `server/server.mjs` → DeepSeek」；启用中继后，会话同步、附件归档与多设备实时事件改走 `deeplink-relay-server`，网页端本身仍由 `server/server.mjs` 托管。

## 快速开始

需要 Node.js 18+，推荐 22+；使用中继时建议 Node.js 22.5+。

### Windows：前台启动

```bat
start-windows.bat
```

脚本会自动安装依赖、在缺少 `web/dist` 时构建，然后启动：

```text
http://127.0.0.1:8080/
```

强制重新构建：`start-windows.bat --rebuild`。

### Windows：无窗口启动

双击：

```text
start-hidden.vbs
```

它会在后台隐藏启动 `start-hidden.bat`，不会弹出命令行窗口。运行日志写入：

```text
logs\web.log
```

无窗口启动同样会检查依赖和构建产物；如果设置了 `START_RELAY=1`，中继也会以隐藏方式启动。

### Windows：开机自启

双击：

```text
install-autostart.vbs
```

它会在当前用户的「启动」文件夹创建 `大肥鱼 Web.lnk`，登录 Windows 后无窗口启动。

取消开机自启：

```text
uninstall-autostart.vbs
```

### Windows：关闭

双击：

```text
stop.bat
```

默认关闭 `8080`（网页）和 `8443`（中继）上的 node 进程。改过端口时，先设置 `WEB_PORT` / `RELAY_PORT` 再运行。

### Linux / macOS

```bash
chmod +x start-linux.sh   # 或 start-mac.sh
./start-linux.sh
```

强制重新构建：`./start-linux.sh --rebuild`。

### 配置凭证

任选其一：

1. **API Key**：应用内「设置 → 数据管理 → API Key」，或启动前设置环境变量 `DEEPSEEK_API_KEY`。
2. **账号登录**：侧边栏底部点击登录，浏览器完成授权后自动回传令牌；远程部署时设置 `PUBLIC_ORIGIN`。
3. **中继服务器**：填写地址与中继 WebUI 创建的 `shr_...` 密钥，可把对话 / 搜索 / 解析 / 语音分别分流。

常用环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WEB_PORT` / `PORT` | `8080` | 网页服务端口 |
| `WEB_HOST` | `0.0.0.0` | 监听地址 |
| `DEEPSEEK_UPSTREAM` | `https://api.deepseek.com` | 上游 API |
| `DEEPSEEK_API_KEY` | 空 | 服务端 API Key |
| `PUBLIC_ORIGIN` | 自动推导 | 反向代理后的对外地址（OAuth 回调用） |
| `START_RELAY` | `0` | 设为 `1` 时同时启动仓库内中继 |
| `RELAY_PORT` | `8443` | 中继端口 |
| `WEB_UPDATE_REPO` | `xdtbp/deeplink-web` | 检查更新用的 GitHub 仓库 |
| `GITHUB_TOKEN` / `WEB_UPDATE_TOKEN` | 空 | 私有仓库读 Release；Windows 留空时自动复用 git 凭据管理器 |
| `WEB_UPDATE_INTERVAL_MS` | `21600000`（6 小时） | 服务端后台检查更新间隔 |

## 中继服务器配置指南

正式使用建议部署配套项目：

```text
https://github.com/xdtbp/deeplink-relay-server
```

1. 按配套项目的 README 启动中继服务，记录对外地址，例如 `https://relay.example.com:8443`。
2. 在中继 WebUI 的「账号令牌」里创建设备令牌，复制 `shr_...` 密钥。每台设备建议单独建一个令牌，便于 SSE 按设备过滤回声。
3. 打开网页端「设置 → 数据管理 → 同步与附件 → 中继服务器配置」，新增服务器：
   - 名称：随意，例如「家里」；
   - 地址：中继地址；
   - 密钥：`shr_...`。
4. 在「同步服务器」里选择这台中继；不想同步时选「禁用」。
5. 需要只在点开时拉正文，开启「服务器优先模式」；需要把全部历史与附件拉到本地，点「拉取全部对话至本地」。
6. 附件归档、服务端搜索、整库导出依赖中继版本；服务端不支持时会自动回退本地逻辑。

仓库内 `relay/` 是早期保留的简化中继，方便单仓库快速体验；正式长期使用请以 `deeplink-relay-server` 为准。

## 更新方式

### 应用内检查更新

- 设置 → 关于软件 → 检查更新。
- 启动时也会自动检查一次 GitHub Release，发现更高版本会弹窗提醒。
- 更新源：<https://github.com/xdtbp/deeplink-web>。
- 私有仓库需要服务端持有 `GITHUB_TOKEN`，或 Windows 上由 git 凭据管理器提供令牌。

### 手动更新

```bash
git pull
cd web
pnpm install
pnpm build
cd ..
# 重启网页服务
```

Windows 也可以直接运行 `start-windows.bat --rebuild`，或在无窗口模式下运行 `start-hidden.vbs` 后重新打开页面。

### 发布新版本

1. 修改根目录 `version.json` 的版本号。
2. 构建 `web/dist`。
3. 在 GitHub 创建同名 tag / Release，例如 `v1.0.1`。
4. 应用内检查更新会以 Release 的 tag 作为线上版本。

## 许可

前端基于 DeepSeek 官方 `chat-demo` 修改，原始许可证为 MIT，Copyright © 2026 DeepSeek，全文见 `web/LICENSE`。

本移植项目同样按 MIT 许可证使用与分发。项目包含大量 AI 生成内容，不对完整性、正确性或特定用途适用性作保证，使用前请自行审阅。
