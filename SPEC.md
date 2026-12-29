# 想法工坊 · 系统设计 SPEC（v2.0.0）

> 这份 SPEC 记录 IdeaForge v2.0.0 的系统设计意图、安全边界与模块职责，方便贡献者理解「为什么这样设计」。
> 实现时若发现设计缺陷，先记录理由再调整，不要静默改设计。

## 0. 一句话产品定义
把一个「想法」——几句文字 / 一张图 / 一个公开网页链接——一键变成**一张自包含、深度、可视化、并结合用户画像（`profile.local.md`）给出启发的本地 HTML 页面**，全部文件存在本地，可浏览、可检索、可脱敏导出。

## 1. 核心流程（pipeline）
```
输入(text | image | url)
  → ① 安全校验 + 归一化采集 ingest：SSRF/DNS 拦截、逐跳重定向校验、图片大小与 SVG 校验、归档 inputs/
  → ② 输入内容审核 moderation + 组装 prompt：注入 profile.local.md + golden 范本 + <UNTRUSTED_SOURCE_DATA> 边界
  → ③ 调用隔离生成引擎（ProviderRegistry / codex / claude / ollama）产出 self-contained HTML
  → ④ 确定性 HTML 安全门 validateHtml（禁外链/内嵌/窃取 API + 注入离线 CSP）+ 输出审核 + 来源注脚
  → ⑤ 落盘 pages/<slug>.html + 原子锁更新 pages.json → Dashboard 自动展示卡片
```

## 2. 目录结构
```
IdeaForge/
  index.html          # Dashboard 首页（无内联脚本/样式，配合外部静态资源）
  theme-init.js       # 渲染前同步主题初始化脚本（零深色闪烁）
  dashboard.css       # Dashboard 响应式样式与无障碍焦点/动效降级
  dashboard.js        # 零 innerHTML 前端逻辑、10 类 UI 状态、IME 保护与脱敏导出
  profile.md          # 公开用户画像模板（首次使用复制为 profile.local.md）
  SPEC.md             # 本文件（v2.0.0）
  SECURITY.md         # 安全策略与威胁模型
  llms.txt            # 面向 AI 工具的机器可读项目索引
  pages.json          # 页面索引（运行时生成，不入库）
  templates/
    golden.html       # 黄金范本（产出页的视觉/结构/离线 CSP 基准）
  pages/              # 生成或导入的成品页（运行时生成，不入库）
  inputs/             # 采集原始素材归档（运行时生成，不入库）
  engine/
    forge.mjs         # 主引擎 CLI、并发/取消/健康检查与本地安全 HTTP 服务
    ingest.mjs        # 采集层：SSRF 防护、逐跳 curl、Firecrawl、图片校验与本地读图
    generate.mjs      # 生成层：UNTRUSTED_SOURCE_DATA 边界、validateHtml 安全门、离线 CSP 注入
    engines.mjs       # 引擎适配器：隔离的 codex / claude / ollama 子进程调用
    providers.mjs     # Open-Core Provider 抽象与注册表
    moderation.mjs    # 确定性 fail-closed 输入/输出内容安全过滤 + 服务端 Hook 接口
    run-process.mjs   # 最小环境白名单、5 MiB 输出上限与 AbortSignal 进程管理
    prompt.md         # 生成用系统提示词模板
```

## 3. CLI 接口（forge.mjs）
```bash
# 文字想法
node engine/forge.mjs "平台经济为什么是终极捕食者"

# 公开网页链接（自动判别为 url，经过 SSRF/DNS 校验）
node engine/forge.mjs https://example.com/article

# 图片（≤15 MiB；HTTP 接口限定在工作区目录内）
node engine/forge.mjs ./inputs/diagram.png

# 选引擎（默认 codex）
node engine/forge.mjs --engine=codex|claude|ollama "..."

# 仅采集不生成（调试用）
node engine/forge.mjs --ingest-only https://example.com/article

# 启动本地 Dashboard 与安全 API
node engine/forge.mjs serve [--port=8765]
```
- 自动判别输入类型：以 `http(s)://` 开头 → `url`；存在的合法图片文件 → `image`；否则 → `text`。
- 生成成功后打印成品 HTML 路径，并在 macOS 上通过 `open` 打开。

## 4. 采集层 ingest.mjs
- **url**：优先检查 `FIRECRAWL_API_KEY` 环境变量调用 Firecrawl v2（API Key 仅通过 curl stdin `-K -` 传递，不进 argv）；无 key 时使用逐跳重定向校验的安全 `curl` 抓取并提取正文。`mp.weixin.qq.com`（严格域名匹配）要求配置 `FIRECRAWL_API_KEY`。所有 URL 均先做 DNS/IP 安全检查并禁用 `-L`。
- **image**：读取前校验文件 ≤15 MiB，区分 `.svg`（禁脚本/事件/XXE）与位图；通过本地环回锁定的 Ollama 多模态模型读图（非环回地址需显式设置 `IDEAFORGE_ALLOW_REMOTE_OLLAMA=1` 且为 `https://`）。绝对主机路径不会进入 LLM 提示词或 `pages.json` 的 `source` 字段。
- **text**：原样归一化存档到 `inputs/`。

## 5. 生成层 generate.mjs + moderation.mjs + prompt.md
1. **风格契约**：产出单文件自包含 HTML（无外部 CDN/脚本/样式/图片），对齐 `templates/golden.html`。
2. **安全门**：`validateHtml()` 拦截外链 `<script src>`/`<link href>`/`<img src>`、`<iframe>`/`<object>`/`<embed>`、`javascript:` URI 与 `fetch(`/`XMLHttpRequest`/`navigator.sendBeacon`，并在 `<head>` 缺失时自动注入离线 CSP `<meta>`。
3. **内容安全**：输入与输出均过 `engine/moderation.mjs`（fail-closed），支持托管模式注入外部审核 Hook。
4. **个性化**：读取 `profile.local.md`，页面末尾必出「结合你的处境，能做什么」板块。

## 6. 引擎适配器 engines.mjs & Open-Core providers.mjs
- `codex`（默认）：本机 `codex exec`，开启 `--ignore-user-config --ignore-rules --no-read-memories --no-subagents --web-search disabled` 并在空临时目录 `-C` 中运行。
- `claude`：本机 `claude -p`，禁用内置与 MCP 工具；可能产生独立的 Claude Code/API 计费，不设为默认。
- `ollama`：本机 `ollama` 离线模型，默认仅允许环回端点。
- `providers.mjs`：提供 `GenerationProvider` 接口与 `ProviderRegistry`，便于商业版或私有部署扩展服务端 Provider，同时不向浏览器开放自定义 BYOK 端点。

## 7. 索引 pages.json 与本地服务 forge serve
- 索引条目：`{ slug, title, type, source, archivePath?, fetchedAt?, tags:[], category, createdAt, htmlPath }`，通过文件锁与原子重命名写入。
- HTTP 安全顺序：先校验 `Host`（非本机端口返回 `421`），再校验 `Origin`/`Sec-Fetch-Site`（跨站返回 `403`），再校验 `X-Forge-Token`（`401`）。
- 服务端点：`GET /api/health`、`POST /generate`（并发上限 2、单次输入上限 50,000 字符、拒绝未知/BYOK 字段）、`POST /generate/:id/cancel`（中断并终止子进程）。
- Dashboard 与产出页采用分级 CSP：Dashboard 严格 `default-src 'self'`（零内联脚本、零 `innerHTML`），产出/导入页强制 `sandbox allow-scripts; connect-src 'none'`。

## 8. 范围边界（有意省略）
- 不内置多用户账号系统、云同步数据库或富文本所见即所得编辑器；保持零第三方运行时 npm 依赖（仅使用 Node.js 标准库）。
